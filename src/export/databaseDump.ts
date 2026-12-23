import { DatabaseClient, DatabaseSession } from '../db/client';
import { quoteIdentifier } from '../sql/identifier';
import { significantTokens, identifierName } from '../sql/lexer';
import { sqlLiteral } from '../sql/literals';
import { buildTableSelect } from '../sql/tableSelect';
import { RawValue, TableInfo } from '../types';
import { batchedInserts } from './extractors';

export type WriteText = (text: string) => Promise<void>;

export interface DumpOptions {
  onProgress?(message: string): void;
  isCancelled?(): boolean;
}

export class ExportCancelledError extends Error {
  override readonly name = 'ExportCancelledError';
  constructor() {
    super('Export cancelled.');
  }
}

/**
 * Write one schema as a script that recreates it in an empty database of any
 * name. Everything is read from a single snapshot, so tables agree with each
 * other even while the database is being written to.
 */
export async function dumpDatabase(
  client: DatabaseClient,
  schema: string,
  write: WriteText,
  options: DumpOptions = {},
): Promise<void> {
  const session = await client.openSession({ readOnly: true });
  try {
    const dump = client.dialect === 'mysql' ? dumpMySql : dumpSqlite;
    await dump(client, session, schema, write, options);
  } finally {
    await session.dispose();
  }
}

