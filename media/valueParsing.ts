// Turning what the user typed into a cell into the value the host should
// write. Shared by the table grid and the editable query results.
import type { ColumnInfo, Scalar } from '../src/types';

export type TypedColumn = Pick<ColumnInfo, 'dataType' | 'nullable'> & Partial<Pick<ColumnInfo, 'isBinary'>>;

/** Base type without length, attributes, or enum members: `int(11) unsigned` → `int`. */
function baseType(column: TypedColumn): string {
  return /^[a-z]*/i.exec(column.dataType.trim())![0].toLowerCase();
}

export function isNumericColumn(column: TypedColumn): boolean {
  return /^((tiny|small|medium|big)?int(eger|\d)?|unsigned|decimal|dec|numeric|number|real|float\d?|double)$/.test(
    baseType(column),
  );
}

function isTemporalColumn(column: TypedColumn): boolean {
  return /^(date|time|datetime|timestamp|year)/.test(baseType(column));
}

/** Columns in which an empty string is a value of its own, not a missing one. */
export function isTextColumn(column: TypedColumn): boolean {
  return !column.isBinary && !isNumericColumn(column) && !isTemporalColumn(column) && !isSwitch(column);
}

/** BIT and boolean columns: numbers, whichever way they are written. */
function isSwitch(column: TypedColumn): boolean {
  return /^(bit|bool)/.test(baseType(column));
}

/**
 * `replaced` is the value the input takes the place of. In a SQLite column
 * without a type, only that tells whether `5` is meant as a number.
 */
export function parseInputToScalar(text: string, column: TypedColumn, replaced?: Scalar): Scalar {
  // Exactly NULL, so that a person called Null can be stored.
  if (text === 'NULL') {
    return null;
  }
  const trimmed = text.trim();
  if (isTextColumn(column)) {
    return (typeof replaced === 'number' ? exactNumber(trimmed) : undefined) ?? text;
  }

  if (trimmed === '') {
    // No number or date is empty. If the column needs a value, the database
    // says so; SQLite would store an empty text without a word.
    return column.nullable || !column.isBinary || isSwitch(column) ? null : '';
  }
  if (isTemporalColumn(column)) {
    return trimmed.toLowerCase() === 'now()' ? currentTime(baseType(column)) : trimmed;
  }
  if (isSwitch(column) || /^tinyint\(1\)/i.test(column.dataType)) {
    const word = trimmed.toLowerCase();
    if (word === 'true' || word === 'false') {
      return word === 'true' ? 1 : 0;
    }
  }
  if (isSwitch(column) || isNumericColumn(column) || typeof replaced === 'number') {
    return exactNumber(trimmed) ?? trimmed;
  }
  return trimmed;
}

/**
 * The number `text` spells, unless something would be lost: the zero of `1.50`,
 * or digits past 2^53, where the number may be another one even though it is
 * printed the same. The database reads those exactly from the text.
 */
function exactNumber(text: string): number | undefined {
  const value = Number(text);
  return Math.abs(value) <= Number.MAX_SAFE_INTEGER && String(value) === text ? value : undefined;
}

/** `now()` in the shape the column stores. */
function currentTime(type: string): string {
  const now = new Date();
  const pad = (part: number) => String(part).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  switch (type) {
    case 'date':
      return date;
    case 'time':
      return time;
    case 'year':
      return String(now.getFullYear());
    case 'timestamp':
      // A moment, and MySQL reads one in its own time zone. Whoever writes the
      // SQL lets the database fill it in.
      return 'now()';
    default:
      return `${date} ${time}`;
  }
}

export function scalarEquals(a: Scalar | undefined, b: Scalar | undefined): boolean {
  const left = a ?? null;
  const right = b ?? null;
  // NULL and the text "null" are different values.
  return left === null || right === null ? left === right : String(left) === String(right);
}
