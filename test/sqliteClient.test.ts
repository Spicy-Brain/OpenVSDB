import { strict as assert } from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseInputToScalar } from '../media/valueParsing';
import { DatabaseClient, RowConflictError } from '../src/db/client';
import { SqliteClient } from '../src/db/sqliteClient';
import { RowData, Scalar } from '../src/types';
import { createSqliteDatabase, runAlone, setUp as prepare } from './helpers/databases';

/** Resolves once somebody reads from the database, which nobody can write to then. */
async function locked(filePath: string): Promise<void> {
  const db = new DatabaseSync(filePath);
  try {
    for (;;) {
      db.exec('BEGIN EXCLUSIVE; ROLLBACK');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } catch (error) {
    assert.match(String(error), /locked/);
  } finally {
    db.close();
  }
}

// What is particular to SQLite; everything both engines share is covered by
// databaseClient.test.ts.
describe('SqliteClient', function () {
  this.timeout(10_000);

  let database: Awaited<ReturnType<typeof createSqliteDatabase>>;
  let client: DatabaseClient;

  const setUp = (script: string) => prepare(client, script);
  const rowsOf = async (table: string) =>
    (await client.queryTableRows({ schema: 'main', table, page: 0, pageSize: 50 }, 'table')).rows;
  const valuesOf = async (sql: string) => (await runAlone(client, sql))[0].rows;
  const edit = (table: string, row: RowData, changes: Record<string, Scalar>) =>
    client.updateRows({
      schema: 'main',
      table,
      updates: [{ key: row.key!, changes, original: row.values, binary: row.binary, shown: row }],
    });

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

  it('ends a DDL that closes with a comment outside that comment', async () => {
    await setUp('CREATE TABLE notes (id INTEGER PRIMARY KEY -- the id\n) -- the end');
    await setUp('CREATE INDEX notes_id ON notes (id) -- quick');
    const ddl = await client.getDdl('main', 'notes', 'table');
    await setUp(`DROP TABLE notes; ${ddl}`);
    assert.equal((await client.getTableInfo('main', 'notes', 'table')).columns.length, 1);
    assert.deepEqual(await valuesOf("SELECT name FROM sqlite_schema WHERE type = 'index'"), [['notes_id']]);
  });

  it('opens tables whose names hold line breaks and quotes', async () => {
    const name = `odd\r\n"it's"`;
    await setUp(`CREATE TABLE "${name.replace(/"/g, '""')}" (id INTEGER PRIMARY KEY, body TEXT)`);
    assert.deepEqual((await client.getTableInfo('main', name, 'table')).columns.map((column) => column.name), ['id', 'body']);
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

  it('refuses to change a row whose rowid belongs to another one by now', async () => {
    await setUp("CREATE TABLE log (msg TEXT, state TEXT); INSERT INTO log (msg) VALUES ('one'), ('two'), ('three')");
    const [, , three] = await rowsOf('log');
    await setUp("DELETE FROM log WHERE msg = 'three'; INSERT INTO log (msg) VALUES ('important')");
    await assert.rejects(edit('log', three, { state: 'done' }), RowConflictError);
    const remove = (rows: RowData[]) =>
      client.deleteRows({ schema: 'main', table: 'log', keys: rows.map((row) => row.key!), shown: rows });
    await assert.rejects(remove([three]), /changed since you loaded it: "msg" is now important/);

    const [, two, important] = await rowsOf('log');
    await setUp("DELETE FROM log WHERE msg = 'one'; VACUUM");
    await assert.rejects(remove([two]), RowConflictError);
    assert.deepEqual(await valuesOf('SELECT msg, state FROM log'), [['two', null], ['important', null]]);

    await remove((await rowsOf('log')).filter((row) => row.values.msg === important.values.msg));
    assert.deepEqual(await valuesOf('SELECT msg FROM log'), [['two']]);
  });

  it('addresses rows by rowid whatever values they hold', async () => {
    await setUp("CREATE TABLE odd (a, b REAL, c BLOB, note TEXT); INSERT INTO odd VALUES (9007199254740993, 9e999, X'00FF', 'x')");
    const [row] = await rowsOf('odd');
    // What crossing to a webview and back does to it.
    await edit('odd', JSON.parse(JSON.stringify(row)) as RowData, { note: 'y' });
    await edit('odd', (await rowsOf('odd'))[0], { b: '-Infinity' });
    assert.deepEqual(await valuesOf('SELECT typeof(a), b, hex(c), note FROM odd'), [['integer', -Infinity, '00FF', 'y']]);
  });

  it('edits FLOAT values with all their digits', async () => {
    await setUp('CREATE TABLE places (id INTEGER PRIMARY KEY, lat FLOAT); INSERT INTO places VALUES (1, 51.50735123)');
    const [row] = await rowsOf('places');
    assert.equal(row.values.lat, 51.50735123);
    await setUp('UPDATE places SET lat = 51.507351231');
    await assert.rejects(edit('places', row, { lat: 1 }), RowConflictError);
    await edit('places', (await rowsOf('places'))[0], { lat: 48.856613456 });
    assert.deepEqual(await valuesOf('SELECT lat FROM places'), [[48.856613456]]);
  });

  it('keeps numbers as numbers in columns without a type', async () => {
    await setUp(`
      CREATE TABLE loose (id INTEGER PRIMARY KEY, n, b BLOB);
      INSERT INTO loose VALUES (1, 5, 5), (2, '5', '5'), (3, 2.5, NULL), (4, 'five', NULL);
    `);
    const info = await client.getTableInfo('main', 'loose', 'table');
    const found = async (operator: 'eq' | 'gt', text: string) =>
      (
        await client.queryTableRows(
          {
            schema: 'main',
            table: 'loose',
            page: 0,
            pageSize: 50,
            filters: [
              { column: 'n', operator, value: parseInputToScalar(text, info.columns[1]) },
              { column: 'id', operator: 'lt', value: 4 },
            ],
          },
          'table',
        )
      ).rows.map((row) => row.values.id);
    assert.deepEqual(await found('eq', '5'), [1, 2]);
    assert.deepEqual((await found('gt', '2.0')).slice(0, 1), [1]);
    assert.ok((await found('gt', '2.0')).includes(3));

    const typed = (text: string, index: number, row: RowData) =>
      parseInputToScalar(text, info.columns[index], row.values[info.columns[index].name]);
    const [number, text] = await rowsOf('loose');
    await edit('loose', number, { n: typed('6', 1, number), b: typed('9007199254740993', 2, number) });
    await edit('loose', text, { n: typed('6', 1, text) });
    assert.deepEqual(
      await valuesOf('SELECT typeof(n), n, typeof(b), CAST(b AS TEXT) FROM loose WHERE id < 3'),
      [['integer', 6, 'integer', '9007199254740993'], ['text', '6', 'text', '5']],
    );

    // Shown as text, because JavaScript would round it.
    const [big] = await rowsOf('loose');
    assert.equal(big.values.b, '9007199254740993');
    await edit('loose', big, { b: typed('9007199254740995', 2, big) });
    assert.deepEqual(await valuesOf('SELECT typeof(b), CAST(b AS TEXT) FROM loose WHERE id = 1'), [
      ['integer', '9007199254740995'],
    ]);
  });

  it('notices when a trigger keeps one of the rows to delete', async () => {
    await setUp(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY);
      INSERT INTO notes VALUES (1), (2);
      CREATE TRIGGER kept BEFORE DELETE ON notes WHEN OLD.id = 2 BEGIN SELECT RAISE(IGNORE); END;
    `);
    const keys = (await rowsOf('notes')).map((row) => row.key!);
    await assert.rejects(client.deleteRows({ schema: 'main', table: 'notes', keys }), /Nothing was saved/);
    assert.equal((await rowsOf('notes')).length, 2);
  });

  it('takes a large REAL in a column without a type for the same number again', async () => {
    await setUp('CREATE TABLE loose (n PRIMARY KEY, copy); INSERT INTO loose (n) VALUES (1.7e18)');
    const { rows } = await client.queryTableRows(
      { schema: 'main', table: 'loose', page: 0, pageSize: 5, filters: [{ column: 'n', operator: 'eq', value: 1.7e18 }] },
      'table',
    );
    await edit('loose', rows[0], { copy: rows[0].values.n });
    assert.deepEqual(await valuesOf('SELECT typeof(copy), copy = n FROM loose'), [['real', 1]]);
  });

  it('refuses new rows it could never address again', async () => {
    await setUp(`
      CREATE TABLE coded (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE pairs (a INTEGER, b INTEGER, note TEXT, PRIMARY KEY (a, b));
      CREATE TABLE defaulted (id TEXT PRIMARY KEY DEFAULT (hex(randomblob(4))), name TEXT);
      CREATE TABLE numbered (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE looks_numbered (id INTEGER PRIMARY KEY DESC, name TEXT);
    `);
    const insert = (table: string, values: Record<string, Scalar>) => client.insertRow({ schema: 'main', table, values });
    await assert.rejects(insert('coded', { name: 'x' }), /Enter a value for "id"/);
    await assert.rejects(insert('coded', { id: null, name: 'x' }), /Enter a value for "id"/);
    await assert.rejects(insert('pairs', { a: 1 }), /Enter a value for "b"/);
    await assert.rejects(insert('looks_numbered', { name: 'x' }), /Enter a value for "id"/);
    await insert('coded', { id: 'a', name: 'x' });
    await insert('defaulted', { name: 'x' });
    await insert('numbered', { name: 'x' });

    const assigned = async (table: string) => (await client.getTableInfo('main', table, 'table')).columns[0].isRowId;
    assert.equal(await assigned('numbered'), true);
    assert.equal(await assigned('coded'), undefined);
    assert.equal(await assigned('looks_numbered'), undefined);
  });

  it('lets a trigger fill in the key of a new row', async () => {
    await setUp(`
      CREATE TABLE guids (id TEXT PRIMARY KEY, name TEXT);
      CREATE TRIGGER new_guid AFTER INSERT ON guids WHEN NEW.id IS NULL AND NEW.name <> 'none' BEGIN
        UPDATE guids SET id = 'g' || NEW.rowid WHERE rowid = NEW.rowid;
      END;
    `);
    const insert = (name: string) => client.insertRow({ schema: 'main', table: 'guids', values: { name } });
    await insert('x');
    await assert.rejects(insert('none'), /Enter a value for "id"/);
    assert.deepEqual((await rowsOf('guids')).map(({ values }) => values), [{ id: 'g1', name: 'x' }]);
  });

  it('opens tables and columns with blank names', async () => {
    await setUp(`CREATE TABLE " " ("" INTEGER PRIMARY KEY, " " TEXT); INSERT INTO " " VALUES (1, 'x')`);
    await edit(' ', (await rowsOf(' '))[0], { ' ': 'y' });
    assert.deepEqual((await rowsOf(' '))[0].values, { '': 1, ' ': 'y' });
  });

  it('never takes the name of a missing column for text', async () => {
    await setUp("CREATE TABLE codes (code TEXT PRIMARY KEY, label TEXT); INSERT INTO codes VALUES ('code', 'a')");
    const info = await client.getTableInfo('main', 'codes', 'table');
    const [row] = await rowsOf('codes');
    await setUp('ALTER TABLE codes RENAME COLUMN code TO id');
    const session = await client.openSession();
    await assert.rejects(
      session.applyUpdates(info, [{ key: row.key!, changes: { label: 'b' }, original: { label: 'a' } }]),
      /no such column/,
    );
    assert.deepEqual(await valuesOf('SELECT id, label FROM codes'), [['code', 'a']]);
  });

  it('saves while rows are still being counted', async () => {
    await setUp('CREATE TABLE t (id INTEGER PRIMARY KEY, a); INSERT INTO t VALUES (1, 1)');
    const [row] = await rowsOf('t');
    const count = client.countTableRows(
      {
        schema: 'main',
        table: 't',
        page: 0,
        pageSize: 1,
        where: '(WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n) > a',
      },
      'table',
    );
    await locked(database.filePath);
    await edit('t', row, { a: 2 });
    assert.equal(await count, undefined);
    assert.equal(await client.countTableRows({ schema: 'main', table: 't', page: 0, pageSize: 1 }, 'table'), 1);
  });

  it('is not used any more once another file took the place of its own', async () => {
    await setUp("CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('old')");
    const copy = `${database.filePath}.copy`;
    fs.copyFileSync(database.filePath, copy);
    assert.equal(client.isAlive(), true);

    await setUp("UPDATE t SET a = 'older'");
    fs.renameSync(copy, database.filePath);
    const [row] = await rowsOf('t');
    await assert.rejects(edit('t', row, { a: 'lost' }), (error: Error) => !/connection is read-only/.test(error.message));
    assert.equal(client.isAlive(), false);
    client = await database.open();
    assert.equal((await rowsOf('t'))[0].values.a, 'old');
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
