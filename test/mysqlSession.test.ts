import { strict as assert } from 'assert';
import * as net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as mysql from 'mysql2';
import { DatabaseClient, DatabaseSession } from '../src/db/client';
import { MySqlClient } from '../src/db/mysqlClient';
import { isWord, significantTokens } from '../src/sql/lexer';
import { importScript } from '../src/sql/scriptImport';
import { splitStatements } from '../src/sql/statements';
import { TestDatabase, mysqlTarget, runAlone, runScript, testDatabases } from './helpers/databases';

const engine = testDatabases.find(({ name }) => name === 'MySQL');

// What is particular to MySQL; everything both engines share is covered by
// databaseClient.test.ts.
(engine ? describe : describe.skip)('MySqlSession', function () {
  this.timeout(30_000);
  let database: TestDatabase;
  let client: DatabaseClient;
  let session: DatabaseSession;

  beforeEach(async () => {
    database = await engine!.create();
    client = await database.open();
    session = await client.openSession();
  });
  afterEach(() => database.cleanUp());

  const rowsOf = async (sql: string, from = session) => (await from.run(sql, { maxRows: 100 }))[0].rows;
  /** Waits until a query with `text` in it runs on the server, or no longer does. */
  const untilRunning = async (text: string, expected: boolean) => {
    for (let tries = 0; tries < 50; tries += 1) {
      const [{ rows }] = await runAlone(client, 'SELECT INFO FROM information_schema.processlist WHERE ID <> CONNECTION_ID()');
      if (rows.some(([sql]) => String(sql).includes(text)) === expected) {
        return;
      }
      await delay(50);
    }
    assert.fail(`${text} ${expected ? 'never ran' : 'is still running'}`);
  };

  it('leaves what the server says about the last statement alone', async () => {
    await session.run('SELECT 1 + "x"', { maxRows: 1 });
    assert.match(String((await rowsOf('SHOW WARNINGS'))[0]?.[2]), /Truncated incorrect DOUBLE value: 'x'/);

    await assert.rejects(session.run('SELECT * FROM nowhere', { maxRows: 1 }));
    assert.match(String((await rowsOf('SHOW ERRORS'))[0]?.[2]), /nowhere' doesn't exist/);

    await session.run('SELECT SQL_CALC_FOUND_ROWS * FROM (SELECT 1 UNION SELECT 2 UNION SELECT 3) n LIMIT 1', { maxRows: 5 });
    assert.deepEqual(await rowsOf('SELECT FOUND_ROWS()'), [[3]]);
  });

  it('says which columns hold numbers, also in a result without rows', async () => {
    const numbers = ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'BIGINT', 'FLOAT', 'DOUBLE', 'DECIMAL(10,2)'];
    const others = ['YEAR', 'BIT(4)', 'VARCHAR(10)', 'DATE', "ENUM('1')", 'BLOB', 'JSON'];
    const columns = [...numbers, ...others].map((type, index) => `c${index} ${type}`);
    await session.run(`CREATE TABLE t (${columns.join(', ')})`, { maxRows: 1 });
    const [{ numeric }] = await session.run("SELECT t.*, COUNT(*) OVER (), 1.5, '1' FROM t", { maxRows: 1 });
    assert.deepEqual(numeric, [...numbers.map(() => true), ...others.map(() => false), true, true, false]);
  });

  it('knows whether a transaction is open, whatever opened or ended it', async () => {
    const openAfter = async (sql: string) => {
      await session.run(sql, { maxRows: 1 }).catch(() => undefined);
      return session.transactionOpen;
    };
    await runScript(session, 'CREATE TABLE t (id INT PRIMARY KEY); INSERT INTO t VALUES (1), (2), (3)');
    assert.equal(await openAfter('SET autocommit = 0'), false);
    assert.equal(await openAfter('SELECT * FROM t'), true);
    assert.equal(await openAfter('SELECT * FROM nowhere'), true);
    assert.equal(await openAfter('INSERT INTO t VALUES (1)'), true);
    assert.equal(await openAfter('CREATE TABLE other (id INT)'), false);
  });

  it('lets a SELECT that writes finish, even past the row limit', async () => {
    await runScript(
      session,
      `CREATE TABLE log (n INT);
       CREATE FUNCTION noted(n INT) RETURNS INT DETERMINISTIC BEGIN INSERT INTO log VALUES (n); DO SLEEP(0.01); RETURN n; END;
       SET SESSION sql_mode = 'ANSI'`,
    );
    const numbers = Array.from({ length: 50 }, (_, n) => `SELECT ${n} AS n`).join(' UNION ALL ');
    // Large enough for the server to send the first rows before it has the last ones.
    for (const [name, rows] of [['noted', 50], ['"noted"', 100]] as const) {
      const slow = `SELECT ${name}(n), repeat('x', 100000) FROM (${numbers}) numbers`;
      const [result] = await session.run(slow, { maxRows: 1 });
      assert.equal(result.truncated, true);
      assert.deepEqual(await rowsOf('SELECT count(*) FROM log'), [[rows]]);
    }
  });

  it('does not hold on to the results it has handed out', async () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;
    const result = new WeakRef(await session.run('SELECT 1', { maxRows: 1 }));
    await session.run('SELECT 2', { maxRows: 1 });
    await delay(1);
    collectGarbage();
    assert.equal(result.deref(), undefined);
  });

  it('stops its query on the server when it is closed', async () => {
    const running = assert.rejects(session.run('SELECT SLEEP(25) AS left_behind', { maxRows: 1 }), /session was closed/);
    await untilRunning('left_behind', true);
    await session.dispose();
    await running;
    await untilRunning('left_behind', false);
  });

  it('can be closed while an edit waits for a lock', async () => {
    await runScript(session, 'CREATE TABLE t (id INT PRIMARY KEY, n INT); INSERT INTO t VALUES (1, 1)');
    const other = await client.openSession();
    await runScript(other, 'BEGIN; UPDATE t SET n = 2');
    const info = await client.getTableInfo(database.schema, 't', 'table');
    const update = { key: { kind: 'primary' as const, values: { id: 1 } }, changes: { n: 3 }, original: { n: 1 } };
    const saving = assert.rejects(session.applyUpdates(info, [update]), /session was closed/);
    await delay(200);
    await session.dispose();
    await saving;
  });

  it('notices a connection that died while nobody used it, unless a transaction is open', async () => {
    const url = new URL(process.env.OPENVSDB_TEST_MYSQL!);
    const target = mysqlTarget(url);
    let silent = false;
    const sockets: net.Socket[] = [];
    const proxy = net.createServer((near) => {
      const far = net.connect(target.port, target.host);
      sockets.push(near, far);
      near.on('data', (data) => silent || far.write(data)).on('error', () => undefined);
      far.on('data', (data) => silent || near.write(data)).on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as net.AddressInfo;
    const remote = new MySqlClient({ ...target, host: '127.0.0.1', port }, decodeURIComponent(url.password), false);
    const { now } = Date;
    try {
      const busy = await remote.openSession();
      const idle = await remote.openSession();
      await busy.run('BEGIN', { maxRows: 0 });
      Date.now = () => now() + 60_000;
      assert.deepEqual(await rowsOf('SELECT 1', idle), [[1]]);

      Date.now = () => now() + 120_000;
      silent = true;
      const started = performance.now();
      await assert.rejects(idle.run('SELECT 1', { maxRows: 1 }), /connection to the server was lost\. Nothing was run/);
      assert.ok(performance.now() - started < 5000);
      assert.equal(idle.isAlive(), false);

      const waiting = busy.run('SELECT 1', { maxRows: 1 }).then(
        () => 'answered',
        () => 'given up',
      );
      assert.equal(await Promise.race([waiting, delay(3300, 'still waiting')]), 'still waiting');
    } finally {
      Date.now = now;
      sockets.forEach((socket) => socket.destroy());
      await remote.dispose();
      proxy.close();
    }
  });

  describe('importing', () => {
    const load = (script: string) => importScript(session, splitStatements(script, 'mysql'));
    const TEXT = 'Привет, Škoda 日本😀';

    it('sends the text of the file as it is, whatever SET NAMES says', async () => {
      await runScript(session, 'CREATE TABLE t (v TEXT CHARACTER SET utf8mb4)');
      const outcome = await load(`/*!40101 SET NAMES binary */; INSERT INTO t VALUES ('${TEXT}');`);
      assert.equal(outcome.error, undefined);
      const [{ rows }] = await runAlone(client, 'SELECT HEX(v) FROM t');
      assert.deepEqual(rows, [[Buffer.from(TEXT).toString('hex').toUpperCase()]]);
    });

    it('says when a rollback could not undo everything', async () => {
      await runScript(session, 'CREATE TABLE safe (n INT); CREATE TABLE unsafe (n INT) ENGINE = MyISAM');
      const failing = 'INSERT INTO nowhere VALUES (1)';
      const partly = await load(`INSERT INTO safe VALUES (1); INSERT INTO unsafe VALUES (1); ${failing}`);
      assert.deepEqual([partly.rolledBack, partly.partlyKept], [true, true]);
      assert.deepEqual(await rowsOf('SELECT (SELECT count(*) FROM safe), (SELECT count(*) FROM unsafe)'), [[0, 1]]);

      const fully = await load(`INSERT INTO safe VALUES (1); ${failing}`);
      assert.deepEqual([fully.rolledBack, fully.partlyKept], [true, false]);
    });
  });

  describe('read-only, on a server with other rules for quotes', () => {
    /** As if `mode` were the server's own; that setting is not for tests to change. */
    const openIn = async (mode: string) => {
      const driver = require('mysql2') as { createConnection(options: mysql.ConnectionOptions): mysql.Connection };
      const { createConnection } = driver;
      driver.createConnection = (options) => {
        const connection = createConnection(options);
        connection.query('SET SESSION sql_mode = ?', [mode]);
        return connection;
      };
      try {
        return await client.openSession({ readOnly: true });
      } finally {
        driver.createConnection = createConnection;
      }
    };

    it('means the same by a query as any other session', async () => {
      await runScript(session, "CREATE TABLE a (id INT PRIMARY KEY, name VARCHAR(20)); INSERT INTO a VALUES (1, 'Ada')");
      const ansi = await openIn('ANSI');
      assert.deepEqual(await rowsOf('SELECT "name", \'it\\\'s\' FROM "a"', ansi), [['Ada', "it's"]]);
      await assert.rejects(rowsOf('DELETE FROM "a"', ansi), /READ ONLY/);
      const literal = await openIn('NO_BACKSLASH_ESCAPES');
      assert.deepEqual(await rowsOf("SELECT 'C:\\new', \"x\"", literal), [['C:\\new', 'x']]);
    });

    it('refuses what the check would read as something else', async () => {
      const hidden = {
        ANSI_QUOTES: ['SELECT 1 AS "\\", 2 INTO @pwned -- "', 'SELECT 1 AS "\\" INTO OUTFILE \'/tmp/x\' -- "'],
        NO_BACKSLASH_ESCAPES: ["SELECT '\\' INTO OUTFILE '/tmp/x' -- '", 'SELECT "\\" INTO OUTFILE \'/tmp/x\' -- "'],
      };
      for (const [mode, statements] of Object.entries(hidden)) {
        const odd = await openIn(mode);
        for (const sql of statements) {
          await assert.rejects(rowsOf(sql, odd), /a backslash does not escape the quote/, sql);
          await assert.rejects(odd.stream(sql)[Symbol.asyncIterator]().next(), /a backslash does not escape/, sql);
        }
      }
    });

    it('is not fooled by any mix of quotes, backslashes and comments', async () => {
      let seed = 7;
      const pick = (parts: string[]) => {
        seed = (seed * 48271) % 2147483647;
        return parts[seed % parts.length];
      };
      const text = () => {
        const quote = pick(["'", '"']);
        const inside = ['\\', '\\', 'a', 'a', '', quote, `\\${quote}`, `${quote}${quote}`, `'"`];
        return pick(['', '1 AS ']) + quote + pick(inside) + pick(inside) + pick(inside) + quote;
      };
      const noise = () => pick(['', '', '', '', "'a'", '/*"*/', "-- '\n", '#"\n', '\\', '"', "'"]);
      for (const mode of ['', 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES', 'ANSI,NO_BACKSLASH_ESCAPES']) {
        const odd = await openIn(mode);
        let ran = 0;
        for (let count = 0; count < 1000; count += 1) {
          const sql = `SELECT ${pick([`${text()}, `, '', ''])}${text()} ${noise()} INTO @ran ${pick(['-- ', '#', '/*', ''])}${noise()}${noise()}`;
          await odd.run(sql, { maxRows: 1 }).catch(() => undefined);
          if ((await rowsOf('SELECT @ran IS NOT NULL', odd))[0][0]) {
            ran += 1;
            assert.ok(significantTokens(sql, 'mysql').some((token) => isWord(token, 'INTO')), `${mode}: ${sql}`);
            await odd.run('SET @ran = NULL', { maxRows: 0 });
          }
        }
        assert.ok(ran > 50, `only ${ran} statements were valid`);
      }
    });
  });
});