async function dumpMySql(
  client: DatabaseClient,
  session: DatabaseSession,
  schema: string,
  write: WriteText,
  options: DumpOptions,
): Promise<void> {
  // SHOW CREATE leaves names unqualified only for the current database, and
  // follows the SQL mode in how it quotes. TIMESTAMPs are read in UTC, so the
  // script means the same moments wherever it is loaded.
  await exec(session, `USE ${quoteIdentifier('mysql', schema)}`);
  await exec(session, "SET SESSION sql_mode = '', time_zone = '+00:00'");
  await exec(session, 'START TRANSACTION WITH CONSISTENT SNAPSHOT');

  await write(
    [
      `-- Dump of database ${schema} by OpenVSDB`,
      '-- Load it into an empty database.',
      '',
      'SET NAMES utf8mb4;',
      "SET @OLD_SQL_MODE = @@SQL_MODE, SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';",
      "SET @OLD_TIME_ZONE = @@TIME_ZONE, TIME_ZONE = '+00:00';",
      'SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS = 0;',
      '',
    ].join('\n'),
  );

  const objects = await client.listObjects(schema);
  for (const table of objects.filter((object) => object.type === 'table')) {
    checkCancelled(options);
    options.onProgress?.(table.name);
    await write(`\n-- Table ${table.name}\n${await showCreate(session, 'TABLE', table.name, 1)};\n`);
    const info = await client.getTableInfo(schema, table.name, 'table');
    await writeRows(session, info, write, options);
  }

  const literalSchema = sqlLiteral(schema, 'mysql');
  const routines = await query(
    session,
    `SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.routines
     WHERE ROUTINE_SCHEMA = ${literalSchema} ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
  );
  for (const [type, name] of routines) {
    await writeProgram(session, String(type), String(name), write);
  }

  const views = new Map<string, string>();
  for (const view of objects.filter((object) => object.type === 'view')) {
    views.set(view.name, withoutDefiner(await showCreate(session, 'VIEW', view.name, 1)));
  }
  for (const [name, ddl] of inDependencyOrder(views)) {
    await write(`\n-- View ${name}\n${ddl};\n`);
  }

  // After the data: loading rows must not fire them.
  const triggers = await query(
    session,
    `SELECT TRIGGER_NAME FROM information_schema.triggers
     WHERE TRIGGER_SCHEMA = ${literalSchema}
     ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`,
  );
  for (const [name] of triggers) {
    await writeProgram(session, 'TRIGGER', String(name), write);
  }
  const events = await query(
    session,
    `SELECT EVENT_NAME FROM information_schema.events WHERE EVENT_SCHEMA = ${literalSchema} ORDER BY EVENT_NAME`,
  );
  for (const [name] of events) {
    await writeProgram(session, 'EVENT', String(name), write);
  }

  await write(
    [
      '',
      'SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;',
      'SET TIME_ZONE = @OLD_TIME_ZONE;',
      'SET SQL_MODE = @OLD_SQL_MODE;',
      '',
    ].join('\n'),
  );
}

async function dumpSqlite(
  client: DatabaseClient,
  session: DatabaseSession,
  schema: string,
  write: WriteText,
  options: DumpOptions,
): Promise<void> {
  await exec(session, 'BEGIN');
  const quotedSchema = quoteIdentifier('sqlite', schema);
  await write(
    [
      `-- Dump of SQLite database ${schema} by OpenVSDB`,
      '-- Load it into an empty database.',
      '',
      'PRAGMA foreign_keys = OFF;',
      'BEGIN;',
      '',
    ].join('\n'),
  );

  // Creation order, so whatever an object refers to is already there.
  const objects = await query(
    session,
    `SELECT m.type, m.name, m.sql, coalesce(l.type, '')
     FROM ${quotedSchema}.sqlite_master m
     LEFT JOIN pragma_table_list l ON l.schema = ${sqlLiteral(schema, 'sqlite')} AND l.name = m.name
     WHERE m.sql IS NOT NULL AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
     ORDER BY m.rowid`,
  );
  // Shadow tables come back by themselves when their virtual table is created.
  const own = objects.filter(([, , , kind]) => kind !== 'shadow');

  for (const [type, name, sql, kind] of own) {
    if (type !== 'table') {
      continue;
    }
    checkCancelled(options);
    options.onProgress?.(String(name));
    await write(`\n-- Table ${String(name)}\n${String(sql)};\n`);
    const info = await client.getTableInfo(schema, String(name), 'table');
    const fullText = kind === 'virtual' && /\busing\s+fts[345]\b/i.test(String(sql));
    if (kind !== 'virtual' || fullText) {
      await writeRows(session, info, write, options, fullText ? ['rowid'] : []);
    } else {
      await write('-- Virtual table: its contents are not part of this dump.\n');
    }
  }

  const [hasSequence] = await query(session, `SELECT 1 FROM ${quotedSchema}.sqlite_master WHERE name = 'sqlite_sequence'`);
  if (hasSequence) {
    await write('\nDELETE FROM sqlite_sequence;\n');
    for (const [name, sequence] of await query(session, `SELECT name, seq FROM ${quotedSchema}.sqlite_sequence`)) {
      await write(
        `INSERT INTO sqlite_sequence (name, seq) VALUES (${sqlLiteral(name, 'sqlite')}, ${sqlLiteral(sequence, 'sqlite')});\n`,
      );
    }
  }

  for (const wanted of ['index', 'view', 'trigger']) {
    for (const [type, name, sql] of own) {
      if (type === wanted) {
        await write(`\n-- ${wanted[0].toUpperCase()}${wanted.slice(1)} ${String(name)}\n${String(sql)};\n`);
      }
    }
  }
  await write('\nCOMMIT;\nPRAGMA foreign_keys = ON;\n');
}

/** INSERTs for a whole table, leaving out what the database computes itself. */
export async function writeRows(
  session: DatabaseSession,
  info: TableInfo,
  write: WriteText,
  options: DumpOptions = {},
  extraColumns: string[] = [],
  view: Parameters<typeof buildTableSelect>[2] = {},
): Promise<number> {
  const { dialect } = session;
  const columns = info.columns.filter((column) => !column.isGenerated);
  // Spatial values only have a lossless form as raw bytes.
  const expressions = columns.map((column) => {
    const quoted = quoteIdentifier(dialect, column.name);
    return column.isEditable ? quoted : `HEX(${quoted})`;
  });
  const { sql, params } = buildTableSelect(dialect, info, view, { expressions: [...extraColumns, ...expressions] });
  const literal = (value: RawValue, index: number) =>
    columns[index - extraColumns.length]?.isEditable === false && value !== null
      ? `0x${String(value)}`
      : sqlLiteral(value, dialect);

  let written = 0;
  const table = { name: info.name, columns: [...extraColumns, ...columns.map((column) => column.name)] };
  for await (const batch of batchedInserts(table, session.stream(sql, params), dialect, literal)) {
    checkCancelled(options);
    await write(batch.sql);
    written += batch.rows;
    options.onProgress?.(`${info.name}: ${written.toLocaleString()} rows`);
  }
  return written;
}

/** The statements that create one table, split around its data. */
export async function tableDefinition(
  session: DatabaseSession,
  schema: string,
  table: string,
): Promise<{ create: string; afterData: string[] }> {
  if (session.dialect === 'mysql') {
    await exec(session, `USE ${quoteIdentifier('mysql', schema)}`);
    return { create: await showCreate(session, 'TABLE', table, 1), afterData: [] };
  }
  const rows = await query(
    session,
    `SELECT type, sql FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master
     WHERE tbl_name = ${sqlLiteral(table, 'sqlite')} AND sql IS NOT NULL
     ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid`,
  );
  const create = rows.find(([type]) => type === 'table');
  if (!create) {
    throw new Error(`Table not found: ${schema}.${table}`);
  }
  return { create: String(create[1]), afterData: rows.filter((row) => row !== create).map((row) => String(row[1])) };
}

/** Views may select from views; put each one after those it mentions. */
export function inDependencyOrder(views: Map<string, string>): Array<[string, string]> {
  const ordered: Array<[string, string]> = [];
  const visited = new Set<string>();
  const visit = (name: string) => {
    if (visited.has(name)) {
      return;
    }
    visited.add(name);
    const ddl = views.get(name) as string;
    for (const token of significantTokens(ddl, 'mysql')) {
      if (token.kind === 'ident' && views.has(identifierName(token))) {
        visit(identifierName(token));
      }
    }
    ordered.push([name, ddl]);
  };
  [...views.keys()].forEach(visit);
  return ordered;
}

/** The account that created an object rarely exists where the dump is loaded. */
export function withoutDefiner(ddl: string): string {
  const account = String.raw`(?:\x60(?:[^\x60]|\x60\x60)*\x60|'(?:[^']|'')*'|[^\s@]+)`;
  return ddl.replace(new RegExp(String.raw`^(CREATE\b[^(]*?)\s+DEFINER\s*=\s*${account}@${account}`, 'i'), '$1');
}

