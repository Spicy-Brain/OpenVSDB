import { spawnSync } from 'node:child_process';
import { SqlDialect } from '../../src/sql/identifier';
import { TestDatabase, mysqlTarget } from './databases';

type RunScript = (target: TestDatabase, script: string) => void;

/** Loads a script the way people do without OpenVSDB; undefined if the client is not installed. */
export function commandLineClient(dialect: SqlDialect): RunScript | undefined {
  if (dialect === 'sqlite') {
    // Some builds come without full-text search.
    return works('sqlite3', [':memory:', 'CREATE VIRTUAL TABLE t USING fts5(a); CREATE VIRTUAL TABLE r USING rtree(i, a, b)'])
      ? (target, script) => run('sqlite3', ['-bail', target.filePath as string], script)
      : undefined;
  }
  const url = new URL(process.env.OPENVSDB_TEST_MYSQL as string);
  const { host, port, user } = mysqlTarget(url);
  const args = [`--host=${host}`, `--port=${port}`, '--protocol=TCP', `--user=${user}`];
  const env = { MYSQL_PWD: decodeURIComponent(url.password) };
  return works('mysql', [...args, '--execute=SELECT 1'], env)
    ? (target, script) => run('mysql', [...args, '--comments', target.schema], script, env)
    : undefined;
}

function works(command: string, args: string[], env = {}): boolean {
  return spawnSync(command, args, { env: { ...process.env, ...env } }).status === 0;
}

function run(command: string, args: string[], input: string, env = {}): void {
  const { status, stderr } = spawnSync(command, args, { input, env: { ...process.env, ...env } });
  if (status !== 0) {
    throw new Error(`${command}: ${String(stderr)}`);
  }
}
