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
    return `'${value.replace(/[\\'\0\n\r\x1a]/g, (char) => MYSQL_ESCAPES[char])}'`;
  }
  return sqliteText(value);
}

/** Besides what would end the string, whatever the command-line client changes as it reads a file. */
const MYSQL_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  "'": "''",
  '\0': '\\0',
  '\n': '\\n',
  '\r': '\\r',
  '\x1a': '\\Z',
};

/**
 * SQLite has no escapes, but statements end at a NUL and the command-line
 * client drops the `\r` of `\r\n`. A blob cast to text would be shorter, but it
 * means something else in a UTF-16 database.
 */
function sqliteText(value: string): string {
  let sql = `'${value.replace(/'/g, "''")}'`;
  for (const [char, code, name] of [['\0', 0, '0'], ['\r', 13, 'r']] as const) {
    if (value.includes(char)) {
      let mark = `\\${name}`;
      while (value.includes(mark)) {
        mark = `\\${mark}`;
      }
      sql = `replace(${sql.replaceAll(char, () => mark)}, '${mark}', char(${code}))`;
    }
  }
  return sql;
}
