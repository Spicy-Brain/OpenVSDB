import * as mysql from 'mysql2/promise';
import { ResultSetHeader } from 'mysql2';
import { quoteQualifiedIdentifier } from '../sql/identifier';
import { buildInsert } from '../sql/mutations';
import { buildTableSelect, normalizePage } from '../sql/tableSelect';
import {
  ColumnInfo,
  DbObject,
  DeleteRowsRequest,
  ForeignKeyLink,
  InsertRowRequest,
  MySqlConnectionMeta,
  RawValue,
  SchemaNode,
  TableIndex,
  TableInfo,
  TableQuery,
  TableQueryResult,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import { DatabaseClient, DatabaseSession, QueryCancelledError, SessionOptions } from './client';
import { UniqueIndexCandidate, chooseWritableKey } from './keyStrategy';
import { assertReadAlike, floatColumns, makeReadOnly, mysqlExecutor, toDriverValue, toRawRow } from './mysqlExecutor';
import { MySqlTarget, buildMySqlConnectionOptions } from './mysqlOptions';
import { MySqlSession } from './mysqlSession';
import { toRowData } from './rows';
import { StatementExecutor, assertWritable, writeDeletes, writeUpdates } from './rowWriter';
import { baseType } from './valueCodec';

const SYSTEM_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys'];
const COUNT_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 2000;
/** A connection unused for longer than this may have died without a word. */
const IDLE_CHECK_MS = 30_000;
const PING_TIMEOUT_MS = 3000;

const BINARY_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit']);
/** Types whose displayed value cannot be typed back in. */
const DISPLAY_ONLY_TYPES = new Set([
  'geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon',
  'geomcollection', 'geometrycollection', 'vector',
]);

/** What the client's connections run over, e.g. an SSH tunnel. */
export interface Transport {
  isAlive(): boolean;
  dispose(): Promise<void>;
}

interface IndexInfo extends UniqueIndexCandidate {
  isUnique: boolean;
  /** Undefined when it cannot deliver rows in the order of its columns. */
  order: TableIndex | undefined;
}

/**
 * MySQL access. Grids and metadata share a small pool that only ever runs SQL
 * built here; user-written SQL goes through {@link openSession}.
 */
export class MySqlClient implements DatabaseClient {
  readonly dialect = 'mysql' as const;
  readonly readOnly: boolean;
  private readonly options: mysql.ConnectionOptions;
  private readonly pool: mysql.Pool;
  private readonly prepared = new WeakSet<object>();
  /** Of the read-only connections in the pool. */
  private sqlMode = '';
  private readonly lastUsed = new WeakMap<object, number>();
  /** When a pooled connection was last found dead. The ones idle since before are dead as well. */
  private foundDeadAt = 0;
  private disposed = false;
  private readonly busy = new Set<mysql.PoolConnection>();
  private readonly sessions = new Set<MySqlSession>();

  constructor(
    connection: MySqlTarget,
    password: string | undefined,
    readOnly: boolean,
    private readonly transport?: Transport,
  ) {
    this.readOnly = readOnly;
    this.options = buildMySqlConnectionOptions(connection, password);
    this.pool = mysql.createPool({
      ...this.options,
      waitForConnections: true,
      connectionLimit: 5,
      queueLimit: 0,
    });
  }

  isAlive(): boolean {
    return this.transport?.isAlive() ?? true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions].map((session) => session.dispose()));
    // Closing waits for running queries, which must not hold up a disconnect.
    const closed = this.pool.end().catch(() => undefined);
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref())]);
    for (const connection of this.busy) {
      connection.destroy();
    }
    await this.transport?.dispose();
  }

  async openSession(options: SessionOptions = {}): Promise<DatabaseSession> {
    const readOnly = this.readOnly || Boolean(options.readOnly);
    const session = await MySqlSession.open(this.options, readOnly, (closed) => {
      this.sessions.delete(closed);
      options.onClosed?.();
    });
    if (this.disposed) {
      // Closed while the session was still connecting.
      await session.dispose();
      throw new Error('The connection was closed.');
    }
    this.sessions.add(session);
    return session;
  }

  openTransactionCount(): number {
    return [...this.sessions].filter((session) => session.transactionOpen && !session.readOnly).length;
  }

  async listSchemas(): Promise<string[]> {
    const rows = await this.select('SELECT SCHEMA_NAME FROM information_schema.schemata ORDER BY SCHEMA_NAME');
    return rows.map((row) => String(row[0])).filter((schema) => !SYSTEM_SCHEMAS.includes(schema));
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const rows = await this.select(
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.tables
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME`,
      [schema],
    );
    return rows.map(([name, type]) => toDbObject(schema, name, type));
  }

  async listTree(): Promise<SchemaNode[]> {
    const rows = await this.select(
      `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.tables
       WHERE TABLE_SCHEMA NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})
       ORDER BY TABLE_SCHEMA, TABLE_TYPE, TABLE_NAME`,
      SYSTEM_SCHEMAS,
    );
    const tree = new Map<string, SchemaNode>();
    for (const [schema, name, type] of rows) {
      const node = tree.get(String(schema)) ?? { name: String(schema), objects: [] };
      node.objects.push(toDbObject(node.name, name, type));
      tree.set(node.name, node);
    }
    return [...tree.values()];
  }

  async listColumns(schema: string): Promise<Array<{ table: string; column: string; dataType: string }>> {
    const rows = await this.select(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.columns
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [schema],
    );
    return rows.map(([table, column, dataType]) => ({
      table: String(table),
      column: String(column),
      dataType: String(dataType),
    }));
  }

  async getTableInfo(schema: string, name: string, objectType: 'table' | 'view'): Promise<TableInfo> {
    const [columnRows, indexes] = await Promise.all([
      this.select(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, EXTRA, COLUMN_DEFAULT
         FROM information_schema.columns
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [schema, name],
      ),
      this.loadIndexes(schema, name),
    ]);
    if (columnRows.length === 0) {
      throw new Error(`${objectType === 'view' ? 'View' : 'Table'} not found: ${schema}.${name}`);
    }

    const primary = indexes.get('PRIMARY')?.columns.filter((column) => column !== null) ?? [];
    const unique = [...indexes].flatMap(([index, { isUnique, ...candidate }]) =>
      isUnique && index !== 'PRIMARY' ? [candidate] : [],
    );
    const uniqueColumns = new Set([...unique.flatMap((candidate) => candidate.columns), ...primary]);

    const columns = columnRows.map(([column, type, nullable, extra, defaultValue]): ColumnInfo => {
      const dataType = String(type);
      const base = baseType(dataType);
      return {
        name: String(column),
        dataType,
        nullable: nullable === 'YES',
        isPrimaryKey: primary.includes(String(column)),
        isUniqueKey: uniqueColumns.has(String(column)),
        isAutoIncrement: /auto_increment/i.test(String(extra)),
        // "DEFAULT_GENERATED" is only an expression default, not a computed column.
        isGenerated: /\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(String(extra)),
        isBinary: BINARY_TYPES.has(base),
        isEditable: !DISPLAY_ONLY_TYPES.has(base),
        ...(defaultValue === null ? {} : { defaultValue: String(defaultValue) }),
      };
    });

    const writableKey =
      objectType === 'view'
        ? { kind: 'none' as const, columns: [], reason: 'Views are read-only in this extension.' }
        : chooseWritableKey({ primaryKeyColumns: primary, uniqueIndexCandidates: unique });

    const readOnlyReason = this.readOnly
      ? 'This connection is read-only.'
      : writableKey.kind === 'none'
        ? (writableKey.reason ?? 'Read-only object.')
        : undefined;

    return {
      schema,
      name,
      objectType,
      columns,
      writableKey,
      indexes: [...indexes.values()].flatMap(({ order }) => (order ? [order] : [])),
      readOnly: readOnlyReason !== undefined,
      readOnlyReason,
    };
  }

  async getRelations(schema: string, name: string): Promise<TableRelations> {
    const rows = await this.select(
      `SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME,
              REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.key_column_usage
       WHERE REFERENCED_TABLE_NAME IS NOT NULL
         AND ((TABLE_SCHEMA = ? AND TABLE_NAME = ?)
           OR (REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?))
       ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [schema, name, schema, name],
    );

    const references = new Map<string, ForeignKeyLink>();
    const referencedBy = new Map<string, ForeignKeyLink>();
    const add = (links: Map<string, ForeignKeyLink>, link: Omit<ForeignKeyLink, 'columns'>, local: string, foreign: string) => {
      const id = JSON.stringify([link.schema, link.table, link.constraint]);
      const entry = links.get(id) ?? { ...link, columns: [] };
      entry.columns.push({ local, foreign });
      links.set(id, entry);
    };

    for (const row of rows) {
      const [constraint, fromSchema, fromTable, fromColumn, toSchema, toTable, toColumn] = row.map(String);
      // A self-referencing key belongs in both lists.
      if (same(fromSchema, schema) && same(fromTable, name)) {
        add(references, { constraint, schema: toSchema, table: toTable }, fromColumn, toColumn);
      }
      if (same(toSchema, schema) && same(toTable, name)) {
        add(referencedBy, { constraint, schema: fromSchema, table: fromTable }, toColumn, fromColumn);
      }
    }
    return { references: [...references.values()], referencedBy: [...referencedBy.values()] };
  }

  async queryTableRows(
    query: TableQuery,
    objectType: 'table' | 'view',
    signal?: AbortSignal,
  ): Promise<TableQueryResult> {
    const info = await this.getTableInfo(query.schema, query.table, objectType);
    const page = normalizePage(query);
    const { sql, params } = buildTableSelect('mysql', info, query, { page, readOnly: this.readOnly });
    const rows = await this.select(sql, params, signal);
    return { info, rows: rows.map((row) => toRowData(info, row)), ...page };
  }

  async countTableRows(
    query: TableQuery,
    objectType: 'table' | 'view',
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const info = await this.getTableInfo(query.schema, query.table, objectType);
    const { sql, params } = buildTableSelect('mysql', info, { filters: query.filters, where: query.where }, {
      expressions: [`/*+ MAX_EXECUTION_TIME(${COUNT_TIMEOUT_MS}) */ COUNT(*)`],
      readOnly: this.readOnly,
    });
    try {
      const rows = await this.select(sql, params, signal);
      return Number(rows[0][0]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ER_QUERY_TIMEOUT') {
        return undefined;
      }
      throw error;
    }
  }

  async insertRow(request: InsertRowRequest): Promise<void> {
    const info = await this.getTableInfo(request.schema, request.table, 'table');
    assertWritable(info);
    await this.transaction((executor) => executor.execute(buildInsert('mysql', info, request)));
  }

  async updateRows(request: UpdateRowsRequest): Promise<void> {
    const info = await this.getTableInfo(request.schema, request.table, 'table');
    assertWritable(info);
    await this.transaction((executor) => writeUpdates(executor, info, request.updates));
  }

  async deleteRows(request: DeleteRowsRequest): Promise<void> {
    const info = await this.getTableInfo(request.schema, request.table, 'table');
    assertWritable(info);
    await this.transaction((executor) => writeDeletes(executor, info, request.keys));
  }

  async getDdl(schema: string, objectName: string, objectType: 'table' | 'view'): Promise<string> {
    const keyword = objectType === 'view' ? 'VIEW' : 'TABLE';
    const rows = await this.withConnection(async (connection) => {
      const [result] = await connection.query<mysql.RowDataPacket[]>(
        `SHOW CREATE ${keyword} ${quoteQualifiedIdentifier('mysql', schema, objectName)}`,
      );
      return result;
    });
    const ddl = rows[0]?.[objectType === 'view' ? 'Create View' : 'Create Table'] as unknown;
    if (typeof ddl !== 'string') {
      throw new Error('DDL could not be loaded.');
    }
    return ddl;
  }

  private async loadIndexes(schema: string, table: string): Promise<Map<string, IndexInfo>> {
    // LEFT JOIN keeps expression parts, whose COLUMN_NAME is null: an index on
    // (tenant_id, lower(email)) must not look like a unique tenant_id.
    const rows = await this.select(
      `SELECT s.INDEX_NAME, s.COLUMN_NAME, c.IS_NULLABLE, s.NON_UNIQUE, s.COLLATION, s.SUB_PART
       FROM information_schema.statistics s
       LEFT JOIN information_schema.columns c
         ON c.TABLE_SCHEMA = s.TABLE_SCHEMA AND c.TABLE_NAME = s.TABLE_NAME AND c.COLUMN_NAME = s.COLUMN_NAME
       WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME = ?
       ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX`,
      [schema, table],
    );

    const indexes = new Map<string, IndexInfo>();
    for (const [name, column, nullable, notUnique, collation, prefix] of rows) {
      const index = indexes.get(String(name)) ?? {
        isUnique: Number(notUnique) === 0,
        columns: [],
        nullable: false,
        order: [],
      };
      index.columns.push(column === null ? null : String(column));
      index.nullable ||= nullable !== 'NO';
      // Without a collation it is a full-text, spatial, or hash index.
      if (column === null || collation === null || prefix !== null) {
        index.order = undefined;
      }
      index.order?.push({ column: String(column), direction: collation === 'D' ? 'desc' : 'asc' });
      indexes.set(String(name), index);
    }
    return indexes;
  }

  private select(sql: string, params: RawValue[] = [], signal?: AbortSignal): Promise<RawValue[][]> {
    return this.withConnection((connection) =>
      this.cancellable(connection, signal, async () => {
        assertReadAlike(sql, this.sqlMode);
        const [rows, fields] = await connection.execute<mysql.RowDataPacket[][] | ResultSetHeader>({
          sql,
          values: params.map(toDriverValue),
          rowsAsArray: true,
        });
        const floats = floatColumns(fields);
        return (rows as unknown as unknown[][]).map((row) => toRawRow(row, floats));
      }),
    );
  }

  /** Run one query, and have the server stop it when `signal` says that nobody waits any more. */
  private async cancellable<T>(
    connection: mysql.PoolConnection,
    signal: AbortSignal | undefined,
    query: () => Promise<T>,
  ): Promise<T> {
    if (!signal) {
      return query();
    }
    if (signal.aborted) {
      throw new QueryCancelledError();
    }

    let finished = false;
    let killed: Promise<unknown> | undefined;
    const stop = async () => {
      // Not through the pool, which may be full of queries just like this one.
      const side = await mysql.createConnection(this.options);
      if (!finished) {
        // A kill that may or may not have arrived could still hit whatever runs next.
        killed = side.query(`KILL QUERY ${Number(connection.threadId)}`).catch(() => connection.destroy());
        await killed;
      }
      side.destroy();
    };
    // Without a second connection to be had, the query runs to its end.
    const onAbort = () => void stop().catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const result = await query();
      if (signal.aborted) {
        throw new QueryCancelledError();
      }
      return result;
    } catch (error) {
      throw signal.aborted ? new QueryCancelledError() : error;
    } finally {
      finished = true;
      signal.removeEventListener('abort', onAbort);
      // A kill that is under way has to land before anyone else gets this connection.
      await killed;
    }
  }

  private transaction(work: (executor: StatementExecutor) => Promise<unknown>): Promise<void> {
    return this.withConnection(async (connection) => {
      await connection.beginTransaction();
      try {
        await work(mysqlExecutor(connection));
        await connection.commit();
      } catch (error) {
        try {
          await connection.rollback();
        } catch {
          // Unknown state: never hand this connection to anyone else.
          connection.destroy();
        }
        throw error;
      }
    });
  }

  private async withConnection<T>(work: (connection: mysql.PoolConnection) => Promise<T>): Promise<T> {
    const connection = await this.acquire();
    this.busy.add(connection);
    try {
      await this.prepare(connection);
      return await work(connection);
    } finally {
      this.busy.delete(connection);
      this.lastUsed.set(connection.connection, Date.now());
      connection.release();
    }
  }

  /**
   * A pooled connection that works. After sleep or a network change the old
   * ones are often gone without having been closed, and a query on one would
   * wait for minutes.
   */
  private async acquire(): Promise<mysql.PoolConnection> {
    for (;;) {
      const connection = await this.pool.getConnection();
      const lastUsed = this.lastUsed.get(connection.connection);
      if (lastUsed === undefined || Date.now() - lastUsed < IDLE_CHECK_MS) {
        return connection;
      }
      if (lastUsed > this.foundDeadAt && (await answers(connection))) {
        return connection;
      }
      this.foundDeadAt = Date.now();
      connection.destroy();
    }
  }

  /** First use of a pooled connection. Read-only mode is set here or not at all. */
  private async prepare(connection: mysql.PoolConnection): Promise<void> {
    const core = connection.connection;
    if (this.prepared.has(core)) {
      return;
    }
    if (this.readOnly) {
      try {
        this.sqlMode = await makeReadOnly(connection);
      } catch (error) {
        connection.destroy();
        throw error;
      }
    }
    // A row locked by someone's open transaction should fail, not hang the grid
    // for the default 50 seconds. Not every MySQL-compatible server has this.
    await connection.query('SET SESSION innodb_lock_wait_timeout = 10').catch(() => undefined);
    this.prepared.add(core);
  }
}

function toDbObject(schema: string, name: RawValue, type: RawValue): DbObject {
  return { schema, name: String(name), type: String(type).toUpperCase().endsWith('VIEW') ? 'view' : 'table' };
}

function answers(connection: mysql.PoolConnection): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS);
    connection.ping().then(
      () => resolve(true),
      () => resolve(false),
    ).finally(() => clearTimeout(timer));
  });
}

/** Table names compare case-insensitively on macOS and Windows servers. */
function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
