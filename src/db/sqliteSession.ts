import { BoundStatement } from '../sql/mutations';
import { RawQueryResult, RawValue, RowUpdate, Scalar, TableInfo } from '../types';
import { DatabaseSession, QueryCancelledError, RunOptions } from './client';
import { StatementExecutor, assertWritable, writeUpdates } from './rowWriter';
import { SqliteProcess } from './sqliteProcess';
import { toScalar } from './valueCodec';

const FETCH_SIZE = 500;

/** One dedicated SQLite connection. See {@link DatabaseSession}. */
export class SqliteSession implements DatabaseSession {
  readonly dialect = 'sqlite' as const;
  private running = false;

  constructor(
    private readonly host: SqliteProcess,
    readonly readOnly: boolean,
    private readonly loadTableInfo: (schema: string, name: string) => Promise<TableInfo>,
  ) {}

  get transactionOpen(): boolean {
    return this.host.transactionOpen;
  }

  isAlive(): boolean {
    return this.host.isAlive();
  }

  async run(statement: string, options: RunOptions): Promise<RawQueryResult[]> {
    return this.exclusive(async () => {
      const started = performance.now();
      const result = await this.host.call({ op: 'run', sql: statement, ...options });
      const durationMs = Math.round(performance.now() - started);
      const producesRows = result.columns.length > 0;
      // SQLite keeps reporting the count of the last change for later statements.
      const changes = /^\s*(insert|update|delete|replace|with)\b/i.test(statement) ? result.changes : 0;
      return [
        {
          statementIndex: 0,
          columns: result.columns,
          rows: result.rows,
          rowCount: result.rows.length,
          durationMs,
          ...(producesRows
            ? { origins: result.origins, ...(result.more ? { truncated: true } : {}) }
            : {
                affectedRows: changes,
                // The same goes for the last id.
                ...(changes > 0 && /^\s*(insert|replace)\b/i.test(statement)
                  ? { lastInsertId: toScalar(result.lastInsertRowid) }
                  : {}),
              }),
        },
      ];
    });
  }

  async *stream(sql: string, params: RawValue[] = []): AsyncIterable<RawValue[]> {
    this.begin();
    try {
      await this.host.call({ op: 'openCursor', sql, params });
      for (;;) {
        const batch = await this.host.call({ op: 'fetch', count: FETCH_SIZE });
        yield* batch.rows;
        if (!batch.more) {
          return;
        }
      }
    } finally {
      this.running = false;
      if (this.isAlive()) {
        await this.host.call({ op: 'closeCursor' }).catch(() => undefined);
      }
    }
  }

  getTableInfo(schema: string, name: string): Promise<TableInfo> {
    return this.exclusive(() => this.loadTableInfo(schema, name));
  }

  async applyUpdates(info: TableInfo, updates: RowUpdate[]): Promise<Array<Record<string, Scalar>>> {
    assertWritable(info);
    return this.exclusive(() =>
      sqliteTransaction(this.host, (executor) => writeUpdates(executor, info, updates)),
    );
  }

  async cancel(): Promise<void> {
    if (this.running && this.isAlive()) {
      void this.host.close(
        new QueryCancelledError(
          this.transactionOpen
            ? 'Query cancelled. The open transaction was rolled back.'
            : 'Query cancelled.',
        ),
      );
    }
  }

  dispose(): Promise<void> {
    return this.host.close(new Error('The session was closed.'));
  }

  private begin(): void {
    if (this.running) {
      throw new Error('This session is still running a query.');
    }
    this.running = true;
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    this.begin();
    try {
      return await work();
    } finally {
      this.running = false;
    }
  }
}

export function sqliteExecutor(host: SqliteProcess): StatementExecutor {
  const run = (statement: BoundStatement) =>
    host.call({ op: 'run', sql: statement.sql, params: statement.params });
  return {
    dialect: 'sqlite',
    select: async (statement) => (await run(statement)).rows,
    execute: async (statement) => (await run(statement)).changes,
  };
}

/** Run `work` as one unit, inside the open transaction if there is one. */
export async function sqliteTransaction<T>(
  host: SqliteProcess,
  work: (executor: StatementExecutor) => Promise<T>,
): Promise<T> {
  const nested = host.transactionOpen;
  const exec = (sql: string) => host.call({ op: 'run', sql });

  // IMMEDIATE takes the write lock up front, so the rows checked before an
  // update cannot change before it runs.
  await exec(nested ? 'SAVEPOINT openvsdb_edit' : 'BEGIN IMMEDIATE');
  try {
    const result = await work(sqliteExecutor(host));
    await exec(nested ? 'RELEASE openvsdb_edit' : 'COMMIT');
    return result;
  } catch (error) {
    if (nested) {
      await exec('ROLLBACK TO openvsdb_edit').catch(() => undefined);
      await exec('RELEASE openvsdb_edit').catch(() => undefined);
    } else if (host.transactionOpen) {
      await exec('ROLLBACK').catch(() => undefined);
    }
    throw error;
  }
}
