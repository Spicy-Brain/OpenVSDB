import { strict as assert } from 'assert';
import { constants } from 'node:buffer';
import { DatabaseClient, SessionOptions } from '../src/db/client';
import { MySqlClient } from '../src/db/mysqlClient';
import { dumpDatabase, dumpTable } from '../src/export/databaseDump';
import { ExportOptions } from '../src/export/dumpScript';
import { SqlDialect, quoteIdentifier, quoteQualifiedIdentifier } from '../src/sql/identifier';
import { decodeScript, importScript } from '../src/sql/scriptImport';
import { splitStatements } from '../src/sql/statements';
import { RawValue } from '../src/types';
import { commandLineClient } from './helpers/commandLine';
import { TestDatabase, mysqlTarget, runAlone, runScript, setUp, testDatabases } from './helpers/databases';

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

/** Everything that is easy to lose on the way into a file and back. */
const NASTY_SCRIPTS = {
  sqlite: `
    PRAGMA user_version = 42;
    PRAGMA application_id = 7;
    CREATE TABLE "x\nCREATE TABLE injected (id INT); --" (id INT);
    CREATE TABLE names ("" TEXT, " " TEXT, "__proto__" TEXT, "a""b" INT, [br ack] INT);
    INSERT INTO names VALUES ('empty', 'space', 'proto', 1, 2);
    CREATE TABLE typed (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, n NUMERIC, b BLOB, u);
    INSERT INTO typed (i, r, t, n, b, u) VALUES
      (9007199254740993, 5, 5, 5.0, 5.0, 5.0), (NULL, -0.0, '', 0.1 + 0.2, X'', '5'), ('abc', 9e999, X'61', -9e999, 5, -9e999),
      (1.5, 1e21, 'x', 123456789012345678901234567890, 'text', 1e20), (1, 5e-324, 'x', 'x', NULL, 9007199254740993);
    CREATE TABLE texts (id INTEGER PRIMARY KEY, v TEXT);
    INSERT INTO texts (v) VALUES
      ('it''s "q" \\ \\n; -- no comment /* */'), ('a' || char(0) || 'b' || char(0)), ('a' || char(13, 10) || 'b' || char(10, 13) || '\\r'),
      (char(65279) || 'mark'), (char(1, 26, 27, 127)), ('😀'), (' '), (CAST(X'436166E9' AS TEXT));
    CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT, n);
    INSERT INTO counted VALUES (0, 1), (-5, 2), (100, 3);
    DELETE FROM counted WHERE id = 100;
    CREATE TABLE keyed (k TEXT PRIMARY KEY, v) WITHOUT ROWID;
    INSERT INTO keyed VALUES ('a', 1), ('b', X'00');
    CREATE TABLE strict (a ANY, i INT) STRICT;
    INSERT INTO strict VALUES (5.0, 1), (5, 2), ('5', 3), (X'35', 4);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT DEFAULT "new" CHECK (status IN ("new", "paid")));
    INSERT INTO orders VALUES (1, 'paid');
    CREATE INDEX paid_orders ON orders (id) WHERE status = "paid" -- double quotes
;
    CREATE TABLE booking (id INTEGER PRIMARY KEY, begin TEXT, end TEXT);
    INSERT INTO booking VALUES (1, 'a', 'b');
    CREATE TRIGGER booked AFTER INSERT ON booking BEGIN UPDATE booking SET begin = 'x', end = 'y' WHERE id = NEW.id; END;
    CREATE VIEW commented AS SELECT begin FROM booking -- the last line
;
    CREATE VIEW reads_later AS SELECT * FROM later;
    CREATE VIEW later AS SELECT id FROM booking;
    CREATE VIRTUAL TABLE places USING rtree(id, minx, maxx);
    INSERT INTO places VALUES (1, 0, 1), (2, 5.5, 6);
    CREATE VIRTUAL TABLE pages USING fts5(title, body);
    INSERT INTO pages (rowid, title, body) VALUES (5, 'hello', 'world'), (9, 'x', 'hello');
    INSERT INTO pages (pages, rank) VALUES ('rank', 'bm25(1.0, 10.0)');
    CREATE VIRTUAL TABLE old_pages USING fts4(body);
    INSERT INTO old_pages (docid, body) VALUES (3, 'one');
    CREATE TABLE docs (body TEXT);
    INSERT INTO docs VALUES ('one'), ('two'), ('three');
    DELETE FROM docs WHERE body = 'one';
    CREATE VIRTUAL TABLE docs_index USING fts5(body, content='docs');
    INSERT INTO docs_index (docs_index) VALUES ('rebuild');
    CREATE VIRTUAL TABLE words USING fts5vocab(pages, row);
    ANALYZE;`,
  mysql: `
    SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
    SET time_zone = '-05:00';
    ALTER DATABASE CHARACTER SET latin1 COLLATE latin1_swedish_ci;
    CREATE TABLE \`x\nCREATE TABLE injected (id INT);#\` (id INT);
    CREATE TABLE moments (
      id INT AUTO_INCREMENT PRIMARY KEY, at TIMESTAMP(6) NULL, since TIMESTAMP NOT NULL DEFAULT '2024-07-01 12:00:00',
      day DATE, ratio FLOAT, rounded FLOAT(7, 4), exact DOUBLE);
    SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO,ALLOW_INVALID_DATES';
    INSERT INTO moments VALUES
      (0, '2024-11-03 01:30:00.5', '2024-11-03 01:30:00', '0000-00-00', 16777217, 1.1, 0.1),
      (1, '0000-00-00', '0000-00-00', '2024-02-31', 1 / 3, 123.4567, 1.7976931348623157e308),
      (2, NULL, '1969-12-31 19:00:01', '2024-05-00', 3.4028234e38, 0, 5e-324),
      (3, '2038-01-18 22:14:07.499999', '2038-01-18 22:14:07', NULL, 1.17549435e-38, -1, 123456789012345678);
    SET sql_mode = DEFAULT;
    CREATE TABLE texts (id INT PRIMARY KEY, v TEXT CHARACTER SET utf8mb4, b BLOB, l VARCHAR(20), \`__proto__\` INT, begin INT, \`end\` INT);
    INSERT INTO texts VALUES
      (1, 'it''s "q" \\\\ \\\\n; -- no comment /* */ # ;;', X'5C27', 'é', 1, 2, 3),
      (2, concat('a', char(0), 'b', char(0)), X'000D0A1A00', '', 4, 5, 6),
      (3, concat('a', char(13, 10), 'b', char(10), 'c', char(13), char(26), char(8), 'd'), X'', NULL, 7, 8, 9),
      (4, '😀', NULL, 'DELIMITER //', NULL, NULL, NULL);
    CREATE TABLE raw_sales (id INT PRIMARY KEY, n INT);
    CREATE VIEW sales AS SELECT id, n AS summary FROM raw_sales;
    SET NAMES utf8mb4 COLLATE utf8mb4_bin;
    CREATE VIEW summary AS SELECT sum(summary) AS total, 'new' AS status FROM sales;
    SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
    CREATE TRIGGER booked BEFORE INSERT ON texts FOR EACH ROW BEGIN SET NEW.begin = 1; SET NEW.end = 2; END -- the last line
;
    CREATE TRIGGER second BEFORE INSERT ON texts FOR EACH ROW PRECEDES booked SET @seen = 1;
    CREATE FUNCTION local_charset() RETURNS VARCHAR(20) NO SQL BEGIN DECLARE v VARCHAR(20); RETURN charset(v); END;
    ALTER DATABASE CHARACTER SET utf8mb4;
    SET sql_mode = 'PIPES_AS_CONCAT,ANSI_QUOTES';
    CREATE FUNCTION "full_name"(a VARCHAR(20), b VARCHAR(20)) RETURNS VARCHAR(50) NO SQL RETURN a || ' ' || b;
    SET sql_mode = 'STRICT_ALL_TABLES';
    CREATE PROCEDURE noted() SELECT 1 # the last line
;
    CREATE EVENT hourly ON SCHEDULE EVERY 1 HOUR STARTS '2035-01-01 03:00:00' DISABLE DO DELETE FROM raw_sales;
    CREATE EVENT once ON SCHEDULE AT '2035-01-01 03:00:00' DISABLE DO DELETE FROM raw_sales;`,
};

