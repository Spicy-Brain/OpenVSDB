import { strict as assert } from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cancelProgress, clipboard, dialogs, lists, picks, resetVsCode, useOwnParts } from './helpers/vscode';
import * as vscode from 'vscode';
import { DatabaseClient } from '../src/db/client';
import { promptAndExportDatabase, promptAndExportQueryResult, promptAndExportTable } from '../src/export/exportService';
import { writeFile } from '../src/export/fileSink';
import { ExportTarget } from '../src/export/tableSource';
import { TestDatabase, createSqliteDatabase, setUp, testDatabases } from './helpers/databases';

const SAVE = '$(save) Save to file';
const COPY = '$(clippy) Copy to clipboard';
/** A query that would never end by itself. */
const ENDLESS = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) AS c FROM n';

const tableTarget = (schema: string, table: string, objectType: 'table' | 'view' = 'table'): ExportTarget => ({
  schema,
  table,
  objectType,
  page: 0,
  pageSize: 50,
});

describe('Exports', function () {
  this.timeout(20000);
  let database: TestDatabase;
  let client: DatabaseClient;
  let folder: string;
  let undo: () => void;

  before(() => (undo = useOwnParts()));
  after(() => undo());
  beforeEach(async () => {
    resetVsCode();
    database = await createSqliteDatabase();
    client = await database.open();
    folder = path.dirname(database.filePath as string);
  });
  afterEach(() => database.cleanUp());

  const read = (name: string) => fs.readFileSync(path.join(folder, name), 'utf8');

  it('promise a CREATE statement only when they write one', async () => {
    await setUp(client, 'CREATE TABLE t (id INTEGER PRIMARY KEY, n INT, twice INT AS (n * 2)); INSERT INTO t (n) VALUES (4)');
    picks.push('Current page', 'SQL INSERTs', COPY);
    assert.equal(
      await promptAndExportTable(client, tableTarget('main', 't'), []),
      'Copied 1 row to the clipboard as SQL INSERTs.',
    );
    assert.equal(clipboard.text, 'INSERT INTO "t" ("id", "n") VALUES\n  (1, 4);\n');

    picks.push('Entire table', 'SQL (CREATE + INSERTs)', COPY);
    await promptAndExportTable(client, tableTarget('main', 't'), []);
    assert.match(clipboard.text, /^CREATE TABLE t [^]*;\n\nINSERT INTO "t"/);

    picks.push('SQL INSERTs');
    const result = { statementIndex: 0, columns: ['a'], rows: [[1]], rowCount: 1, durationMs: 1 };
    await promptAndExportQueryResult('sqlite', result, 'SELECT 1 AS a', async function* () {});
    assert.ok(lists.at(-1)?.includes('SQL INSERTs'));
  });

  it('stop the query when they are cancelled', async () => {
    await setUp(client, `CREATE VIEW endless AS ${ENDLESS}`);
    const target = path.join(folder, 'endless.csv');
    picks.push('Entire table', 'CSV', SAVE, target);
    const exporting = promptAndExportTable(client, tableTarget('main', 'endless', 'view'), []);
    setTimeout(() => cancelProgress(), 300);
    assert.equal(await exporting, undefined);
    assert.equal(fs.existsSync(target), false);

    picks.push('Current page', 'CSV', COPY);
    const page = promptAndExportTable(client, tableTarget('main', 'endless', 'view'), []);
    setTimeout(() => cancelProgress(), 300);
    assert.equal(await page, undefined);
  });

  it('stop the query of a result that is exported again', async () => {
    let stop: (error: Error) => void = () => undefined;
    const result = { statementIndex: 0, columns: ['a'], rows: [[1]], rowCount: 1, truncated: true, durationMs: 1 };
    async function* waiting() {
      await new Promise((_resolve, reject) => {
        stop = reject;
      });
      yield [1];
    }
    picks.push('All rows', 'CSV', COPY);
    const exporting = promptAndExportQueryResult('sqlite', result, 'SELECT 1 AS a', waiting, () => stop(new Error('stopped')));
    setTimeout(() => cancelProgress(), 50);
    assert.equal(await exporting, undefined);
  });

  it('ask before they replace CSV files, and carry on past a broken view', async () => {
    await setUp(client, 'CREATE TABLE t (id INT); INSERT INTO t VALUES (1)');
    await setUp(client, 'CREATE VIEW a AS SELECT * FROM gone; CREATE VIEW b AS SELECT * FROM t');
    fs.writeFileSync(path.join(folder, 'MAIN.T.csv'), 'mine');
    fs.writeFileSync(path.join(folder, 'main.t.csv'), 'mine');

    picks.push('CSV', folder);
    assert.equal(await promptAndExportDatabase(client, 'Shop', 'main'), undefined);
    assert.match(dialogs.shown[0].message, /^Replace 1 file in /);
    assert.equal(dialogs.shown[0].detail, 'main.t.csv');
    assert.equal(read('main.t.csv'), 'mine');

    dialogs.answer = () => 'Replace';
    picks.push('CSV', folder);
    assert.equal(await promptAndExportDatabase(client, 'Shop', 'main'), `Exported 2 tables as CSV to ${folder}.`);
    assert.equal(read('main.t.csv'), 'id\n1\n');
    assert.equal(read('main.b.csv'), 'id\n1\n');
    assert.match(dialogs.shown.at(-1)?.message ?? '', /^View "a" was not exported: .*no such table: main\.gone/);
  });

  it('tell the user what is missing from a dump', async () => {
    await setUp(
      client,
      `CREATE VIRTUAL TABLE a USING fts5(body, content='');
       CREATE VIRTUAL TABLE b USING fts5(body, content='')`,
    );
    const target = path.join(folder, 'shop.sql');
    dialogs.answer = () => 'Show all';
    picks.push('SQL dump', target);
    assert.equal(await promptAndExportDatabase(client, 'Shop', 'main'), `Exported Shop to ${target}.`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(dialogs.shown[0].message, /^The export finished with 2 warnings\. Table "a" is empty in this file/);
    assert.match(dialogs.shown[1].detail ?? '', /Table "a" is empty.*\nTable "b" is empty/);
  });

  for (const engine of testDatabases.filter(({ name }) => name === 'MySQL')) {
    it('refuse to write spatial values the way the grid shows them', async () => {
      const mysql = await engine.create();
      const other = await mysql.open();
      try {
        await setUp(other, 'CREATE TABLE t (id INT, spot POINT); INSERT INTO t VALUES (1, NULL)');
        picks.push('Current page', 'SQL INSERTs', COPY);
        await promptAndExportTable(other, tableTarget(mysql.schema, 't'), []);
        assert.match(clipboard.text, /VALUES\n {2}\(1, NULL\);/);

        await setUp(other, 'INSERT INTO t VALUES (2, POINT(1, 2))');
        picks.push('Current page', 'SQL INSERTs', COPY);
        await assert.rejects(promptAndExportTable(other, tableTarget(mysql.schema, 't'), []), /"spot" holds spatial values/);
      } finally {
        await mysql.cleanUp();
      }
    });
  }
});

describe('writeFile', () => {
  let database: TestDatabase;
  let folder: string;
  const uri = (name: string) => vscode.Uri.file(path.join(folder, name));
  const names = () => fs.readdirSync(folder).filter((name) => !name.startsWith('test.sqlite')).sort();
  let undo: () => void;

  before(() => (undo = useOwnParts()));
  after(() => undo());
  beforeEach(async () => {
    database = await createSqliteDatabase();
    folder = path.dirname(database.filePath as string);
  });
  afterEach(() => database.cleanUp());

  it('keeps links and permissions of the file it replaces', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    fs.writeFileSync(path.join(folder, 'real.sql'), 'old');
    fs.chmodSync(path.join(folder, 'real.sql'), 0o660);
    fs.symlinkSync(path.join(folder, 'real.sql'), path.join(folder, 'link.sql'));
    await writeFile(uri('link.sql'), (write) => write('new'));
    assert.equal(fs.lstatSync(path.join(folder, 'link.sql')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(folder, 'real.sql'), 'utf8'), 'new');
    assert.equal(fs.statSync(path.join(folder, 'real.sql')).mode & 0o777, 0o660);
  });

  it('lets two exports write to one path, and leaves nothing behind', async () => {
    fs.writeFileSync(path.join(folder, 'a.sql.partial'), 'mine');
    const target = uri('a.sql');
    const slowly = (text: string) =>
      writeFile(target, async (write) => {
        for (const char of text) {
          await write(char.repeat(100_000));
        }
      });
    await Promise.all([slowly('aaa'), slowly('bbb')]);
    assert.match(fs.readFileSync(target.fsPath, 'utf8'), /^(a{300000}|b{300000})$/);
    await assert.rejects(writeFile(target, async (write) => {
      await write('half');
      throw new Error('full');
    }), /full/);
    assert.deepEqual(names(), ['a.sql', 'a.sql.partial']);
  });
});
