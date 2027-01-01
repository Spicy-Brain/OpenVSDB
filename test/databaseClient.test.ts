import { strict as assert } from 'assert';
import { parseInputToScalar } from '../media/valueParsing';
import { DatabaseClient, DatabaseSession, QueryCancelledError, RowConflictError } from '../src/db/client';
import { buildTableSelect } from '../src/sql/tableSelect';
import { RowData, TableQuery } from '../src/types';
import { TestDatabase, runScript, setUp, testDatabases } from './helpers/databases';

// The same contract, checked against every engine. MySQL joins in when
// OPENVSDB_TEST_MYSQL points at a scratch database.
/** A WITH clause for the numbers 1 to `count`, as `n` of `numbers`. */
const numbers = (count: number) =>
  `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${count})`;

for (const engine of testDatabases) {
  describe(`DatabaseClient on ${engine.name}`, function () {
    this.timeout(20000);

    let database: TestDatabase;
    let client: DatabaseClient;
    const sqlite = engine.name === 'SQLite';
    const autoId = sqlite ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'BIGINT AUTO_INCREMENT PRIMARY KEY';

    beforeEach(async () => {
      database = await engine.create();
      client = await database.open();
      await setUp(
        client,
        `CREATE TABLE users (
           id ${autoId},
           name VARCHAR(50) NOT NULL,
           email VARCHAR(100) UNIQUE,
           active BOOLEAN NOT NULL DEFAULT 1
         );
         CREATE VIEW active_users AS SELECT * FROM users WHERE active = 1;
         INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.com');
         INSERT INTO users (name, email) VALUES ('Grace', 'grace@example.com');
         INSERT INTO users (name) VALUES ('Alan');`,
      );
    });

    afterEach(() => database.cleanUp());

    const query = (table: string, extra: Partial<TableQuery> = {}): TableQuery => ({
      schema: database.schema,
      table,
      page: 0,
      pageSize: 50,
      ...extra,
    });
    const rowsOf = async (table: string, extra: Partial<TableQuery> = {}): Promise<RowData[]> =>
      (await client.queryTableRows(query(table, extra), 'table')).rows;
    const only = async (table: string, extra: Partial<TableQuery> = {}): Promise<RowData> => {
      const rows = await rowsOf(table, extra);
      assert.equal(rows.length, 1);
      return rows[0];
    };
    const byName = (name: string) => ({ filters: [{ column: 'name', operator: 'eq' as const, value: name }] });
    const update = (table: string, row: RowData, changes: RowData['values'], original = row.values) =>
      client.updateRows({
        schema: database.schema,
        table,
        updates: [{ key: row.key!, changes, original, binary: row.binary }],
      });

    describe('metadata', () => {
      it('lists objects, columns, and keys', async () => {
        assert.deepEqual(
          (await client.listObjects(database.schema)).map((object) => `${object.type}:${object.name}`).sort(),
          ['table:users', 'view:active_users'],
        );
        assert.deepEqual(
          (await client.listColumns(database.schema)).filter((c) => c.table === 'users').map((c) => c.column),
          ['id', 'name', 'email', 'active'],
        );

        const info = await client.getTableInfo(database.schema, 'users', 'table');
        assert.equal(info.readOnly, false);
        assert.deepEqual(info.writableKey, { kind: 'primary', columns: ['id'] });
        const [id, , email, active] = info.columns;
        assert.equal(id.isPrimaryKey && id.isAutoIncrement, true);
        assert.equal(email.isUniqueKey && email.nullable, true);
        assert.equal(active.defaultValue, '1');
      });

      it('treats views as read-only', async () => {
        const info = await client.getTableInfo(database.schema, 'active_users', 'view');
        assert.equal(info.readOnly, true);
        const { rows } = await client.queryTableRows(query('active_users'), 'view');
        assert.equal(rows.length, 3);
        assert.equal(rows[0].key, null);
      });

      it('finds foreign keys in both directions', async () => {
        await setUp(
          client,
          `CREATE TABLE posts (id INTEGER PRIMARY KEY, author ${sqlite ? 'INTEGER' : 'BIGINT'},
             parent INTEGER,
             CONSTRAINT posts_author FOREIGN KEY (author) REFERENCES users (id),
             FOREIGN KEY (parent) REFERENCES posts (id))`,
        );
        const users = await client.getRelations(database.schema, 'users');
        assert.equal(users.references.length, 0);
        assert.deepEqual(
          users.referencedBy.map(({ table, columns }) => ({ table, columns })),
          [{ table: 'posts', columns: [{ local: 'id', foreign: 'author' }] }],
        );

        const posts = await client.getRelations(database.schema, 'posts');
        assert.deepEqual(posts.references.map((link) => link.table).sort(), ['posts', 'users']);
        assert.deepEqual(posts.referencedBy.map((link) => link.columns), [[{ local: 'id', foreign: 'parent' }]]);
      });

      it('does not mistake part of an expression index for a unique key', async () => {
        await setUp(
          client,
          `CREATE TABLE members (tenant INTEGER NOT NULL, email VARCHAR(50) NOT NULL);
           CREATE UNIQUE INDEX members_email ON members (tenant, ${sqlite ? 'lower(email)' : '(lower(email))'});
           INSERT INTO members VALUES (1, 'a@x'), (1, 'b@x');`,
        );
        const info = await client.getTableInfo(database.schema, 'members', 'table');
        // SQLite still has its row id; MySQL has nothing left to go by.
        assert.equal(info.writableKey.kind, sqlite ? 'rowid' : 'none');
      });
    });

    describe('reading', () => {
      it('pages with filters, sorting, and a separate count', async () => {
        const view = {
          pageSize: 2,
          filters: [{ column: 'name', operator: 'neq' as const, value: 'Nobody' }],
          sort: [{ column: 'name', direction: 'asc' as const }],
        };
        assert.deepEqual((await rowsOf('users', view)).map((row) => row.values.name), ['Ada', 'Alan']);
        assert.equal(await client.countTableRows(query('users', view), 'table'), 3);
        assert.equal(await client.countTableRows(query('users', { where: "name = 'Ada' -- me" }), 'table'), 1);
      });

      it('keeps integers past 2^53 exact, as values and as keys', async () => {
        await setUp(
          client,
          `CREATE TABLE big (id BIGINT PRIMARY KEY, note VARCHAR(20));
           INSERT INTO big VALUES (9007199254740992, 'even'), (9007199254740993, 'odd');`,
        );
        const [even, odd] = await rowsOf('big', { sort: [{ column: 'id', direction: 'asc' }] });
        assert.equal(odd.values.id, '9007199254740993');

        await update('big', odd, { note: 'changed' });
        const after = await rowsOf('big', { sort: [{ column: 'id', direction: 'asc' }] });
        assert.deepEqual(after.map((row) => row.values.note), ['even', 'changed']);

        const found = await rowsOf('big', { filters: [{ column: 'id', operator: 'eq', value: even.values.id }] });
        assert.deepEqual(found.map((row) => row.values.note), ['even']);
      });

      it('shows every row once when paging through equal values', async () => {
        await setUp(
          client,
          `CREATE TABLE orders (id INTEGER PRIMARY KEY, status VARCHAR(10));
           INSERT INTO orders ${numbers(1000)} SELECT n, ${sqlite ? "'s' || (n % 3)" : "concat('s', n % 3)"} FROM numbers;`,
        );
        for (const direction of ['asc', 'desc'] as const) {
          const seen = new Set<unknown>();
          for (let page = 0; page < 20; page += 1) {
            for (const row of await rowsOf('orders', { page, sort: [{ column: 'status', direction }] })) {
              seen.add(row.values.id);
            }
          }
          assert.equal(seen.size, 1000);
        }
      });

      it('shows every row once when paging through a filter', async () => {
        // On so few rows MySQL takes the index for one page and not for the next.
        await setUp(
          client,
          `CREATE TABLE few (id INTEGER PRIMARY KEY, a INT, b INT);
           CREATE INDEX by_a ON few (a);
           INSERT INTO few ${numbers(100)} SELECT n, n * 7 % 4, 0 FROM numbers;`,
        );
        for (const view of [{ filters: [{ column: 'a', operator: 'neq' as const, value: 2 }] }, { where: 'a < 3' }]) {
          const pages = [await rowsOf('few', view), await rowsOf('few', { ...view, page: 1 })];
          assert.equal(new Set(pages.flat().map((row) => row.values.id)).size, 75);
        }
      });

      it('pages in the order of an index where there is one', async () => {
        const text = sqlite ? "'k' || n" : "concat('k', n)";
        await setUp(
          client,
          `CREATE TABLE visits (id VARCHAR(20) PRIMARY KEY, shop INT, day INT, state INT, note INT);
           INSERT INTO visits ${numbers(1000)} SELECT ${text}, n % 7, n % 11, n % 2, n % 5 FROM numbers;
           CREATE INDEX by_shop ON visits (shop, day);
           CREATE INDEX by_state ON visits (state, day DESC, shop);
           CREATE INDEX by_note ON visits (note);`,
        );
        const info = await client.getTableInfo(database.schema, 'visits', 'table');
        const session = await client.openSession();
        const by = (column: string, direction: 'asc' | 'desc' = 'asc') => ({ sort: [{ column, direction }] });
        const even = { filters: [{ column: 'state', operator: 'eq' as const, value: 0 }] };
        const views: Array<Partial<TableQuery>> = [
          {},
          even,
          by('shop'),
          by('shop', 'desc'),
          by('note', 'desc'),
          by('state'),
          { sort: [...by('shop').sort, ...by('day').sort] },
          { ...by('day'), ...even },
          { ...by('day', 'desc'), where: 'state = 0' },
          { ...by('shop'), where: 'day > 3' },
          // Only the first of these has an index; SQLite then sorts no more than it has to.
          ...(sqlite ? [{ sort: [...by('note').sort, ...by('day').sort] }] : []),
        ];
        for (const view of views) {
          const seen: Array<RowData['values']> = [];
          for (let page = 0; page < 12; page += 1) {
            const rows = await rowsOf('visits', { ...view, page, pageSize: 90 });
            seen.push(...rows.map((row) => row.values));
          }
          const about = JSON.stringify(view);
          const expected = await client.countTableRows(query('visits', view), 'table');
          assert.equal(seen.length, expected, about);
          assert.equal(new Set(seen.map(({ id }) => id)).size, expected, about);
          for (const { column, direction } of view.sort?.slice(0, 1) ?? []) {
            const values = seen.map((values) => Number(values[column]));
            const sorted = values.toSorted((a, b) => (direction === 'asc' ? a - b : b - a));
            assert.deepEqual(values, sorted, about);
          }

          const { sql, params } = buildTableSelect(client.dialect, info, view, { readOnly: false, page: { page: 0, pageSize: 5 } });
          for await (const step of session.stream(`EXPLAIN ${sqlite ? 'QUERY PLAN' : ''} ${sql}`, params)) {
            assert.doesNotMatch(step.join(' '), /filesort|TEMP B-TREE FOR ORDER BY/, about);
          }
        }
      });

      it('finds %, _, and backslashes as text', async () => {
        await setUp(client, 'CREATE TABLE paths (id INTEGER PRIMARY KEY, name VARCHAR(20))');
        for (const [id, name] of ['a_b', 'axb', '50%', 'C:\\temp', 'a|b'].entries()) {
          await client.insertRow({ schema: database.schema, table: 'paths', values: { id, name } });
        }
        const found = async (operator: 'contains' | 'startsWith' | 'endsWith', value: string) =>
          (await rowsOf('paths', { filters: [{ column: 'name', operator, value }] })).map((row) => row.values.name);
        assert.deepEqual(await found('contains', 'a_b'), ['a_b']);
        assert.deepEqual(await found('endsWith', '%'), ['50%']);
        assert.deepEqual(await found('startsWith', 'C:\\'), ['C:\\temp']);
        assert.deepEqual(await found('contains', '|'), ['a|b']);
      });

      it('stops a query nobody waits for any more, and is usable at once', async () => {
        const slow = query('users', {
          where: sqlite
            ? '(WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n) > 0'
            : 'SLEEP(30) = 0',
        });
        const session = await client.openSession();
        await runScript(session, "BEGIN; INSERT INTO users (name) VALUES ('Draft')");
        const started = Date.now();
        // Without a limit of its own, each would hold a connection for a long time.
        const waiting = [1, 2, 3, 4, 5, 6].map(() => {
          const controller = new AbortController();
          const outcome = assert.rejects(
            client.queryTableRows(slow, 'table', controller.signal),
            (error) => error instanceof QueryCancelledError,
          );
          return { controller, outcome };
        });
        const counting = new AbortController();
        const count = assert.rejects(
          client.countTableRows(slow, 'table', counting.signal),
          (error) => error instanceof QueryCancelledError,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        // A client that is not alive is replaced, and its consoles closed.
        let alive = true;
        const watch = setInterval(() => {
          alive &&= client.isAlive();
        }, 1);
        counting.abort();
        for (const { controller } of waiting) {
          controller.abort();
        }
        assert.equal((await rowsOf('users')).length, 3);
        await Promise.all([count, ...waiting.map(({ outcome }) => outcome)]);
        clearInterval(watch);
        assert.ok(Date.now() - started < 5000);
        assert.equal(alive, true);
        assert.equal(session.transactionOpen, true, 'a console keeps its transaction');

        await assert.rejects(
          client.queryTableRows(query('users'), 'table', AbortSignal.abort()),
          (error) => error instanceof QueryCancelledError,
        );
      });

      it('lists every schema with its tables and views at once', async () => {
        const tree = await client.listTree();
        const own = tree.find((schema) => schema.name === database.schema);
        assert.deepEqual(own?.objects, await client.listObjects(database.schema));
        // Other tests may add and drop databases in between.
        const names = await client.listSchemas();
        assert.deepEqual(
          tree.map((schema) => schema.name).filter((name) => names.includes(name)),
          names.filter((name) => tree.some((schema) => schema.name === name)),
        );
      });
    });

    describe('writing', () => {
      it('inserts with database defaults for whatever is left out', async () => {
        await client.insertRow({ schema: database.schema, table: 'users', values: { name: 'Radia' } });
        const row = await only('users', byName('Radia'));
        assert.equal(row.values.active, 1);
        assert.equal(row.values.email, null);
      });

      it('updates and deletes one row through its key', async () => {
        const ada = await only('users', byName('Ada'));
        await update('users', ada, { name: 'Ada Lovelace', active: false });
        const renamed = await only('users', byName('Ada Lovelace'));
        assert.equal(renamed.values.active, 0);

        await client.deleteRows({ schema: database.schema, table: 'users', keys: [renamed.key!] });
        assert.deepEqual((await rowsOf('users')).map((row) => row.values.name), ['Grace', 'Alan']);
      });

      it('stores the integer that was typed, whatever JavaScript makes of it', async () => {
        await setUp(client, 'CREATE TABLE ids (id INTEGER PRIMARY KEY, author BIGINT); INSERT INTO ids VALUES (1, 5)');
        const info = await client.getTableInfo(database.schema, 'ids', 'table');
        for (const digits of ['175928847299117060', '1234567890123456800']) {
          const author = parseInputToScalar(digits, info.columns[1], 5);
          await update('ids', await only('ids', { filters: [{ column: 'id', operator: 'eq', value: 1 }] }), { author });
          assert.equal((await only('ids', { filters: [{ column: 'author', operator: 'eq', value: author }] })).values.author, digits);

          const id = Number(digits.slice(0, 3));
          // Even as a number, which prints the same digits but is another one. In
          // SQLite only a REAL is read as one, and stays what it is.
          const values = { id, author: sqlite ? author : Number(digits) };
          await client.insertRow({ schema: database.schema, table: 'ids', values });
          const inserted = await only('ids', { filters: [{ column: 'id', operator: 'eq', value: id }] });
          assert.equal(inserted.values.author, digits);
          await client.deleteRows({ schema: database.schema, table: 'ids', keys: [inserted.key!] });
        }
      });

      it('refuses to clear a number that has to have a value', async () => {
        await setUp(client, 'CREATE TABLE stock (id INTEGER PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO stock VALUES (1, 5)');
        const info = await client.getTableInfo(database.schema, 'stock', 'table');
        await assert.rejects(update('stock', await only('stock'), { n: parseInputToScalar('', info.columns[1], 5) }));
        assert.equal((await only('stock')).values.n, 5);
      });

      it('edits and fills tables with a column every object has', async () => {
        for (const [index, name] of ['constructor', '__proto__'].entries()) {
          const quoted = sqlite ? `"${name}"` : `\`${name}\``;
          await setUp(
            client,
            `CREATE TABLE f${index} (id INTEGER PRIMARY KEY, ${quoted} VARCHAR(20), points INTEGER);
             INSERT INTO f${index} VALUES (1, 'McLaren', 3);`,
          );
          const row = await only(`f${index}`);
          assert.deepEqual(Object.entries(row.values), [['id', 1], [name, 'McLaren'], ['points', 3]]);
          await update(`f${index}`, row, { points: 4 }, { points: 3 });
          await update(`f${index}`, row, Object.fromEntries([[name, 'Lotus']]));
          await client.insertRow({ schema: database.schema, table: `f${index}`, values: { id: 2, points: 1 } });
          assert.deepEqual(
            (await rowsOf(`f${index}`)).map((item) => Object.values(item.values)),
            [[1, 'Lotus', 4], [2, null, 1]],
          );
        }
      });

      it('accepts an edit that stores the same value again', async () => {
        const ada = await only('users', byName('Ada'));
        await update('users', ada, { name: 'Ada' });
      });

      it('refuses to overwrite a change it has not shown, and saves nothing', async () => {
        const [ada, grace] = await rowsOf('users', { sort: [{ column: 'id', direction: 'asc' }] });
        await setUp(client, "UPDATE users SET name = 'Someone Else' WHERE name = 'Grace'");
        await assert.rejects(
          client.updateRows({
            schema: database.schema,
            table: 'users',
            updates: [ada, grace].map((row) => ({
              key: row.key!,
              changes: { name: 'Mine' },
              original: { name: row.values.name },
            })),
          }),
          (error: Error) => error instanceof RowConflictError && /is now Someone Else/.test(error.message),
        );
        assert.equal((await rowsOf('users', byName('Mine'))).length, 0);
      });

      it('refuses edits and deletes of rows that are gone', async () => {
        const alan = await only('users', byName('Alan'));
        await setUp(client, "DELETE FROM users WHERE name = 'Alan'");
        await assert.rejects(update('users', alan, { name: 'x' }), /no longer exists/);
        const ada = await only('users', byName('Ada'));
        await assert.rejects(
          client.deleteRows({ schema: database.schema, table: 'users', keys: [ada.key!, alan.key!] }),
          /no longer exists/,
        );
        await only('users', byName('Ada'));
      });

      it('deletes a row together with one that goes along with it', async () => {
        await setUp(
          client,
          `CREATE TABLE tree (id INTEGER PRIMARY KEY, parent INTEGER, FOREIGN KEY (parent) REFERENCES tree (id) ON DELETE CASCADE);
           INSERT INTO tree VALUES (1, NULL), (2, 1), (3, 2), (4, NULL);`,
        );
        const keys = (await rowsOf('tree')).filter((row) => row.values.id !== 4).map((row) => row.key!);
        await client.deleteRows({ schema: database.schema, table: 'tree', keys });
        assert.equal((await only('tree')).values.id, 4);
      });

      it('edits rows with binary keys', async () => {
        await setUp(
          client,
          `CREATE TABLE files (id ${sqlite ? 'BLOB' : 'BINARY(4)'} PRIMARY KEY, name VARCHAR(20), body BLOB);
           INSERT INTO files VALUES (X'00FF10AA', 'old', X'DEAD');`,
        );
        const file = await only('files');
        assert.equal(file.values.id, '0x00ff10aa');
        assert.deepEqual(file.binary, ['id', 'body']);
        await update('files', file, { name: 'new', body: '0xbeef' });
        const changed = await only('files');
        assert.deepEqual(changed.values, { id: '0x00ff10aa', name: 'new', body: '0xbeef' });
        assert.deepEqual(changed.binary, ['id', 'body']);
      });

      it('never writes generated columns', async () => {
        await setUp(
          client,
          `CREATE TABLE boxes (id INTEGER PRIMARY KEY, w INTEGER, area INTEGER GENERATED ALWAYS AS (w * 2) STORED);
           INSERT INTO boxes (id, w) VALUES (1, 2);`,
        );
        await client.insertRow({ schema: database.schema, table: 'boxes', values: { id: 2, w: 5, area: 999 } });
        assert.deepEqual((await rowsOf('boxes')).map((row) => row.values.area), [4, 10]);
      });
    });

    describe('read-only connections', () => {
      it('have the database refuse writes, whoever asks', async () => {
        const readOnly = await database.open({ readOnly: true });
        const info = await readOnly.getTableInfo(database.schema, 'users', 'table');
        assert.match(info.readOnlyReason ?? '', /read-only/);
        await assert.rejects(
          readOnly.insertRow({ schema: database.schema, table: 'users', values: { name: 'x' } }),
          /read-only/,
        );

        const session = await readOnly.openSession();
        await assert.rejects(runScript(session, "INSERT INTO users (name) VALUES ('x')"), /read.?only/i);
        await assert.rejects(runScript(session, 'CREATE TABLE sneaky (id INTEGER)'), /read.?only/i);
        assert.equal((await runScript(session, 'SELECT * FROM users'))[0].rowCount, 3);
      });

      it('take only a condition for the WHERE of a table', async () => {
        const readOnly = await database.open({ readOnly: true });
        const filter = (where: string) => {
          const query = { schema: database.schema, table: 'users', page: 0, pageSize: 5, where };
          return Promise.all([readOnly.queryTableRows(query, 'table'), readOnly.countTableRows(query, 'table')]);
        };
        const [view, count] = await filter("name = 'Ada') OR (name = 'delete'");
        assert.deepEqual([view.rows.length, count], [1, 1]);
        const writing = sqlite ? "id IN (SELECT load_extension('x'))" : "1) INTO OUTFILE '/tmp/openvsdb' -- ";
        await assert.rejects(filter(writing), /does more than read/);
      });

      it('can be asked for per session', async () => {
        const session = await client.openSession({ readOnly: true });
        await assert.rejects(runScript(session, 'DELETE FROM users'), /read.?only/i);
      });
    });

    describe('sessions', () => {
      let session: DatabaseSession;
      beforeEach(async () => {
        session = await client.openSession();
      });

      it('hold a transaction open until told otherwise', async () => {
        await runScript(session, "BEGIN; INSERT INTO users (name) VALUES ('Draft')");
        assert.equal(session.transactionOpen, true);
        assert.equal(client.openTransactionCount(), 1);
        assert.equal((await rowsOf('users')).length, 3, 'uncommitted work is invisible elsewhere');

        await runScript(session, 'ROLLBACK');
        assert.equal(session.transactionOpen, false);
        assert.equal((await rowsOf('users')).length, 3);

        await runScript(session, "BEGIN; INSERT INTO users (name) VALUES ('Kept'); COMMIT");
        assert.equal((await rowsOf('users')).length, 4);
      });

      it('have nothing to lose in a transaction that cannot write', async () => {
        const reader = await database.open({ readOnly: true });
        const reading = await reader.openSession();
        await runScript(reading, 'BEGIN; SELECT * FROM users');
        assert.equal(reading.transactionOpen, true);
        assert.equal(reader.openTransactionCount(), 0);
      });

      it('are refused, not forgotten, when the connection closes meanwhile', async () => {
        const closing = await database.open();
        const opening = assert.rejects(closing.openSession(), /was closed/);
        await closing.dispose();
        await opening;
      });

      it('roll back when closed', async () => {
        await runScript(session, "BEGIN; INSERT INTO users (name) VALUES ('Draft')");
        await session.dispose();
        assert.equal(session.isAlive(), false);
        assert.equal(client.openTransactionCount(), 0);
        assert.equal((await rowsOf('users')).length, 3);
      });

      it('keep the transaction state right after a failed statement', async () => {
        await runScript(session, "BEGIN; INSERT INTO users (name) VALUES ('Draft')");
        await assert.rejects(runScript(session, 'SELECT * FROM nowhere'));
        assert.equal(session.transactionOpen, true);
      });

      it('return rows, counts, and origins', async () => {
        const [inserted, selected] = await runScript(
          session,
          `INSERT INTO users (name) VALUES ('Vint'), ('Bob');
           -- a comment first
           SELECT u.id, name AS label, name || '' AS name, u.id FROM users u ORDER BY u.id`.replace(
            "name || ''",
            sqlite ? "name || ''" : "concat(name, '')",
          ),
        );
        assert.equal(inserted.affectedRows, 2);
        assert.ok(inserted.lastInsertId);
        assert.equal(selected.statementIndex, 1);
        assert.deepEqual(selected.columns, ['id', 'label', 'name', 'id']);
        assert.deepEqual(selected.rows[0], [1, 'Ada', 'Ada', 1]);
        assert.deepEqual(selected.origins, [
          { schema: database.schema, table: 'users', column: 'id' },
          { schema: database.schema, table: 'users', column: 'name' },
          null,
          { schema: database.schema, table: 'users', column: 'id' },
        ]);
      });

      it('report columns even without rows', async () => {
        const [result] = await runScript(session, 'SELECT id, name FROM users WHERE 1 = 0');
        assert.deepEqual(result.columns, ['id', 'name']);
        assert.equal(result.rowCount, 0);
      });

      it('stop at the row limit and stay usable', async () => {
        await runScript(session, 'BEGIN');
        const [limited] = await runScript(
          session,
          'SELECT a.id FROM users a, users b, users c, users d, users e, users f, users g, users h, users i, users j, users k, users l',
          10,
        );
        assert.equal(limited.rowCount, 10);
        assert.equal(limited.truncated, true);
        const [exact] = await runScript(session, 'SELECT * FROM users', 3);
        assert.equal(exact.truncated, undefined);
        assert.equal(session.transactionOpen, true, 'stopping early must not end the transaction');
      });

      it('can be cancelled', async () => {
        const slow = sqlite
          ? 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n'
          : `SELECT sum(u0.id + u23.id) FROM ${Array.from({ length: 24 }, (_, i) => `users u${i}`).join(', ')}`;
        const started = Date.now();
        const running = runScript(session, 'SELECT 1').then(() => session.run(slow, { maxRows: 10 }));
        const outcome = assert.rejects(running, (error) => error instanceof QueryCancelledError);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await session.cancel();
        await outcome;
        assert.ok(Date.now() - started < 5000);
        assert.equal((await rowsOf('users')).length, 3, 'the grid is unaffected');
      });

      it('stream every row, and stop when the reader does', async () => {
        const names: unknown[] = [];
        for await (const [name] of session.stream('SELECT name FROM users WHERE id > ? ORDER BY id', [1])) {
          names.push(name);
        }
        assert.deepEqual(names, ['Grace', 'Alan']);

        for await (const _ of session.stream('SELECT a.id FROM users a, users b, users c, users d, users e, users f')) {
          break;
        }
        assert.equal((await runScript(session, 'SELECT 1 AS one'))[0].rows[0][0], 1);
        await assert.rejects(async () => {
          for await (const _ of session.stream('SELECT * FROM nowhere')) {
            assert.fail('no rows expected');
          }
        });
        assert.equal((await runScript(session, 'SELECT 2 AS two'))[0].rows[0][0], 2);
      });

      it('stream more rows than fit in one batch without losing any', async () => {
        const digits = '(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4)';
        const session = await client.openSession();
        const seen: unknown[] = [];
        for await (const [n] of session.stream(
          `SELECT a.d + 5 * b.d + 25 * c.d + 125 * e.d + 625 * f.d AS n
           FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e, ${digits} f ORDER BY n`,
        )) {
          seen.push(n);
        }
        await session.dispose();
        assert.deepEqual(seen, Array.from({ length: 3125 }, (_, n) => n));
      });

      it('apply edits inside the open transaction and return what was stored', async () => {
        const info = await client.getTableInfo(database.schema, 'users', 'table');
        const ada = await only('users', byName('Ada'));
        const edit = { key: ada.key!, changes: { name: 'Countess' }, original: { name: 'Ada' } };

        await runScript(session, 'BEGIN; SELECT * FROM users');
        assert.deepEqual(await session.applyUpdates(info, [edit]), [{ name: 'Countess' }]);
        assert.equal(session.transactionOpen, true);
        await assert.rejects(session.applyUpdates(info, [edit]), RowConflictError);
        assert.equal(session.transactionOpen, true, 'a refused edit keeps the user’s transaction');
        assert.equal((await runScript(session, "SELECT * FROM users WHERE name = 'Countess'"))[0].rowCount, 1);
        await runScript(session, 'ROLLBACK');
        await only('users', byName('Ada'));

        await session.applyUpdates(info, [edit]);
        assert.equal(session.transactionOpen, false);
        await only('users', byName('Countess'));
      });
    });
  });
}
