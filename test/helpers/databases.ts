import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DatabaseClient, DatabaseSession } from '../../src/db/client';
import { MySqlClient } from '../../src/db/mysqlClient';
import { SqliteClient } from '../../src/db/sqliteClient';
import { SqlDialect } from '../../src/sql/identifier';
import { runStatements } from '../../src/sql/scriptRunner';
import { splitStatements } from '../../src/sql/statements';
import { RawQueryResult } from '../../src/types';

/**
 * e.g. mysql://root:secret@127.0.0.1:3306/scratch. The database is wiped, or
 * used to create scratch_worker0 and so on when test files run in parallel.
 */
const MYSQL_URL = process.env.OPENVSDB_TEST_MYSQL;

export interface TestDatabase {
  dialect: SqlDialect;
  schema: string;
  /** SQLite only. */
  filePath?: string;
  open(options?: { readOnly?: boolean }): Promise<DatabaseClient>;
  cleanUp(): Promise<void>;
}

/** Every database engine available to the tests; MySQL only when configured. */
export const testDatabases: Array<{ name: string; create(): Promise<TestDatabase> }> = [
  { name: 'SQLite', create: createSqliteDatabase },
  ...(MYSQL_URL ? [{ name: 'MySQL', create: () => createMySqlDatabase(new URL(MYSQL_URL)) }] : []),
];

export async function createSqliteDatabase(): Promise<TestDatabase & { filePath: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvsdb-test-'));
  const filePath = path.join(dir, 'test.sqlite');
  fs.writeFileSync(filePath, '');
  const clients: DatabaseClient[] = [];
  return {
    dialect: 'sqlite',
    schema: 'main',
    filePath,
    async open({ readOnly = false } = {}) {
      const client = await SqliteClient.create({ id: 'test', name: 'Test', type: 'sqlite', filePath }, readOnly);
      clients.push(client);
      return client;
    },
    async cleanUp() {
      await Promise.all(clients.map((client) => client.dispose()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function mysqlTarget(url: URL): { host: string; port: number; user: string; database: string } {
  const worker = process.env.MOCHA_WORKER_ID;
  return {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    database: givenDatabase(url) + (worker === undefined ? '' : `_worker${worker}`),
  };
}

function givenDatabase(url: URL): string {
  return url.pathname.slice(1);
}

async function createMySqlDatabase(url: URL): Promise<TestDatabase> {
  const target = mysqlTarget(url);
  const { database } = target;
  const password = decodeURIComponent(url.password);
  const admin = new MySqlClient({ ...target, database: givenDatabase(url) }, password, false);
  await setUp(admin, `DROP DATABASE IF EXISTS \`${database}\`; CREATE DATABASE \`${database}\``);
  const clients: DatabaseClient[] = [];
  return {
    dialect: 'mysql',
    schema: database,
    async open({ readOnly = false } = {}) {
      const client = new MySqlClient(target, password, readOnly);
      clients.push(client);
      return client;
    },
    async cleanUp() {
      await Promise.all(clients.map((client) => client.dispose()));
      if (database !== givenDatabase(url)) {
        await setUp(admin, `DROP DATABASE \`${database}\``);
      }
      await admin.dispose();
    },
  };
}

/** Run a script and fail the test if any statement does. */
export async function runScript(session: DatabaseSession, script: string, maxRows = 1000): Promise<RawQueryResult[]> {
  const outcome = await runStatements(session, splitStatements(script, session.dialect), { maxRows });
  if (outcome.error) {
    throw new Error(`${outcome.error.message}\nin: ${outcome.error.statement.sql}`);
  }
  return outcome.results;
}

/** Run a script to prepare a test. For SQLite in this process, because starting another one takes long. */
export async function setUp(client: DatabaseClient, script: string): Promise<void> {
  if (client instanceof SqliteClient) {
    const db = new DatabaseSync(client['filePath'], { enableDoubleQuotedStringLiterals: true });
    try {
      splitStatements(script, 'sqlite').forEach(({ sql }) => db.exec(sql));
    } finally {
      db.close();
    }
    return;
  }
  await runAlone(client, script);
}

/** Run a script in a session of its own. */
export async function runAlone(client: DatabaseClient, script: string): Promise<RawQueryResult[]> {
  const session = await client.openSession();
  try {
    return await runScript(session, script);
  } finally {
    await session.dispose();
  }
}
