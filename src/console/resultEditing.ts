import { baseType, fromScalar, toScalar } from '../db/valueCodec';
import { SqlDialect } from '../sql/identifier';
import { isWritableColumn } from '../sql/mutations';
import { parseSingleTableSelect } from '../sql/selectSource';
import { ColumnInfo, RawQueryResult, RawValue, RowKey, RowUpdate, Scalar, TableInfo } from '../types';

/** A query result whose rows can be written back to the table they came from. */
export interface EditableResult {
  info: TableInfo;
  /** Per result column: the table column it edits, or null. */
  columns: Array<ColumnInfo | null>;
  /** Result column holding each part of the row key. */
  keyIndexes: number[];
}

/** Changes to one row, by result column index. */
export interface ResultEdit {
  rowIndex: number;
  changes: Record<number, Scalar>;
}

/**
 * Decide whether a result can be edited in place. The statement has to be a
 * plain SELECT from one table, and which table column each value belongs to is
 * taken from the database's own metadata. Names in the result prove nothing:
 * `SELECT parent_id AS id` must not end up updating the parent.
 */
export async function findEditableResult(
  result: RawQueryResult,
  sql: string,
  dialect: SqlDialect,
  loadTable: (schema: string, table: string) => Promise<TableInfo>,
): Promise<EditableResult | undefined> {
  const origins = result.origins;
  const first = origins?.find((origin) => origin !== null);
  const source = first && result.rows.length > 0 ? parseSingleTableSelect(sql, dialect) : undefined;
  if (!source || !origins || !first) {
    return undefined;
  }
  if (origins.some((origin) => origin && (origin.schema !== first.schema || origin.table !== first.table))) {
    return undefined;
  }
  // SQLite looks through views to the base table, whose rows we did not ask for.
  if (first.table.toLowerCase() !== source.table.toLowerCase()) {
    return undefined;
  }

  let info: TableInfo;
  try {
    info = await loadTable(first.schema, first.table);
  } catch {
    return undefined;
  }
  if (info.readOnly || info.writableKey.kind === 'none') {
    return undefined;
  }
  // MySQL rounds FLOAT to six digits here, so such a key can name another row.
  const isKey = (column: ColumnInfo) => info.writableKey.columns.includes(column.name);
  if (dialect === 'mysql' && info.columns.some((column) => isKey(column) && baseType(column.dataType) === 'float')) {
    return undefined;
  }

  const indexOf = (column: string) => origins.findIndex((origin) => origin?.column === column);
  const keyIndexes = info.writableKey.columns.map(indexOf);
  if (keyIndexes.includes(-1)) {
    return undefined;
  }

  const columns = origins.map((origin, index): ColumnInfo | null => {
    // Of a column selected twice, only the first is editable: two edits of the
    // same value could contradict each other.
    if (!origin || indexOf(origin.column) !== index || keyIndexes.includes(index)) {
      return null;
    }
    const column = info.columns.find((item) => item.name === origin.column);
    return column && isWritableColumn(column) ? column : null;
  });
  return columns.some(Boolean) ? { info, columns, keyIndexes } : undefined;
}

/** Whether a row can be told apart from every other one. */
export function hasRowKey(editable: EditableResult, row: RawValue[]): boolean {
  return editable.keyIndexes.every((index) => row[index] !== null);
}

export function toRowUpdates(result: RawQueryResult, editable: EditableResult, edits: ResultEdit[]): RowUpdate[] {
  return edits.map(({ rowIndex, changes }) => {
    const row = result.rows[rowIndex];
    if (!row || !hasRowKey(editable, row)) {
      throw new Error('That row can no longer be edited. Run the query again.');
    }

    const update: RowUpdate = {
      key: keyOf(editable, row),
      changes: {},
      original: {},
      binary: [],
      shown: { key: null, values: valuesByColumn(result, row) },
    };
    for (const [index, value] of Object.entries(changes)) {
      const column = editable.columns[Number(index)];
      if (!column) {
        throw new Error(`Column "${result.columns[Number(index)]}" cannot be edited.`);
      }
      const current = row[Number(index)];
      update.changes[column.name] = value;
      update.original[column.name] = toScalar(current);
      if (current instanceof Uint8Array) {
        update.binary?.push(column.name);
      }
    }
    return update;
  });
}

/** Put values the database reported after an edit into the result, in place. */
export function applyStored(
  result: RawQueryResult,
  editable: EditableResult,
  edits: ResultEdit[],
  stored: Array<Record<string, Scalar>>,
): ResultEdit[] {
  return edits.map(({ rowIndex }, position) => {
    const changes: Record<number, Scalar> = {};
    result.origins?.forEach((origin, index) => {
      if (origin && Object.hasOwn(stored[position], origin.column)) {
        const value = stored[position][origin.column];
        const column = editable.columns[index] ?? editable.info.columns.find((item) => item.name === origin.column);
        const wasBytes = result.rows[rowIndex][index] instanceof Uint8Array;
        result.rows[rowIndex][index] = fromScalar(value, wasBytes || (column?.isBinary ?? false));
        changes[index] = value;
      }
    });
    return { rowIndex, changes };
  });
}

/** Undo {@link applyStored} for one row. Returns the cells that changed. */
export function putBack(result: RawQueryResult, rowIndex: number, before: RawValue[]): Record<number, Scalar> {
  const after = result.rows[rowIndex];
  result.rows[rowIndex] = before;
  return Object.fromEntries(
    before.flatMap((value, index) => (value === after[index] ? [] : [[index, toScalar(value)]])),
  );
}

function valuesByColumn({ origins }: RawQueryResult, row: RawValue[]): Record<string, Scalar> {
  return Object.fromEntries(
    row.flatMap((value, index) => {
      const column = origins?.[index]?.column;
      return column === undefined ? [] : [[column, toScalar(value)]];
    }),
  );
}

function keyOf(editable: EditableResult, row: RawValue[]): RowKey {
  const { kind, columns } = editable.info.writableKey;
  const parts = columns.map((name, position) => ({ name, value: row[editable.keyIndexes[position]] }));
  return {
    kind: kind as RowKey['kind'],
    values: Object.fromEntries(parts.map(({ name, value }) => [name, toScalar(value)])),
    binary: parts.filter(({ value }) => value instanceof Uint8Array).map(({ name }) => name),
  };
}
