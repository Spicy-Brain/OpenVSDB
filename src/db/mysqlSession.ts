import { setTimeout as delay } from 'node:timers/promises';
import * as mysql from 'mysql2';
import { identifierName, significantTokens } from '../sql/lexer';
import { classifyStatement } from '../sql/statements';
import { ColumnOrigin, RawQueryResult, RawValue, RowUpdate, Scalar, TableInfo } from '../types';
import { DatabaseSession, QueryCancelledError, RunOptions } from './client';
import {
  PromiseConnection,
  assertReadAlike,
  floatColumns,
  makeReadOnly,
  mysqlExecutor,
  toDriverValue,
  toRawRow,
} from './mysqlExecutor';
import { assertWritable, writeUpdates } from './rowWriter';

const SERVER_STATUS_IN_TRANSACTION = 1;
const KILL_TIMEOUT_MS = 1000;
const IDLE_MS = 30_000;
const PING_TIMEOUT_MS = 3000;

/** What mysql2 keeps on a connection but leaves out of its types. */
interface ConnectionInternals {
  /** Status flags of the last reply that carried any; errors do not. */
  serverStatus: number;
  config: { charsetNumber: number };
}

/** One dedicated MySQL connection. See {@link DatabaseSession}. */
export class MySqlSession implements DatabaseSession {
  readonly dialect = 'mysql' as const;
  private inTransaction = false;
  private cancelRequested = false;
  private running = false;
  /** Server status flags after the last statement, unless it failed. */
  private knownStatus: number | undefined;
  private lastUsed = Date.now();
  /** The SQL mode of a read-only session, where nothing can change it. */
  private sqlMode = '';
  /** Why the connection is gone, once it is. */
  private lost: Error | undefined;
  /** What to tell when the connection goes away: everything in flight. */
  private readonly waiting = new Set<(error: Error) => void>();

  private constructor(
    private readonly connection: mysql.Connection,
    private readonly options: mysql.ConnectionOptions,
    readonly readOnly: boolean,
    private readonly onClosed: (session: MySqlSession) => void,
  ) {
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
        session.sqlMode = await makeReadOnly(connection.promise());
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
    return this.lost === undefined;
  }

  async run(statement: string, options: RunOptions): Promise<RawQueryResult[]> {
    assertReadAlike(statement, this.sqlMode);
    return this.exclusive(async () => {
      this.knownStatus = undefined;
      try {
        return await this.unlessLost(this.fetch(statement, options));
      } finally {
        await this.refreshTransactionState();
      }
    });
  }

  async *stream(sql: string, params: RawValue[] = []): AsyncIterable<RawValue[]> {
    assertReadAlike(sql, this.sqlMode);
    this.begin();
    let done = true;
    let ended: Promise<void> = Promise.resolve();
    let stop: (error: Error) => void = () => undefined;
    try {
      await this.checkConnection();
      const command = this.connection.execute({ sql, values: params.map(toDriverValue), rowsAsArray: true });
      done = false;
      ended = new Promise((resolve) => {
        command.on('end', () => {
          done = true;
          resolve();
        });
      });
      // Rows can be large, so only a few wait here.
      const readable = command.stream({ highWaterMark: 16 });
      let floats: number[] = [];
      readable.on('fields', (fields: mysql.FieldPacket[] | undefined) => {
        floats = floatColumns(fields);
      });
      stop = (error) => readable.destroy(error);
      this.waiting.add(stop);

      for await (const row of readable) {
        yield toRawRow(row as unknown[], floats);
      }
    } catch (error) {
      throw this.cancelRequested ? new QueryCancelledError() : error;
    } finally {
      this.waiting.delete(stop);
      if (!done && this.isAlive()) {
        // The consumer stopped early: don't pull the rest over the wire.
        await this.killQuery().catch(() => this.connection.destroy());
        await this.unlessLost(ended).catch(() => undefined);
      }
      this.end();
    }
  }

