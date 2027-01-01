import { strict as assert } from 'assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseClient, DatabaseSession } from '../src/db/client';
import { SqliteProcess } from '../src/db/sqliteProcess';
import { createSqliteDatabase, runScript } from './helpers/databases';

const ENDLESS = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n';

// What is particular to SQLite; everything both engines share is covered by
// databaseClient.test.ts.
describe('SqliteSession', function () {
  this.timeout(20000);
  let database: Awaited<ReturnType<typeof createSqliteDatabase>>;
  let client: DatabaseClient;
  let session: DatabaseSession;

  beforeEach(async () => {
    database = await createSqliteDatabase();
    client = await database.open();
    session = await client.openSession();
    await runScript(session, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v)');
  });
  afterEach(() => database.cleanUp());

  const valueOf = async (sql: string) => (await session.run(sql, { maxRows: 1 }))[0].rows[0][0];

  it('refuses a second statement instead of dropping it', async () => {
    for (const sql of [
      'SELECT 1; SELECT 2',
      'INSERT INTO t VALUES (1, 1); INSERT INTO t VALUES (2, 2)',
      'INSERT INTO t VALUES (1, 1) /* one */; -- two\n;;DROP TABLE t',
    ]) {
      await assert.rejects(session.run(sql, { maxRows: 1 }), /Only one statement can run at a time.*Nothing was run/s);
    }
    assert.equal(await valueOf('SELECT count(*) FROM t'), 0);
    assert.equal(await valueOf('SELECT 5; -- done\n ;; /* really */'), 5);
    assert.equal(await valueOf("SELECT '; SELECT 2'"), '; SELECT 2');
  });

  it('counts the rows a statement changed, and none for others', async () => {
    const changed = async (sql: string) => (await session.run(sql, { maxRows: 1 }))[0].affectedRows;
    assert.equal(await changed('INSERT INTO t VALUES (1, 1), (2, 2)'), 2);
    assert.equal(await changed('CREATE TABLE other (id INT)'), 0);
    assert.equal(await changed('WITH n AS (SELECT 3) INSERT INTO t (id) SELECT * FROM n'), 1);
    assert.equal(await changed('PRAGMA foreign_keys = ON'), 0);
  });

  it('reads text in double quotes the way SQLite does by default', async () => {
    await runScript(session, 'CREATE TABLE orders (status TEXT CHECK (status IN ("new", "paid")))');
    await runScript(session, "INSERT INTO orders VALUES ('new')");
    assert.equal(await valueOf('SELECT count(*) FROM orders WHERE status = "new"'), 1);
  });

  it('lets only a script file recreate virtual tables the way sqlite3 does', async () => {
    const statements = [
      'PRAGMA writable_schema = ON',
      `INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql)
       VALUES ('table', 'pages', 'pages', 0, 'CREATE VIRTUAL TABLE pages USING fts5(body)')`,
    ];
    for (const sql of statements) {
      await session.run(sql, { maxRows: 0, scriptFile: true });
    }
    assert.equal(await valueOf("SELECT count(*) FROM sqlite_schema WHERE name = 'pages'"), 1);
  });

  it('gives up its lock and its files when it is closed', async () => {
    await runScript(session, 'PRAGMA journal_mode = WAL; INSERT INTO t VALUES (1, 1)');
    assert.equal(fs.existsSync(`${database.filePath}-wal`), true);
    await client.dispose();
    assert.equal(fs.existsSync(`${database.filePath}-wal`), false);
  });

  it('ends once another file has taken the place of its own, but not in a transaction', async () => {
    const swap = () => {
      fs.copyFileSync(database.filePath, `${database.filePath}.new`);
      fs.renameSync(`${database.filePath}.new`, database.filePath);
    };
    await session.run('BEGIN', { maxRows: 0 });
    swap();
    assert.equal(session.isAlive(), true);
    await session.run('ROLLBACK', { maxRows: 0 });
    assert.equal(session.isAlive(), false);
    await assert.rejects(session.run('SELECT 1', { maxRows: 1 }), /replaced or removed/);
  });
});

describe('SqliteProcess', function () {
  this.timeout(20000);
  let database: Awaited<ReturnType<typeof createSqliteDatabase>>;

  beforeEach(async () => {
    database = await createSqliteDatabase();
  });
  afterEach(() => database.cleanUp());

  it('hands over large rows in small portions', async () => {
    const host = await SqliteProcess.open(database.filePath, true);
    await host.call({ op: 'openCursor', sql: 'SELECT zeroblob(700000) FROM (VALUES (1), (2), (3), (4), (5))' });
    const portions: number[] = [];
    for (let more = true; more; ) {
      const batch = await host.call({ op: 'fetch', count: 500 });
      portions.push(batch.rows.length);
      more = batch.more;
    }
    assert.deepEqual(portions, [2, 2, 1]);
    await host.close(new Error('done'));
  });

  it('never binds an integer as a rounded number', async () => {
    const host = await SqliteProcess.open(database.filePath, false);
    await host.rows('CREATE TABLE t (i INTEGER, v)');
    await host.rows('INSERT INTO t VALUES (?, ?)', ['1152921504606847000', 5]);
    await host.rows('INSERT INTO t VALUES (?, ?)', [-9007199254740993n, 1e300]);
    assert.deepEqual(await host.rows('SELECT i, typeof(i), typeof(v) FROM t'), [
      [1152921504606847000n, 'integer', 'integer'],
      [-9007199254740993n, 'integer', 'real'],
    ]);
    await host.close(new Error('done'));
  });

  it('does not outlive the process that started it, even in the middle of a query', async () => {
    const parent = spawn(
      process.execPath,
      [
        '--require',
        require.resolve('tsx/cjs'),
        '--eval',
        `require(${JSON.stringify(require.resolve('../src/db/sqliteProcess'))}).SqliteProcess
          .open(${JSON.stringify(database.filePath)}, false)
          .then((host) => {
            host.call({ op: 'run', sql: ${JSON.stringify(ENDLESS)} });
            setTimeout(() => console.log(host.child.pid), 200);
          })`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const pid = Number(await new Promise((resolve) => parent.stdout.once('data', resolve)));
    const runs = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    assert.equal(runs(), true);
    parent.kill('SIGKILL');
    for (let waited = 0; waited < 50 && runs(); waited += 1) {
      await delay(100);
    }
    assert.equal(runs(), false);
  });
});
