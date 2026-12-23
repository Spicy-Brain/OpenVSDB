import { strict as assert } from 'assert';
import { DatabaseClient } from '../src/db/client';
import { dumpDatabase } from '../src/export/databaseDump';
import { decodeScript, importScript } from '../src/sql/scriptImport';
import { splitStatements } from '../src/sql/statements';
import { RawValue } from '../src/types';
import { TestDatabase, runScript, setUp, testDatabases } from './helpers/databases';

const SCRIPTS = {
  sqlite: `
    CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, shout TEXT GENERATED ALWAYS AS (upper(name)) STORED);
    CREATE TABLE books (id INTEGER PRIMARY KEY, author INTEGER REFERENCES authors (id), title TEXT, cover BLOB, big INTEGER, price REAL, note);
    CREATE UNIQUE INDEX books_title ON books (title);
    CREATE TABLE log (what TEXT);
    CREATE TRIGGER books_ai AFTER INSERT ON books BEGIN
      INSERT INTO log VALUES ('added; ' || NEW.title);
    END;
    CREATE VIEW titles AS SELECT title FROM books;
    CREATE VIRTUAL TABLE search USING fts5(body);
    INSERT INTO search VALUES ('hello world');
    INSERT INTO authors (name) VALUES ('Ada'), ('It''s \\ me');
    DELETE FROM authors WHERE id = 1;
    INSERT INTO books VALUES (1, 2, 'One; two', X'00FF', 9007199254740993, 1.5, NULL), (2, 2, 'a' || char(0) || 'b', NULL, -1, 9e999, 'x');`,
  mysql: `
    CREATE TABLE authors (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL, shout VARCHAR(50) GENERATED ALWAYS AS (upper(name)) STORED);
    CREATE TABLE books (
      id BINARY(16) PRIMARY KEY, author BIGINT UNSIGNED, title VARCHAR(50), born DATETIME(6), seen TIMESTAMP NULL,
      price DECIMAL(20,8), ratio FLOAT, flags BIT(8), doc JSON, spot POINT, kind ENUM('int','date'),
      FOREIGN KEY (author) REFERENCES authors (id));
    CREATE TABLE log (what VARCHAR(100));
    CREATE FUNCTION shout(s VARCHAR(50)) RETURNS VARCHAR(50) DETERMINISTIC RETURN concat(s, '!');
    CREATE VIEW z_titles AS SELECT shout(title) AS title FROM books;
    CREATE VIEW a_titles AS SELECT title FROM z_titles;
    CREATE TRIGGER books_ai AFTER INSERT ON books FOR EACH ROW BEGIN
      INSERT INTO log VALUES (concat('added; ', NEW.title));
    END;
    CREATE PROCEDURE clear_log() BEGIN DELETE FROM log; SELECT 1; END;
    CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM log;
    INSERT INTO authors (name) VALUES ('Ada'), ('It''s \\\\ me 😀');
    INSERT INTO books VALUES
      (X'000102030405060708090A0B0C0D0E0F', 2, 'One; two', '2024-07-01 12:34:56.123456', '2024-07-01 12:00:00',
       123456789012.12345678, 1.1, b'101', '{"a": 1.0, "b": 9007199254740993}', POINT(1, 2), 'date'),
      (X'FF0102030405060708090A0B0C0D0E0F', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);`,
};

describe('decodeScript', () => {
  it('reads UTF-8 and UTF-16, with or without a byte order mark', () => {
    assert.equal(decodeScript(Buffer.from("SELECT 'é'")), "SELECT 'é'");
    assert.equal(decodeScript(Buffer.from("\uFEFFSELECT 'é'")), "SELECT 'é'");
    assert.equal(decodeScript(Buffer.from("\uFEFFSELECT 'é'", 'utf16le')), "SELECT 'é'");
  });

  it('refuses bytes it would have to replace', () => {
    const raw = Buffer.concat([Buffer.from("INSERT INTO t VALUES (_binary '"), Buffer.from([0xff, 0xd8]), Buffer.from("')")]);
    assert.throws(() => decodeScript(raw), /hex-blob/);
  });
});

