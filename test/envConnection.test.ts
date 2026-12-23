import { strict as assert } from 'assert';
import { connectionFromEnv, isSameDatabase, parseEnv, publishedPort } from '../src/laravel/envConnection';
import { ConnectionMeta } from '../src/types';

const PROJECT = '/work/bookshop';
const env = (lines: string[]) => lines.join('\n');
const MYSQL = [
  'APP_NAME=Bookshop',
  'APP_ENV=local',
  'DB_CONNECTION=mysql',
  'DB_HOST=127.0.0.1',
  'DB_PORT=3306',
  'DB_DATABASE=shop',
  'DB_USERNAME=root',
  'DB_PASSWORD=',
];

describe('parseEnv', () => {
  it('reads quotes, comments, and references', () => {
    const values = parseEnv(
      env([
        '# DB_HOST=commented',
        'export A=plain # a comment',
        'B="with # hash and \\"quotes\\""',
        "C='${A} $literal'",
        'D="${A}-${B}"',
        'E=pass#word',
        'F=null',
        'G=',
      ]),
    );
    assert.equal(values.DB_HOST, undefined);
    assert.equal(values.A, 'plain');
    assert.equal(values.B, 'with # hash and "quotes"');
    assert.equal(values.C, '${A} $literal');
    assert.equal(values.D, 'plain-with # hash and "quotes"');
    assert.equal(values.E, 'pass#word');
    assert.equal(values.F, undefined);
    assert.equal(values.G, '');
  });
});

describe('connectionFromEnv', () => {
  it('reads a local MySQL project', () => {
    assert.deepEqual(connectionFromEnv(env(MYSQL), PROJECT), {
      input: {
        type: 'mysql',
        name: 'Bookshop',
        environment: 'local',
        host: '127.0.0.1',
        port: 3306,
        user: 'root',
        password: undefined,
        database: 'shop',
      },
      note: undefined,
    });
  });

  it('names a project that kept the default name after its folder', () => {
    const connection = connectionFromEnv(env([...MYSQL, 'APP_NAME=Laravel', 'APP_ENV=production']), PROJECT);
    assert.equal(connection?.input.name, 'bookshop');
    assert.equal(connection?.input.environment, 'prod');
  });

  it('prefers DB_URL', () => {
    const connection = connectionFromEnv(
      env([...MYSQL, 'DB_URL="mysql://ada:p%40ss@db.example.com:3307/live"']),
      PROJECT,
    );
    assert.deepEqual(connection?.input, {
      type: 'mysql',
      name: 'Bookshop',
      environment: 'local',
      host: 'db.example.com',
      port: 3307,
      user: 'ada',
      password: 'p@ss',
      database: 'live',
    });
  });

  it('finds SQLite files relative to the project', () => {
    const file = (lines: string[]) => {
      const input = connectionFromEnv(env(lines), PROJECT)?.input;
      return input?.type === 'sqlite' ? input.filePath : undefined;
    };
    assert.equal(file(['DB_CONNECTION=sqlite']), '/work/bookshop/database/database.sqlite');
    assert.equal(file(['DB_CONNECTION=sqlite', 'DB_DATABASE=/data/x.sqlite']), '/data/x.sqlite');
    assert.equal(file(['DB_CONNECTION=sqlite', 'DB_DATABASE=:memory:']), undefined);
  });

  it('ignores databases OpenVSDB cannot open', () => {
    assert.equal(connectionFromEnv('DB_CONNECTION=pgsql\nDB_DATABASE=x\nDB_USERNAME=y', PROJECT), undefined);
    assert.equal(connectionFromEnv('APP_NAME=x', PROJECT), undefined);
  });

  it('translates a Docker service name to the port on this machine', () => {
    const sail = [...MYSQL, 'DB_HOST=mysql'];
    const compose = env([
      'services:',
      '    laravel.test:',
      '        ports:',
      "            - '${APP_PORT:-80}:80'",
      '    mysql:',
      "        image: 'mysql/mysql-server:8.0'",
      '        ports:',
      "            - '${FORWARD_DB_PORT:-3306}:3306'",
      '    redis:',
      '        ports:',
      "            - '6379:6379'",
    ]);
    const address = (lines: string[], text?: string) => {
      const connection = connectionFromEnv(env(lines), PROJECT, text);
      return connection?.input.type === 'mysql' && [connection.input.host, connection.input.port, connection.note];
    };
    assert.deepEqual(address(sail, compose), [
      '127.0.0.1',
      3306,
      'mysql:3306 in Docker is 127.0.0.1:3306 from here',
    ]);
    assert.deepEqual(address([...sail, 'FORWARD_DB_PORT=33061'], compose)?.[1 as never], 33061);
    assert.deepEqual(address([...sail, 'FORWARD_DB_PORT=33062'])?.[1 as never], 33062);
    // Without any sign of Docker, a bare name is just a host on the network.
    assert.deepEqual(address(sail), ['mysql', 3306, undefined]);
  });

  it('reads literal and address-bound compose ports', () => {
    const compose = 'services:\n  db:\n    ports:\n      - "127.0.0.1:3310:3306" # local only\n  web:\n    ports: []\n';
    assert.equal(publishedPort(compose, 'db', 3306, {}), 3310);
    assert.equal(publishedPort(compose, 'web', 3306, {}), undefined);
    assert.equal(publishedPort(compose, 'nope', 3306, {}), undefined);
  });
});

describe('isSameDatabase', () => {
  it('recognises an existing connection, however it spells localhost', () => {
    const input = connectionFromEnv(env(MYSQL), PROJECT)!.input;
    const existing: ConnectionMeta = {
      id: '1', name: 'Mine', type: 'mysql', host: 'localhost', port: 3306, user: 'other', database: 'shop',
    };
    assert.equal(isSameDatabase(input, existing), true);
    assert.equal(isSameDatabase(input, { ...existing, database: 'other' }), false);
    assert.equal(
      isSameDatabase(input, {
        ...existing,
        sshTunnel: { enabled: true, host: 'bastion', port: 22, user: 'x', authMethod: 'agent' },
      }),
      false,
    );
  });
});
