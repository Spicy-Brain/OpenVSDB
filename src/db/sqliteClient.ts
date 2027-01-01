import { quoteIdentifier, quoteQualifiedIdentifier } from '../sql/identifier';
import { isWord, significantTokens } from '../sql/lexer';
import { sqlLiteral } from '../sql/literals';
import { buildInsert, rowIdAlias } from '../sql/mutations';
import { columnSql } from '../sql/columnValues';
import { buildTableSelect, normalizePage } from '../sql/tableSelect';
import {
  ColumnInfo,
  DbObject,
  DeleteRowsRequest,
  ForeignKeyLink,
  InsertRowRequest,
  RawValue,
  SchemaNode,
  SqliteConnectionMeta,
  TableInfo,
  TableQuery,
  TableQueryResult,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import { DatabaseClient, DatabaseSession, QueryCancelledError, SessionOptions } from './client';
import { UniqueIndexCandidate, chooseWritableKey } from './keyStrategy';
import { toRowData } from './rows';
import { assertWritable, writeDeletes, writeUpdates } from './rowWriter';
import { SqliteProcess } from './sqliteProcess';
import { SqliteSession, sqliteExecutor, sqliteTransaction } from './sqliteSession';
import { baseType } from './valueCodec';

const COUNT_TIMEOUT_MS = 5000;
/** Most reads are done sooner than a new process would be up. */
const CANCEL_GRACE_MS = 100;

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
  /** Ends each count that is running. */
  private readonly counts = new Set<() => void>();
  private restarting = false;
  private disposed = false;

  private constructor(
    private readonly filePath: string,
    readonly readOnly: boolean,
    private host: SqliteProcess,
  ) {}

  static async create(connection: SqliteConnectionMeta, readOnly: boolean): Promise<SqliteClient> {
    const host = await SqliteProcess.open(connection.filePath, readOnly);
    return new SqliteClient(connection.filePath, readOnly, host);
  }

  isAlive(): boolean {
    return this.restarting || this.host.isAlive();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopCounts();
    await Promise.all([...this.sessions].map((session) => session.dispose()));
    await this.host.close(new Error('The connection was closed.'));
  }

  async openSession(options: SessionOptions = {}): Promise<DatabaseSession> {
    const readOnly = this.readOnly || Boolean(options.readOnly);
    const host = await SqliteProcess.open(this.filePath, readOnly);
    const session = new SqliteSession(host, readOnly, (schema, name) => this.loadTableInfo(schema, name, 'table', host));
    if (this.disposed) {
      // Closed while the session was still being opened.
      await session.dispose();
      throw new Error('The connection was closed.');
    }
    this.sessions.add(session);
    void host.closed.then(() => {
      this.sessions.delete(session);
      options.onClosed?.();
    });
    return session;
  }

  openTransactionCount(): number {
    return [...this.sessions].filter((session) => session.transactionOpen && !session.readOnly).length;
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

  async listTree(): Promise<SchemaNode[]> {
    const tree: SchemaNode[] = [];
    for (const name of await this.listSchemas()) {
      const objects = await this.listObjects(name);
      if (objects.length > 0) {
        tree.push({ name, objects });
      }
    }
    return tree;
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

  queryTableRows(
    query: TableQuery,
    objectType: 'table' | 'view',
    signal?: AbortSignal,
  ): Promise<TableQueryResult> {
    return this.exclusive(async () => {
      if (signal?.aborted) {
        throw new QueryCancelledError();
      }
      const info = await this.loadTableInfo(query.schema, query.table, objectType);
      const expressions = info.columns.map((column) => columnSql('sqlite', info.name, column.name));
      const byRowId = info.writableKey.kind === 'rowid';
      if (byRowId) {
        expressions.push(info.writableKey.columns[0]);
      }
      const page = normalizePage(query);
      const { sql, params } = buildTableSelect('sqlite', info, query, { expressions, page, readOnly: this.readOnly });
      const rows = await this.cancellableRows(sql, params, signal);
      return {
        info,
        rows: rows.map((row) => toRowData(info, row, byRowId ? row[info.columns.length] : undefined)),
        ...page,
      };
    });
  }

  async countTableRows(
    query: TableQuery,
    objectType: 'table' | 'view',
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    if (signal?.aborted) {
      throw new QueryCancelledError();
    }
    let host: SqliteProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    let stopped: Error | undefined;
    const stop = () => {
      stopped = new Error('Counting was stopped.');
      void host?.close(stopped);
    };
    this.counts.add(stop);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const info = await this.getTableInfo(query.schema, query.table, objectType);
      const { sql, params } = buildTableSelect('sqlite', info, { filters: query.filters, where: query.where }, {
        expressions: ['COUNT(*)'],
        readOnly: this.readOnly,
      });
      // Its own process: counting scans the table, which must not hold up paging
      // and has to be stoppable.
      host = await SqliteProcess.open(this.filePath, true);
      if (stopped) {
        throw stopped;
      }
      timer = setTimeout(stop, COUNT_TIMEOUT_MS);
      const rows = await host.rows(sql, params);
      return Number(rows[0][0]);
    } catch (error) {
      if (signal?.aborted) {
        throw new QueryCancelledError();
      }
      if (stopped) {
        return undefined;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      this.counts.delete(stop);
      void host?.close(new Error('Done.'));
    }
  }

  insertRow(request: InsertRowRequest): Promise<void> {
    return this.write(request, async (info) => {
      const insert = buildInsert('sqlite', info, request);
      const missing = info.columns.find(({ name, isPrimaryKey, isRowId, defaultValue }) => {
        const filledIn = Object.hasOwn(request.values, name) ? request.values[name] !== null : defaultValue !== undefined;
        return isPrimaryKey && !isRowId && !filledIn;
      });
      if (!missing) {
        await sqliteExecutor(this.host).execute(insert);
        return;
      }
      // Except for a few cases, SQLite accepts rows without a primary key, and
      // nothing could address them afterwards, unless a trigger fills it in.
      await sqliteTransaction(this.host, async (executor) => {
        if (missing.nullable && info.rowId) {
          await executor.execute(insert);
          if (!(await this.lacksKey(info, info.rowId))) {
            return;
          }
        }
        throw new Error(`Enter a value for "${missing.name}". SQLite does not assign one for this primary key.`);
      });
    });
  }

  /** Whether the row inserted last has no value for a column of the primary key. */
  private async lacksKey(info: TableInfo, rowId: string): Promise<boolean> {
    const isNull = info.columns
      .filter(({ isPrimaryKey }) => isPrimaryKey)
      .map(({ name }) => `${columnSql('sqlite', info.name, name)} IS NULL`);
    const rows = await this.host.rows(
      `SELECT 1 FROM ${quoteQualifiedIdentifier('sqlite', info.schema, info.name)}
       WHERE ${columnSql('sqlite', info.name, rowId)} = last_insert_rowid() AND (${isNull.join(' OR ')})`,
    );
    return rows.length > 0;
  }

  updateRows(request: UpdateRowsRequest): Promise<void> {
    return this.write(request, (info) =>
      sqliteTransaction(this.host, (executor) => writeUpdates(executor, info, request.updates)),
    );
  }

  deleteRows(request: DeleteRowsRequest): Promise<void> {
    return this.write(request, (info) =>
      sqliteTransaction(this.host, (executor) => writeDeletes(executor, info, request.keys, request.shown)),
    );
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
    // A definition can end in a comment, which would take in a semicolon on its line.
    return rows.map(([sql]) => `${String(sql)}${String(sql).includes('--') ? '\n' : ''};`).join('\n\n');
  }

  private async loadTableInfo(
    schema: string,
    name: string,
    objectType: 'table' | 'view',
    host = this.host,
  ): Promise<TableInfo> {
    const pragma = (pragmaName: string, argument: string) =>
      host.rows(
        `PRAGMA ${quoteIdentifier('sqlite', schema)}.${pragmaName}(${quoteIdentifier('sqlite', argument)})`,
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

    const indexRows = await host.rows(
      `SELECT i.seq, i."unique", i.origin, i.partial, c.name
       FROM pragma_index_list(?1, ?2) i JOIN pragma_index_xinfo(i.name, ?2) c
       WHERE c.key = 1 ORDER BY i.seq, c.seqno`,
      [name, schema],
    );
    // Every primary key has an index of its own, except the one that is the rowid.
    const isRowId = objectType === 'table' && primary.length === 1 && !indexRows.some((row) => row[2] === 'pk');
    const unique: UniqueIndexCandidate[] = [];
    for (const position of new Set(indexRows.map((row) => row[0]))) {
      const parts = indexRows.filter((row) => row[0] === position);
      const [, isUnique, , partial] = parts[0];
      if (isUnique !== 1 || partial === 1) {
        continue;
      }
      // An expression part has no column name; it stays in as null.
      const columns = parts.map((row) => (row[4] === null ? null : String(row[4])));
      const nullable = columns.some((column) => !columnRows.find((row) => row.name === column)?.notNull);
      unique.push({ columns, nullable });
    }

    const [tableRow] = await pragma('table_list', name);
    const withoutRowId = tableRow?.[4] === 1;
    const [master] = await host.rows(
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
      ...(isRowId && column.primaryKey > 0 ? { isRowId } : {}),
      ...(column.defaultValue === null ? {} : { defaultValue: String(column.defaultValue) }),
    }));

    const rowId =
      objectType === 'view' || withoutRowId ? undefined : rowIdAlias(columns.map((column) => column.name));
    const writableKey =
      objectType === 'view'
        ? { kind: 'none' as const, columns: [], reason: 'Views are read-only in this extension.' }
        : chooseWritableKey({
            primaryKeyColumns: primary,
            uniqueIndexCandidates: unique,
            rowIdColumn: rowId,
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
      rowId,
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

  /** Read rows, unless `signal` says that nobody waits for them any more. */
  private async cancellableRows(sql: string, params: RawValue[], signal?: AbortSignal): Promise<RawValue[][]> {
    const { host } = this;
    let timer: NodeJS.Timeout | undefined;
    // A running query only ends with its process. There is no transaction to
    // lose here: this is the only thing that runs.
    const stop = () => {
      timer = setTimeout(() => {
        this.restarting = true;
        void host.close(new QueryCancelledError());
      }, CANCEL_GRACE_MS);
    };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const rows = await host.rows(sql, params);
      if (signal?.aborted) {
        throw new QueryCancelledError();
      }
      return rows;
    } finally {
      signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
      if (this.restarting) {
        await this.restart();
      }
    }
  }

  private async restart(): Promise<void> {
    try {
      this.host = await SqliteProcess.open(this.filePath, this.readOnly);
      if (this.disposed) {
        void this.host.close(new Error('The connection was closed.'));
      }
    } catch {
      // Then this client is not alive any more, and whoever needs it next opens another one.
    } finally {
      this.restarting = false;
    }
  }

  private write(
    { schema, table }: { schema: string; table: string },
    work: (info: TableInfo) => Promise<unknown>,
  ): Promise<void> {
    // A count holds a read lock for as long as it runs, and nothing can be
    // committed meanwhile.
    this.stopCounts();
    return this.exclusive(async () => {
      const info = await this.loadTableInfo(schema, table, 'table');
      assertWritable(info);
      await work(info);
    });
  }

  private stopCounts(): void {
    for (const stop of this.counts) {
      stop();
    }
  }

  /** One operation at a time: they share a connection, and some span a transaction. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