/** Data that only shows by using it. */
const NASTY_QUERIES = {
  sqlite: `
    SELECT rowid FROM pages WHERE pages MATCH 'hello' ORDER BY rank;
    SELECT rowid FROM old_pages WHERE body MATCH 'one';
    SELECT body FROM docs_index WHERE docs_index MATCH 'two OR three' ORDER BY body;
    SELECT id FROM places WHERE minx > 5;
    SELECT seq FROM sqlite_sequence WHERE name = 'counted';
    SELECT * FROM sqlite_stat1 WHERE tbl = 'orders';
    PRAGMA user_version;
    PRAGMA application_id;
    PRAGMA encoding;`,
  mysql: `
    SELECT local_charset(), full_name('Ada', 'L');
    SELECT @@character_set_database, @@collation_database;`,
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

  it('does not blame the encoding of a file that is just too large', () => {
    const large = Buffer.alloc(constants.MAX_STRING_LENGTH + 1, 'x');
    assert.throws(() => decodeScript(large), /too large to import here: the limit is \d+ MB/);
  });
});

/** A value as the database itself would describe it. */
function describeValue(dialect: SqlDialect, column: string, dataType: string): string {
  const name = quoteIdentifier(dialect, column);
  if (dialect === 'sqlite') {
    return `typeof(${name}) || ' ' || coalesce(hex(${name}), '') || ' ' || quote(${name})`;
  }
  if (/^float/i.test(dataType)) {
    return `${name} * 1e0`;
  }
  return /char|text|binary|blob|enum|set|point/i.test(dataType) ? `HEX(${name})` : `${name} + 0, HEX(${name})`;
}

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

    /**
     * Everything observable: definitions and rows. Values are compared as the
     * database describes them, so that nothing the driver changes stays hidden.
     */
    const snapshot = async (from: DatabaseClient, schema: string, queries = '') => {
      const session = await from.openSession({ readOnly: true });
      const { dialect } = from;
      const rowsOf = async (sql: string) => (await runScript(session, sql))[0].rows;
      const state: Record<string, RawValue[][] | string> = {};
      if (dialect === 'mysql') {
        await runScript(session, `USE \`${schema}\`; SET time_zone = '+05:00'`);
      }
      const objects = await from.listObjects(schema);
      // How a full-text index is laid out is its own business.
      const internal = dialect === 'sqlite' ? await rowsOf("SELECT name FROM pragma_table_list WHERE type = 'shadow'") : [];
      for (const { name, type } of objects.filter((object) => !internal.some(([shadow]) => shadow === object.name))) {
        const { columns } = await from.getTableInfo(schema, name, type);
        const values = columns.map(({ name: column, dataType }) => describeValue(dialect, column, dataType));
        state[`${type} ${name}`] = await rowsOf(
          `SELECT ${values.join(', ')} FROM ${quoteQualifiedIdentifier(dialect, schema, name)} ORDER BY 1`,
        );
        state[`ddl ${name}`] = (await from.getDdl(schema, name, type))
          .replaceAll(`\`${schema}\`.`, '')
          .replace(/ DEFINER=\S+/, '')
          .replaceAll('\n;', ';');
      }
      state.programs = await rowsOf(
        dialect === 'sqlite'
          ? "SELECT type, name, trim(sql, char(10)) FROM sqlite_master WHERE type IN ('index', 'trigger') ORDER BY name"
          : `SELECT ROUTINE_NAME, ROUTINE_DEFINITION, SQL_MODE, COLLATION_CONNECTION, NULL, NULL
             FROM information_schema.routines WHERE ROUTINE_SCHEMA = '${schema}'
             UNION ALL SELECT TRIGGER_NAME, ACTION_STATEMENT, SQL_MODE, COLLATION_CONNECTION, ACTION_ORDER, NULL
             FROM information_schema.triggers WHERE TRIGGER_SCHEMA = '${schema}'
             UNION ALL SELECT EVENT_NAME, EVENT_DEFINITION, SQL_MODE, COLLATION_CONNECTION, TIME_ZONE, coalesce(STARTS, EXECUTE_AT)
             FROM information_schema.events WHERE EVENT_SCHEMA = '${schema}'
             UNION ALL SELECT TABLE_NAME, COLUMN_NAME, NULL, COLLATION_NAME, NULL, NULL
             FROM information_schema.columns WHERE TABLE_SCHEMA = '${schema}'
             ORDER BY 1, 2`,
      );
      state.used = queries && (await runScript(session, queries)).map((result) => JSON.stringify(result.rows)).join('\n');
      await session.dispose();
      return state;
    };

    const dump = async (options?: ExportOptions): Promise<string> => {
      const chunks: string[] = [];
      await dumpDatabase(client, source.schema, async (chunk) => void chunks.push(chunk), options);
      return chunks.join('');
    };

    /** The dump, and what the user is told about it. */
    const dumpWithWarnings = async () => {
      const warnings: string[] = [];
      const script = await dump({ onWarning: (message) => warnings.push(message) });
      return { script, warnings };
    };

    const dumpOne = async (table: string, view: { objectType?: 'view'; where?: string } = {}, from = client) => {
      const chunks: string[] = [];
      const target = { schema: source.schema, table, objectType: 'table' as const, ...view };
      await dumpTable(from, target, async (chunk) => void chunks.push(chunk));
      return chunks.join('');
    };

    /** The client as if the server had other defaults. */
    const withSessions = (settings: string) =>
      Object.create(client, {
        openSession: {
          value: async (options: SessionOptions) => {
            const session = await client.openSession(options);
            await runScript(session, settings);
            return session;
          },
        },
      }) as DatabaseClient;

    /** The rows of the last query, run in `schema`. */
    const ask = async (into: DatabaseClient, schema: string, sql: string) =>
      (await runAlone(into, `${into.dialect === 'mysql' ? `USE \`${schema}\`;` : ''} ${sql}`)).at(-1)?.rows;

    /** An empty database to restore into. */
    const withEmptyDatabase = async (work: (into: DatabaseClient, target: TestDatabase) => Promise<void>) => {
      if (source.dialect === 'sqlite') {
        const target = await engine.create();
        try {
          await work(await target.open(), target);
        } finally {
          await target.cleanUp();
        }
        return;
      }
      const schema = `${source.schema}_restored`;
      await setUp(client, `DROP DATABASE IF EXISTS ${schema}; CREATE DATABASE ${schema} CHARACTER SET utf8mb4`);
      try {
        await work(client, { ...source, schema });
      } finally {
        await setUp(client, `DROP DATABASE IF EXISTS ${schema}`);
      }
    };

    const load = async (into: DatabaseClient, schema: string, script: string) => {
      const session = await into.openSession();
      if (into.dialect === 'mysql') {
        await runScript(session, `USE ${schema}`);
      }
      const outcome = await importScript(session, splitStatements(script, source.dialect));
      await session.dispose();
      assert.equal(outcome.error, undefined, `${outcome.error?.message} in: ${outcome.error?.statement.sql}`);
      return outcome;
    };

    it('reproduces structure and data exactly in a database of another name', async () => {
      const script = await dump();
      await withEmptyDatabase(async (into, { schema }) => {
        await load(into, schema, script);
        assert.deepEqual(await snapshot(into, schema), await snapshot(client, source.schema));
      });
    });

    describe('with everything that is easy to lose', () => {
      const queries = NASTY_QUERIES[engine.name === 'MySQL' ? 'mysql' : 'sqlite'];

      beforeEach(async () => {
        const views = source.dialect === 'mysql' ? 'a_titles, z_titles' : 'titles';
        await setUp(client, `DROP TABLE books; DROP TABLE authors; DROP VIEW ${views}`);
        await setUp(client, NASTY_SCRIPTS[source.dialect]);
      });

      it('restores all of it, without a word', async () => {
        const { script, warnings } = await dumpWithWarnings();
        await withEmptyDatabase(async (into, { schema }) => {
          await load(into, schema, script);
          assert.deepEqual(await snapshot(into, schema, queries), await snapshot(client, source.schema, queries));
        });
        assert.deepEqual(warnings, []);
      });

      it('restores all of it with the command-line client of the database', async function () {
        const run = commandLineClient(source.dialect);
        if (!run) {
          this.skip();
        }
        const script = await dump();
        await withEmptyDatabase(async (into, target) => {
          run(target, script);
          assert.deepEqual(await snapshot(into, target.schema, queries), await snapshot(client, source.schema, queries));
        });
      });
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
      const script = await dump();
      for (const index of [0, 500, 501, 1002, 1599]) {
        assert.ok(script.includes(`'row ${index}'`), `row ${index} is missing`);
      }
      assert.equal(script.match(/'row \d+'/g)?.length, 1600);
    });

    if (engine.name === 'SQLite') {
      it('says what it has to leave out', async () => {
        await setUp(
          client,
          `CREATE VIRTUAL TABLE only_index USING fts5(body, content='');
           INSERT INTO only_index (rowid, body) VALUES (1, 'x')`,
        );
        const session = await client.openSession();
        // Belongs to an extension that is not loaded here.
        const unknown = `INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql)
          VALUES ('table', 'elsewhere', 'elsewhere', 0, 'CREATE VIRTUAL TABLE elsewhere USING vec0(v)')`;
        await session.run('PRAGMA writable_schema = ON', { maxRows: 0, scriptFile: true });
        await session.run(unknown, { maxRows: 0, scriptFile: true });
        await session.dispose();

        const { script, warnings } = await dumpWithWarnings();
        assert.match(warnings[0], /^Table "only_index" is empty in this file/);
        assert.match(warnings[1], /^Table "elsewhere" is missing from this file: it needs the SQLite extension "vec0"\.$/);
        await withEmptyDatabase(async (into, { schema }) => {
          await load(into, schema, script);
          assert.deepEqual(await ask(into, schema, 'SELECT count(*) FROM only_index'), [[0]]);
          assert.deepEqual(await ask(into, schema, 'SELECT count(*) FROM books'), [[2]]);
        });
      });

      it('keeps the encoding of the database, and bytes that are no text in it', async () => {
        const session = await client.openSession();
        const tables = ['search', 'books', 'authors', 'log'];
        await runScript(session, `DROP VIEW titles; ${tables.map((name) => `DROP TABLE ${name};`).join(' ')} VACUUM`);
        await withEmptyDatabase(async (wide, { schema: wideSchema }) => {
          await setUp(
            wide,
            `PRAGMA encoding = 'UTF-16le'; CREATE TABLE t (v TEXT);
             INSERT INTO t VALUES ('é😀'), ('a' || char(0, 13, 10) || 'b'), (CAST(X'3DD8' AS TEXT))`,
          );
          const chunks: string[] = [];
          await dumpDatabase(wide, wideSchema, async (chunk) => void chunks.push(chunk));
          await load(client, source.schema, chunks.join(''));
          for (const query of ['PRAGMA encoding', 'SELECT hex(v), typeof(v) FROM t']) {
            assert.deepEqual(await ask(client, 'main', query), await ask(wide, wideSchema, query));
          }
        });
      });

      it('writes one table with its indexes and triggers', async () => {
        await setUp(
          client,
          `CREATE TABLE notes (id INTEGER PRIMARY KEY, v); INSERT INTO notes VALUES (1, 'a'), (2, 2.0);
           CREATE INDEX by_v ON notes (v) -- the last line
