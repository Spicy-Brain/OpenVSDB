import { strict as assert } from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseClient } from '../src/db/client';
import { SqliteClient } from '../src/db/sqliteClient';
import { createSqliteDatabase, runScript } from './helpers/databases';

// What is particular to SQLite; everything both engines share is covered by
// databaseClient.test.ts.
describe('SqliteClient', function () {
  this.timeout(10_000);

  let database: Awaited<ReturnType<typeof createSqliteDatabase>>;
  let client: DatabaseClient;

  const setUp = async (script: string) => {
    const session = await client.openSession();
    await runScript(session, script);
    await session.dispose();
  };
  const rowsOf = async (table: string) =>
    (await client.queryTableRows({ schema: 'main', table, page: 0, pageSize: 50 }, 'table')).rows;

  beforeEach(async () => {
    database = await createSqliteDatabase();
    client = await database.open();
  });

  afterEach(() => database.cleanUp());

  it('rejects a missing database file instead of creating one', async () => {
    const filePath = path.join(path.dirname(database.filePath), 'missing.sqlite');
    await assert.rejects(SqliteClient.create({ id: 'x', name: 'x', type: 'sqlite', filePath }, false), /not found/);
    assert.equal(fs.existsSync(filePath), false);
  });

  it('rejects a file that is not a database', async () => {
    fs.writeFileSync(database.filePath, 'This is a text file, not a database. '.repeat(50));
    await assert.rejects(async () => {
      const other = await database.open();
      await other.listObjects('main');
    }, /not a database/);
  });

  it('shows the indexes and triggers of a table in its DDL', async () => {
    await setUp(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
      CREATE INDEX notes_body ON notes (body);
      CREATE TRIGGER notes_added AFTER INSERT ON notes BEGIN UPDATE notes SET body = body; END;
    `);
    const ddl = await client.getDdl('main', 'notes', 'table');
    assert.match(ddl, /CREATE TABLE notes/);
    assert.match(ddl, /CREATE INDEX notes_body/);
    assert.match(ddl, /CREATE TRIGGER notes_added/);
  });

  it('makes rows with a NULL in their primary key read-only', async () => {
    await setUp(`
      CREATE TABLE legacy (code TEXT PRIMARY KEY, label TEXT);
      INSERT INTO legacy VALUES ('a', 'one'), (NULL, 'two'), (NULL, 'three');
    `);
    const rows = await rowsOf('legacy');
    assert.deepEqual(
      rows.map(({ key, values }) => [values.label, key !== null]).sort(),
      [['one', true], ['three', false], ['two', false]],
    );
  });

  it('addresses rows by rowid even when a column is called rowid', async () => {
    await setUp(`
      CREATE TABLE odd (rowid TEXT, label TEXT);
      INSERT INTO odd VALUES ('same', 'first'), ('same', 'second');
    `);
    const second = (await rowsOf('odd')).find(({ values }) => values.label === 'second');
    assert.ok(second?.key);
    await client.updateRows({
      schema: 'main',
      table: 'odd',
      updates: [{ key: second.key, changes: { label: 'changed' }, original: { label: 'second' } }],
    });
    assert.deepEqual((await rowsOf('odd')).map(({ values }) => values.label), ['first', 'changed']);
  });

  it('reads a WAL database on a read-only connection', async () => {
    await setUp('PRAGMA journal_mode = WAL; CREATE TABLE t (a); INSERT INTO t VALUES (1)');
    const reader = await database.open({ readOnly: true });
    const { rows } = await reader.queryTableRows({ schema: 'main', table: 't', page: 0, pageSize: 10 }, 'table');
    assert.equal(rows.length, 1);
  });

  it('does not hold up the extension host while a query runs', async () => {
    const session = await client.openSession();
    const slow = session.run(
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 50000000) SELECT sum(i) FROM n',
      { maxRows: 1 },
    );
    const cancelled = assert.rejects(slow, /cancelled/i);

    let longestGap = 0;
    let last = performance.now();
    for (let tick = 0; tick < 20; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      longestGap = Math.max(longestGap, performance.now() - last);
      last = performance.now();
    }
    // Anything else on the same connection stays usable as well.
    assert.deepEqual(await client.listObjects('main'), []);
    await session.cancel();
    await cancelled;
    assert.ok(longestGap < 200, `the event loop stood still for ${Math.round(longestGap)} ms`);
  });
});
