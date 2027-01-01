import { strict as assert } from 'assert';
import * as crypto from 'node:crypto';
import * as net from 'node:net';
import { DbClientManager } from '../src/db/clientManager';
import { MySqlClient } from '../src/db/mysqlClient';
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
/** Each end of a connection hears of its end in its own time; if this never comes true, the test times out. */
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

  it('asks a server with several keys for the one that is known', async () => {
    const server = await startSshServer((target.address() as net.AddressInfo).port, 0, { keys: ['ecdsa', 'rsa'] });
    try {
      const trust = fakeTrust(false, { trusted: [server.hostKeys[1]] });
      const tunnel = await openSshTunnel(server.options, 'db', 3306, 'pw', trust);
      await tunnel.dispose();
      assert.equal(trust.prompts, 0);
    } finally {
      await server.close();
    }
  });

  describe('logging in', () => {
    const attempt = async (login: Parameters<typeof startSshServer>[2], secret: string | undefined) => {
      const server = await startSshServer((target.address() as net.AddressInfo).port, 0, login);
      try {
        const tunnel = await openSshTunnel(server.options, 'db', 3306, secret, fakeTrust(true));
        await tunnel.dispose();
        return { server, message: 'connected' };
      } catch (error) {
        return { server, message: (error as Error).message };
      } finally {
        await server.close();
      }
    };
    const hidden = (prompt: string) => ({ prompt, echo: false });

    it('says that the password is missing instead of trying an empty one', async () => {
      const { server, message } = await attempt({}, undefined);
      assert.equal(message, "Enter the SSH password in the connection's SSH settings.");
      assert.deepEqual(server.passwords, []);
    });

    it('needs no password where the server asks for none', async () => {
      assert.equal((await attempt({ login: 'none' }, undefined)).message, 'connected');
    });

    it('answers a server that asks for the password as a question', async () => {
      const { server, message } = await attempt({ login: 'keyboard-interactive', questions: [[hidden('Password: ')]] }, 'pw');
      assert.equal(message, 'connected');
      assert.deepEqual(server.answers, [['pw']]);
    });

    it('gives the password as the answer to nothing else', async () => {
      const refused = async (...questions: Array<Array<{ prompt: string; echo: boolean }>>) => {
        const { server, message } = await attempt({ login: 'keyboard-interactive', questions }, 'pw');
        assert.match(message, /^SSH connection failed: The server refused the login\./);
        return server.answers;
      };
      assert.deepEqual(await refused([{ prompt: 'User: ', echo: true }]), [[]]);
      assert.deepEqual(await refused([hidden('Password: '), hidden('Code: ')]), [[]]);
      assert.deepEqual(await refused([hidden('Password: ')], [hidden('Code: ')]), [['pw'], []]);
    });
  });

  it('sends small packets at once', async () => {
    const immediate: Array<number | undefined> = [];
    const { setNoDelay } = net.Socket.prototype;
    net.Socket.prototype.setNoDelay = function (on) {
      if (on !== false) {
        immediate.push(this.remotePort);
      }
      return setNoDelay.call(this, on);
    };
    try {
      const tunnel = await openSshTunnel(ssh.options, 'db', 3306, 'pw', fakeTrust(true));
      await tunnel.dispose();
    } finally {
      net.Socket.prototype.setNoDelay = setNoDelay;
    }
    assert.ok(immediate.includes(ssh.options.port));
  });

  it('notices when the SSH session drops', async () => {
    const tunnel = await openSshTunnel(ssh.options, 'db', 3306, 'pw', fakeTrust(true));
    assert.equal(tunnel.isAlive(), true);
    ssh.connections.forEach((client) => client.end());
    await until(() => !tunnel.isAlive());
  });

  describe('through the client manager', () => {
    let connection: ConnectionMeta;
    let store: ConnectionStore;
    let manager: DbClientManager;
    const { listSchemas } = MySqlClient.prototype;

    beforeEach(() => {
      // The far end only echoes; this makes it pass for a server that answers.
      MySqlClient.prototype.listSchemas = async () => [];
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
      store = {
        getConnection: async () => connection,
        getMySqlPassword: async () => 'pw',
        getSshSecret: async () => 'ssh-pw',
      } as unknown as ConnectionStore;
      manager = new DbClientManager(store, fakeTrust(true, { trusted: [ssh.hostKey] }));
    });
    afterEach(async () => {
      MySqlClient.prototype.listSchemas = listSchemas;
      await manager.disposeAll();
    });

    it('opens one tunnel however many callers ask at once', async () => {
      const clients = await Promise.all([manager.getClient('t'), manager.getClient('t'), manager.getClient('t')]);
      assert.equal(new Set(clients).size, 1);
      assert.equal(ssh.connections.length, 1);
      assert.equal(manager.hasClient('t'), true);
    });

    it('tells who watches each time somebody gets the client, and not when it fails', async () => {
      const used: string[] = [];
      manager.onUse = ({ name }) => used.push(name);
      await Promise.all([manager.getClient('t'), manager.getClient('t')]);
      await manager.getClient('t');
      assert.deepEqual(used, ['Tunnelled', 'Tunnelled', 'Tunnelled']);

      connection = { ...connection, sshTunnel: { ...ssh.options, port: 1 } } as ConnectionMeta;
      await assert.rejects(manager.getClient('t'));
      assert.equal(used.length, 3);
    });

    it('reconnects after the tunnel dropped', async () => {
      const first = await manager.getClient('t');
      ssh.connections.forEach((client) => client.end());
      await until(() => !manager.hasClient('t'));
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

    it('leaves no SSH session behind when it cannot connect', async () => {
      connection = {
        ...connection,
        ssl: { enabled: true, rejectUnauthorized: true, caPath: '/nope/ca.pem' },
      } as ConnectionMeta;
      await assert.rejects(manager.getClient('t'), /ca\.pem/);
      await until(() => ssh.open.size === 0);
      assert.equal(ssh.connections.length, 1);
    });

    it('says why the SSH server did not reach the database', async () => {
      MySqlClient.prototype.listSchemas = listSchemas;
      const server = await startSshServer(0, 0, { refuse: true });
      connection = { ...connection, sshTunnel: server.options } as ConnectionMeta;
      const trusting = new DbClientManager(store, fakeTrust(true));
      await assert.rejects(trusting.getClient('t'), /The SSH server could not reach db:3306/);
      await server.close();
    });

    it('does not wait for a server that has not answered when it closes', async () => {
      let answer!: () => void;
      MySqlClient.prototype.listSchemas = () => new Promise((resolve) => (answer = () => resolve([])));
      const opening = manager.getClient('t');
      while (!answer) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(manager.hasClient('t'), false, 'nothing has answered yet');

      await manager.invalidate('t');
      answer();
      await assert.rejects(opening, /closed/);
      await until(() => ssh.open.size === 0);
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
