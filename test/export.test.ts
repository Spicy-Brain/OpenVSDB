import { strict as assert } from 'assert';
import { ExportFormat, batchedInserts, renderExport, uniqueColumnNames } from '../src/export/extractors';
import { describeActiveView } from '../src/export/tableSource';
import { inDependencyOrder, withoutDefiner } from '../src/export/databaseDump';
import { uniqueFileNames } from '../src/export/fileNames';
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
});

describe('dump helpers', () => {
  it('drops the DEFINER, and only that', () => {
    assert.equal(
      withoutDefiner('CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1'),
      'CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1',
    );
    assert.equal(withoutDefiner("CREATE DEFINER='a b'@'10.%' TRIGGER t"), 'CREATE TRIGGER t');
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
});
