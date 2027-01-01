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
        'H="NULL"',
        'I=(empty)',
        'J=empty',
        'K="${F}-${A}"',
      ]),
    );
    assert.equal(values.DB_HOST, undefined);
    assert.equal(values.A, 'plain');
    assert.equal(values.B, 'with # hash and "quotes"');
    assert.equal(values.C, '${A} $literal');
    assert.equal(values.D, 'plain-with # hash and "quotes"');
    // As in Laravel: outside quotes, a # starts a comment anywhere.
    assert.equal(values.E, 'pass');
    assert.equal(values.F, undefined);
    assert.equal(values.G, '');
    assert.equal(values.H, undefined);
    assert.equal(values.I, '');
    assert.equal(values.J, '');
    assert.equal(values.K, 'null-plain');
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

  it('takes the brackets off an IPv6 address', () => {
    const connection = connectionFromEnv(env([...MYSQL, 'DB_URL=mysql://a:b@[::1]:3307/x']), PROJECT);
    assert.equal(connection?.input.type === 'mysql' && connection.input.host, '::1');
  });

  it('uses DATABASE_URL only when it is about a database we open', () => {
    const database = (url: string) => {
      const input = connectionFromEnv(env([...MYSQL, `DATABASE_URL=${url}`]), PROJECT)?.input;
      return input?.type === 'mysql' ? input.database : undefined;
    };
    assert.equal(database('mysql://a:b@h/older'), 'older');
    assert.equal(database('postgresql://a:b@h/other'), 'shop');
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

  describe('with a Docker Compose file', () => {
    const address = (host: string, compose: string, extra: string[] = []) => {
      const input = connectionFromEnv(env([...MYSQL, `DB_HOST=${host}`, ...extra]), PROJECT, compose)?.input;
      return input?.type === 'mysql' ? `${input.host}:${input.port}` : undefined;
    };

    it('finds the service itself, not another mention of its name', () => {
      const compose = env([
        'volumes:',
        '  mysql:',
        '    driver: local',
        'services:',
        '  app:',
        '    depends_on:',
        '      mysql:',
        '        condition: service_healthy',
        '    ports:',
        '      - "8080:80"',
        '  mysql:',
        '    ports:',
        '      - "3312:3306"',
      ]);
      assert.equal(address('mysql', compose), '127.0.0.1:3312');
    });

    it('reads every form of port list', () => {
      const service = (ports: string[]) => env(['services:', '  mysql:', '    image: mysql', ...ports]);
      const long = ['    ports:', '      - target: 33060', '        published: 33060', '      - target: 3306', '        published: "3310"'];
      assert.equal(address('mysql', service(long)), '127.0.0.1:3310');
      assert.equal(address('mysql', service(['    ports: ["33060:33060", "3313:3306"]'])), '127.0.0.1:3313');
      assert.equal(address('mysql', service(['    ports:', '    - 3314:3306', '    restart: always'])), '127.0.0.1:3314');
    });

    it('knows a service by its container name and its aliases', () => {
      const service = (lines: string[]) =>
        env(['services:', '  app:', '    container_name: shop-app', '  mysql:', ...lines, '    ports:', '      - "3315:3306"']);
      assert.equal(address('shop-db', service(['    container_name: "shop-db"'])), '127.0.0.1:3315');
      const aliases = ['    networks:', '      default:', '        aliases:', '          - database', "          - 'shop-db'"];
      assert.equal(address('database', service(aliases)), '127.0.0.1:3315');
      assert.equal(address('shop-db', service(aliases)), '127.0.0.1:3315');
      assert.equal(address('db', service(['    networks: { default: {} }', '    aliases: [database, db]'])), '127.0.0.1:3315');
      assert.equal(address('shop', service(aliases)), 'shop:3306');
      assert.equal(address('shop-app', service(aliases)), undefined, 'that one publishes no port');
    });

    it('leaves a host alone that is no service', () => {
      const compose = 'services:\n  redis:\n    ports:\n      - "6379:6379"\n';
      assert.equal(address('dbserver', compose), 'dbserver:3306');
      assert.equal(address('db.example.com', compose, ['FORWARD_DB_PORT=3307']), 'db.example.com:3306');
      assert.equal(address('127.0.0.1', compose, ['FORWARD_DB_PORT=3307']), '127.0.0.1:3306');
    });

    it('takes the port of Sail for a service from another file', () => {
      assert.equal(address('mysql', 'include:\n  - db.yaml\n', ['FORWARD_DB_PORT=3307']), '127.0.0.1:3307');
    });

    it('suggests nothing for a service that cannot be reached from here', () => {
      const compose = 'services:\n  mysql:\n    image: mysql\n  other:\n    ports:\n      - "3306:3306"\n';
      assert.equal(address('mysql', compose), undefined);
      assert.equal(address('mysql', compose, ['FORWARD_DB_PORT=33061']), '127.0.0.1:33061');
    });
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
