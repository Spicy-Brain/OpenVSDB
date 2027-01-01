import { strict as assert } from 'assert';
import { DatabaseSync } from 'node:sqlite';
import { ExportFormat, batchedInserts, renderExport, uniqueColumnNames } from '../src/export/extractors';
import { describeActiveView } from '../src/export/tableSource';
import { inDependencyOrder, withoutDefiner } from '../src/export/mysqlDump';
import { comment, ended } from '../src/export/dumpScript';
import { namesInUse, uniqueFileNames } from '../src/export/fileNames';
import { sqlLiteral } from '../src/sql/literals';
import { RawValue } from '../src/types';

const users = { name: 'users', columns: ['id', 'name', 'notes', 'score'] };
const rows: RawValue[][] = [
  [1, 'Ada Lovelace', 'said "hi", twice', 9.5],
  [2, "O'Brien", null, null],
];
const render = (format: ExportFormat, data = rows) => renderExport(format, users, data, 'sqlite');

describe('export formats', () => {
  it('renders CSV with quoting for delimiters and quotes', () => {
    assert.equal(
      render('csv'),
      'id,name,notes,score\n1,Ada Lovelace,"said ""hi"", twice",9.5\n2,O\'Brien,,\n',
    );
  });

  it('renders TSV, only quoting values that need it', () => {
    // Commas are plain in TSV; embedded quotes still force quoting.
    assert.equal(render('tsv').split('\n')[1], '1\tAda Lovelace\t"said ""hi"", twice"\t9.5');
  });

  it('renders JSON with nulls and big integers preserved', () => {
    const parsed = JSON.parse(render('json', [...rows, [9007199254740993n, 'big', new Uint8Array([1]), 0]]));
    assert.deepEqual(parsed[1], { id: 2, name: "O'Brien", notes: null, score: null });
    assert.deepEqual(parsed[2], { id: '9007199254740993', name: 'big', notes: '0x01', score: 0 });
    assert.deepEqual(JSON.parse(render('json', [])), []);
    // JSON has no infinity, and null would be another value.
    assert.equal(JSON.parse(render('json', [[1, 'big', null, Infinity]]))[0].score, 'Infinity');
  });

  it('renders SQL that is not tied to one schema', () => {
    assert.equal(
      render('sql', [rows[1]]),
      'INSERT INTO "users" ("id", "name", "notes", "score") VALUES\n  (2, \'O\'\'Brien\', NULL, NULL);\n',
    );
  });

  it('renders a Markdown table with escaped pipes', () => {
    assert.equal(
      render('markdown', [[1, 'a|b', 'line1\nline2', null]]),
      '| id | name | notes | score |\n| --- | --- | --- | --- |\n| 1 | a\\|b | line1 line2 |  |\n',
    );
  });

  it('batches INSERTs without losing rows', async () => {
    async function* many() {
      for (let id = 0; id < 450; id += 1) {
        yield [id];
      }
    }
    const batches = [];
    for await (const batch of batchedInserts({ name: 't', columns: ['id'] }, many(), 'mysql')) {
      batches.push(batch);
    }
    assert.deepEqual(batches.map((batch) => batch.rows), [200, 200, 50]);
    assert.match(batches[2].sql, /^INSERT INTO `t` \(`id`\) VALUES\n {2}\(400\),\n/);
  });

  it('keeps repeated column names apart', () => {
    assert.deepEqual(uniqueColumnNames(['id', 'id', 'name', 'id']), ['id', 'id_2', 'name', 'id_3']);
    assert.deepEqual(uniqueColumnNames(['id', 'id', 'id_2']), ['id', 'id_3', 'id_2']);
  });

  it('describes the active view for export prompts', () => {
    const target = { schema: 's', table: 't', objectType: 'table' as const, page: 0, pageSize: 50 };
    assert.equal(describeActiveView(target), undefined);
    assert.equal(
      describeActiveView({
        ...target,
        filters: [
          { column: 'a', operator: 'eq', value: 1 },
          { column: 'b', operator: 'isNull' },
        ],
        where: 'c = 2',
        sort: [{ column: 'a', direction: 'asc' }],
      }),
      '2 filters · raw WHERE · sorted by a',
    );
  });
});

