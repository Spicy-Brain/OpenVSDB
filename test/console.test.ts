import { strict as assert } from 'assert';
import { ConsoleSession } from '../src/console/consoleSession';
import { guardStatements } from '../src/console/guard';
import { DatabaseClient } from '../src/db/client';
import { splitStatements } from '../src/sql/statements';
import { ConnectionEnvironment } from '../src/types';
import { TestDatabase, setUp, testDatabases } from './helpers/databases';

describe('guardStatements', () => {
  const guard = (sql: string, environment?: ConnectionEnvironment, readOnly = false) =>
    guardStatements(splitStatements(sql, 'mysql'), 'mysql', { name: 'Shop', environment, readOnly });

  it('blocks a whole script on a read-only connection if any part writes', () => {
    assert.equal(guard('SELECT 1; BEGIN; SELECT 2; COMMIT', 'prod', true).action, 'run');
    const verdict = guard('SELECT 1; DROP TABLE users', 'prod', true);
    assert.equal(verdict.action, 'block');
    assert.match(verdict.action === 'block' ? verdict.message : '', /DROP TABLE/);
  });

  it('asks before changing production, naming statements without a WHERE', () => {
    assert.equal(guard('SELECT 1', 'prod').action, 'run');
    assert.equal(guard('DELETE FROM users').action, 'run');
    const verdict = guard('SELECT 1; DELETE FROM users; UPDATE users SET a = 1 WHERE id = 2', 'prod');
    assert.equal(verdict.action, 'confirm');
    if (verdict.action === 'confirm') {
      assert.match(verdict.message, /2 changes on PRODUCTION "Shop"/);
      assert.deepEqual(verdict.details, ['⚠ No WHERE: DELETE FROM users', 'UPDATE users SET a = 1 WHERE id = 2']);
    }
  });

  it('lists the worst first, so that none of it is left out', () => {
    const verdict = guard(`${'INSERT INTO log VALUES (1); '.repeat(12)} DELETE FROM users; TRUNCATE users`, 'prod');
    const details = verdict.action === 'confirm' ? verdict.details : [];
    assert.deepEqual(details.slice(0, 3), ['⚠ No WHERE: DELETE FROM users', 'TRUNCATE users', 'INSERT INTO log VALUES (1)']);
    assert.equal(details.at(-1), '…and 6 more');
  });

  it('says why it refuses a query on a read-only connection', () => {
    const verdict = guard('SELECT * FROM users FOR UPDATE', undefined, true);
    assert.match(verdict.action === 'block' ? verdict.message : '', /may do more than read: lock rows/);
  });
});

