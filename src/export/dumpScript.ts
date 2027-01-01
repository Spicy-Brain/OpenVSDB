import { DatabaseClient, DatabaseSession } from '../db/client';
import { buildTableSelect } from '../sql/tableSelect';
import { RawValue, TableInfo, TableQuery } from '../types';
import { batchedInserts } from './extractors';

export type WriteText = (text: string) => Promise<void>;

export interface ExportOptions {
  onProgress?(message: string): void;
  /** What the user has to know about the file, such as that something is missing from it. */
  onWarning?(message: string): void;
  signal?: AbortSignal;
}

/** A script being written, and the session its contents are read in. */
export interface Script {
  session: DatabaseSession;
  write: WriteText;
  options: ExportOptions;
}

export type TableView = Pick<TableQuery, 'sort' | 'filters' | 'where'>;

/** How to read a column so that its literals store exactly the same values again. */
export interface DumpColumn {
  name: string;
  expression: string;
  literal(value: RawValue): string;
}

export class ExportCancelledError extends Error {
  override readonly name = 'ExportCancelledError';
  constructor() {
    super('Export cancelled.');
  }
}

export function checkCancelled({ signal }: ExportOptions): void {
  if (signal?.aborted) {
    throw new ExportCancelledError();
  }
}

/** Run `work` in a read-only session of its own. Cancelling stops the query it is in. */
export async function withExportSession<T>(
  client: DatabaseClient,
  options: ExportOptions,
  work: (session: DatabaseSession) => Promise<T>,
): Promise<T> {
  const session = await client.openSession({ readOnly: true });
  const cancel = () => void session.cancel();
  options.signal?.addEventListener('abort', cancel);
  try {
    checkCancelled(options);
    const result = await work(session);
    checkCancelled(options);
    return result;
  } catch (error) {
    throw options.signal?.aborted ? new ExportCancelledError() : error;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    await session.dispose();
  }
}

/** One line of comment. A line break in a name must not end it: the rest would run as SQL. */
export function comment(text: string): string {
  // eslint-disable-next-line no-control-regex
  return `-- ${text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')}\n`;
}

/** A statement kept for whoever reads the file, but not run. */
export function commentedOut(sql: string): string {
  return sql.split('\n').map(comment).join('');
}

/** Tell the user, and whoever only has the file. */
export async function warn({ write, options }: Script, message: string): Promise<void> {
  options.onWarning?.(message);
  await write(comment(message));
}

/** `sql` with its delimiter, out of reach of a comment on the last line. */
export function ended(sql: string, delimiter = ';'): string {
  const lastLine = sql.slice(sql.lastIndexOf('\n') + 1);
  return `${sql}${/--|#/.test(lastLine) ? '\n' : ''}${delimiter}\n`;
}

/** What servers and clients accept in one statement, unless they are set up otherwise. */
const DEFAULT_MAX_PACKET = 16 * 1024 * 1024;

/** INSERTs for the rows of a table view. Returns how many rows there were. */
export async function writeRows(
  script: Script,
  info: TableInfo,
  columns: DumpColumn[],
  view: TableView = {},
): Promise<number> {
  const { session, write, options } = script;
  const { sql, params } = buildTableSelect(session.dialect, info, view, {
    expressions: columns.map((column) => column.expression),
    readOnly: session.readOnly,
  });
  const table = { name: info.name, columns: columns.map((column) => column.name) };
  const literal = (value: RawValue, index: number) => columns[index].literal(value);

  let written = 0;
  let largest = 0;
  for await (const batch of batchedInserts(table, session.stream(sql, params), session.dialect, literal)) {
    checkCancelled(options);
    await write(batch.sql);
    written += batch.rows;
    largest = Math.max(largest, Buffer.byteLength(batch.sql));
    options.onProgress?.(`${info.name}: ${written.toLocaleString()} rows`);
  }
  if (session.dialect === 'mysql' && largest > DEFAULT_MAX_PACKET) {
    const needed = Math.ceil(largest / 1024 / 1024) + 1;
    await warn(
      script,
      `Table "${info.name}" has very large values. To load them, max_allowed_packet must be at least ${needed} MB ` +
        'on the server and in the mysql client.',
    );
  }
  return written;
}

/** The rows of a query, or why the database refuses it. */
export async function attempt(
  { session, options }: Script,
  sql: string,
): Promise<{ rows: RawValue[][]; refusal?: Error & { code?: string } }> {
  try {
    return { rows: await query(session, sql) };
  } catch (error) {
    if (options.signal?.aborted || !session.isAlive() || !(error instanceof Error)) {
      throw error;
    }
    return { rows: [], refusal: error };
  }
}

export async function query(session: DatabaseSession, sql: string): Promise<RawValue[][]> {
  const [result] = await session.run(sql, { maxRows: Infinity });
  return result?.rows ?? [];
}

export async function exec(session: DatabaseSession, sql: string): Promise<void> {
  await session.run(sql, { maxRows: 0 });
}
