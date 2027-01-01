// How a value gets into SQL, decided once per column type: `storedValue` for
// writing it, `comparison` for finding it again. MySQL parameters arrive as
// text or bytes (see toDriverValue), which most types read exactly; the ones
// that do not are named here.
import { baseType, fromScalar, hexToBytes } from '../db/valueCodec';
import { ColumnInfo, RawValue, Scalar } from '../types';
import { BoundStatement } from './boundStatement';
import { SqlDialect, quoteIdentifier, quoteQualifiedIdentifier } from './identifier';

export type ComparisonOperator = '=' | '<>' | '>' | '>=' | '<' | '<=';

/**
 * A column to read, compare, or sort by. SQLite takes a "name" that is not a
 * column, say because it was dropped meanwhile, for the text 'name' and carries
 * on; "table"."name" is an error then.
 */
export function columnSql(dialect: SqlDialect, table: string, column: string): string {
  return dialect === 'sqlite' ? quoteQualifiedIdentifier(dialect, table, column) : quoteIdentifier(dialect, column);
}

/** {@link columnSql} for a SELECT list. mysql2 refuses results with these names in them. */
export function selectedColumn(dialect: SqlDialect, table: string, column: string): string {
  const sql = columnSql(dialect, table, column);
  return dialect === 'mysql' && /^__(proto|(define|lookup)[GS]etter)__$/.test(column)
    ? `${sql} AS ${quoteIdentifier(dialect, `_${column}`)}`
    : sql;
}

/**
 * The value to write into `column`. `bytes` says that `0x…` stands for bytes;
 * `replaced` is the value that was there, if any.
 */
export function storedValue(
  dialect: SqlDialect,
  column: ColumnInfo,
  value: Scalar,
  { bytes = false, replaced }: { bytes?: boolean; replaced?: Scalar } = {},
): BoundStatement {
  if (isNow(column, value)) {
    return currentTimestamp(dialect);
  }
  const own = bytes ? typedBytes(value) : value;
  if (dialect === 'mysql') {
    return parameter(mysqlValue(column, value) ?? own);
  }
  // Without a column type, only the old value tells that this holds numbers.
  const number = keepsStorageClass(column) && typeof replaced === 'number' ? numberIn(value) : undefined;
  return parameter(number ?? infinityIn(column, value) ?? own);
}

/**
 * `column operator value`, true for the rows that show this value. `typed`
 * means a person may have typed it, so that `5` can be a number or text.
 */
export function comparison(
  dialect: SqlDialect,
  table: string,
  column: ColumnInfo,
  operator: ComparisonOperator,
  value: Scalar,
  { bytes = false, typed = false }: { bytes?: boolean; typed?: boolean } = {},
): BoundStatement {
  const name = columnSql(dialect, table, column.name);
  const compared = (before: string, param: RawValue, after = '') =>
    new BoundStatement([`${name} ${operator} ${before}`, after], [param]);

  if (isNow(column, value)) {
    return new BoundStatement([`${name} ${operator} ${currentTimestamp(dialect).sql}`], []);
  }

  const own = fromScalar(value, bytes);
  if (dialect === 'mysql') {
    switch (value === null ? undefined : baseType(column.dataType)) {
      case 'bit':
        // Text and bytes compare with BIT as something else, and UNSIGNED
        // misses BIT(64) values with the top bit set.
        return compared('CAST(', bitNumber(value), ' AS DECIMAL(20))');
      case 'json':
        // Text that is not JSON, such as abc, finds the string "abc".
        return isJson(String(value)) ? compared('CAST(', value, ' AS JSON)') : compared('', value);
      case 'float': {
        // The column holds the nearest 4-byte float, not the 1.1 it shows.
        const number = Number(value);
        return compared('', Number.isFinite(number) ? Math.fround(number) : value);
      }
      default:
        return compared('', mysqlValue(column, value) ?? own);
    }
  }

  // SQLite tells 5 from '5' in a column without a type. Integers past 2^53
  // travel as text, so for those even a value we read ourselves can be either.
  const number = keepsStorageClass(column) ? numberIn(own) : undefined;
  if (number === undefined || !(typed || typeof number === 'bigint')) {
    return compared('', infinityIn(column, value) ?? own);
  }
  if (operator === '=' || operator === '<>') {
    return new BoundStatement([`${name} ${operator === '=' ? 'IN' : 'NOT IN'} (`, ', ', ')'], [own, number]);
  }
  return compared('', number);
}

function parameter(value: RawValue): BoundStatement {
  return new BoundStatement(['', ''], [value]);
}

/** The parameter for types that read text or bytes as something else than was meant. */
function mysqlValue(column: ColumnInfo, value: Scalar): RawValue | undefined {
  if (value === null) {
    return undefined;
  }
  switch (baseType(column.dataType)) {
    case 'bit':
      // As text, 1 would be stored as the character "1".
      return bigIntToBytes(bitNumber(value));
    case 'year':
      // The number 0 is the year 0000, but the text '0' is 2000.
      return String(value) === '0' ? '0000' : undefined;
    default:
      return undefined;
  }
}

/** Infinity in a SQLite column for numbers, where toScalar had to spell it out. */
function infinityIn(column: ColumnInfo, value: Scalar): number | undefined {
  return (value === 'Infinity' || value === '-Infinity') && /real|floa|doub|num|dec/i.test(column.dataType)
    ? Number(value)
    : undefined;
}

/** `now()` in a TIMESTAMP is a moment, which only the database can name in its own time zone. */
function isNow(column: ColumnInfo, value: Scalar): boolean {
  return value === 'now()' && baseType(column.dataType) === 'timestamp';
}

function currentTimestamp(dialect: SqlDialect): BoundStatement {
  return new BoundStatement([dialect === 'mysql' ? 'CURRENT_TIMESTAMP' : "datetime('now', 'localtime')"], []);
}

/** SQLite columns that store numbers as numbers and text as text, whatever is written. */
function keepsStorageClass({ dataType }: ColumnInfo): boolean {
  return /^\s*(any)?\s*$|blob/i.test(dataType) && !/int|char|clob|text/i.test(dataType);
}

/** The number that text such as `5` or `2.50` spells, exactly. */
function numberIn(value: RawValue): number | bigint | undefined {
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) {
    return undefined;
  }
  const number = Number(value);
  if (Math.abs(number) <= Number.MAX_SAFE_INTEGER) {
    return number;
  }
  const exact = value.includes('.') ? undefined : BigInt(value);
  return exact !== undefined && BigInt.asIntN(64, exact) === exact ? exact : undefined;
}

/** Bytes someone may have typed: a slip must not be stored as the characters of the hex. */
function typedBytes(value: Scalar): RawValue {
  if (typeof value !== 'string' || !/^0x/i.test(value)) {
    return value;
  }
  const bytes = hexToBytes(value);
  if (!bytes) {
    throw new Error(`${shorten(value)} is not complete: after 0x, every byte needs two digits from 0 to 9 or a to f.`);
  }
  return bytes;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function bitNumber(value: Scalar): bigint {
  const text = typeof value === 'boolean' ? String(Number(value)) : String(value).trim();
  if (!/^(\d+|0x([0-9a-f]{2})+)$/i.test(text)) {
    throw new Error(`${shorten(text) || 'An empty text'} is not a BIT value. Enter a number, or bytes such as 0x01.`);
  }
  return BigInt(text);
}

function bigIntToBytes(value: bigint): Uint8Array {
  const hex = value.toString(16);
  return new Uint8Array(Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex'));
}

function shorten(text: string): string {
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}
