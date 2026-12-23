import { strict as assert } from 'assert';
import * as crypto from 'node:crypto';
import * as net from 'node:net';
import { DbClientManager } from '../src/db/clientManager';
import { checkHostKey, fingerprint, keyType, preferredAlgorithms, readKnownHosts } from '../src/ssh/hostKeys';
import { openSshTunnel } from '../src/ssh/tunnel';
import { ConnectionStore } from '../src/state/connectionStore';
import { ConnectionMeta } from '../src/types';
import { TestSshServer, fakeTrust, startSshServer } from './helpers/sshServer';

const publicKey = (type: string, body: string): Buffer => {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(name.length);
  return Buffer.concat([length, name, Buffer.from(body)]);
};
const ed1 = publicKey('ssh-ed25519', 'one');
const ed2 = publicKey('ssh-ed25519', 'two');
const rsa = publicKey('ssh-rsa', 'one');
const line = (hosts: string, key: Buffer) => `${hosts} ${keyType(key)} ${key.toString('base64')} comment`;

describe('SSH host keys', () => {
  it('reads known_hosts the way ssh does', () => {
    const salt = crypto.randomBytes(20);
    const hash = crypto.createHmac('sha1', salt).update('hashed.example').digest('base64');
    const file = [
      '# comment',
      line('db.example,10.0.0.1', ed1),
      line('[db.example]:2222', ed2),
      line(`|1|${salt.toString('base64')}|${hash}`, rsa),
      line('*.wild.example,!bad.wild.example', ed1),
      `@revoked ${line('db.example', ed2)}`,
      `@cert-authority ${line('*', rsa)}`,
      'garbage',
    ].join('\n');

    assert.deepEqual(readKnownHosts(file, 'DB.example', 22), { trusted: [ed1], revoked: [ed2] });
    assert.deepEqual(readKnownHosts(file, 'db.example', 2222).trusted, [ed2]);
    assert.deepEqual(readKnownHosts(file, 'hashed.example', 22).trusted, [rsa]);
    assert.deepEqual(readKnownHosts(file, 'a.wild.example', 22).trusted, [ed1]);
    assert.deepEqual(readKnownHosts(file, 'bad.wild.example', 22).trusted, []);
    assert.deepEqual(readKnownHosts(file, 'dbXexample', 22).trusted, []);
  });

  it('tells a new key from a replaced one', () => {
    assert.equal(checkHostKey(ed1, { trusted: [ed1], revoked: [] }), 'trusted');
    assert.equal(checkHostKey(ed1, { trusted: [], revoked: [] }), 'unknown');
    assert.equal(checkHostKey(ed1, { trusted: [ed2], revoked: [] }), 'changed');
    // The server was asked for its RSA key first, so it no longer has that.
    assert.equal(checkHostKey(ed1, { trusted: [rsa], revoked: [] }), 'changed');
    // A type nobody can ask for says nothing about the others.
    const outdated = publicKey('ssh-dss', 'one');
    assert.equal(checkHostKey(ed1, { trusted: [outdated], revoked: [] }), 'unknown');
    assert.deepEqual(preferredAlgorithms({ trusted: [outdated, Buffer.from('junk')], revoked: [] }), []);
    assert.equal(checkHostKey(ed1, { trusted: [ed1], revoked: [ed1] }), 'revoked');
    assert.deepEqual(preferredAlgorithms({ trusted: [rsa, ed1], revoked: [] }), [
      'rsa-sha2-512',
      'rsa-sha2-256',
      'ssh-rsa',
      'ssh-ed25519',
    ]);
    assert.match(fingerprint(ed1), /^SHA256:[A-Za-z0-9+/]{43}$/);
  });
});