async function writeProgram(session: DatabaseSession, type: string, name: string, write: WriteText): Promise<void> {
  // Name, sql_mode, then the statement; events have the time zone in between.
  const ddl = await showCreate(session, type, name, type === 'EVENT' ? 3 : 2).catch(() => undefined);
  const title = `\n-- ${type[0]}${type.slice(1).toLowerCase()} ${name}\n`;
  await write(
    ddl === undefined
      ? `${title}-- Skipped: this account may not read its definition.\n`
      : `${title}DELIMITER ;;\n${withoutDefiner(ddl)};;\nDELIMITER ;\n`,
  );
}

async function showCreate(session: DatabaseSession, type: string, name: string, column: number): Promise<string> {
  const [row] = await query(session, `SHOW CREATE ${type} ${quoteIdentifier('mysql', name)}`);
  const ddl = row?.[column];
  if (typeof ddl !== 'string') {
    throw new Error(`The definition of ${type.toLowerCase()} "${name}" could not be read.`);
  }
  return ddl;
}

async function query(session: DatabaseSession, sql: string): Promise<RawValue[][]> {
  const [result] = await session.run(sql, { maxRows: Infinity });
  return result?.rows ?? [];
}

async function exec(session: DatabaseSession, sql: string): Promise<void> {
  await session.run(sql, { maxRows: 0 });
}

function checkCancelled(options: DumpOptions): void {
  if (options.isCancelled?.()) {
    throw new ExportCancelledError();
  }
}
