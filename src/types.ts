export type ConnectionType = 'mysql' | 'sqlite';

/**
 * Deployment tier of a connection. Drives the colored accents in the UI and
 * the extra "PRODUCTION" wording on destructive confirmations.
 */
export type ConnectionEnvironment = 'local' | 'staging' | 'prod';

export interface BaseConnectionMeta {
  id: string;
  name: string;
  type: ConnectionType;
  /** Folder (collection) this connection lives in; undefined = top level. */
  folderId?: string;
  environment?: ConnectionEnvironment;
  /**
   * Open every session read-only. Unset means "decide by environment": see
   * {@link isConnectionReadOnly}.
   */
  readOnly?: boolean;
}

/** Production is read-only unless the user explicitly turned that off. */
export function isConnectionReadOnly(connection: {
  readOnly?: boolean;
  environment?: ConnectionEnvironment;
}): boolean {
  return connection.readOnly ?? connection.environment === 'prod';
}

/** SSH port-forward settings for reaching a database behind a bastion. */
export interface SshTunnelOptions {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  /** The password / key passphrase itself lives in SecretStorage. */
  authMethod: 'password' | 'key' | 'agent';
  /** Private key file when authMethod === 'key'. Supports a leading `~`. */
  keyPath?: string;
}

/** A named, orderable collection of connections shown as a foldable group. */
export interface FolderMeta {
  id: string;
  name: string;
}

export interface MySqlSslOptions {
  enabled: boolean;
  rejectUnauthorized: boolean;
  /** Also require the certificate to be for this server. On unless false. */
  verifyServerName?: boolean;
  caPath?: string;
  certPath?: string;
  keyPath?: string;
  /** The name on the certificate, when it is not the host. */
  serverName?: string;
}

/** What decides which MySQL server a connection talks to. */
export type MySqlServer = Pick<MySqlConnectionMeta, 'host' | 'port' | 'sshTunnel'>;

export interface MySqlConnectionMeta extends BaseConnectionMeta {
  type: 'mysql';
  host: string;
  port: number;
  user: string;
  database: string;
  ssl?: MySqlSslOptions;
  /** Enable the mysql_clear_password auth plugin (LDAP/PAM-backed servers). */
  allowClearTextAuth?: boolean;
  sshTunnel?: SshTunnelOptions;
}

export interface SqliteConnectionMeta extends BaseConnectionMeta {
  type: 'sqlite';
  filePath: string;
}

export type ConnectionMeta = MySqlConnectionMeta | SqliteConnectionMeta;

export interface MySqlConnectionInput {
  id?: string;
  type: 'mysql';
  name: string;
  host: string;
  port: number;
  user: string;
  password?: string;
  clearPassword?: boolean;
  database: string;
  ssl?: MySqlSslOptions;
  allowClearTextAuth?: boolean;
  environment?: ConnectionEnvironment;
  readOnly?: boolean;
  sshTunnel?: SshTunnelOptions;
  /** SSH password or key passphrase (stored as a secret, never in state). */
  sshPassword?: string;
  clearSshPassword?: boolean;
}

export interface SqliteConnectionInput {
  id?: string;
  type: 'sqlite';
  name: string;
  filePath: string;
  environment?: ConnectionEnvironment;
  readOnly?: boolean;
}

export type ConnectionInput = MySqlConnectionInput | SqliteConnectionInput;

export interface DbObject {
  schema: string;
  name: string;
  type: 'table' | 'view';
}

export interface SchemaNode {
  name: string;
  objects: DbObject[];
}

export interface ConnectionTreeNode {
  connectionId: string;
  connectionType: ConnectionType;
  name: string;
  folderId?: string;
  environment?: ConnectionEnvironment;
  readOnly: boolean;
  /** 'disconnected' = no client yet; connecting is explicit (or via opening a table). */
  status: 'connected' | 'connecting' | 'disconnected' | 'error';
  message?: string;
  schemas: SchemaNode[];
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUniqueKey: boolean;
  isAutoIncrement: boolean;
  /** SQLite's INTEGER PRIMARY KEY: gets the next number unless a value is given. */
  isRowId?: boolean;
  /** Computed by the database; never written. */
  isGenerated: boolean;
  /** Holds bytes: values are shown, and typed, as `0x…` hex. */
  isBinary: boolean;
  /** False when the grid cannot round-trip a value (spatial types). */
  isEditable: boolean;
  /** The column's DEFAULT as the database reports it, if it has one. */
  defaultValue?: string;
}

export type WritableKeyKind = 'primary' | 'unique' | 'rowid' | 'none';

