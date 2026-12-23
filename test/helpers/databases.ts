import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseClient, DatabaseSession } from '../../src/db/client';
import { MySqlClient } from '../../src/db/mysqlClient';
import { SqliteClient } from '../../src/db/sqliteClient';
import { SqlDialect } from '../../src/sql/identifier';
import { runStatements } from '../../src/sql/scriptRunner';
import { splitStatements } from '../../src/sql/statements';
import { RawQueryResult } from '../../src/types';

/** e.g. mysql://root:secret@127.0.0.1:3306/scratch. The database is wiped. */
const MYSQL_URL = process.env.OPENVSDB_TEST_MYSQL;

export interface TestDatabase {
  dialect: SqlDialect;
  schema: string;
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
  return {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    database: url.pathname.slice(1),
  };
}

async function createMySqlDatabase(url: URL): Promise<TestDatabase> {
  const target = mysqlTarget(url);
  const clients: DatabaseClient[] = [];
  const open = async ({ readOnly = false } = {}) => {
    const client = new MySqlClient(target, decodeURIComponent(url.password), readOnly);
    clients.push(client);
    return client;
  };

  const session = await (await open()).openSession();
  await runScript(session, `DROP DATABASE \`${target.database}\`; CREATE DATABASE \`${target.database}\``);
  await session.dispose();
  return {
    dialect: 'mysql',
    schema: target.database,
    open,
    cleanUp: async () => {
      await Promise.all(clients.map((client) => client.dispose()));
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

/** Run a script in a session of its own. */
export async function setUp(client: DatabaseClient, script: string): Promise<RawQueryResult[]> {
  const session = await client.openSession();
  try {
    return await runScript(session, script);
  } finally {
    await session.dispose();
  }
}
