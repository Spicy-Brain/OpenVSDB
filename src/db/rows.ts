import { RawValue, RowData, RowKey, Scalar, TableInfo } from '../types';
import { describeRow, toScalar } from './valueCodec';

/**
 * Pair a driver row (in `info.columns` order) with the key that addresses it.
 * `rowId` is the implicit row id for tables keyed by one.
 */
export function toRowData(info: TableInfo, row: RawValue[], rowId?: RawValue): RowData {
  const { values, binary } = describeRow(info.columns, row);
  return {
    values,
    key: rowKeyOf(info, values, binary, rowId),
    ...(binary.length > 0 ? { binary } : {}),
  };
}

function rowKeyOf(
  info: TableInfo,
  values: Record<string, Scalar>,
  binary: string[],
  rowId: RawValue | undefined,
): RowKey | null {
  const { kind, columns } = info.writableKey;
  if (kind === 'none') {
    return null;
  }

  const keyValues: Record<string, Scalar> =
    kind === 'rowid'
      ? { [columns[0]]: toScalar(rowId) }
      : Object.fromEntries(columns.map((column) => [column, values[column] ?? null]));

  // SQLite allows NULL in a primary key; such a row cannot be told apart from
  // another one like it.
  if (Object.values(keyValues).some((value) => value === null)) {
    return null;
  }

  const binaryKey = columns.filter((column) => binary.includes(column));
  return { kind, values: keyValues, ...(binaryKey.length > 0 ? { binary: binaryKey } : {}) };
}
