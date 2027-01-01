import { ColumnInfo, InsertRowRequest, RowKey, RowUpdate, TableInfo } from '../types';
import { BoundStatement, StatementBuilder } from './boundStatement';
import { comparison, selectedColumn, storedValue } from './columnValues';
import { SqlDialect, quoteIdentifier, quoteQualifiedIdentifier } from './identifier';

export { BoundStatement };

/** Columns the grid may write: not computed, not auto-numbered, round-trippable. */
export function isWritableColumn(column: ColumnInfo): boolean {
  return !column.isAutoIncrement && !column.isGenerated && column.isEditable;
}

export function buildInsert(dialect: SqlDialect, info: TableInfo, request: InsertRowRequest): BoundStatement {
  const columns = info.columns.filter((column) => isWritableColumn(column) && Object.hasOwn(request.values, column.name));
  const builder = new StatementBuilder().text(`INSERT INTO ${tableSql(dialect, info)} `);

  if (columns.length === 0) {
    return builder.text(dialect === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES').build();
  }

  return builder
    .text(`(${columns.map((column) => quoteIdentifier(dialect, column.name)).join(', ')}) VALUES (`)
    .list(columns, ', ', (column) =>
      builder.append(
        storedValue(dialect, column, request.values[column.name], { bytes: isBytes(column, request.binary) }),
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
    builder.text(`${quoteIdentifier(dialect, column.name)} = `).append(
      storedValue(dialect, column, update.changes[column.name], {
        bytes: isBytes(column, update.binary),
        replaced: update.original[column.name],
      }),
    );
  });
  return appendKey(builder, dialect, info, update.key).build();
}

export function buildDelete(dialect: SqlDialect, info: TableInfo, key: RowKey): BoundStatement {
  return appendKey(new StatementBuilder().text(`DELETE FROM ${tableSql(dialect, info)}`), dialect, info, key).build();
}

/** Read the given columns, if any, of the addressed row, locking it where supported. */
export function buildRowLookup(
  dialect: SqlDialect,
  info: TableInfo,
  key: RowKey,
  columns: ColumnInfo[],
  lock: boolean,
): BoundStatement {
  const builder = new StatementBuilder().text(
    `SELECT ${columns.map((column) => selectedColumn(dialect, info.name, column.name)).join(', ') || '1'} FROM ${tableSql(dialect, info)}`,
  );
  appendKey(builder, dialect, info, key).text(' LIMIT 2');
  if (lock && dialect === 'mysql') {
    builder.text(' FOR UPDATE');
  }
  return builder.build();
}

export function changedColumns(info: TableInfo, update: RowUpdate): ColumnInfo[] {
  return info.columns.filter((column) => isWritableColumn(column) && Object.hasOwn(update.changes, column.name));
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
    if (key.kind === 'rowid') {
      builder.text(`${name} = `).param(value);
      return;
    }
    const column = info.columns.find((item) => item.name === name);
    if (!column) {
      throw new Error(`Cannot modify row: its key column "${name}" was not found.`);
    }
    builder.append(comparison(dialect, info.name, column, '=', value, { bytes: key.binary?.includes(name) }));
  });
}

function isBytes(column: ColumnInfo, binary: string[] | undefined): boolean {
  return column.isBinary || (binary?.includes(column.name) ?? false);
}

function tableSql(dialect: SqlDialect, info: TableInfo): string {
  return quoteQualifiedIdentifier(dialect, info.schema, info.name);
}
