import * as mysql from 'mysql2';
import { classifyStatement } from '../sql/statements';
import { BoundStatement } from '../sql/mutations';
import { ColumnOrigin, RawQueryResult, RawValue, RowUpdate, Scalar, TableInfo } from '../types';
import { DatabaseSession, QueryCancelledError, RunOptions } from './client';
import { StatementExecutor, assertWritable, writeUpdates } from './rowWriter';
import { shortestFloat } from './valueCodec';

const SERVER_STATUS_IN_TRANSACTION = 1;

/** One dedicated MySQL connection. See {@link DatabaseSession}. */
export class MySqlSession implements DatabaseSession {
  readonly dialect = 'mysql' as const;
  private alive = true;
  private inTransaction = false;
  private cancelRequested = false;
  private running = false;
  /** Server status flags sent along with the last result, if any were. */
  private knownStatus: number | undefined;
  /** Rejects whatever is in flight when the connection goes away. */
  private readonly lost: Promise<never>;
  private markLost!: (error: Error) => void;

  private constructor(
    private readonly connection: mysql.Connection,
    private readonly options: mysql.ConnectionOptions,
    readonly readOnly: boolean,
    private readonly onClosed: (session: MySqlSession) => void,
  ) {
    this.lost = new Promise<never>((_, reject) => {
      this.markLost = (error) => {
        if (!this.alive) {
          return;
        }
        this.alive = false;
        this.inTransaction = false;
        reject(error);
        this.onClosed(this);
      };
    });
    this.lost.catch(() => undefined);
    // The driver reports a dropped connection here, not on the running query.
    connection.on('error', (error: Error) => this.markLost(error));
    connection.on('end', () => this.markLost(new Error('The connection to the server was closed.')));
  }

  static async open(
    options: mysql.ConnectionOptions,
    readOnly: boolean,
    onClosed: (session: MySqlSession) => void,
  ): Promise<MySqlSession> {
    const connection = await connect(options);
    const session = new MySqlSession(connection, options, readOnly, onClosed);
    if (readOnly) {
      try {
        await makeReadOnly(connection.promise());
      } catch (error) {
        await session.dispose();
        throw error;
      }
    }
    return session;
  }

