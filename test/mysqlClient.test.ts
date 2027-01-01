import { strict as assert } from 'assert';
import * as net from 'node:net';
import * as mysql from 'mysql2/promise';
import { parseInputToScalar } from '../media/valueParsing';
import { ConsoleSession } from '../src/console/consoleSession';
import { DatabaseClient, QueryCancelledError, RowConflictError } from '../src/db/client';
import { MySqlClient } from '../src/db/mysqlClient';
import { splitStatements } from '../src/sql/statements';
import { RowData, Scalar, TableQuery } from '../src/types';
import { TestDatabase, mysqlTarget, runAlone, setUp, testDatabases } from './helpers/databases';

const engine = testDatabases.find(({ name }) => name === 'MySQL');

// What is particular to MySQL; everything both engines share is covered by
// databaseClient.test.ts.
(engine ? describe : describe.skip)('MySqlClient', function () {
  this.timeout(30_000);

  let database: TestDatabase;
  let client: DatabaseClient;

  beforeEach(async () => {
    database = await engine!.create();
    client = await database.open();
  });

  afterEach(() => database.cleanUp());

  const query = (table: string, extra: Partial<TableQuery> = {}): TableQuery => ({
    schema: database.schema,
    table,
    page: 0,
    pageSize: 50,
    ...extra,
  });
  const rowsOf = async (table: string, extra: Partial<TableQuery> = {}) =>
    (await client.queryTableRows(query(table, extra), 'table')).rows;
  const valuesOf = async (sql: string) => (await runAlone(client, sql))[0].rows;
  const edit = (table: string, row: RowData, changes: Record<string, Scalar>) =>
    client.updateRows({
      schema: database.schema,
      table,
      updates: [{ key: row.key!, changes, original: row.values, binary: row.binary }],
    });

  describe('values', () => {
    const types: Array<[type: string, ...literals: string[]]> = [
      ['BIT(1)', "b'1'", "b'0'"],
      ['BIT(8)', '49', '1', '0'],
      ['BIT(64)', '0xFFFFFFFFFFFFFFFF', '0x8000000000000000', '1'],
      ['FLOAT', '1.1', '123456.789', '16777216', '3.4e38'],
      ['FLOAT(7,2)', '12345.67', '1.5'],
      ['DOUBLE', '0.1', '0.30000000000000004'],
      ['DECIMAL(36,18)', '5', '5.000000000000000001'],
      ['BIGINT UNSIGNED', '18446744073709551615', '18446744073709551614', '1'],
      ['YEAR', '0', "'2000'", "'2024'"],
      ['BINARY(2)', "X'0100'", "X'FFFE'"],
      ['DATETIME(6)', "'2024-01-01 00:00:00.000001'", "'2024-01-01 00:00:00'"],
      ['TIME', "'-00:00:01'", "'100:00:00'"],
      ['VARCHAR(20)', "'0x41'", "'a_b'"],
      ['JSON', '\'{"b": 1.0, "a": [null]}\'', '\'"text"\'', "'5'"],
    ];

    for (const [type, ...literals] of types) {
      it(`of type ${type} are found, and written back unchanged`, async () => {
        await setUp(
          client,
          `CREATE TABLE plain (id INT PRIMARY KEY, v ${type}, note VARCHAR(20));
           INSERT INTO plain VALUES ${literals.map((literal, id) => `(${id}, ${literal}, 'x')`).join(', ')};`,
        );
        const rows = await rowsOf('plain');
        const stored = async () => [
          await valuesOf('SELECT id, HEX(CAST(v AS BINARY)) FROM plain ORDER BY id'),
          (await rowsOf('plain')).map(({ values }) => values.v),
        ];
        const before = await stored();
        for (const row of rows) {
          const filter = { column: 'v', value: row.values.v, binary: row.binary?.includes('v') };
          const ids = async (operator: 'eq' | 'neq') =>
            (await rowsOf('plain', { filters: [{ ...filter, operator }] })).map(({ values }) => values.id);
          assert.deepEqual(await ids('eq'), [row.values.id]);
          assert.deepEqual(await ids('neq'), rows.map(({ values }) => values.id).filter((id) => id !== row.values.id));

          await edit('plain', row, { v: null });
          await edit('plain', { ...row, values: { ...row.values, v: null } }, { v: row.values.v });
        }
        assert.deepEqual(await stored(), before);

        if (type === 'JSON') {
          return;
        }
        await setUp(
          client,
          `CREATE TABLE keyed (v ${type}, part INT, note VARCHAR(40), PRIMARY KEY (v, part));
           INSERT INTO keyed SELECT v, 1, note FROM plain;`,
        );
        for (const row of await rowsOf('keyed')) {
          await edit('keyed', row, { note: String(row.values.v) });
        }
        const keyed = await rowsOf('keyed');
        assert.deepEqual(keyed.map((row) => row.values.note), keyed.map((row) => String(row.values.v)));
        await client.deleteRows({ schema: database.schema, table: 'keyed', keys: [keyed[0].key!] });
        assert.deepEqual((await rowsOf('keyed')).map((row) => row.values), keyed.slice(1).map((row) => row.values));
      });
    }

    it('of a JSON column are also found by the plain text of a string', async () => {
      await setUp(client, `CREATE TABLE plain (id INT PRIMARY KEY, v JSON); INSERT INTO plain VALUES (1, '"abc"'), (2, '5')`);
      for (const [value, id] of [['abc', 1], ['"abc"', 1], ['5', 2]] as const) {
        const rows = await rowsOf('plain', { filters: [{ column: 'v', operator: 'eq', value }] });
        assert.deepEqual(rows.map((row) => row.values.id), [id]);
      }
    });

    it('are stored exactly after an edit of the same column with a shorter number', async () => {
      await setUp(
        client,
        'CREATE TABLE accounts (id INT PRIMARY KEY, balance DECIMAL(36,18), flags BIT(8)); INSERT INTO accounts (id) VALUES (1)',
      );
      const info = await client.getTableInfo(database.schema, 'accounts', 'table');
      const session = await client.openSession();
      let original: Scalar = null;
      for (const text of ['5', '2.234567890123456789', '0.5', '123456789012345678.12']) {
        const balance = parseInputToScalar(text, info.columns[1]);
        const [stored] = await session.applyUpdates(info, [
          { key: { kind: 'primary', values: { id: 1 } }, changes: { balance }, original: { balance: original } },
        ]);
        assert.equal(Number(String(stored.balance).replace(text, '')), 0, `${text} became ${stored.balance}`);
        original = stored.balance;
      }
      for (const [text, bits] of [['49', '0x31'], ['0x32', '0x32'], ['7', '0x07']]) {
        await edit('accounts', (await rowsOf('accounts'))[0], { flags: parseInputToScalar(text, info.columns[2]) });
        assert.equal((await rowsOf('accounts'))[0].values.flags, bits);
      }
    });

    it('can be edited in query results, where FLOAT is shown rounded', async () => {
      await setUp(client, 'CREATE TABLE m (id INT PRIMARY KEY, f FLOAT); INSERT INTO m VALUES (1, 123456.789), (2, 16777216)');
      const console = new ConsoleSession(async () => client, () => undefined);
      const run = await console.run(splitStatements(`SELECT * FROM ${database.schema}.m`, 'mysql'), { maxRows: 10 });
      assert.deepEqual(run.results[0].result.rows, [[1, 123457], [2, 16777200]]);
      await console.applyEdits(run.id, 0, [{ rowIndex: 0, changes: { 1: 1.5 } }]);
      await setUp(client, 'UPDATE m SET f = 16777300 WHERE id = 2');
      await assert.rejects(
        console.applyEdits(run.id, 0, [{ rowIndex: 1, changes: { 1: 1.5 } }]),
        (error) => error instanceof RowConflictError,
      );
      await console.dispose();
      assert.deepEqual((await rowsOf('m')).map((row) => row.values.f), [1.5, 16777300]);
    });

    it('take now() in a TIMESTAMP as this moment, wherever this computer is', async () => {
      await setUp(client, 'CREATE TABLE seen (id INT PRIMARY KEY, at TIMESTAMP NULL); INSERT INTO seen VALUES (1, NULL)');
      const info = await client.getTableInfo(database.schema, 'seen', 'table');
      const zone = process.env.TZ;
      process.env.TZ = 'America/New_York';
      try {
        const at = parseInputToScalar('now()', info.columns[1]);
        await edit('seen', (await rowsOf('seen'))[0], { at });
        await client.insertRow({ schema: database.schema, table: 'seen', values: { id: 2, at } });
        assert.equal((await rowsOf('seen', { filters: [{ column: 'at', operator: 'lte', value: at }] })).length, 2);
      } finally {
        if (zone === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = zone;
        }
      }
      const ages = await valuesOf('SELECT ABS(TIMESTAMPDIFF(SECOND, at, CURRENT_TIMESTAMP)) FROM seen');
      assert.ok(ages.flat().every((seconds) => Number(seconds) < 10), String(ages));
    });
  });

  describe('tables without transactions', () => {
    beforeEach(() =>
      setUp(
        client,
        `CREATE TABLE notes (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE) ENGINE=MyISAM;
         INSERT INTO notes VALUES (1, 'a'), (2, 'b'), (3, 'c');`,
      ),
    );
    const save = (rows: RowData[], names: string[]) =>
      client.updateRows({
        schema: database.schema,
        table: 'notes',
        updates: rows.map((row, index) => ({ key: row.key!, changes: { name: names[index] }, original: row.values })),
      });
    const byId = () => rowsOf('notes', { sort: [{ column: 'id', direction: 'asc' }] });
    const names = async () => (await byId()).map((row) => row.values.name);

    it('are not touched if any row of a batch is not as it was', async () => {
      const rows = await byId();
      await setUp(client, "UPDATE notes SET name = 'someone' WHERE id = 2");
      await assert.rejects(save(rows, ['x', 'y', 'z']), /is now someone\. Nothing was saved\.$/);
      assert.deepEqual(await names(), ['a', 'someone', 'c']);

      await setUp(client, 'DELETE FROM notes WHERE id = 3');
      const keys = rows.map((row) => row.key!);
      await assert.rejects(
        client.deleteRows({ schema: database.schema, table: 'notes', keys }),
        /no longer exists\. Nothing was saved\.$/,
      );
      assert.deepEqual(await names(), ['a', 'someone']);
    });

    it('are said to be changed when a later row fails', async () => {
      const rows = await byId();
      await assert.rejects(save(rows, ['x', 'c', 'z']), /Duplicate entry.*'\. The rows before it are already saved/);
      assert.deepEqual(await names(), ['x', 'b', 'c']);

      await setUp(client, 'ALTER TABLE notes ENGINE=InnoDB');
      await assert.rejects(save(await byId(), ['y', 'c', 'z']), /Duplicate entry .* for key '[^']*'$/);
      assert.deepEqual(await names(), ['x', 'b', 'c']);
    });
  });

  it('knows where a text ends in the WHERE of a read-only connection', async () => {
    await setUp(client, "CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(20)); INSERT INTO t VALUES (1, 'C:\\\\new')");
    const reader = (await database.open({ readOnly: true })) as MySqlClient;
    // As if it were the server's own; that setting is not for tests to change.
    reader['pool'].on('connection', (connection) => connection.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'"));
    const read = (where: string) => reader.queryTableRows(query('t', { where }), 'table');
    assert.equal((await read("name = 'C:\\new'")).rows.length, 1);
    await assert.rejects(read("name = '\\') UNION SELECT 1, 2 INTO OUTFILE '/tmp/x' FROM t WHERE (1"), /a backslash does not escape/);
  });

  describe('pooled connections', () => {
    it('are not handed on while a kill for their last query is under way', async () => {
      await setUp(client, 'CREATE TABLE t (id INT PRIMARY KEY); INSERT INTO t VALUES (1)');
      const driver = require('mysql2/promise') as {
        createConnection(options: mysql.ConnectionOptions): Promise<{ query(sql: string): Promise<unknown> }>;
      };
      const { createConnection } = driver;
      let kills = 0;
      driver.createConnection = async (options) => {
        const side = await createConnection(options);
        const query = side.query.bind(side);
        side.query = async (sql) => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          kills += 1;
          return query(sql);
        };
        return side;
      };
      try {
        const controller = new AbortController();
        const stopped = assert.rejects(
          client.queryTableRows(query('t', { where: 'SLEEP(0.15) = 0' }), 'table', controller.signal),
          (error) => error instanceof QueryCancelledError,
        );
        setTimeout(() => controller.abort(), 50);
        await stopped;
        // As many as the pool has connections, so one of them gets the connection of the stopped query.
        const next = await Promise.all([1, 2, 3, 4, 5].map(() => rowsOf('t', { where: 'SLEEP(0.5) = 0' })));
        assert.equal(kills, 1);
        assert.deepEqual(
          next.map((rows) => rows.length),
          [1, 1, 1, 1, 1],
        );
      } finally {
        driver.createConnection = createConnection;
      }
    });

    it('are replaced when the network has silently dropped them', async () => {
      const target = mysqlTarget(new URL(process.env.OPENVSDB_TEST_MYSQL!));
      const sockets: net.Socket[] = [];
      let dead = 0;
      const proxy = net.createServer((near) => {
        const index = sockets.length;
        const far = net.connect(target.port, target.host);
        sockets.push(near);
        near.on('data', (data) => index >= dead && far.write(data));
        far.on('data', (data) => index >= dead && near.write(data));
        near.on('error', () => undefined).on('close', () => far.destroy());
        far.on('error', () => undefined).on('close', () => near.destroy());
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const { port } = proxy.address() as net.AddressInfo;
      const password = decodeURIComponent(new URL(process.env.OPENVSDB_TEST_MYSQL!).password);
      const remote = new MySqlClient({ ...target, host: '127.0.0.1', port }, password, false);
      const { now } = Date;
      try {
        await Promise.all([1, 2, 3].map(() => remote.listObjects(database.schema)));
        dead = sockets.length;
        assert.ok(dead > 1);
        // The computer slept for a while.
        Date.now = () => now() + 60_000;
        const started = performance.now();
        await remote.listObjects(database.schema);
        assert.ok(performance.now() - started < 5000);
      } finally {
        Date.now = now;
        sockets.forEach((socket) => socket.destroy());
        await remote.dispose();
        proxy.close();
      }
    });

    it('serve the whole tree with one query', async () => {
      await setUp(client, 'CREATE TABLE t (id INT PRIMARY KEY); CREATE VIEW v AS SELECT * FROM t');
      let queries = 0;
      (client as MySqlClient)['pool'].on('acquire', () => {
        queries += 1;
      });
      const tree = await client.listTree();
      assert.equal(queries, 1);
      assert.deepEqual(
        tree.find(({ name }) => name === database.schema)?.objects.map(({ type, name }) => `${type} ${name}`),
        ['table t', 'view v'],
      );
      assert.equal(tree.some(({ name }) => name === 'mysql' || name === 'information_schema'), false);
    });
  });
});