;
           CREATE TRIGGER noted AFTER INSERT ON notes BEGIN DELETE FROM notes WHERE id < NEW.id; END;`,
        );
        const script = await dumpOne('notes', { where: 'id > 0' });
        await withEmptyDatabase(async (into, { schema }) => {
          await load(into, schema, script);
          assert.deepEqual(await ask(into, schema, 'SELECT id, quote(v) FROM notes ORDER BY id'), [[1, "'a'"], [2, '2.0']]);
          const names = await ask(into, schema, 'SELECT name FROM sqlite_schema ORDER BY name');
          assert.deepEqual(names, [['by_v'], ['noted'], ['notes']]);
        });
      });
    }

    if (engine.name === 'MySQL') {
      it('writes one table that keeps its keys and moments, filtered the way the grid is', async () => {
        await setUp(
          client,
          `SET time_zone = '-05:00', sql_mode = 'NO_AUTO_VALUE_ON_ZERO';
           CREATE TABLE stays (id INT AUTO_INCREMENT PRIMARY KEY, at TIMESTAMP NULL, day DATE);
           INSERT INTO stays VALUES (0, '2024-07-01 12:00:00', '0000-00-00'), (1, '2024-07-01 13:00:00', NULL), (2, NULL, NULL)`,
        );
        const script = await dumpOne('stays', { where: "at = '2024-07-01 12:00:00'" }, withSessions("SET time_zone = '-05:00'"));
        await withEmptyDatabase(async (into, { schema }) => {
          await load(into, schema, script);
          const query = "SET time_zone = '-05:00'; SELECT id, CAST(at AS CHAR), CAST(day AS CHAR) FROM stays";
          assert.deepEqual(await ask(into, schema, query), [[0, '2024-07-01 12:00:00', '0000-00-00']]);
        });
      });

      it('writes the rows of one view', async () => {
        const script = await dumpOne('z_titles', { objectType: 'view' });
        assert.ok(script.includes("\nINSERT INTO `z_titles` (`title`) VALUES\n  ('One; two!'),\n  (NULL);\n"), script);
      });

      it('leaves out views that do not work, and those that need them, and says so', async () => {
        await setUp(
          client,
          `CREATE TABLE gone (id INT);
           CREATE VIEW b_broken AS SELECT id FROM gone;
           CREATE VIEW a_needs AS SELECT id FROM b_broken;
           DROP TABLE gone;`,
        );
        const { script, warnings } = await dumpWithWarnings();
        assert.equal(warnings.length, 2);
        assert.match(warnings[0], /^View "a_needs" is missing from this file: .*a_needs' references invalid/);
        assert.match(warnings[1], /^View "b_broken" is missing from this file: .*b_broken' references invalid/);
        assert.match(script, /^-- CREATE .*VIEW `b_broken` AS/m);
        await withEmptyDatabase(async (into, { schema }) => {
          await load(into, schema, script);
          const restored = `
            SELECT TABLE_NAME FROM information_schema.views WHERE TABLE_SCHEMA = '${schema}'
            UNION SELECT TRIGGER_NAME FROM information_schema.triggers WHERE TRIGGER_SCHEMA = '${schema}' ORDER BY 1`;
          assert.deepEqual(await ask(into, schema, restored), [['a_titles'], ['books_ai'], ['z_titles']]);
        });
      });

      it('restores without the right to change the database, which stays as it is', async () => {
        await setUp(
          client,
          `DROP TRIGGER books_ai; DROP VIEW a_titles, z_titles; DROP FUNCTION shout;
           CREATE PROCEDURE note(what VARCHAR(100)) INSERT INTO log VALUES (what);`,
        );
        const script = await dump();
        const { host, port } = mysqlTarget(new URL(process.env.OPENVSDB_TEST_MYSQL!));
        const user = `${source.schema}_w`.slice(-32);
        await withEmptyDatabase(async (_into, { schema }) => {
          await setUp(
            client,
            `ALTER DATABASE \`${schema}\` COLLATE utf8mb4_unicode_ci;
             DROP USER IF EXISTS '${user}'; CREATE USER '${user}' IDENTIFIED BY 'secret';
             GRANT SELECT, INSERT, CREATE, REFERENCES, CREATE ROUTINE, EXECUTE, EVENT ON \`${schema}\`.* TO '${user}'`,
          );
          const limited = new MySqlClient({ host, port, user, database: schema }, 'secret', false);
          try {
            await load(limited, schema, script);
            assert.deepEqual(await ask(limited, schema, "CALL note('x'); SELECT what FROM log WHERE what = 'x'"), [['x']]);
            assert.deepEqual(await ask(limited, schema, 'SELECT @@collation_database'), [['utf8mb4_unicode_ci']]);
          } finally {
            await limited.dispose();
            await setUp(client, `DROP USER '${user}'`);
          }
        });
      });

      it('says what the account may not see', async () => {
        const { host, port } = mysqlTarget(new URL(process.env.OPENVSDB_TEST_MYSQL!));
        const user = `${source.schema}_r`.slice(-32);
        await setUp(
          client,
          `DROP USER IF EXISTS '${user}'; CREATE USER '${user}' IDENTIFIED BY 'secret';
           GRANT SELECT, EXECUTE, SHOW VIEW ON \`${source.schema.replaceAll('_', '\\_')}\`.* TO '${user}'`,
        );
        const limited = new MySqlClient({ host, port, user, database: source.schema }, 'secret', false);
        try {
          const warnings: string[] = [];
          await dumpDatabase(limited, source.schema, async () => undefined, { onWarning: (message) => warnings.push(message) });
          assert.match(warnings[0], /may not be allowed to see all of these in ".*": triggers, events\./);
          assert.match(warnings[1], /^Function "shout" is missing from this file: this account may not read its definition\./);
          assert.match(warnings[2], /^Procedure "clear_log" is missing/);
          // Creating these would fail without the function.
          assert.match(warnings[3], /^View "z_titles" is missing from this file: it needs "shout"/);
          assert.match(warnings[4], /^View "a_titles" is missing from this file: it needs "z_titles"/);
          assert.equal(warnings.length, 5);
        } finally {
          await limited.dispose();
          await setUp(client, `DROP USER '${user}'`);
        }
      });

      it('reads every table at the same moment, whatever isolation level is the default', async () => {
        await setUp(client, 'CREATE TABLE a_money (n INT); INSERT INTO a_money VALUES (100)');
        await setUp(client, 'CREATE TABLE b_money (n INT); INSERT INTO b_money VALUES (0)');
        const committed = withSessions('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        let script = '';
        await dumpDatabase(committed, source.schema, async (text) => {
          if (text.startsWith('INSERT INTO `a_money`')) {
            await setUp(client, 'START TRANSACTION; UPDATE a_money SET n = 0; UPDATE b_money SET n = 100; COMMIT');
          }
          script += text;
        });
        assert.match(script, /INSERT INTO `a_money` \(`n`\) VALUES\n {2}\(100\);/);
        assert.match(script, /INSERT INTO `b_money` \(`n`\) VALUES\n {2}\(0\);/);
      });

      it('says which setting very large values need', async () => {
        await setUp(client, "CREATE TABLE large (b LONGBLOB); INSERT INTO large VALUES (repeat('x', 9000000))");
        const { warnings } = await dumpWithWarnings();
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /^Table "large" has very large values\. .*max_allowed_packet must be at least 19 MB/);
      });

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
