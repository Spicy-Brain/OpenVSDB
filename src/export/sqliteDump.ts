import { DatabaseClient, DatabaseSession } from '../db/client';
import { columnSql } from '../sql/columnValues';
import { quoteIdentifier, quoteQualifiedIdentifier } from '../sql/identifier';
import { identifierName, isWord, significantTokens } from '../sql/lexer';
import { sqlLiteral } from '../sql/literals';
import { RawValue, TableInfo } from '../types';
import {
  DumpColumn,
  Script,
  TableView,
  attempt,
  checkCancelled,
  comment,
  commentedOut,
  ended,
  exec,
  query,
  warn,
  writeRows,
} from './dumpScript';
import { ExportTarget } from './tableSource';

export async function dumpSqlite(script: Script, client: DatabaseClient, schema: string): Promise<void> {
  const { session, write, options } = script;
  await exec(session, 'BEGIN');
  const quotedSchema = quoteIdentifier('sqlite', schema);
  const pragma = async (name: string) => (await query(session, `PRAGMA ${quotedSchema}.${name}`))[0][0];

  await write(comment(`Dump of SQLite database ${schema} by OpenVSDB`));
  await write(`${comment('Load it into an empty database.')}\n`);
  const encoding = await pragma('encoding');
  if (encoding !== 'UTF-8') {
    await write(`PRAGMA encoding = '${String(encoding)}';\n`);
  }
  await write('PRAGMA foreign_keys = OFF;\nBEGIN;\n');
  for (const name of ['user_version', 'application_id']) {
    const value = Number(await pragma(name));
    if (value !== 0) {
      await write(`PRAGMA ${name} = ${value};\n`);
    }
  }

  const objects = await readObjects(session, schema);
  const indexesOfOthers: string[] = [];
  for (const { name, sql } of objects.filter(({ type }) => type === 'table')) {
    checkCancelled(options);
    options.onProgress?.(name);
    await write(`\n${comment(`Table ${name}`)}`);
    const virtual = virtualTable(sql);
    const canHaveRows = await writeDefinition(script, schema, name, sql, virtual);
    if (virtual?.content === 'elsewhere') {
      indexesOfOthers.push(name);
    } else if (canHaveRows) {
      await writeTableRows(script, await client.getTableInfo(schema, name, 'table'), virtual);
    }
  }

  const has = async (table: string) =>
    (await query(session, `SELECT 1 FROM ${quotedSchema}.sqlite_master WHERE name = '${table}'`)).length > 0;
  if (await has('sqlite_sequence')) {
    await write('\nDELETE FROM sqlite_sequence;\n');
    for (const [name, sequence] of await query(session, `SELECT name, seq FROM ${quotedSchema}.sqlite_sequence`)) {
      const values = `${sqlLiteral(name, 'sqlite')}, ${sqlLiteral(sequence, 'sqlite')}`;
      await write(`INSERT INTO sqlite_sequence (name, seq) VALUES (${values});\n`);
    }
  }

  const writeAll = async (wanted: string) => {
    for (const { name, sql } of objects.filter(({ type }) => type === wanted)) {
      await write(`\n${comment(`${wanted[0].toUpperCase()}${wanted.slice(1)} ${name}`)}${ended(sql)}`);
    }
  };
  await writeAll('index');
  await writeAll('view');
  for (const name of indexesOfOthers) {
    await writeRebuild(script, schema, name);
  }
  await writeAll('trigger');
  if (await has('sqlite_stat1')) {
    await write('\nANALYZE;\n');
  }
  await write('\nCOMMIT;\nPRAGMA foreign_keys = ON;\n');
}

export async function dumpSqliteTable(
  script: Script,
  client: DatabaseClient,
  target: Omit<ExportTarget, 'page' | 'pageSize'>,
): Promise<number> {
  const { session, write } = script;
  const { schema, table: name } = target;
  if (target.objectType === 'view') {
    const info = await client.getTableInfo(schema, name, 'view');
    return writeRows(script, info, await dumpColumns(session, info), target);
  }
  const objects = await readObjects(session, schema, name);
  const table = objects.find(({ type }) => type === 'table');
  if (!table) {
    throw new Error(`Table not found: ${schema}.${name}`);
  }
  const virtual = virtualTable(table.sql);
  const canHaveRows = await writeDefinition(script, schema, name, table.sql, virtual);
  await write('\n');
  const written = canHaveRows
    ? await writeTableRows(script, await client.getTableInfo(schema, name, 'table'), virtual, target)
    : 0;
  // Triggers must not fire for the rows above.
  for (const type of ['index', 'trigger']) {
    for (const { sql } of objects.filter((object) => object.type === type)) {
      await write(`\n${ended(sql)}`);
    }
  }
  return written;
}

interface SqliteObject {
  type: string;
  name: string;
  sql: string;
}

/** In the order they were created, so whatever an object refers to is already there. */
async function readObjects(session: DatabaseSession, schema: string, table?: string): Promise<SqliteObject[]> {
  // Shadow tables come back by themselves when their virtual table is created.
  const rows = await query(
    session,
    `SELECT m.type, m.name, m.sql
     FROM ${quoteIdentifier('sqlite', schema)}.sqlite_master m
     LEFT JOIN pragma_table_list l ON l.schema = ${sqlLiteral(schema, 'sqlite')} AND l.name = m.name
     WHERE m.sql IS NOT NULL AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND l.type IS NOT 'shadow'
     ${table === undefined ? '' : `AND m.tbl_name = ${sqlLiteral(table, 'sqlite')}`}
     ORDER BY m.rowid`,
  );
  return rows.map(([type, name, sql]) => ({ type: String(type), name: String(name), sql: String(sql) }));
}

