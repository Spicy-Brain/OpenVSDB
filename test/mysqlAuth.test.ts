import { strict as assert } from 'assert';
import * as net from 'node:net';
import * as mysql from 'mysql2/promise';
import { buildMySqlConnectionOptions } from '../src/db/mysqlOptions';
import { testConnection } from '../src/db/testConnection';
import { fakeTrust } from './helpers/sshServer';

/** A server that asks for the password in the clear and records what it gets. */
async function startGreedyServer(): Promise<{ port: number; received: string[]; close(): void }> {
  const packet = (sequence: number, body: Buffer) => {
    const header = Buffer.alloc(4);
    header.writeUIntLE(body.length, 0, 3);
    header[3] = sequence;
    return Buffer.concat([header, body]);
  };
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.write(
      packet(
        0,
        Buffer.concat([
          Buffer.from([10]),
          Buffer.from('8.0.0\0'),
          Buffer.from([1, 0, 0, 0]),
          Buffer.from('abcdefgh\0'),
          Buffer.from([0x01, 0xa2, 33, 2, 0, 0x0f, 0x00, 21]),
          Buffer.alloc(10),
          Buffer.from('ijklmnopqrst\0mysql_native_password\0'),
        ]),
      ),
    );
    let step = 0;
    socket.on('data', (data) => {
      step += 1;
      if (step === 1) {
        socket.write(packet(2, Buffer.from('\xfemysql_clear_password\0\0', 'latin1')));
      } else {
        received.push(data.subarray(4).toString());
        socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as net.AddressInfo).port, received, close: () => server.close() };
}

const noSecrets = { getMySqlPassword: async () => undefined, getSshSecret: async () => undefined };

describe('cleartext MySQL passwords', () => {
  for (const allowed of [false, true]) {
    it(`${allowed ? 'are sent when the user opted in' : 'are refused by default'}`, async () => {
      const server = await startGreedyServer();
      const result = await testConnection(
        {
          type: 'mysql',
          name: 'x',
          host: '127.0.0.1',
          port: server.port,
          user: 'root',
          password: 'S3cret',
          database: 'app',
          allowClearTextAuth: allowed,
        },
        fakeTrust(false),
        noSecrets,
      );
      server.close();
      assert.equal(result.ok, false);
      assert.equal(server.received.some((data) => data.includes('S3cret')), allowed);
    });
  }
});

describe('MySQL 8 logins without TLS', () => {
  const allowed = (host: string, options = {}) =>
    buildMySqlConnectionOptions({ host, port: 3306, user: 'u', database: 'd', ...options }, 'p').allowPublicKeyRetrieval;

  it('fetch the server key only where nobody can be in between', () => {
    for (const host of ['127.0.0.1', '127.0.1.1', 'localhost', '::1']) {
      assert.equal(allowed(host), true, host);
    }
    for (const host of ['db.example.com', '10.0.0.5', 'localhost.example.com', '127.0.0.1.example.com']) {
      assert.equal(allowed(host), false, host);
    }
    assert.equal(allowed('db.example.com', { allowClearTextAuth: true }), true);
  });

  it('work for a user the server has not seen before', async function () {
    const url = process.env.OPENVSDB_TEST_MYSQL;
    if (!url) {
      this.skip();
    }
    const admin = await mysql.createConnection({ uri: url, allowPublicKeyRetrieval: true });
    const { hostname, port } = new URL(url);
    const user = `fresh_${process.pid}`;
    try {
      await admin.query(`CREATE USER ${user} IDENTIFIED BY 'S3cret'`);
      const attempt = (password: string) =>
        testConnection(
          { type: 'mysql', name: 'x', host: hostname, port: Number(port), user, password, database: 'information_schema' },
          fakeTrust(false),
          noSecrets,
        );
      assert.match((await attempt('wrong')).message, /denied/);
      assert.deepEqual((await attempt('S3cret')).ok, true);
    } finally {
      await admin.query(`DROP USER IF EXISTS ${user}`);
      await admin.end();
    }
  });
});

describe('MySQL over TLS', () => {
  const options = (ssl: object, target = {}) =>
    buildMySqlConnectionOptions(
      {
        host: 'db.example.com',
        port: 3306,
        user: 'u',
        database: 'd',
        ssl: { enabled: true, rejectUnauthorized: true, ...ssl },
        ...target,
      },
      'p',
    );
  const verifies = (ssl: object) => (options(ssl).ssl as mysql.SslOptions).verifyIdentity;

  it('checks that the certificate belongs to the server', () => {
    assert.equal(verifies({}), true);
    assert.equal(verifies({ verifyServerName: false }), false);
    assert.equal(verifies({ rejectUnauthorized: false }), false);
  });

  it('looks for the name of the real server, or the one given', () => {
    assert.equal(options({}).host, 'db.example.com');
    assert.equal(options({}).stream, undefined);
    const tunnelled = options({}, { host: '127.0.0.1', port: 5000, tunnelledHost: 'db.example.com' });
    assert.equal(tunnelled.host, 'db.example.com');
    assert.equal(typeof tunnelled.stream, 'function');
    assert.equal(options({ serverName: 'cert.example.com' }).host, 'cert.example.com');
    // Without TLS there is no certificate, and no detour.
    assert.equal(options({ enabled: false, serverName: 'cert.example.com' }).host, 'db.example.com');
  });
});
