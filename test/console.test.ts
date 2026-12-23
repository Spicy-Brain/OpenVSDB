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
      assert.match(console.previewEdits(id, 0, edits)[0], /SET .name. = 'it''s' WHERE .id. = 2;$/);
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
      assert.match(console.previewEdits(first.id, 0, edits)[0], /WHERE .id. = 1;$/);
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

    it('reports lost work and carries on with a new connection', async () => {
      await run("BEGIN; UPDATE nodes SET name = 'draft' WHERE id = 1");
      await client.dispose();
      client = await database.open();
      assert.equal(console.transactionOpen, false);
      assert.equal(console.takeLostTransaction(), true);
      assert.equal(console.takeLostTransaction(), false);
      assert.equal((await run('SELECT * FROM nodes')).results[0].result.rowCount, 3);
    });

    if (engine.name === 'MySQL') {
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