describe('SSH tunnel', function () {
  this.timeout(10000);
  let target: net.Server;
  let ssh: TestSshServer;

  beforeEach(async () => {
    target = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.pipe(socket);
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    ssh = await startSshServer((target.address() as net.AddressInfo).port);
  });

  afterEach(async () => {
    await ssh.close();
    target.close();
  });

  const echo = (port: number): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write('ping'));
      socket.on('data', (data) => {
        resolve(data.toString());
        socket.destroy();
      });
      socket.on('error', reject);
      socket.on('close', () => reject(new Error('closed')));
    });

  it('asks once about an unknown server, then forwards', async () => {
    const trust = fakeTrust(true);
    const tunnel = await openSshTunnel(ssh.options, 'db', 3306, 'pw', trust);
    assert.equal(await echo(tunnel.localPort), 'ping');
    await tunnel.dispose();

    const again = await openSshTunnel(ssh.options, 'db', 3306, 'pw', trust);
    await again.dispose();
    assert.equal(trust.prompts, 1);
  });

  it('never sends the password to a server that is not trusted', async () => {
    await assert.rejects(openSshTunnel(ssh.options, 'db', 3306, 'pw', fakeTrust(false)), /not trusted/);

    // The server's own key is ECDSA: another type must not get a softer question.
    for (const known of [ed1, publicKey('ecdsa-sha2-nistp256', 'one')]) {
      const changed = fakeTrust(true, { trusted: [known] });
      await assert.rejects(openSshTunnel(ssh.options, 'db', 3306, 'pw', changed), /has changed/);
      assert.equal(changed.prompts, 0, 'a changed key must not be one click away from accepted');
    }

    const revoked = fakeTrust(true, { revoked: [ssh.hostKey] });
    await assert.rejects(openSshTunnel(ssh.options, 'db', 3306, 'pw', revoked), /revoked/);
    assert.deepEqual(ssh.passwords, []);
  });

  it('notices when the SSH session drops', async () => {
    const tunnel = await openSshTunnel(ssh.options, 'db', 3306, 'pw', fakeTrust(true));
    assert.equal(tunnel.isAlive(), true);
    ssh.connections.forEach((client) => client.end());
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(tunnel.isAlive(), false);
  });

  describe('through the client manager', () => {
    let connection: ConnectionMeta;
    let manager: DbClientManager;

    beforeEach(() => {
      connection = {
        id: 't',
        type: 'mysql',
        name: 'Tunnelled',
        host: 'db',
        port: 3306,
        user: 'root',
        database: 'app',
        sshTunnel: ssh.options,
      };
      const store = {
        getConnection: async () => connection,
        getMySqlPassword: async () => 'pw',
        getSshSecret: async () => 'ssh-pw',
      } as unknown as ConnectionStore;
      manager = new DbClientManager(store, fakeTrust(true, { trusted: [ssh.hostKey] }));
    });
    afterEach(() => manager.disposeAll());

    it('opens one tunnel however many callers ask at once', async () => {
      const clients = await Promise.all([manager.getClient('t'), manager.getClient('t'), manager.getClient('t')]);
      assert.equal(new Set(clients).size, 1);
      assert.equal(ssh.connections.length, 1);
      assert.equal(manager.hasClient('t'), true);
    });

    it('reconnects after the tunnel dropped', async () => {
      const first = await manager.getClient('t');
      ssh.connections.forEach((client) => client.end());
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(manager.hasClient('t'), false);
      const second = await manager.getClient('t');
      assert.notEqual(second, first);
      assert.equal(second.isAlive(), true);
    });

    it('keeps the client on a rename, and replaces it when access changes', async () => {
      const first = await manager.getClient('t');
      connection = { ...connection, name: 'Renamed', folderId: 'f' };
      assert.equal(await manager.getClient('t'), first);
      connection = { ...connection, environment: 'prod' };
      const production = await manager.getClient('t');
      assert.notEqual(production, first);
      assert.equal(production.readOnly, true);
    });

    it('can try again after a failure', async () => {
      const working = ssh.options.port;
      connection = { ...connection, sshTunnel: { ...ssh.options, port: 1 } } as ConnectionMeta;
      await assert.rejects(manager.getClient('t'), /SSH connection failed/);
      connection = { ...connection, sshTunnel: { ...ssh.options, port: working } } as ConnectionMeta;
      await manager.getClient('t');
    });
  });
});