  async applyUpdates(info: TableInfo, updates: RowUpdate[]): Promise<Array<Record<string, Scalar>>> {
    assertWritable(info);
    const write = async () => {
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
    };
    return this.exclusive(() => this.unlessLost(write()));
  }

  async cancel(): Promise<void> {
    if (!this.running || !this.isAlive()) {
      return;
    }
    this.cancelRequested = true;
    try {
      await this.killQuery();
    } catch {
      // No second connection to be had. Without this one the server rolls back
      // whatever was open, but only once it has finished the statement.
      this.close(
        new QueryCancelledError(
          'The connection was closed, but the server could not be told to stop the query. It may still be running there.',
        ),
      );
    }
  }

  async dispose(): Promise<void> {
    const stopFirst = this.running && this.isAlive();
    this.markLost(new Error('The session was closed.'));
    if (stopFirst) {
      // The server does not notice a closed connection while it runs a statement.
      await Promise.race([this.killQuery().catch(() => undefined), delay(KILL_TIMEOUT_MS, undefined, { ref: false })]);
    }
    this.connection.destroy();
  }

  private close(reason: Error): void {
    this.markLost(reason);
    this.connection.destroy();
  }

  private markLost(reason: Error): void {
    if (this.lost) {
      return;
    }
    this.lost = reason;
    this.inTransaction = false;
    this.waiting.forEach((tell) => tell(reason));
    this.onClosed(this);
  }

