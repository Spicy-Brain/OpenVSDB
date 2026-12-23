import { ColumnInfo, InsertRowRequest, RawValue, RowKey, RowUpdate, TableInfo } from '../types';
import { fromScalar } from '../db/valueCodec';
import { SqlDialect, quoteIdentifier, quoteQualifiedIdentifier } from './identifier';
import { sqlLiteral } from './literals';

/**
 * A statement with its parameters still separate. `chunks` surround the
 * parameters, so the same object yields the bound SQL that is executed and the
 * literal SQL shown in the preview, and the two cannot drift apart.
 */
export class BoundStatement {
  constructor(
    private readonly chunks: string[],
    readonly params: RawValue[],
  ) {}

  get sql(): string {
    return this.chunks.join('?');
  }

  toLiteralSql(dialect: SqlDialect): string {
    return this.chunks
      .map((chunk, index) => (index < this.params.length ? chunk + sqlLiteral(this.params[index], dialect) : chunk))
      .join('');
  }
}

class StatementBuilder {
  private readonly chunks: string[] = [''];
  private readonly params: RawValue[] = [];

  text(value: string): this {
    this.chunks[this.chunks.length - 1] += value;
    return this;
  }

  param(value: RawValue): this {
    this.params.push(value);
    this.chunks.push('');
    return this;
  }

  /** `a, b, c`, with `emit` appending each item. */
  list<T>(items: T[], separator: string, emit: (item: T) => void): this {
    items.forEach((item, index) => {
      if (index > 0) {
        this.text(separator);
      }
      emit(item);
    });
    return this;
  }

  build(): BoundStatement {
    return new BoundStatement(this.chunks, this.params);
  }
}

/** Columns the grid may write: not computed, not auto-numbered, round-trippable. */
export function isWritableColumn(column: ColumnInfo): boolean {
  return !column.isAutoIncrement && !column.isGenerated && column.isEditable;
}

export function buildInsert(dialect: SqlDialect, info: TableInfo, request: InsertRowRequest): BoundStatement {
  const columns = info.columns.filter((column) => isWritableColumn(column) && column.name in request.values);
  const builder = new StatementBuilder().text(`INSERT INTO ${tableSql(dialect, info)} `);

  if (columns.length === 0) {
    return builder.text(dialect === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES').build();
  }

  return builder
    .text(`(${columns.map((column) => quoteIdentifier(dialect, column.name)).join(', ')}) VALUES (`)
    .list(columns, ', ', (column) =>
      builder.param(
        fromScalar(request.values[column.name], isBytes(column, request.binary)),
      ),
    )
    .text(')')
    .build();
}

/** Undefined when nothing in `changes` is writable. */
export function buildUpdate(dialect: SqlDialect, info: TableInfo, update: RowUpdate): BoundStatement | undefined {
  const columns = changedColumns(info, update);
  if (columns.length === 0) {
    return undefined;
  }

  const builder = new StatementBuilder().text(`UPDATE ${tableSql(dialect, info)} SET `);
  builder.list(columns, ', ', (column) => {
    builder
      .text(`${quoteIdentifier(dialect, column.name)} = `)
      .param(fromScalar(update.changes[column.name], isBytes(column, update.binary)));
  });
  return appendKey(builder, dialect, info, update.key).build();
}

export function buildDelete(dialect: SqlDialect, info: TableInfo, key: RowKey): BoundStatement {
  return appendKey(new StatementBuilder().text(`DELETE FROM ${tableSql(dialect, info)}`), dialect, info, key).build();
}

/** Read the given columns of the addressed row, locking it where supported. */
export function buildRowLookup(
  dialect: SqlDialect,
  info: TableInfo,
  key: RowKey,
  columns: ColumnInfo[],
  lock: boolean,
): BoundStatement {
  const builder = new StatementBuilder().text(
    `SELECT ${columns.map((column) => quoteIdentifier(dialect, column.name)).join(', ')} FROM ${tableSql(dialect, info)}`,
  );
  appendKey(builder, dialect, info, key).text(' LIMIT 2');
  if (lock && dialect === 'mysql') {
    builder.text(' FOR UPDATE');
  }
  return builder.build();
}

export function changedColumns(info: TableInfo, update: RowUpdate): ColumnInfo[] {
  return info.columns.filter((column) => isWritableColumn(column) && column.name in update.changes);
}

/**
 * The column behind a rowid key. A user column may be called `rowid`, which
 * shadows the real one, so pick an alias the table does not use.
 */
export function rowIdAlias(columnNames: string[]): string | undefined {
  const taken = new Set(columnNames.map((name) => name.toLowerCase()));
  return ['rowid', '_rowid_', 'oid'].find((alias) => !taken.has(alias));
}

function appendKey(builder: StatementBuilder, dialect: SqlDialect, info: TableInfo, key: RowKey): StatementBuilder {
  // The key always comes from the table's own definition. A key that names
  // other columns, or misses one, must not turn into a broader WHERE.
  const columns = info.writableKey.columns;
  if (info.writableKey.kind === 'none' || key.kind !== info.writableKey.kind || columns.length === 0) {
    throw new Error('Cannot modify row without a row key.');
  }

  builder.text(' WHERE ');
  return builder.list(columns, ' AND ', (name) => {
    const value = key.values[name];
    if (value === null || value === undefined) {
      throw new Error(`Cannot modify row: its key column "${name}" has no value.`);
    }
    builder
      .text(key.kind === 'rowid' ? `${name} = ` : `${quoteIdentifier(dialect, name)} = `)
      .param(fromScalar(value, key.binary?.includes(name) ?? false));
  });
}

function isBytes(column: ColumnInfo, binary: string[] | undefined): boolean {
  return column.isBinary || (binary?.includes(column.name) ?? false);
}

function tableSql(dialect: SqlDialect, info: TableInfo): string {
  return quoteQualifiedIdentifier(dialect, info.schema, info.name);
}
