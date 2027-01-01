import * as mysql from 'mysql2';
import { hasOtherStringsIn } from '../sql/lexer';
import { BoundStatement } from '../sql/mutations';
import { RawValue } from '../types';
import { StatementExecutor } from './rowWriter';
import { shortestFloat } from './valueCodec';

/** The part of a mysql2 promise connection that row writes need. */
export type PromiseConnection = ReturnType<mysql.Connection['promise']>;

export function mysqlExecutor(connection: Pick<PromiseConnection, 'execute'>): StatementExecutor {
  const run = (statement: BoundStatement) =>
    connection.execute<mysql.RowDataPacket[][] | mysql.ResultSetHeader>({
      sql: statement.sql,
      values: statement.params.map(toDriverValue),
      rowsAsArray: true,
    });

  return {
    dialect: 'mysql',
    async select(statement) {
      const [rows, fields] = await run(statement);
      const floats = floatColumns(fields);
      return (rows as unknown as unknown[][]).map((row) => toRawRow(row, floats));
    },
    async execute(statement) {
      const [header] = await run(statement);
      return (header as mysql.ResultSetHeader).affectedRows;
    },
    async canRollBack(info) {
      const [rows] = await connection.execute<mysql.RowDataPacket[]>(
        `SELECT 1 FROM information_schema.tables t JOIN information_schema.engines e ON e.ENGINE = t.ENGINE
         WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ? AND e.TRANSACTIONS = 'NO'`,
        [info.schema, info.name],
      );
      return rows.length === 0;
    },
  };
}

/** Returns the SQL mode of the connection, which nothing can change from then on. */
export async function makeReadOnly(connection: Pick<PromiseConnection, 'query'>): Promise<string> {
  try {
    await connection.query('SET SESSION TRANSACTION READ ONLY');
    const [[{ mode }]] = await connection.query<mysql.RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    return String(mode);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`This connection is read-only, but the server refused read-only mode: ${reason}`);
  }
}

/**
 * Some things only the check of the SQL in front of a read-only connection
 * stops, such as INTO OUTFILE. That works only if the server sees the same
 * strings in it.
 */
export function assertReadAlike(sql: string, sqlMode: string): void {
  if (hasOtherStringsIn(sql, sqlMode)) {
    throw new Error(
      'This statement was not run. With the sql_mode of this server, a backslash does not escape the quote after it, ' +
        'and a read-only connection has to be sure where a text ends. Leave out the backslash before the quote; ' +
        'a quote inside a text can be written twice.',
    );
  }
}

/**
 * Everything but bytes goes to the server as text, which it converts exactly.
 * mysql2 binds numbers as DOUBLE, and a prepared statement that has seen a
 * DOUBLE rounds the text it is given for the same parameter later.
 */
export function toDriverValue(value: RawValue): string | null | Buffer {
  if (value === null) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return String(typeof value === 'boolean' ? Number(value) : value);
}

/** Indexes of FLOAT columns, which the binary protocol returns widened. */
export function floatColumns(fields: mysql.FieldPacket[] | undefined): number[] {
  return (fields ?? []).flatMap((field, index) =>
    (field.columnType ?? field.type) === mysql.Types.FLOAT ? [index] : [],
  );
}

export function toRawRow(row: unknown[], floats: number[] = []): RawValue[] {
  const values = row.map(toRawValue);
  for (const index of floats) {
    const value = values[index];
    if (typeof value === 'number') {
      values[index] = shortestFloat(value);
    }
  }
  return values;
}

function toRawValue(value: unknown): RawValue {
  if (value === undefined || value === null) {
    return null;
  }
  // Spatial values arrive as {x, y} objects.
  return typeof value === 'object' && !(value instanceof Uint8Array) ? JSON.stringify(value) : (value as RawValue);
}
