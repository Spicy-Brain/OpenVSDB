import { ColumnInfo, RawValue, Scalar } from '../types';

/** Convert a driver value into the JSON-safe form webviews and text use. */
export function toScalar(value: unknown): Scalar {
  if (value === null || value === undefined) {
    return null;
  }

  // SQLite can store infinities, but JSON cannot say them.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    // Past 2^53 a number would silently become a different number.
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  // Covers Buffer too (Buffer extends Uint8Array).
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`;
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** The bytes a `0x…` string stands for, or undefined if it is not valid hex. */
export function hexToBytes(text: string): Uint8Array | undefined {
  return /^0x(?:[0-9a-f]{2})*$/i.test(text) ? new Uint8Array(Buffer.from(text.slice(2), 'hex')) : undefined;
}

/** Undo {@link toScalar} for a value known to be bytes. */
export function fromScalar(value: Scalar, binary: boolean): RawValue {
  return binary && typeof value === 'string' ? (hexToBytes(value) ?? value) : value;
}

/**
 * MySQL's binary protocol widens FLOAT to a double, turning 1.1 into
 * 1.100000023841858. Return the shortest number that is the same float.
 */
export function shortestFloat(value: number): number {
  for (let digits = 1; digits <= 9; digits += 1) {
    const candidate = Number(value.toPrecision(digits));
    if (Math.fround(candidate) === Math.fround(value)) {
      return candidate;
    }
  }
  return value;
}

/** Base type without length, attributes, or enum members: `int(11) unsigned` → `int`. */
export function baseType(dataType: string): string {
  return /^[a-z_]*/i.exec(dataType.trim())![0].toLowerCase();
}

/** Whether the database still holds the value the user was shown. */
export function sameAsShown(current: RawValue, shown: Scalar): boolean {
  const now = toScalar(current);
  if (now === null || shown === null) {
    return now === shown;
  }
  return String(now) === String(shown);
}

/** Convert a driver row into the scalars plus a list of the byte columns. */
export function describeRow(
  columns: Array<Pick<ColumnInfo, 'name'>>,
  row: RawValue[],
): { values: Record<string, Scalar>; binary: string[] } {
  return {
    // Assigning would lose a column called __proto__.
    values: Object.fromEntries(columns.map((column, index) => [column.name, toScalar(row[index])])),
    binary: columns.filter((_, index) => row[index] instanceof Uint8Array).map((column) => column.name),
  };
}
