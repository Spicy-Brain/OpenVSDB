import { SqlDialect } from '../sql/identifier';
import {
  BoundStatement,
  buildDelete,
  buildRowLookup,
  buildUpdate,
  changedColumns,
} from '../sql/mutations';
import { RawValue, RowKey, RowUpdate, Scalar, TableInfo } from '../types';
import { RowConflictError } from './client';
import { baseType, sameAsShown, shortestFloat, toScalar } from './valueCodec';

/** What row writes need from a connection that is already in a transaction. */
export interface StatementExecutor {
  readonly dialect: SqlDialect;
  select(statement: BoundStatement): Promise<RawValue[][]>;
  /** Returns the number of rows matched. */
  execute(statement: BoundStatement): Promise<number>;
}

/**
 * Apply edits inside the caller's transaction. Each row is re-read under a
 * lock first: the key must match exactly one row and the edited columns must
 * still hold what the user saw. Anything else throws, and the caller rolls the
 * whole batch back.
 */
export async function writeUpdates(
  executor: StatementExecutor,
  info: TableInfo,
  updates: RowUpdate[],
): Promise<Array<Record<string, Scalar>>> {
  const stored: Array<Record<string, Scalar>> = [];

  for (const update of updates) {
    const statement = buildUpdate(executor.dialect, info, update);
    if (!statement) {
      stored.push({});
      continue;
    }

    const columns = changedColumns(info, update);
    const lookup = (lock: boolean) => buildRowLookup(executor.dialect, info, update.key, columns, lock);

    const current = expectOneRow(await executor.select(lookup(true)), update.key);
    columns.forEach((column, index) => {
      if (!(column.name in update.original)) {
        throw new Error(`The edit to "${column.name}" does not say what it replaces.`);
      }
      const now = normalize(current[index], column.dataType);
      if (!sameAsShown(now, update.original[column.name])) {
        throw new RowConflictError(
          `Row ${describeKey(update.key)} changed since you loaded it: "${column.name}" is now ${describeValue(now)}. Nothing was saved.`,
        );
      }
    });

    expectOneMatch(await executor.execute(statement), update.key);

    // The database may store something other than what was typed (rounding,
    // trimming, triggers), so report what is really there.
    const after = expectOneRow(await executor.select(lookup(false)), update.key);
    stored.push(
      Object.fromEntries(
        columns.map((column, index) => [column.name, toScalar(normalize(after[index], column.dataType))]),
      ),
    );
  }

  return stored;
}

export async function writeDeletes(executor: StatementExecutor, info: TableInfo, keys: RowKey[]): Promise<void> {
  for (const key of keys) {
    expectOneMatch(await executor.execute(buildDelete(executor.dialect, info, key)), key);
  }
}

/** Values as every read path presents them, so comparisons are like for like. */
export function normalize(value: RawValue, dataType: string): RawValue {
  return typeof value === 'number' && baseType(dataType) === 'float' ? shortestFloat(value) : value;
}

export function assertWritable(info: TableInfo): void {
  if (info.readOnly) {
    throw new Error(info.readOnlyReason ?? 'Table is read-only.');
  }
}

function expectOneRow(rows: RawValue[][], key: RowKey): RawValue[] {
  expectOneMatch(rows.length, key);
  return rows[0];
}

function expectOneMatch(count: number, key: RowKey): void {
  if (count === 0) {
    throw new RowConflictError(`Row ${describeKey(key)} no longer exists. Nothing was saved.`);
  }
  if (count > 1) {
    throw new RowConflictError(
      `Row ${describeKey(key)} matches more than one row, so it cannot be changed safely. Nothing was saved.`,
    );
  }
}

function describeKey(key: RowKey): string {
  return Object.entries(key.values)
    .map(([column, value]) => `${column} = ${describeValue(value)}`)
    .join(', ');
}

function describeValue(value: RawValue): string {
  const text = toScalar(value);
  if (text === null) {
    return 'NULL';
  }
  const shown = String(text);
  return shown.length > 60 ? `${shown.slice(0, 60)}…` : shown;
}