  get transactionOpen(): boolean {
    return this.inTransaction;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async run(statement: string, options: RunOptions): Promise<RawQueryResult[]> {
    return this.exclusive(async () => {
      this.knownStatus = undefined;
      try {
        return await Promise.race([this.fetch(statement, options.maxRows), this.lost]);
      } finally {
        await this.refreshTransactionState();
      }
    });
  }

  async *stream(sql: string, params: RawValue[] = []): AsyncIterable<RawValue[]> {
    this.begin();
    const command = this.connection.execute({ sql, values: params.map(toDriverValue), rowsAsArray: true });
    let done = false;
    const ended = new Promise<void>((resolve) => {
      command.on('end', () => {
        done = true;
        resolve();
      });
    });
    const readable = command.stream({ highWaterMark: 500 });
    let floats: number[] = [];
    readable.on('fields', (fields: mysql.FieldPacket[] | undefined) => {
      floats = floatColumns(fields);
    });
    this.lost.catch((error: Error) => readable.destroy(error));

    try {
      for await (const row of readable) {
        yield toRawRow(row as unknown[], floats);
      }
    } catch (error) {
      throw this.cancelRequested ? new QueryCancelledError() : error;
    } finally {
      if (!done && this.alive) {
        // The consumer stopped early: don't pull the rest over the wire.
        await this.killQuery().catch(() => this.connection.destroy());
        await Promise.race([ended, this.lost]).catch(() => undefined);
      }
      this.running = false;
    }
  }

  async applyUpdates(info: TableInfo, updates: RowUpdate[]): Promise<Array<Record<string, Scalar>>> {
    assertWritable(info);
    return this.exclusive(async () => {
      this.knownStatus = undefined;
      const connection = this.connection.promise();
      const nested = this.inTransaction;
      await connection.query(nested ? 'SAVEPOINT openvsdb_edit' : 'START TRANSACTION');
      try {
        const stored = await writeUpdates(mysqlExecutor(connection), info, updates);
        await connection.query(nested ? 'RELEASE SAVEPOINT openvsdb_edit' : 'COMMIT');
        return stored;
      } catch (error) {
        await connection.query(nested ? 'ROLLBACK TO SAVEPOINT openvsdb_edit' : 'ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        await this.refreshTransactionState();
      }
    });
  }

  async cancel(): Promise<void> {
    if (!this.running || !this.alive) {
      return;
    }
    this.cancelRequested = true;
    try {
      await this.killQuery();
    } catch {
      // No second connection to be had. Dropping this one also stops the
      // statement, and the server rolls back whatever was open.
      this.close(new QueryCancelledError('Query cancelled. The connection had to be closed to stop it.'));
    }
  }

  async dispose(): Promise<void> {
    this.close(new Error('The session was closed.'));
  }

  private close(reason: Error): void {
    this.markLost(reason);
    this.connection.destroy();
  }

  private begin(): void {
    if (!this.alive) {
      throw new Error('The connection to the server was closed.');
    }
    if (this.running) {
      throw new Error('This session is still running a query.');
    }
    this.running = true;
    this.cancelRequested = false;
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    this.begin();
    try {
      return await work();
    } catch (error) {
      throw this.cancelRequested && !(error instanceof QueryCancelledError) ? new QueryCancelledError() : error;
    } finally {
      this.running = false;
    }
  }

  /** Run one statement, keeping at most `maxRows` rows of each result set. */
  private fetch(sql: string, maxRows: number): Promise<RawQueryResult[]> {
    // Interrupting a pure read at the limit is free. Anything else might be
    // half way through changing data, so let it finish and drop the surplus.
    const interruptible = classifyStatement(sql, 'mysql').kind === 'read';

    return new Promise((resolve, reject) => {
      const started = performance.now();
      const results: RawQueryResult[] = [];
      let failure: Error | undefined;
      let status: number | undefined;
      let kill: Promise<unknown> | undefined;

      const command = this.connection.query({ sql, rowsAsArray: true });
      command.on('fields', (fields: mysql.FieldPacket[] | undefined) => {
        status = undefined;
        if (fields) {
          results.push({
            statementIndex: 0,
            columns: fields.map((field) => field.name),
            origins: fields.map(originOf),
            rows: [],
            rowCount: 0,
            durationMs: 0,
          });
        }
      });
      command.on('result', (row: unknown) => {
        if (!Array.isArray(row)) {
          const header = row as mysql.ResultSetHeader;
          status = header.serverStatus;
          results.push({
            statementIndex: 0,
            columns: [],
            rows: [],
            rowCount: 0,
            affectedRows: header.affectedRows,
            lastInsertId: header.insertId || undefined,
            durationMs: 0,
          });
          return;
        }
        const current = results[results.length - 1];
        if (current.rows.length < maxRows) {
          current.rows.push(toRawRow(row));
          return;
        }
        current.truncated = true;
        if (interruptible && !kill) {
          // If the kill fails the rows are still drained, only slower.
          kill = this.killQuery().catch(() => undefined);
        }
      });
      command.on('error', (error: Error) => {
        failure = error;
      });
      command.on('end', () => {
        // A late kill must land before the next statement starts.
        void Promise.resolve(kill).then(() => {
          if (failure && !(kill && !this.cancelRequested && isInterrupted(failure))) {
            reject(failure);
            return;
          }
          this.knownStatus = status;
          const durationMs = Math.round(performance.now() - started);
          resolve(results.map((result) => ({ ...result, rowCount: result.rows.length, durationMs })));
        });
      });
    });
  }

  private async killQuery(): Promise<void> {
    const threadId = this.connection.threadId;
    const side = await connect(this.options);
    try {
      await side.promise().query(`KILL QUERY ${Number(threadId)}`);
    } finally {
      side.destroy();
    }
  }

  /**
   * Ask the server instead of parsing SQL: DDL commits implicitly, a deadlock
   * rolls back, and `autocommit=0` opens transactions nobody typed. Statements
   * without rows report it with their result; after others, ask separately.
   */
  private async refreshTransactionState(): Promise<void> {
    if (!this.alive) {
      return;
    }
    if (this.knownStatus !== undefined) {
      this.inTransaction = Boolean(this.knownStatus & SERVER_STATUS_IN_TRANSACTION);
      return;
    }
    try {
      const [header] = await Promise.race([this.connection.promise().query<mysql.ResultSetHeader>('DO 1'), this.lost]);
      this.inTransaction = Boolean(header.serverStatus & SERVER_STATUS_IN_TRANSACTION);
    } catch {
      // Keep the last known state; a lost connection has already reset it.
    }
  }
}

/** The part of a mysql2 promise connection that row writes need. */
type PromiseConnection = ReturnType<mysql.Connection['promise']>;

export function mysqlExecutor(connection: Pick<PromiseConnection, 'execute'>): StatementExecutor {
  const run = (statement: BoundStatement) =>
    connection.execute<mysql.RowDataPacket[][] | mysql.ResultSetHeader>({
      sql: statement.sql,
      values: statement.params.map(toDriverValue),
      rowsAsArray: true,
    });

  return {
    dialect: 'mysql',
    async select(statement) {
      const [rows, fields] = await run(statement);
      const floats = floatColumns(fields);
      return (rows as unknown as unknown[][]).map((row) => toRawRow(row, floats));
    },
    async execute(statement) {
      const [header] = await run(statement);
      return (header as mysql.ResultSetHeader).affectedRows;
    },
  };
}

export async function makeReadOnly(connection: Pick<PromiseConnection, 'query'>): Promise<void> {
  try {
    await connection.query('SET SESSION TRANSACTION READ ONLY');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`This connection is read-only, but the server refused read-only mode: ${reason}`);
  }
}

/** Buffers and big integers in the form mysql2 binds without changing them. */
export function toDriverValue(value: RawValue): string | number | boolean | null | Buffer {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

/** Indexes of FLOAT columns, which the binary protocol returns widened. */
export function floatColumns(fields: mysql.FieldPacket[] | undefined): number[] {
  return (fields ?? []).flatMap((field, index) =>
    (field.columnType ?? field.type) === mysql.Types.FLOAT ? [index] : [],
  );
}

export function toRawRow(row: unknown[], floats: number[] = []): RawValue[] {
  const values = row.map(toRawValue);
  for (const index of floats) {
    const value = values[index];
    if (typeof value === 'number') {
      values[index] = shortestFloat(value);
    }
  }
  return values;
}

function toRawValue(value: unknown): RawValue {
  if (value === undefined || value === null) {
    return null;
  }
  // Spatial values arrive as {x, y} objects.
  return typeof value === 'object' && !(value instanceof Uint8Array) ? JSON.stringify(value) : (value as RawValue);
}

function originOf(field: mysql.FieldPacket): ColumnOrigin | null {
  const schema = field.db ?? field.schema;
  return schema && field.orgTable && field.orgName
    ? { schema, table: field.orgTable, column: field.orgName }
    : null;
}

function isInterrupted(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === 'ER_QUERY_INTERRUPTED';
}

function connect(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection(options);
    connection.connect((error) => {
      if (error) {
        connection.destroy();
        reject(error);
      } else {
        resolve(connection);
      }
    });
  });
}