/** Virtual tables that hold rows of their own, and those that only show what others hold. */
const STORING_MODULES = ['fts3', 'fts4', 'fts5', 'rtree', 'rtree_i32', 'geopoly'];
const SHOWING_MODULES = ['fts5vocab', 'fts4aux', 'fts3tokenize', 'dbstat'];

interface VirtualTable {
  module: string;
  /** Full-text tables can index the rows of another table, or keep nothing but the index. */
  content: 'own' | 'elsewhere' | 'none';
}

function virtualTable(sql: string): VirtualTable | undefined {
  // SQLite stores this as CREATE VIRTUAL TABLE name USING module (options).
  const tokens = significantTokens(sql, 'sqlite');
  if (!isWord(tokens[1], 'VIRTUAL')) {
    return undefined;
  }
  const option = tokens.findIndex((token, index) => isWord(token, 'CONTENT') && tokens[index + 1]?.text === '=');
  const source = option === -1 ? undefined : tokens[option + 2]?.text;
  return {
    module: identifierName(tokens[5]).toLowerCase(),
    content: source === undefined ? 'own' : /^(''|""|``|\[\])$/.test(source) ? 'none' : 'elsewhere',
  };
}

/** Returns whether the table can take rows in the script. */
async function writeDefinition(
  script: Script,
  schema: string,
  name: string,
  sql: string,
  virtual: VirtualTable | undefined,
): Promise<boolean> {
  if (virtual && ![...STORING_MODULES, ...SHOWING_MODULES].includes(virtual.module)) {
    await warn(script, `Table "${name}" is missing from this file: it needs the SQLite extension "${virtual.module}".`);
    await script.write(commentedOut(sql));
    return false;
  }
  await script.write(ended(sql));
  if (virtual?.module === 'fts5') {
    await writeSearchSettings(script, schema, name);
  }
  if (virtual?.content === 'none') {
    await warn(
      script,
      `Table "${name}" is empty in this file: it is a search index without the text it was made from, ` +
        'which cannot be read back.',
    );
    return false;
  }
  return !virtual || STORING_MODULES.includes(virtual.module);
}

async function writeTableRows(
  script: Script,
  info: TableInfo,
  virtual: VirtualTable | undefined,
  view?: TableView,
): Promise<number> {
  const columns = await dumpColumns(script.session, info);
  // Whatever refers to a row of a full-text table does it by this number.
  const rowId = virtual?.module.startsWith('fts') ? [{ ...columns[0], name: 'rowid', expression: 'quote(rowid)' }] : [];
  return writeRows(script, info, [...rowId, ...columns], view);
}

/** Such as how matches are ranked. */
async function writeSearchSettings({ session, write }: Script, schema: string, name: string): Promise<void> {
  const config = quoteQualifiedIdentifier('sqlite', schema, `${name}_config`);
  const settings = await query(session, `SELECT k, v FROM ${config} WHERE k <> 'version'`);
  const table = quoteIdentifier('sqlite', name);
  for (const values of settings) {
    await write(
      `INSERT INTO ${table} (${table}, rank) VALUES (${values.map((value) => sqlLiteral(value, 'sqlite')).join(', ')});\n`,
    );
  }
}

/** Rows get new numbers when they are loaded, so an index of another table is made anew. */
async function writeRebuild(script: Script, schema: string, name: string): Promise<void> {
  const table = quoteIdentifier('sqlite', name);
  await script.write('\n');
  const { refusal } = await attempt(script, `SELECT * FROM ${quoteQualifiedIdentifier('sqlite', schema, name)} LIMIT 1`);
  if (refusal) {
    await warn(script, `Table "${name}" is empty in this file: what it indexes cannot be read. ${refusal.message}`);
    return;
  }
  await script.write(`INSERT INTO ${table} (${table}) VALUES ('rebuild');\n`);
}

/**
 * SQLite stores what it is given, whatever the column says: 5 and 5.0 are
 * different, and text can hold any bytes. So SQLite itself writes the values,
 * except for REAL, which it rounds, and for text with anything but printable
 * ASCII, which arrives as bytes to be looked at. What the database computes
 * itself is left out.
 */
async function dumpColumns(session: DatabaseSession, info: TableInfo): Promise<DumpColumn[]> {
  const [[encoding]] = await query(session, 'PRAGMA encoding');
  const decoder = new TextDecoder(String(encoding), { fatal: true, ignoreBOM: true });
  const literal = (value: RawValue) => {
    if (typeof value === 'number') {
      return realLiteral(value);
    }
    return value instanceof Uint8Array ? textLiteral(value, decoder) : String(value);
  };
  return info.columns
    .filter((column) => !column.isGenerated)
    .map(({ name }) => {
      const column = columnSql('sqlite', info.name, name);
      return {
        name,
        literal,
        expression: `CASE WHEN typeof(${column}) = 'real' THEN ${column}
          WHEN typeof(${column}) = 'text' AND (instr(${column}, char(0)) OR ${column} GLOB '*[^ -~]*')
          THEN CAST(${column} AS BLOB)
          ELSE quote(${column}) END`,
      };
    });
}

function realLiteral(value: number): string {
  const text = Object.is(value, -0) ? '-0' : sqlLiteral(value, 'sqlite');
  return /^-?\d+$/.test(text) ? `${text}.0` : text;
}

function textLiteral(bytes: Uint8Array, decoder: TextDecoder): string {
  try {
    return sqlLiteral(decoder.decode(bytes), 'sqlite');
  } catch {
    // Old programs store text in other encodings.
    return `CAST(${sqlLiteral(bytes, 'sqlite')} AS TEXT)`;
  }
}
