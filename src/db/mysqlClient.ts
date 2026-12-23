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
  TableInfo,
  TableQuery,
  TableQueryResult,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import { DatabaseClient, DatabaseSession, SessionOptions } from './client';
import { UniqueIndexCandidate, chooseWritableKey } from './keyStrategy';
import { MySqlTarget, buildMySqlConnectionOptions } from './mysqlOptions';
import { MySqlSession, floatColumns, makeReadOnly, mysqlExecutor, toDriverValue, toRawRow } from './mysqlSession';
import { toRowData } from './rows';
import { StatementExecutor, assertWritable, writeDeletes, writeUpdates } from './rowWriter';
import { baseType } from './valueCodec';

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);
const COUNT_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 2000;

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
    this.sessions.add(session);
    return session;
  }

  openTransactionCount(): number {
    return [...this.sessions].filter((session) => session.transactionOpen).length;
  }

  async listSchemas(): Promise<string[]> {
    const rows = await this.select('SELECT SCHEMA_NAME FROM information_schema.schemata ORDER BY SCHEMA_NAME');
    return rows.map((row) => String(row[0])).filter((schema) => !SYSTEM_SCHEMAS.has(schema));
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const rows = await this.select(
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.tables
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME`,
      [schema],
    );
    return rows.map(([name, type]) => ({
      schema,
      name: String(name),
      type: String(type).toUpperCase().endsWith('VIEW') ? 'view' : 'table',
    }));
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
      this.loadUniqueIndexes(schema, name),
    ]);
    if (columnRows.length === 0) {
      throw new Error(`${objectType === 'view' ? 'View' : 'Table'} not found: ${schema}.${name}`);
    }

    const primary = indexes.get('PRIMARY')?.columns.filter((column) => column !== null) ?? [];
    const unique = [...indexes].filter(([index]) => index !== 'PRIMARY').map(([, candidate]) => candidate);
    const uniqueColumns = new Set([...indexes.values()].flatMap((candidate) => candidate.columns));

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

  async queryTableRows(query: TableQuery, objectType: 'table' | 'view'): Promise<TableQueryResult> {
    const info = await this.getTableInfo(query.schema, query.table, objectType);
    const page = normalizePage(query);
    const { sql, params } = buildTableSelect('mysql', info, query, { page });
    const rows = await this.select(sql, params);
    return { info, rows: rows.map((row) => toRowData(info, row)), ...page };
  }

  async countTableRows(query: TableQuery, objectType: 'table' | 'view'): Promise<number | undefined> {
    const info = await this.getTableInfo(query.schema, query.table, objectType);
    const { sql, params } = buildTableSelect('mysql', info, { filters: query.filters, where: query.where }, {
      expressions: [`/*+ MAX_EXECUTION_TIME(${COUNT_TIMEOUT_MS}) */ COUNT(*)`],
    });
    try {
      const rows = await this.select(sql, params);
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

  private async loadUniqueIndexes(schema: string, table: string): Promise<Map<string, UniqueIndexCandidate>> {
    // LEFT JOIN keeps expression parts, whose COLUMN_NAME is null: an index on
    // (tenant_id, lower(email)) must not look like a unique tenant_id.
    const rows = await this.select(
      `SELECT s.INDEX_NAME, s.COLUMN_NAME, c.IS_NULLABLE
       FROM information_schema.statistics s
       LEFT JOIN information_schema.columns c
         ON c.TABLE_SCHEMA = s.TABLE_SCHEMA AND c.TABLE_NAME = s.TABLE_NAME AND c.COLUMN_NAME = s.COLUMN_NAME
       WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME = ? AND s.NON_UNIQUE = 0
       ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX`,
      [schema, table],
    );

    const indexes = new Map<string, UniqueIndexCandidate>();
    for (const [index, column, nullable] of rows) {
      const candidate = indexes.get(String(index)) ?? { columns: [], nullable: false };
      candidate.columns.push(column === null ? null : String(column));
      candidate.nullable ||= nullable !== 'NO';
      indexes.set(String(index), candidate);
    }
    return indexes;
  }

  private select(sql: string, params: RawValue[] = []): Promise<RawValue[][]> {
    return this.withConnection(async (connection) => {
      const [rows, fields] = await connection.execute<mysql.RowDataPacket[][] | ResultSetHeader>({
        sql,
        values: params.map(toDriverValue),
        rowsAsArray: true,
      });
      const floats = floatColumns(fields);
      return (rows as unknown as unknown[][]).map((row) => toRawRow(row, floats));
    });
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
    const connection = await this.pool.getConnection();
    this.busy.add(connection);
    try {
      await this.prepare(connection);
      return await work(connection);
    } finally {
      this.busy.delete(connection);
      connection.release();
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
        await makeReadOnly(connection);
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

/** Table names compare case-insensitively on macOS and Windows servers. */
function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
