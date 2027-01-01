import { strict as assert } from 'assert';
import type { ExtensionContext } from 'vscode';
import { SqlDialect } from '../src/sql/identifier';
import { pushHistoryEntry, QueryHistoryEntry, QueryHistoryStore } from '../src/state/queryHistoryStore';

function entry(overrides: Partial<QueryHistoryEntry>): QueryHistoryEntry {
  return {
    connectionId: 'c1',
    connectionName: 'Local',
    sql: 'select 1',
    runAt: '2026-07-16T10:00:00.000Z',
    ok: true,
    ...overrides,
  };
}

function contextWith(entries: QueryHistoryEntry[]): ExtensionContext {
  let saved: unknown = entries;
  const globalState = { get: () => saved, update: async (_key: string, value: unknown) => void (saved = value) };
  return { globalState } as unknown as ExtensionContext;
}

describe('pushHistoryEntry', () => {
  it('prepends the newest entry', () => {
    const next = pushHistoryEntry([entry({ sql: 'select 1' })], entry({ sql: 'select 2' }), 10);
    assert.deepEqual(
      next.map((item) => item.sql),
      ['select 2', 'select 1'],
    );
  });

  it('dedupes a re-run of the same sql on the same connection', () => {
    const existing = [entry({ sql: 'select 1' }), entry({ sql: 'select 2' })];
    const next = pushHistoryEntry(existing, entry({ sql: 'select 2', runAt: '2026-07-16T11:00:00.000Z' }), 10);
    assert.deepEqual(
      next.map((item) => item.sql),
      ['select 2', 'select 1'],
    );
    assert.equal(next[0].runAt, '2026-07-16T11:00:00.000Z');
  });

  it('keeps the same sql on different connections as separate entries', () => {
    const existing = [entry({ sql: 'select 1', connectionId: 'c1' })];
    const next = pushHistoryEntry(existing, entry({ sql: 'select 1', connectionId: 'c2' }), 10);
    assert.equal(next.length, 2);
  });

  it('caps the list length, dropping the oldest', () => {
    const existing = [entry({ sql: 'a' }), entry({ sql: 'b' }), entry({ sql: 'c' })];
    const next = pushHistoryEntry(existing, entry({ sql: 'd' }), 3);
    assert.deepEqual(
      next.map((item) => item.sql),
      ['d', 'a', 'b'],
    );
  });
});

describe('QueryHistoryStore', () => {
  /** What the history keeps of each statement, run on its own. */
  const keptOf = async (statements: string[], dialect: SqlDialect) => {
    const kept: string[] = [];
    for (const sql of statements) {
      const history = new QueryHistoryStore(contextWith([]));
      await history.record(entry({ sql }), dialect);
      kept.push(...(await history.list()).map((item) => item.sql));
    }
    return kept;
  };

  it('leaves out statements with a password in them', async () => {
    const secrets = [
      "CREATE USER 'app'@'%' IDENTIFIED BY 'S3cret'",
      "SELECT 1;\nALTER USER app IDENTIFIED WITH caching_sha2_password\n  BY 'S3cret'",
      "CREATE USER app /*!80000 IDENTIFIED BY 'S3cret' */",
      "GRANT ALL ON shop.* TO app IDENTIFIED BY PASSWORD '*2470C0C0'",
      "SET PASSWORD FOR 'app'@'%' = 'S3cret'",
      "SET PASSWORD = 'S3cret'",
      "SET PASSWORD FOR app = PASSWORD('S3cret')",
      "CHANGE REPLICATION SOURCE TO SOURCE_USER = 'r', SOURCE_PASSWORD='S3cret'",
      "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (USER 'r', PASSWORD 'S3cret')",
      "UPDATE users SET `password` = 'S3cret'",
    ];
    assert.deepEqual(await keptOf(secrets, 'mysql'), []);
    const quoted = [`UPDATE users SET "password" = 'S3cret'`, "UPDATE users SET [password] = 'S3cret'"];
    assert.deepEqual(await keptOf(quoted, 'sqlite'), []);
  });

  it('keeps queries that only mention one', async () => {
    const queries = [
      "SELECT password, name FROM users WHERE name = 'app'",
      "SELECT * FROM jobs WHERE name = 'reset password'",
      "SELECT * FROM notifications WHERE type = 'App\\\\Notifications\\\\ResetPassword'",
      "SHOW COLUMNS FROM users LIKE 'password'",
      "SELECT * FROM users WHERE password = ''",
      "SELECT * FROM columns WHERE name IN ('email', 'password', 'x') -- identified by 'name'",
    ];
    assert.deepEqual(await keptOf(queries, 'mysql'), queries);
    const quoted = ['SELECT "id", "email", "password" FROM "users"', `SELECT "password", 'x' FROM "users"`];
    assert.deepEqual(await keptOf(quoted, 'sqlite'), quoted);
  });

  it('never drops what is in it already', async () => {
    const old = entry({ sql: "UPDATE users SET password = 'S3cret'" });
    const history = new QueryHistoryStore(contextWith([old]));
    await history.record(entry({ sql: 'SELECT 2' }), 'mysql');
    assert.deepEqual((await history.list()).at(-1), old);
  });
});