for (const engine of testDatabases) {
  describe(`Dump and import on ${engine.name}`, function () {
    this.timeout(20000);
    let source: TestDatabase;
    let client: DatabaseClient;

    beforeEach(async () => {
      source = await engine.create();
      client = await source.open();
      await setUp(client, SCRIPTS[source.dialect]);
    });
    afterEach(() => source.cleanUp());

    /** Everything observable: definitions and rows. */
    const snapshot = async (from: DatabaseClient, schema: string) => {
      const session = await from.openSession({ readOnly: true });
      const state: Record<string, RawValue[][] | string> = {};
      if (from.dialect === 'mysql') {
        await runScript(session, `USE \`${schema}\`; SET time_zone = '+05:00'`);
      }
      for (const { name, type } of await from.listObjects(schema)) {
        const [rows] = await runScript(session, `SELECT * FROM ${from.dialect === 'mysql' ? `\`${name}\`` : `"${name}"`}`);
        state[`${type} ${name}`] = rows.rows;
        state[`ddl ${name}`] = (await from.getDdl(schema, name, type)).replaceAll(`\`${schema}\`.`, '');
      }
      if (from.dialect === 'mysql') {
        const [programs] = await runScript(
          session,
          `SELECT ROUTINE_NAME, ROUTINE_DEFINITION FROM information_schema.routines WHERE ROUTINE_SCHEMA = '${schema}'
           UNION ALL SELECT TRIGGER_NAME, ACTION_STATEMENT FROM information_schema.triggers WHERE TRIGGER_SCHEMA = '${schema}'
           UNION ALL SELECT EVENT_NAME, EVENT_DEFINITION FROM information_schema.events WHERE EVENT_SCHEMA = '${schema}'
           ORDER BY 1`,
        );
        state.programs = programs.rows;
      }
      await session.dispose();
      return state;
    };

    const dump = async (): Promise<string> => {
      let text = '';
      await dumpDatabase(client, source.schema, async (chunk) => {
        text += chunk;
      });
      return text;
    };

    it('reproduces structure and data exactly in a database of another name', async () => {
      const script = await dump();
      const target = source.dialect === 'mysql' ? undefined : await engine.create();
      const into = target ? await target.open() : client;
      const schema = target ? target.schema : 'openvsdb_restored';
      const session = await into.openSession();
      try {
        if (!target) {
          await runScript(session, `DROP DATABASE IF EXISTS ${schema}; CREATE DATABASE ${schema}; USE ${schema}`);
        }
        const outcome = await importScript(session, splitStatements(script, source.dialect));
        assert.equal(outcome.error, undefined, outcome.error?.message);
        assert.deepEqual(await snapshot(into, schema), await snapshot(client, source.schema));
      } finally {
        if (!target) {
          await runScript(session, `DROP DATABASE IF EXISTS ${schema}`);
        }
        await session.dispose();
        await target?.cleanUp();
      }
    });

    it('imports all or nothing when the script allows it', async () => {
      const session = await client.openSession();
      const script = "INSERT INTO log VALUES ('a'); INSERT INTO log VALUES ('b'); INSERT INTO nowhere VALUES (1);";
      const outcome = await importScript(session, splitStatements(script, source.dialect));
      assert.equal(outcome.error?.statementIndex, 2);
      assert.equal(outcome.rolledBack, true);
      assert.equal(session.transactionOpen, false);
      const [{ rows }] = await runScript(session, "SELECT count(*) FROM log WHERE what IN ('a', 'b')");
      assert.equal(rows[0][0], 0);
    });

    it('does not leave a half-finished transaction behind', async () => {
      const session = await client.openSession();
      const outcome = await importScript(
        session,
        splitStatements("BEGIN; INSERT INTO log VALUES ('a')", source.dialect),
      );
      assert.equal(outcome.unfinishedTransaction, true);
      assert.equal(session.transactionOpen, false);
    });

    it('keeps every row of a table that takes several batches', async () => {
      const session = await client.openSession();
      const rows = Array.from({ length: 1600 }, (_, index) => `('row ${index}')`).join(', ');
      await runScript(session, `DELETE FROM log; INSERT INTO log VALUES ${rows}`);
      let script = '';
      await dumpDatabase(client, source.schema, async (text) => {
        script += text;
      });
      for (const index of [0, 500, 501, 1002, 1599]) {
        assert.ok(script.includes(`'row ${index}'`), `row ${index} is missing`);
      }
      assert.equal(script.match(/'row \d+'/g)?.length, 1600);
    });

    if (engine.name === 'MySQL') {
      it('says so when the server rolled an import back by itself', async () => {
        const other = await client.openSession();
        await runScript(
          other,
          `CREATE TABLE pair (id INT PRIMARY KEY, n INT); INSERT INTO pair VALUES (1, 0), (2, 0), (3, 0), (4, 0);
           BEGIN; UPDATE pair SET n = 5 WHERE id >= 2`,
        );
        const session = await client.openSession();
        const script = 'UPDATE pair SET n = 1 WHERE id = 1; UPDATE pair SET n = 1 WHERE id = 2';
        let closing: Promise<unknown> = Promise.resolve();
        const outcome = await importScript(session, splitStatements(script, 'mysql'), {
          onProgress: () => {
            // Once the import waits for row 2, ask for its row 1.
            closing = new Promise((resolve) => setTimeout(resolve, 300)).then(() =>
              runScript(other, 'UPDATE pair SET n = 5 WHERE id = 1; COMMIT'),
            );
          },
        });
        await closing;
        assert.match(outcome.error?.message ?? '', /Deadlock/);
        assert.equal(outcome.completed, 1);
        assert.equal(outcome.rolledBack, true);
        await other.dispose();
      });
    }
  });
}