describe('export file names', () => {
  it('keep names apart that only differ in letters some systems cannot tell apart', () => {
    assert.deepEqual(uniqueFileNames(['db.顧客', 'db.注文', 'db.Users', 'db.users', 'a/b', 'a:b', '...']), [
      'db.顧客',
      'db.注文',
      'db.Users',
      'db.users (2)',
      'a_b',
      'a_b (2)',
      'database',
    ]);
  });

  it('are found among the files that exist, however those are spelled', () => {
    assert.deepEqual(namesInUse(['main.t.csv', 'main.ü.csv', 'main.v.csv'], ['MAIN.T.CSV', 'main.u\u0308.csv', 'v.csv']), [
      'main.t.csv',
      'main.ü.csv',
    ]);
  });
});

describe('dump helpers', () => {
  it('drops the DEFINER, and only that', () => {
    assert.equal(
      withoutDefiner('CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1'),
      'CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1',
    );
    assert.equal(withoutDefiner("CREATE DEFINER='a b'@'10.%' TRIGGER t"), 'CREATE TRIGGER t');
    assert.equal(withoutDefiner('CREATE DEFINER="root"@"localhost" FUNCTION "f"() RETURN 1'), 'CREATE FUNCTION "f"() RETURN 1');
    const body = 'CREATE PROCEDURE p() BEGIN SELECT " DEFINER=`x`@`y`"; END';
    assert.equal(withoutDefiner(body), body);
  });

  it('orders views after the views they read', () => {
    const views = new Map([
      ['a', 'CREATE VIEW `a` AS select * from `c`'],
      ['b', 'CREATE VIEW `b` AS select 1'],
      ['c', 'CREATE VIEW `c` AS select * from `b`'],
    ]);
    assert.deepEqual(inDependencyOrder(views).map(([name]) => name), ['b', 'c', 'a']);
  });

  it('does not take a column for the view of the same name', () => {
    const views = new Map([
      ['daily', 'CREATE VIEW `daily` AS select `summary`.`day` AS `day` from (`sales` join `summary` on((`sales`.`daily` = 1)))'],
      ['summary', 'CREATE VIEW `summary` AS select `sales`.`day` AS `day`,`sales`.`n` AS `daily` from `sales`'],
    ]);
    assert.deepEqual(inDependencyOrder(views).map(([name]) => name), ['summary', 'daily']);
  });
});

describe('text in scripts', () => {
  it('writes nothing raw that a command-line client changes', () => {
    assert.equal(sqlLiteral("it's \\ \r\n \0 \x1a é", 'mysql'), String.raw`'it''s \\ \r\n \0 \Z é'`);
    assert.equal(sqlLiteral("it's \\ \n", 'sqlite'), "'it''s \\ \n'");
    assert.equal(sqlLiteral('a\r\nb', 'sqlite'), String.raw`replace('a\r` + "\nb', '\\r', char(13))");
  });

  it('never mistakes text for the mark of a control character', () => {
    const db = new DatabaseSync(':memory:');
    for (const text of ['\r', '\\r\r', '\\\\r\r\0\\0', "\0'\r$&\\r", '\\\r\\', '\r\\\\r\\\\\\r']) {
      const row = db.prepare(`SELECT hex(${sqlLiteral(text, 'sqlite')}) AS hex`).get() as { hex: string };
      assert.equal(row.hex, Buffer.from(text).toString('hex').toUpperCase());
    }
    db.close();
  });
});

describe('dump scripts', () => {
  it('keep a name from ending the comment it is in', () => {
    assert.equal(comment('Table a\nDROP TABLE b;\r--\u2028c'), '-- Table a DROP TABLE b; -- c\n');
  });

  it('keep the delimiter out of a comment at the end', () => {
    assert.equal(ended('SELECT 1'), 'SELECT 1;\n');
    assert.equal(ended('SELECT 1 -- one'), 'SELECT 1 -- one\n;\n');
    assert.equal(ended('SELECT 1 # one', ';;'), 'SELECT 1 # one\n;;\n');
    assert.equal(ended('SELECT 1 -- one\nFROM t'), 'SELECT 1 -- one\nFROM t;\n');
  });
});
