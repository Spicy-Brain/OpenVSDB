import { RawValue } from '../types';
import { SqlDialect } from './identifier';

/** Render a value as a SQL literal the given dialect reads back unchanged. */
export function sqlLiteral(value: RawValue | undefined, dialect: SqlDialect): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      // Only SQLite can store infinities; an overflowing literal is how it spells them.
      return Number.isNaN(value) || dialect === 'mysql' ? 'NULL' : value > 0 ? '9e999' : '-9e999';
    }
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  if (value instanceof Uint8Array) {
    const hex = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');
    if (dialect === 'sqlite') {
      return `X'${hex}'`;
    }
    // MySQL has no empty 0x literal.
    return hex ? `0x${hex}` : "''";
  }

  if (dialect === 'mysql') {
    // MySQL treats backslash as an escape character by default.
    return `'${value.replace(/\\/g, '\\\\').replace(/\0/g, '\\0').replace(/'/g, "''")}'`;
  }
  // SQLite text literals end at a NUL character.
  return value.includes('\0')
    ? `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`
    : `'${value.replace(/'/g, "''")}'`;
}
