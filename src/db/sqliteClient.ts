import { quoteIdentifier } from '../sql/identifier';
import { isWord, significantTokens } from '../sql/lexer';
import { sqlLiteral } from '../sql/literals';
import { buildInsert, rowIdAlias } from '../sql/mutations';
import { buildTableSelect, normalizePage } from '../sql/tableSelect';
import {
  ColumnInfo,
  DbObject,
  DeleteRowsRequest,
  ForeignKeyLink,
  InsertRowRequest,
  RawValue,
  SqliteConnectionMeta,
  TableInfo,
  TableQuery,
  TableQueryResult,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import { DatabaseClient, DatabaseSession, SessionOptions } from './client';
import { UniqueIndexCandidate, chooseWritableKey } from './keyStrategy';
import { toRowData } from './rows';
import { assertWritable, writeDeletes, writeUpdates } from './rowWriter';
import { SqliteProcess } from './sqliteProcess';
import { SqliteSession, sqliteExecutor, sqliteTransaction } from './sqliteSession';
import { baseType } from './valueCodec';

const COUNT_TIMEOUT_MS = 5000;

/** `hidden` in PRAGMA table_xinfo. */
const HIDDEN_VIRTUAL_TABLE_COLUMN = 1;

/**
 * SQLite access via Node's built-in `node:sqlite`, so one VSIX runs on every
 * OS and architecture. Every connection lives in its own process: see
 * sqliteHost.ts.
 */
export class SqliteClient implements DatabaseClient {
  readonly dialect = 'sqlite' as const;
  private readonly sessions = new Set<SqliteSession>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    readonly readOnly: boolean,
    private readonly host: SqliteProcess,
  ) {}

  static async create(connection: SqliteConnectionMeta, readOnly: boolean): Promise<SqliteClient> {
    const host = await SqliteProcess.open(connection.filePath, readOnly);
    return new SqliteClient(connection.filePath, readOnly, host);
  }

  isAlive(): boolean {
    return this.host.isAlive();
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.sessions].map((session) => session.dispose()));
    this.host.close(new Error('The connection was closed.'));
  }

  async openSession(options: SessionOptions = {}): Promise<DatabaseSession> {
    const readOnly = this.readOnly || Boolean(options.readOnly);
    const host = await SqliteProcess.open(this.filePath, readOnly);
    const session = new SqliteSession(host, readOnly);
    this.sessions.add(session);
    void host.closed.then(() => {
      this.sessions.delete(session);
      options.onClosed?.();
    });
    return session;
  }

  openTransactionCount(): number {
    return [...this.sessions].filter((session) => session.transactionOpen).length;
  }

  async listSchemas(): Promise<string[]> {
    const rows = await this.exclusive(() => this.host.rows('PRAGMA database_list'));
    return rows.map((row) => String(row[1]));
  }

  async listObjects(schema: string): Promise<DbObject[]> {
    const rows = await this.exclusive(() =>
      this.host.rows(
        `SELECT name, type FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         ORDER BY type, name`,
      ),
    );
    return rows.map(([name, type]) => ({ schema, name: String(name), type: type === 'view' ? 'view' : 'table' }));
  }

  async listColumns(schema: string): Promise<Array<{ table: string; column: string; dataType: string }>> {
    const rows = await this.exclusive(() =>
      this.host.rows(
        `SELECT m.name, c.name, c.type
         FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master m
         JOIN pragma_table_xinfo(m.name, ?) c
         WHERE m.type IN ('table', 'view') AND c.hidden <> ${HIDDEN_VIRTUAL_TABLE_COLUMN}
         ORDER BY m.name, c.cid`,
        [schema],
      ),
    );
    return rows.map(([table, column, dataType]) => ({
      table: String(table),
      column: String(column),
      dataType: String(dataType),
    }));
  }

  getTableInfo(schema: string, name: string, objectType: 'table' | 'view'): Promise<TableInfo> {
    return this.exclusive(() => this.loadTableInfo(schema, name, objectType));
  }

  getRelations(schema: string, name: string): Promise<TableRelations> {
    return this.exclusive(async () => {
      const master = `${quoteIdentifier('sqlite', schema)}.sqlite_master`;
      const rows = await this.host.rows(
        `SELECT m.name, f.id, f."table", f."from", f."to"
         FROM ${master} m JOIN pragma_foreign_key_list(m.name, ?) f
         WHERE m.type = 'table' AND (lower(m.name) = lower(?) OR lower(f."table") = lower(?))
         ORDER BY m.name, f.id, f.seq`,
        [schema, name, name],
      );

      const links = new Map<string, { from: string; to: string; columns: Array<{ from: string; to: string | null }> }>();
      for (const [from, id, to, fromColumn, toColumn] of rows) {
        const key = `${String(from)}\0${String(id)}`;
        const link = links.get(key) ?? { from: String(from), to: String(to), columns: [] };
        link.columns.push({ from: String(fromColumn), to: toColumn === null ? null : String(toColumn) });
        links.set(key, link);
      }

      const relations: TableRelations = { references: [], referencedBy: [] };
      for (const link of links.values()) {
        // `REFERENCES parent` without columns means the parent's primary key.
        const parentKey = link.columns.some((column) => column.to === null)
          ? await this.primaryKeyOf(schema, link.to)
          : [];
        const columns = link.columns.map((column, index) => ({
          from: column.from,
          to: column.to ?? parentKey[index],
        }));
        if (columns.some((column) => !column.to)) {
          continue;
        }
        const constraint = `${link.from}.${columns.map((column) => column.from).join('+')}`;
        const describe = (table: string, local: 'from' | 'to', foreign: 'from' | 'to'): ForeignKeyLink => ({
          constraint,
          schema,
          table,
          columns: columns.map((column) => ({ local: column[local], foreign: column[foreign] })),
        });
        // A self-referencing key belongs in both lists.
        if (link.from.toLowerCase() === name.toLowerCase()) {
          relations.references.push(describe(link.to, 'from', 'to'));
        }
        if (link.to.toLowerCase() === name.toLowerCase()) {
          relations.referencedBy.push(describe(link.from, 'to', 'from'));
        }
      }
      return relations;
    });
  }

  queryTableRows(query: TableQuery, objectType: 'table' | 'view'): Promise<TableQueryResult> {
    return this.exclusive(async () => {
      const info = await this.loadTableInfo(query.schema, query.table, objectType);
      const expressions = info.columns.map((column) => quoteIdentifier('sqlite', column.name));
      const byRowId = info.writableKey.kind === 'rowid';
      if (byRowId) {
        expressions.push(info.writableKey.columns[0]);
      }
      const page = normalizePage(query);
      const { sql, params } = buildTableSelect('sqlite', info, query, { expressions, page });
      const rows = await this.host.rows(sql, params);
      return {
        info,
        rows: rows.map((row) => toRowData(info, row, byRowId ? row[info.columns.length] : undefined)),
        ...page,
      };
    });
  }

  async countTableRows(query: TableQuery, objectType: 'table' | 'view'): Promise<number | undefined> {
    const info = await this.getTableInfo(query.schema, query.table, objectType);
    const { sql, params } = buildTableSelect('sqlite', info, { filters: query.filters, where: query.where }, {
      expressions: ['COUNT(*)'],
    });

    // Its own process: counting scans the table, which must not hold up paging
    // and has to be stoppable.
    const host = await SqliteProcess.open(this.filePath, true);
    const timedOut = new Error('Counting took too long.');
    const timer = setTimeout(() => host.close(timedOut), COUNT_TIMEOUT_MS);
    try {
      const rows = await host.rows(sql, params);
      return Number(rows[0][0]);
    } catch (error) {
      if (error === timedOut) {
        return undefined;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      host.close(new Error('Done.'));
    }
  }

  insertRow(request: InsertRowRequest): Promise<void> {
    return this.exclusive(async () => {
      const info = await this.loadTableInfo(request.schema, request.table, 'table');
      assertWritable(info);
      await sqliteExecutor(this.host).execute(buildInsert('sqlite', info, request));
    });
  }

  updateRows(request: UpdateRowsRequest): Promise<void> {
    return this.exclusive(async () => {
      const info = await this.loadTableInfo(request.schema, request.table, 'table');
      assertWritable(info);
      await sqliteTransaction(this.host, (executor) => writeUpdates(executor, info, request.updates));
    });
  }

  deleteRows(request: DeleteRowsRequest): Promise<void> {
    return this.exclusive(async () => {
      const info = await this.loadTableInfo(request.schema, request.table, 'table');
      assertWritable(info);
      await sqliteTransaction(this.host, (executor) => writeDeletes(executor, info, request.keys));
    });
  }

  async getDdl(schema: string, objectName: string): Promise<string> {
    // The object first, then the indexes and triggers that belong to it.
    const rows = await this.exclusive(() =>
      this.host.rows(
        `SELECT sql FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master
         WHERE tbl_name = ? AND sql IS NOT NULL
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`,
        [objectName],
      ),
    );
    if (rows.length === 0) {
      throw new Error('DDL could not be loaded.');
    }
    return rows.map((row) => `${String(row[0])};`).join('\n\n');
  }

  private async loadTableInfo(schema: string, name: string, objectType: 'table' | 'view'): Promise<TableInfo> {
    const pragma = (pragmaName: string, argument: string) =>
      this.host.rows(
        `PRAGMA ${quoteIdentifier('sqlite', schema)}.${pragmaName}(${sqlLiteral(argument, 'sqlite')})`,
      );

    const columnRows = (await pragma('table_xinfo', name))
      .map(([, column, type, notNull, defaultValue, primaryKey, hidden]) => ({
        name: String(column),
        type: String(type ?? ''),
        notNull: notNull === 1,
        defaultValue,
        primaryKey: Number(primaryKey),
        hidden: Number(hidden),
      }))
      .filter((column) => column.hidden !== HIDDEN_VIRTUAL_TABLE_COLUMN);
    if (columnRows.length === 0) {
      throw new Error(`${objectType === 'view' ? 'View' : 'Table'} not found: ${schema}.${name}`);
    }

    const primary = columnRows
      .filter((column) => column.primaryKey > 0)
      .sort((a, b) => a.primaryKey - b.primaryKey)
      .map((column) => column.name);

    const unique: UniqueIndexCandidate[] = [];
    for (const [, indexName, isUnique, , partial] of await pragma('index_list', name)) {
      if (isUnique !== 1 || partial === 1) {
        continue;
      }
      // An expression part has no column name; it stays in as null.
      const columns = (await pragma('index_info', String(indexName))).map((row) =>
        row[2] === null ? null : String(row[2]),
      );
      const nullable = columns.some((column) => !columnRows.find((row) => row.name === column)?.notNull);
      unique.push({ columns, nullable });
    }

    const [tableRow] = await pragma('table_list', name);
    const withoutRowId = tableRow?.[4] === 1;
    const [master] = await this.host.rows(
      `SELECT sql FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master WHERE type = ? AND name = ?`,
      [objectType, name],
    );
    const autoIncrement = significantTokens(String(master?.[0] ?? ''), 'sqlite').some((token) =>
      isWord(token, 'AUTOINCREMENT'),
    );

    const uniqueColumns = new Set(unique.flatMap((candidate) => candidate.columns));
    const columns = columnRows.map((column): ColumnInfo => ({
      name: column.name,
      dataType: column.type,
      nullable: !column.notNull,
      isPrimaryKey: column.primaryKey > 0,
      isUniqueKey: uniqueColumns.has(column.name),
      isAutoIncrement: autoIncrement && column.primaryKey > 0,
      isGenerated: column.hidden > HIDDEN_VIRTUAL_TABLE_COLUMN,
      isBinary: baseType(column.type) === 'blob',
      isEditable: true,
      ...(column.defaultValue === null ? {} : { defaultValue: String(column.defaultValue) }),
    }));

    const writableKey =
      objectType === 'view'
        ? { kind: 'none' as const, columns: [], reason: 'Views are read-only in this extension.' }
        : chooseWritableKey({
            primaryKeyColumns: primary,
            uniqueIndexCandidates: unique,
            rowIdColumn: withoutRowId ? undefined : rowIdAlias(columns.map((column) => column.name)),
          });

    const readOnlyReason =
      objectType === 'view'
        ? writableKey.reason
        : this.readOnly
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

  private async primaryKeyOf(schema: string, table: string): Promise<string[]> {
    const rows: RawValue[][] = await this.host.rows(
      'SELECT name FROM pragma_table_xinfo(?, ?) WHERE pk > 0 ORDER BY pk',
      [table, schema],
    );
    return rows.map((row) => String(row[0]));
  }

  /** One operation at a time: they share a connection, and some span a transaction. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
