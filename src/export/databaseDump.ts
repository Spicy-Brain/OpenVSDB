import { DatabaseClient } from '../db/client';
import { ExportOptions, WriteText, withExportSession } from './dumpScript';
import { dumpMySql, dumpMySqlTable } from './mysqlDump';
import { dumpSqlite, dumpSqliteTable } from './sqliteDump';
import { ExportTarget } from './tableSource';

/**
 * Write one schema as a script that recreates it in an empty database of any
 * name. Everything is read from a single snapshot, so tables agree with each
 * other even while the database is being written to. Whatever a script cannot
 * hold is reported through `options.onWarning`.
 */
export async function dumpDatabase(
  client: DatabaseClient,
  schema: string,
  write: WriteText,
  options: ExportOptions = {},
): Promise<void> {
  const dump = client.dialect === 'mysql' ? dumpMySql : dumpSqlite;
  await withExportSession(client, options, (session) => dump({ session, write, options }, client, schema));
}

/**
 * Write one table with the rows its view shows; of a view, only the rows.
 * Returns how many rows there were.
 */
export async function dumpTable(
  client: DatabaseClient,
  target: Omit<ExportTarget, 'page' | 'pageSize'>,
  write: WriteText,
  options: ExportOptions = {},
): Promise<number> {
  const dump = client.dialect === 'mysql' ? dumpMySqlTable : dumpSqliteTable;
  return withExportSession(client, options, (session) => dump({ session, write, options }, client, target));
}
