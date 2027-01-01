import { DatabaseSync, StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { isSpace, readToken } from '../sql/lexer';
import { ColumnOrigin, RawValue } from '../types';

/**
 * Runs in a child process that owns one SQLite connection. `node:sqlite` is
 * synchronous and cannot be interrupted, so in the extension host a slow query
 * would freeze every extension. Here it only blocks this process, and
 * cancelling is killing it: SQLite rolls the open transaction back.
 */
export type HostRequest =
  | { op: 'open'; filePath: string; readOnly: boolean }
  /** Run one statement, returning at most `maxRows` rows. See {@link RunOptions.scriptFile}. */
  | { op: 'run'; sql: string; params?: RawValue[]; maxRows?: number; scriptFile?: boolean }
  | { op: 'openCursor'; sql: string; params?: RawValue[] }
  | { op: 'fetch'; count: number }
  | { op: 'closeCursor' }
  /** Close the database and end the process. */
  | { op: 'close' };

export interface HostResult {
  /** Empty for statements that do not produce rows. */
  columns: string[];
  origins: Array<ColumnOrigin | null>;
  rows: RawValue[][];
  /** More rows existed than were asked for. */
  more: boolean;
  changes: number;
  lastInsertRowid: RawValue;
  transactionOpen: boolean;
}

export type HostReply =
  | { id: number; ok: true; result: HostResult }
  | { id: number; ok: false; message: string; errcode?: number; transactionOpen: boolean };

type BindValue = null | number | bigint | string | Uint8Array;

/** Rows of one fetch may take this much memory, give or take the last one. */
const FETCH_BYTES = 1024 * 1024;

let db: DatabaseSync | undefined;
let cursor: Iterator<unknown> | undefined;

function handle(request: HostRequest): HostResult {
  switch (request.op) {
    case 'open':
      db = new DatabaseSync(request.filePath, {
        readOnly: request.readOnly,
        // SQLite's own default. Existing views and triggers rely on it.
        enableDoubleQuotedStringLiterals: true,
      });
      db.exec('PRAGMA busy_timeout = 2000');
      // The file is only read on first use; fail now if it is not a database.
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      return reply({});

    case 'run': {
      allowSchemaWrites(request.scriptFile ?? false);
      const statement = prepare(request.sql);
      const params = (request.params ?? []).map(toBindValue);
      const columns = statement.columns();
      if (columns.length === 0) {
        const { changes, lastInsertRowid } = statement.run(...params);
        return reply({ changes: Number(changes), lastInsertRowid: toRawValue(lastInsertRowid) });
      }
      const iterator = statement.iterate(...params) as Iterator<unknown>;
      const { rows, more: unread } = take(iterator, request.maxRows ?? Infinity);
      const more = unread && !iterator.next().done;
      iterator.return?.();
      return reply({ ...describe(statement), rows, more });
    }

    case 'openCursor': {
      cursor?.return?.();
      const statement = prepare(request.sql);
      cursor = statement.iterate(...(request.params ?? []).map(toBindValue)) as Iterator<unknown>;
      return reply(describe(statement));
    }

    case 'fetch': {
      if (!cursor) {
        throw new Error('No open cursor.');
      }
      return reply(take(cursor, request.count, FETCH_BYTES));
    }

    case 'closeCursor':
      cursor?.return?.();
      cursor = undefined;
      return reply({});

    case 'close':
      return shutDown();
  }
}

/** Closing merges what is in the -wal file into the database; being killed does not. */
function shutDown(): never {
  db?.close();
  process.exit(0);
}

/** Newer versions of Node refuse what `sqlite3 .dump` writes to recreate virtual tables. */
function allowSchemaWrites(allowed: boolean): void {
  (db as { enableDefensive?(active: boolean): void } | undefined)?.enableDefensive?.(!allowed);
}

function prepare(sql: string): StatementSync {
  if (!db) {
    throw new Error('The database is not open.');
  }
  const statement = db.prepare(sql);
  // SQLite only looks at the first statement and says nothing about the rest.
  const ignored = nextStatement(sql, statement.sourceSQL.length);
  if (ignored !== undefined) {
    throw new Error(
      `Only one statement can run at a time, and another one follows it: "${sql.slice(ignored, ignored + 80)}". ` +
        'Nothing was run.',
    );
  }
  // Integers past 2^53 throw as numbers, and rows as objects would lose all but
  // the last of several columns with the same name.
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  return statement;
}

/** Where anything but comments and empty statements starts, from `pos` on. */
function nextStatement(sql: string, pos: number): number | undefined {
  while (pos < sql.length) {
    if (isSpace(sql[pos]) || sql[pos] === ';') {
      pos += 1;
      continue;
    }
    const token = readToken(sql, pos, 'sqlite');
    if (token.kind !== 'comment') {
      return pos;
    }
    pos = token.end;
  }
  return undefined;
}

function describe(statement: StatementSync): Pick<HostResult, 'columns' | 'origins'> {
  const columns = statement.columns();
  return {
    columns: columns.map((column) => column.name),
    origins: columns.map((column) =>
      column.database && column.table && column.column
        ? { schema: column.database, table: column.table, column: column.column }
        : null,
    ),
  };
}

/**
 * The next `count` rows, or fewer once they take `bytes`. Leaves the iterator
 * right behind them, so `more` only says that the end was not reached yet:
 * looking would use up a row.
 */
function take(iterator: Iterator<unknown>, count: number, bytes = Infinity): Pick<HostResult, 'rows' | 'more'> {
  const rows: RawValue[][] = [];
  let size = 0;
  while (rows.length < count && size < bytes) {
    const next = iterator.next();
    if (next.done) {
      return { rows, more: false };
    }
    const row = (next.value as unknown[]).map(toRawValue);
    rows.push(row);
    for (const value of row) {
      size += typeof value === 'string' || value instanceof Uint8Array ? value.length : 8;
    }
  }
  return { rows, more: true };
}

function reply(result: Partial<HostResult>): HostResult {
  return {
    columns: [],
    origins: [],
    rows: [],
    more: false,
    changes: 0,
    lastInsertRowid: null,
    transactionOpen: db?.isTransaction ?? false,
    ...result,
  };
}

function toRawValue(value: unknown): RawValue {
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value;
  }
  return (value ?? null) as RawValue;
}

function toBindValue(value: RawValue): BindValue {
  if (typeof value === 'boolean') {
    return value ? 1n : 0n;
  }
  // JS numbers bind as REAL, which would store 5 as 5.0 in an untyped column.
  // Integers past 2^53 travel as bigint or text, so a number that large was REAL.
  return typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;
}

process.on('message', (message: { id: number; request: HostRequest }) => {
  let answer: HostReply;
  try {
    answer = { id: message.id, ok: true, result: handle(message.request) };
  } catch (error) {
    answer = {
      id: message.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      errcode: (error as { errcode?: number }).errcode,
      transactionOpen: db?.isOpen ? db.isTransaction : false,
    };
  }
  process.send?.(answer);
});

// The extension host is gone: leave nothing behind holding a lock.
process.on('disconnect', shutDown);

// While a query runs nothing above can, so after a crash of the extension host
// it would go on until it is done. This thread notices.
new Worker(
  `setInterval(() => {
    try {
      process.kill(${process.ppid}, 0);
    } catch (error) {
      if (error.code === 'ESRCH') {
        process.kill(process.pid, 'SIGKILL');
      }
    }
  }, 2000)`,
  { eval: true, execArgv: [] },
).unref();