export interface WritableKeyInfo {
  kind: WritableKeyKind;
  columns: string[];
  reason?: string;
}

/** The columns an index keeps in order. */
export type TableIndex = SortSpec[];

export interface TableInfo {
  schema: string;
  name: string;
  objectType: 'table' | 'view';
  columns: ColumnInfo[];
  writableKey: WritableKeyInfo;
  /** MySQL only. Those that can deliver rows in order; none with expressions or parts of columns. */
  indexes?: TableIndex[];
  /** What addresses SQLite's implicit row id, where there is one. */
  rowId?: string;
  readOnly: boolean;
  readOnlyReason?: string;
}

/** What webviews see: JSON-safe values. */
export type Scalar = string | number | boolean | null;

/**
 * What drivers return and accept. Integers beyond 2^53 are bigint or digit
 * strings and bytes stay bytes, so nothing is rounded or turned into text on
 * its way back to the database.
 */
export type RawValue = Scalar | bigint | Uint8Array;

export interface RowKey {
  kind: 'primary' | 'unique' | 'rowid';
  values: Record<string, Scalar>;
  /** Key columns whose `0x…` value stands for bytes. */
  binary?: string[];
}

export interface RowData {
  /** Null when the row cannot be addressed safely; such rows are read-only. */
  key: RowKey | null;
  values: Record<string, Scalar>;
  /** Columns whose `0x…` value stands for bytes. */
  binary?: string[];
}

/** A foreign key seen from one table: `local` is here, `foreign` is there. */
export interface ForeignKeyLink {
  constraint: string;
  schema: string;
  table: string;
  columns: Array<{ local: string; foreign: string }>;
}

export interface TableRelations {
  /** Tables this one points at. */
  references: ForeignKeyLink[];
  /** Tables pointing at this one. */
  referencedBy: ForeignKeyLink[];
}

export interface SortSpec {
  column: string;
  direction: 'asc' | 'desc';
}

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'isNull'
  | 'isNotNull';

export interface FilterSpec {
  column: string;
  operator: FilterOperator;
  value?: Scalar;
  /** `value` is `0x…` hex standing for bytes. */
  binary?: boolean;
}

export interface TableQuery {
  schema: string;
  table: string;
  page: number;
  pageSize: number;
  sort?: SortSpec[];
  /** Structured filters, combined with AND (and with `where` when both are set). */
  filters?: FilterSpec[];
  where?: string;
}

export interface TableQueryResult {
  info: TableInfo;
  rows: RowData[];
  page: number;
  pageSize: number;
}

/** Where a result column's values come from, as reported by the database. */
export interface ColumnOrigin {
  schema: string;
  table: string;
  column: string;
}

/**
 * Result of one statement run in a session. Row-producing statements populate
 * `columns`/`rows`; others report `affectedRows` and, when available,
 * `lastInsertId`. One statement can yield several results (stored procedures).
 */
export interface RawQueryResult {
  statementIndex: number;
  columns: string[];
  /** Per column; null for expressions. Absent when the driver cannot tell. */
  origins?: Array<ColumnOrigin | null>;
  /** Per column, whether it holds numbers; a DECIMAL arrives as text. Absent when the driver cannot tell. */
  numeric?: boolean[];
  rows: RawValue[][];
  rowCount: number;
  /** More rows existed than the limit; the rest were not fetched. */
  truncated?: boolean;
  affectedRows?: number;
  lastInsertId?: Scalar;
  durationMs: number;
}

export interface RowUpdate {
  key: RowKey;
  changes: Record<string, Scalar>;
  /**
   * The changed columns as they were shown when the edit was made. The update
   * is refused if the database no longer holds these values.
   */
  original: Record<string, Scalar>;
  /** Columns whose previous value was bytes, so `0x…` input means bytes too. */
  binary?: string[];
  /**
   * The whole row as it was shown. A rowid can come to mean another row, so
   * rows addressed by one are refused unless all of this still matches.
   */
  shown?: RowData;
}

export interface InsertRowRequest {
  schema: string;
  table: string;
  values: Record<string, Scalar>;
  /** Columns whose `0x…` value stands for bytes. */
  binary?: string[];
}

export interface UpdateRowsRequest {
  schema: string;
  table: string;
  updates: RowUpdate[];
}

export interface DeleteRowsRequest {
  schema: string;
  table: string;
  keys: RowKey[];
  /** The rows as they were shown, in the order of `keys`. See {@link RowUpdate.shown}. */
  shown?: RowData[];
}
