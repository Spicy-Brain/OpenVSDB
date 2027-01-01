import { SqlDialect } from '../sql/identifier';
import {
  DbObject,
  DeleteRowsRequest,
  InsertRowRequest,
  RawQueryResult,
  RawValue,
  RowKey,
  RowUpdate,
  Scalar,
  SchemaNode,
  TableInfo,
  TableQuery,
  TableQueryResult,
  TableRelations,
  UpdateRowsRequest,
} from '../types';

export interface SessionOptions {
  /** Have the database refuse writes, whatever the connection allows. */
  readOnly?: boolean;
  /** Called once when the session ends, whether asked to or not. */
  onClosed?(): void;
}

export interface RunOptions {
  /** Stop fetching after this many rows per result set. */
  maxRows: number;
  /**
   * The statement comes from a script file. It is sent as the UTF-8 it was
   * read as, whatever the script's `SET NAMES` says, and may do what dumps do
   * to recreate virtual tables, just as in the command-line clients.
   */
  scriptFile?: boolean;
}

/**
 * One dedicated database connection. Transactions, `USE`, and session
 * variables belong to a session, so anything that runs user-written SQL gets
 * its own and never shares one with the grids.
 */
export interface DatabaseSession {
  readonly dialect: SqlDialect;
  readonly readOnly: boolean;
  /** Whether a transaction was open after the last {@link run}. */
  readonly transactionOpen: boolean;

  /** False once the connection is gone; open a new session then. */
  isAlive(): boolean;

  /** Run exactly one statement. */
  run(statement: string, options: RunOptions): Promise<RawQueryResult[]>;

  /** Rows of one query, fetched as they are consumed. */
  stream(sql: string, params?: RawValue[]): AsyncIterable<RawValue[]>;

  /** Table details as this session sees them, where another one might have to wait for its locks. */
  getTableInfo?(schema: string, name: string): Promise<TableInfo>;

  /**
   * Apply row edits as one unit and return the changed columns as stored.
   * Joins the open transaction if there is one, otherwise commits.
   */
  applyUpdates(info: TableInfo, updates: RowUpdate[]): Promise<Array<Record<string, Scalar>>>;

  /** Abort the running statement. Its promise rejects. */
  cancel(): Promise<void>;

  /** Close the connection; an open transaction is rolled back. */
  dispose(): Promise<void>;
}

export interface DatabaseClient {
  readonly dialect: SqlDialect;
  readonly readOnly: boolean;

  /** False once the underlying transport is gone and the client must be rebuilt. */
  isAlive(): boolean;

  dispose(): Promise<void>;

  listSchemas(): Promise<string[]>;

  listObjects(schema: string): Promise<DbObject[]>;

  /** Every schema that has tables or views, with what is in it. */
  listTree(): Promise<SchemaNode[]>;

  /** Every column of every table and view in a schema, for autocomplete. */
  listColumns(schema: string): Promise<Array<{ table: string; column: string; dataType: string }>>;

  getTableInfo(schema: string, name: string, objectType: 'table' | 'view'): Promise<TableInfo>;

  getRelations(schema: string, name: string): Promise<TableRelations>;

  /** Rejects with {@link QueryCancelledError} and stops the query when aborted. */
  queryTableRows(query: TableQuery, objectType: 'table' | 'view', signal?: AbortSignal): Promise<TableQueryResult>;

  /** Rows matching the query's filters, or undefined if counting took too long. */
  countTableRows(
    query: TableQuery,
    objectType: 'table' | 'view',
    signal?: AbortSignal,
  ): Promise<number | undefined>;

  insertRow(request: InsertRowRequest): Promise<void>;

  /** All updates or none. Refuses rows that changed since they were read. */
  updateRows(request: UpdateRowsRequest): Promise<void>;

  /** All deletes or none. Refuses keys that do not match exactly one row. */
  deleteRows(request: DeleteRowsRequest): Promise<void>;

  getDdl(schema: string, objectName: string, objectType: 'table' | 'view'): Promise<string>;

  openSession(options?: SessionOptions): Promise<DatabaseSession>;

  /** Sessions with uncommitted work, which {@link dispose} would roll back. */
  openTransactionCount(): number;
}

/** Thrown when an edit was refused because the row is not what the user saw. */
export class RowConflictError extends Error {
  override readonly name = 'RowConflictError';

  constructor(
    message: string,
    /** The row that was refused. */
    readonly key?: RowKey,
  ) {
    super(message);
  }
}

/** Thrown for a statement the user cancelled. */
export class QueryCancelledError extends Error {
  override readonly name = 'QueryCancelledError';

  constructor(message = 'Query cancelled.') {
    super(message);
  }
}