  /**
   * The outcome of `work`, or an error as soon as the connection is gone. A
   * Promise.race with one promise for the whole session would keep every
   * result in memory for as long as the session lives.
   */
  private unlessLost<T>(work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.lost) {
        reject(this.lost);
      }
      this.waiting.add(reject);
      void work.then(resolve, reject).finally(() => this.waiting.delete(reject));
    });
  }

  private begin(): void {
    if (!this.isAlive()) {
      throw new Error('The connection to the server was closed.');
    }
    if (this.running) {
      throw new Error('This session is still running a query.');
    }
    this.running = true;
    this.cancelRequested = false;
  }

  private end(): void {
    this.running = false;
    this.lastUsed = Date.now();
  }

  /**
   * After sleep or a change of network a connection can be dead without anyone
   * knowing, and a query would wait for minutes. Only between transactions:
   * giving up on a connection that is just slow would lose what is open on it.
   */
  private async checkConnection(): Promise<void> {
    if (!this.inTransaction && Date.now() - this.lastUsed > IDLE_MS) {
      const answered = this.connection.promise().ping().then(() => true);
      const timeout = delay(PING_TIMEOUT_MS, false, { ref: false });
      if (!(await this.unlessLost(Promise.race([answered, timeout])))) {
        const error = new Error('The connection to the server was lost. Nothing was run; try again to reconnect.');
        this.close(error);
        throw error;
      }
      if (this.cancelRequested) {
        throw new QueryCancelledError();
      }
    }
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    this.begin();
    try {
      await this.checkConnection();
      return await work();
    } catch (error) {
      throw this.cancelRequested && !(error instanceof QueryCancelledError) ? new QueryCancelledError() : error;
    } finally {
      this.end();
    }
  }

  /** Run one statement, keeping at most `maxRows` rows of each result set. */
  private fetch(sql: string, { maxRows, scriptFile }: RunOptions): Promise<RawQueryResult[]> {
    const internals = this.connection as unknown as ConnectionInternals;
    if (scriptFile) {
      // The driver follows SET NAMES and would replace what does not fit.
      internals.config.charsetNumber = mysql.Charsets.UTF8MB4_UNICODE_CI;
    }

    return new Promise((resolve, reject) => {
      const started = performance.now();
      const results: RawQueryResult[] = [];
      let failure: Error | undefined;
      let kill: Promise<unknown> | undefined;

      const command = this.connection.query({ sql, rowsAsArray: true });
      command.on('fields', (fields: mysql.FieldPacket[] | undefined) => {
        if (fields) {
          results.push({
            statementIndex: 0,
            columns: fields.map((field) => field.name),
            origins: fields.map(originOf),
            numeric: fields.map(isNumeric),
            rows: [],
            rowCount: 0,
            durationMs: 0,
          });
        }
      });
      command.on('result', (row: unknown) => {
        if (!Array.isArray(row)) {
          const header = row as mysql.ResultSetHeader;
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
        // If this fails the rows are still drained, only slower.
        kill ??= this.interruptRead(sql).catch(() => undefined);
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
          this.knownStatus = kill ? undefined : internals.serverStatus;
          const durationMs = Math.round(performance.now() - started);
          resolve(results.map((result) => ({ ...result, rowCount: result.rows.length, durationMs })));
        });
      });
    });
  }

  /**
   * Stop the running statement if that is free, as it is for a pure read.
   * Anything else might be half way through changing data, and so might a
   * stored function that a SELECT calls: those have to finish.
   */
  private async interruptRead(sql: string): Promise<void> {
    if (classifyStatement(sql, 'mysql').kind !== 'read') {
      return;
    }
    const called = significantTokens(sql, 'mysql').filter((token, index, tokens) => tokens[index + 1]?.text === '(');
    await this.onSideConnection(async (side) => {
      const [stored] = await side.query<mysql.RowDataPacket[]>(
        `SELECT 1 FROM information_schema.routines
         WHERE ROUTINE_TYPE = 'FUNCTION' AND ROUTINE_SCHEMA <> 'sys' AND ROUTINE_NAME IN (?) LIMIT 1`,
        [['', ...called.map(identifierName)]],
      );
      if (stored.length === 0) {
        await side.query(this.killStatement);
      }
    });
  }

  private async killQuery(): Promise<void> {
    await this.onSideConnection((side) => side.query(this.killStatement));
  }

  private get killStatement(): string {
    return `KILL QUERY ${Number(this.connection.threadId)}`;
  }

  private async onSideConnection(work: (side: PromiseConnection) => Promise<unknown>): Promise<void> {
    const side = await connect(this.options);
    try {
      await work(side.promise());
    } finally {
      side.destroy();
    }
  }

  /**
   * Ask the server instead of parsing SQL: DDL commits implicitly, a deadlock
   * rolls back, and `autocommit=0` opens transactions nobody typed. Results
   * come with the answer, errors do not. GET DIAGNOSTICS, unlike most
   * statements, leaves what SHOW WARNINGS and SHOW ERRORS will say next alone.
   */
  private async refreshTransactionState(): Promise<void> {
    if (!this.isAlive()) {
      return;
    }
    if (this.knownStatus !== undefined) {
      this.inTransaction = Boolean(this.knownStatus & SERVER_STATUS_IN_TRANSACTION);
      return;
    }
    try {
      const answer = this.connection.promise().query<mysql.ResultSetHeader>('GET DIAGNOSTICS @openvsdb = NUMBER');
      const [header] = await this.unlessLost(answer);
      this.inTransaction = Boolean(header.serverStatus & SERVER_STATUS_IN_TRANSACTION);
    } catch {
      // Keep the last known state; a lost connection has already reset it.
    }
  }
}

function originOf(field: mysql.FieldPacket): ColumnOrigin | null {
  const schema = field.db ?? field.schema;
  return schema && field.orgTable && field.orgName
    ? { schema, table: field.orgTable, column: field.orgName }
    : null;
}

/** A YEAR or BIT is no amount, so those do not count. */
function isNumeric(field: mysql.FieldPacket): boolean {
  const { TINY, SHORT, INT24, LONG, LONGLONG, FLOAT, DOUBLE, DECIMAL, NEWDECIMAL } = mysql.Types;
  const type = field.columnType ?? field.type;
  return [TINY, SHORT, INT24, LONG, LONGLONG, FLOAT, DOUBLE, DECIMAL, NEWDECIMAL].some((numeric) => numeric === type);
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
