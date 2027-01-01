import { SqlDialect } from '../sql/identifier';
import {
  BoundStatement,
  buildDelete,
  buildRowLookup,
  buildUpdate,
  changedColumns,
} from '../sql/mutations';
import { ColumnInfo, RawValue, RowData, RowKey, RowUpdate, Scalar, TableInfo } from '../types';
import { RowConflictError } from './client';
import { baseType, sameAsShown, toScalar } from './valueCodec';

/** What row writes need from a connection that is already in a transaction. */
export interface StatementExecutor {
  readonly dialect: SqlDialect;
  select(statement: BoundStatement): Promise<RawValue[][]>;
  /** Returns the number of rows matched. */
  execute(statement: BoundStatement): Promise<number>;
  /** False for tables without transactions, such as MyISAM. SQLite has none of those. */
  canRollBack?(info: TableInfo): Promise<boolean>;
}

const NOTHING_SAVED = ' Nothing was saved.';

/** Columns of a row with the values they were shown to have. */
type Expected = Array<{ column: ColumnInfo; value: Scalar }>;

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
  const edits = updates.map((update) => ({
    key: update.key,
    columns: changedColumns(info, update),
    expected: expectedByUpdate(info, update),
    statement: buildUpdate(executor.dialect, info, update),
  }));

  // All rows before the first write: not every table can roll back.
  for (const [index, edit] of edits.entries()) {
    if (edit.statement) {
      const current = await checkRow(executor, info, edit.key, edit.expected);
      edit.statement = buildUpdate(executor.dialect, info, withActualTypes(updates[index], edit.columns, current));
    }
  }

  return writeEach(executor, info, edits, async ({ key, columns, statement }) => {
    if (!statement) {
      return {};
    }
    expectOneMatch(await executor.execute(statement), key);

    // The database may store something other than what was typed (rounding,
    // trimming, triggers), so report what is really there.
    const lookup = buildRowLookup(executor.dialect, info, key, columns, false);
    const after = expectOneRow(await executor.select(lookup), key);
    return Object.fromEntries(columns.map((column, index) => [column.name, toScalar(after[index])]));
  });
}

/**
 * Integers past 2^53 are shown as text. Say that they are numbers, so that what
 * replaces one in a column without a type becomes a number too.
 */
function withActualTypes(update: RowUpdate, columns: ColumnInfo[], current: RawValue[]): RowUpdate {
  const original = columns.map((column, index) => [
    column.name,
    typeof current[index] === 'bigint' ? Number(current[index]) : update.original[column.name],
  ]);
  return { ...update, original: Object.fromEntries(original) };
}

/** Delete rows inside the caller's transaction. `shown` are the rows as displayed, in the order of `keys`. */
export async function writeDeletes(
  executor: StatementExecutor,
  info: TableInfo,
  keys: RowKey[],
  shown: RowData[] = [],
): Promise<void> {
  // All rows before the first one goes: that can take others along, by a foreign
  // key or a trigger, and not every table can roll back.
  const byRowId = info.writableKey.kind === 'rowid';
  if (byRowId || keys.length > 1) {
    for (const [index, key] of keys.entries()) {
      await checkRow(executor, info, key, byRowId ? shownColumns(info, shown[index]) : []);
    }
  }
  await writeEach(executor, info, keys, async (key) => {
    const deleted = await executor.execute(buildDelete(executor.dialect, info, key));
    const goneBefore =
      deleted === 0 &&
      keys.length > 1 &&
      (await executor.select(buildRowLookup(executor.dialect, info, key, [], false))).length === 0;
    if (!goneBefore) {
      expectOneMatch(deleted, key);
    }
  });
}

function expectedByUpdate(info: TableInfo, update: RowUpdate): Expected {
  const edited = changedColumns(info, update).map((column) => {
    if (!Object.hasOwn(update.original, column.name)) {
      throw new Error(`The edit to "${column.name}" does not say what it replaces.`);
    }
    return { column, value: update.original[column.name] };
  });
  // SQLite gives the rowid of a deleted row to a new one, and VACUUM numbers
  // rows anew, so only the rest of the row tells that it is still the same.
  return info.writableKey.kind === 'rowid' ? [...edited, ...shownColumns(info, update.shown)] : edited;
}

function shownColumns(info: TableInfo, shown: RowData | undefined): Expected {
  return info.columns
    .filter((column) => shown && Object.hasOwn(shown.values, column.name))
    .map((column) => ({ column, value: shown!.values[column.name] }));
}

/** Lock the row, make sure that it is there and still as expected, and return those columns. */
async function checkRow(
  executor: StatementExecutor,
  info: TableInfo,
  key: RowKey,
  expected: Expected,
): Promise<RawValue[]> {
  const columns = expected.map(({ column }) => column);
  const lookup = buildRowLookup(executor.dialect, info, key, columns, true);
  const current = expectOneRow(await executor.select(lookup), key);
  expected.forEach(({ column, value }, index) => {
    const now = current[index];
    if (!sameAsShown(now, value) && !(executor.dialect === 'mysql' && isShortenedFloat(column, now, value))) {
      throw new RowConflictError(
        `Row ${describeKey(key)} changed since you loaded it: "${column.name}" is now ${describeValue(now)}.${NOTHING_SAVED}`,
        key,
      );
    }
  });
  return current;
}

/** Query results come as text, for which MySQL rounds FLOAT to six digits. */
function isShortenedFloat(column: ColumnInfo, now: RawValue, shown: Scalar): boolean {
  return (
    baseType(column.dataType) === 'float' &&
    typeof now === 'number' &&
    typeof shown === 'number' &&
    Number(Math.fround(now).toPrecision(6)) === shown
  );
}

/** Write row by row. Where a failure cannot undo the rows before it, say so. */
async function writeEach<Row, Result>(
  executor: StatementExecutor,
  info: TableInfo,
  rows: Row[],
  write: (row: Row) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = [];
  try {
    for (const row of rows) {
      results.push(await write(row));
    }
    return results;
  } catch (error) {
    if (results.length === 0 || (await canRollBack(executor, info))) {
      throw error;
    }
    const reason = (error instanceof Error ? error.message : String(error)).replace(NOTHING_SAVED, '');
    throw new Error(
      `${reason.replace(/\.$/, '')}. The rows before it are already saved, because "${info.name}" is a table without transactions.`,
      { cause: error },
    );
  }
}

async function canRollBack(executor: StatementExecutor, info: TableInfo): Promise<boolean> {
  return (await executor.canRollBack?.(info).catch(() => true)) ?? true;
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
    throw new RowConflictError(`Row ${describeKey(key)} no longer exists.${NOTHING_SAVED}`, key);
  }
  if (count > 1) {
    throw new RowConflictError(
      `Row ${describeKey(key)} matches more than one row, so it cannot be changed safely.${NOTHING_SAVED}`,
      key,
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
