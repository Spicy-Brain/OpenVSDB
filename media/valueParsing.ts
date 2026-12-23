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

export function parseInputToScalar(text: string, column: TypedColumn): Scalar {
  // Exactly NULL, so that a person called Null can be stored.
  if (text === 'NULL') {
    return null;
  }
  if (isTextColumn(column)) {
    return text;
  }

  const trimmed = text.trim();
  if (trimmed === '') {
    return column.nullable ? null : '';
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
  if (isSwitch(column) || isNumericColumn(column)) {
    // Digits a JavaScript number cannot hold stay text; the database reads
    // them exactly. `1.50` would also lose its zero.
    const value = Number(trimmed);
    return String(value) === trimmed ? value : trimmed;
  }
  return trimmed;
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