for (const engine of testDatabases) {
  describe(`ConsoleSession on ${engine.name}`, function () {
    this.timeout(20000);
    let database: TestDatabase;
    let client: DatabaseClient;
    let console: ConsoleSession;
    let changes: number;

    beforeEach(async () => {
      database = await engine.create();
      client = await database.open();
      const id = database.dialect === 'sqlite' ? 'INTEGER PRIMARY KEY' : 'BIGINT AUTO_INCREMENT PRIMARY KEY';
      await setUp(
        client,
        `CREATE TABLE nodes (id ${id}, parent_id INTEGER, name VARCHAR(20));
         CREATE VIEW named AS SELECT id, name FROM nodes;
         INSERT INTO nodes (id, parent_id, name) VALUES (1, 2, 'one'), (2, 1, 'two'), (3, NULL, 'three');`,
      );
      changes = 0;
      console = new ConsoleSession(
        async () => client,
        () => {
          changes += 1;
        },
      );
    });

    afterEach(async () => {
      await console.dispose();
      await database.cleanUp();
    });

    const run = (sql: string, maxRows = 100) => console.run(splitStatements(sql, database.dialect), { maxRows });
    const names = async () =>
      (await client.queryTableRows({ schema: database.schema, table: 'nodes', page: 0, pageSize: 10 }, 'table')).rows.map(
        (row) => row.values.name,
      );

    it('keeps results from before an error and says where it stopped', async () => {
      const { results, error } = await run("SELECT 1; INSERT INTO nodes (name) VALUES ('x'); SELECT * FROM nope; SELECT 4");
      assert.equal(results.length, 2);
      assert.equal(error?.statementIndex, 2);
      assert.equal(error?.cancelled, false);
      assert.equal(console.running, false);
      assert.ok(changes >= 2);
    });

    it('edits results of a simple select, by server metadata', async () => {
      const { id, results } = await run('SELECT name AS label, id FROM nodes ORDER BY id');
      const [entry] = results;
      assert.deepEqual(entry.editable?.columns.map((column) => column?.name), ['name', undefined]);

      const edits = [{ rowIndex: 1, changes: { 0: "it's" } }];
      assert.deepEqual(console.previewEdits(id, 0, edits).length, 1);
      assert.match(console.previewEdits(id, 0, edits)[0], /SET .name. = 'it''s' WHERE (.nodes.\.)?.id. = 2;$/);
      assert.deepEqual(await console.applyEdits(id, 0, edits), [{ rowIndex: 1, changes: { 0: "it's" } }]);
      assert.equal(console.resultOf(id, 0).result.rows[1][0], "it's");
      assert.deepEqual(await names(), ['one', "it's", 'three']);
    });

    it('never trusts column names to say which row a value belongs to', async () => {
      const editable = async (sql: string) => Boolean((await run(sql)).results[0].editable);
      assert.equal(await editable('SELECT id, name FROM nodes'), true);
      assert.equal(await editable('SELECT n.* FROM nodes n WHERE n.id > 0 LIMIT 5'), true);
      assert.equal(await editable('SELECT parent_id AS id, name FROM nodes'), false);
      assert.equal(await editable('SELECT id + 1 AS id, name FROM nodes'), false);
      assert.equal(await editable('SELECT id, name FROM named'), false);
      assert.equal(await editable('SELECT a.id, b.name FROM nodes a, nodes b'), false);
      assert.equal(await editable('SELECT id, name FROM nodes WHERE id = 99'), false);
    });

    it('refuses an edit when the row changed underneath', async () => {
      const { id } = await run('SELECT id, name FROM nodes ORDER BY id');
      await setUp(client, "UPDATE nodes SET name = 'theirs' WHERE id = 1");
      await assert.rejects(console.applyEdits(id, 0, [{ rowIndex: 0, changes: { 1: 'mine' } }]), /is now theirs/);
      assert.deepEqual(await names(), ['theirs', 'two', 'three']);
    });

    it('never applies an edit to the results of a later run', async () => {
      const first = await run('SELECT id, name FROM nodes ORDER BY id');
      const edits = [{ rowIndex: 0, changes: { 1: 'mine' } }];
      assert.match(console.previewEdits(first.id, 0, edits)[0], /WHERE (.nodes.\.)?.id. = 1;$/);
      await run('SELECT id, name FROM nodes ORDER BY id DESC');
      assert.throws(() => console.previewEdits(first.id, 0, edits), /no longer available/);
      await assert.rejects(console.applyEdits(first.id, 0, edits), /no longer available/);
      assert.deepEqual(await names(), ['one', 'two', 'three']);
    });

    it('stops a script when cancelled between its statements', async () => {
      await run('SELECT 1'); // So that it is not still connecting.
      const inserts = "INSERT INTO nodes (name) VALUES ('x');".repeat(500);
      const running = run(inserts);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await console.cancel();
      assert.equal(console.running, false);
      const { error } = await running;
      assert.equal(error?.cancelled, true);
      const [{ result }] = (await run('SELECT count(*) FROM nodes')).results;
      const inserted = Number(result.rows[0][0]) - 3;
      // The statement it was stopped in may have made it.
      assert.ok([0, 1].includes(inserted - (error?.statementIndex ?? NaN)), `${inserted}, ${error?.statementIndex}`);
      assert.ok(inserted < 500);
    });

    it('runs nothing when cancelled or closed while connecting', async () => {
      for (const stop of ['cancel', 'dispose'] as const) {
        let connect = () => {};
        const connected = new Promise<void>((resolve) => {
          connect = resolve;
        });
        const slow = new ConsoleSession(
          async () => {
            await connected;
            return client;
          },
          () => undefined,
        );
        const running = slow.run(splitStatements("BEGIN; INSERT INTO nodes (name) VALUES ('x')", database.dialect), {
          maxRows: 1,
        });
        const stopped = assert.rejects(running, stop === 'cancel' ? /cancelled/i : /closed/);
        await slow[stop]();
        connect();
        await stopped;
        assert.equal(slow.transactionOpen, false);
        await slow.dispose();
      }
      assert.deepEqual(await names(), ['one', 'two', 'three']);
    });

    it('fetches all rows of a result where its query ran', async () => {
      const { id } = await run(
        `CREATE TEMPORARY TABLE mine (n INTEGER); INSERT INTO mine VALUES (1), (2), (3); SELECT n FROM mine ORDER BY n`,
        2,
      );
      assert.equal(console.resultOf(id, 2).result.truncated, true);
      const rows = [];
      for await (const row of console.streamAgain(id, 2)) {
        assert.equal(console.running, true);
        rows.push(row[0]);
      }
      assert.deepEqual(rows, [1, 2, 3]);
      assert.equal(console.running, false);
    });

    it('commits and rolls back on request', async () => {
      await run("BEGIN; UPDATE nodes SET name = 'draft' WHERE id = 1");
      assert.equal(console.transactionOpen, true);
      await console.finishTransaction('ROLLBACK');
      assert.equal(console.transactionOpen, false);
      assert.deepEqual(await names(), ['one', 'two', 'three']);

      await run("BEGIN; UPDATE nodes SET name = 'kept' WHERE id = 1");
      await console.finishTransaction('COMMIT');
      assert.deepEqual(await names(), ['kept', 'two', 'three']);
    });

    it('puts edits back that were made in a transaction and rolled back with it', async () => {
      const { id } = await run('BEGIN; SELECT id, name FROM nodes ORDER BY id');
      const edit = (rowIndex: number, name: string) => console.applyEdits(id, 1, [{ rowIndex, changes: { 1: name } }]);
      const shown = () => console.resultOf(id, 1).result.rows.map((row) => row[1]);
      await edit(0, 'draft');
      await edit(0, 'draft 2');
      await edit(1, 'other');
      assert.deepEqual(shown(), ['draft 2', 'other', 'three']);
      assert.deepEqual(console.takeRolledBackEdits(), []);

      await console.finishTransaction('ROLLBACK');
      assert.deepEqual(shown(), ['one', 'two', 'three']);
      const [cells] = console.takeRolledBackEdits();
      assert.deepEqual({ ...cells, rows: cells.rows.length }, { runId: id, resultIndex: 1, rows: 3 });
      assert.deepEqual(cells.rows[0], { rowIndex: 1, changes: { 1: 'two' } });
      assert.deepEqual(cells.rows[2], { rowIndex: 0, changes: { 1: 'one' } }, 'the oldest value comes last');
      assert.deepEqual(console.takeRolledBackEdits(), []);
      assert.deepEqual(await edit(0, 'mine'), [{ rowIndex: 0, changes: { 1: 'mine' } }]);
    });

    it('keeps edits that were committed, and puts them back when the connection is lost', async () => {
      const { id } = await run('BEGIN; SELECT id, name FROM nodes ORDER BY id');
      const edits = [{ rowIndex: 0, changes: { 1: 'kept' } }];
      await console.applyEdits(id, 1, edits);
      await console.finishTransaction('COMMIT');
      await console.applyEdits(id, 1, [{ rowIndex: 1, changes: { 1: 'also kept' } }]);
      const again = await run('BEGIN; SELECT id, name FROM nodes ORDER BY id');
      await console.applyEdits(again.id, 1, [{ rowIndex: 2, changes: { 1: 'lost' } }]);
      await client.dispose();
      client = await database.open();
      assert.deepEqual(console.resultOf(again.id, 1).result.rows.map((row) => row[1]), ['kept', 'also kept', 'three']);
      assert.equal(console.takeRolledBackEdits().length, 1);
    });

    it('goes through a long script in little more time than the database needs', async function () {
      this.timeout(30_000);
      const inserts = `INSERT INTO nodes (name) VALUES ('${'x'.repeat(15)}'); -- ${'some words to read '.repeat(5)}\n`;
      const running = run(`BEGIN; ${inserts.repeat(3000)} COMMIT`);
      let longest = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 10);
      assert.equal((await running).results.length, 3002);
      clearInterval(timer);
      assert.ok(longest < 1000, `blocked for ${longest} ms`);
    });

    it('stops once when what the session had set is gone', async () => {
      const set = database.dialect === 'mysql' ? 'SET @keep = 42, autocommit = 0' : 'CREATE TEMP TABLE keep (n INTEGER)';
      await run(set);
      await client.dispose();
      client = await database.open();
      await assert.rejects(run("UPDATE nodes SET name = 'unsafe'"), /Nothing was run: the connection was closed/);
      assert.deepEqual(await names(), ['one', 'two', 'three']);
      assert.equal((await run('SELECT * FROM nodes')).results.length, 1);
    });

    it('previews edits in the right dialect after the connection is lost', async () => {
      const { id } = await run('SELECT id, name FROM nodes ORDER BY id');
      const edits = [{ rowIndex: 0, changes: { 1: 'C:\\temp' } }];
      const before = console.previewEdits(id, 0, edits);
      await client.dispose();
      assert.deepEqual(console.previewEdits(id, 0, edits), before);
    });

    it('reports lost work and carries on with a new connection', async () => {
      await run("BEGIN; UPDATE nodes SET name = 'draft' WHERE id = 1");
      await client.dispose();
      client = await database.open();
      assert.equal(console.transactionOpen, false);
      assert.equal(console.takeLostTransaction(), true);
      assert.equal(console.takeLostTransaction(), false);
      assert.equal((await run('SELECT * FROM nodes')).results[0].result.rowCount, 3);
    });

    if (engine.name === 'SQLite') {
      it('edits at once inside a transaction that locks everyone else out', async () => {
        const started = performance.now();
        const { id, results } = await run('BEGIN EXCLUSIVE; SELECT id, name FROM nodes; SELECT name, id FROM nodes');
        assert.ok(performance.now() - started < 1000);
        assert.ok(results[1].editable && results[2].editable);
        await console.applyEdits(id, 1, [{ rowIndex: 0, changes: { 1: 'mine' } }]);
      });

      it('refuses an edit when the rowid has gone to another row', async () => {
        await run("CREATE TABLE plain (a, b); INSERT INTO plain VALUES (1, 'x'), (1, 'y')");
        const { id, results } = await run('SELECT rowid, a, b FROM plain');
        assert.ok(results[0].editable);
        await setUp(client, "DELETE FROM plain WHERE b = 'y'; INSERT INTO plain VALUES (1, 'z')");
        const edit = console.applyEdits(id, 0, [{ rowIndex: 1, changes: { 1: 2 } }]);
        await assert.rejects(edit, /"b" is now z/);
      });
    }

    if (engine.name === 'MySQL') {
      it('does not edit rows by a FLOAT key, which results show rounded', async () => {
        await run('CREATE TABLE sizes (size FLOAT PRIMARY KEY, name TEXT)');
        await run("INSERT INTO sizes VALUES (123456.79, 'a'), (123457, 'b')");
        const { results } = await run('SELECT size, name FROM sizes');
        assert.equal(results[0].editable, undefined);
      });

      it('does not fetch rows again from another database', async () => {
        const { id } = await run(`USE information_schema; SELECT 1 FROM TABLES; USE ${'`'}${database.schema}${'`'}`, 1);
        await assert.rejects(async () => {
          for await (const _row of console.streamAgain(id, 1)) {
            // Must not get here.
          }
        }, /Another database was chosen/);
      });

      it('does not fall back to another database when the chosen one is gone', async () => {
        const other = `${database.schema}_gone`;
        await run(`CREATE DATABASE ${other}; USE ${other}`);
        await setUp(client, `DROP DATABASE ${other}`);
        await client.dispose();
        client = await database.open();
        await assert.rejects(run('SELECT 1'), /Nothing was run: after reconnecting/);
        const { results } = await run('SELECT DATABASE()');
        assert.equal(results[0].result.rows[0][0], database.schema);
      });

      it('knows which database each query of a script used', async () => {
        const { results } = await run('SELECT 1; USE information_schema; SELECT 2; use mysql; SELECT 3');
        assert.deepEqual(
          results.map((result) => result.useStatement),
          [undefined, undefined, 'USE information_schema', 'USE information_schema', 'use mysql'],
        );
        assert.equal((await run('SELECT 1')).results[0].useStatement, 'use mysql');
      });

      it('stays in the chosen database after reconnecting', async () => {
        await run('USE information_schema');
        await client.dispose();
        client = await database.open();
        const { results } = await run('SELECT DATABASE()');
        assert.equal(results[0].result.rows[0][0], 'information_schema');
      });
    }
  });
}
