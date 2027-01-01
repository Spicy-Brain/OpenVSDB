import { DatabaseClient, DatabaseSession } from '../db/client';
import { baseType } from '../db/valueCodec';
import { selectedColumn } from '../sql/columnValues';
import { quoteIdentifier } from '../sql/identifier';
import { identifierName, isWord, significantTokens } from '../sql/lexer';
import { sqlLiteral } from '../sql/literals';
import { ColumnInfo, RawValue, TableInfo } from '../types';
import {
  DumpColumn,
  Script,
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

/** A 0 in an AUTO_INCREMENT column stays 0, and dates such as 2024-02-31 stay what they are. */
const SCRIPT_MODE = 'NO_AUTO_VALUE_ON_ZERO,ALLOW_INVALID_DATES';

const HEADER = `SET NAMES utf8mb4;
SET @OLD_SQL_MODE = @@SQL_MODE, SQL_MODE = '${SCRIPT_MODE}';
SET @OLD_TIME_ZONE = @@TIME_ZONE, TIME_ZONE = '+00:00';
SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS = 0;
`;

const FOOTER = `
SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;
SET TIME_ZONE = @OLD_TIME_ZONE;
SET SQL_MODE = @OLD_SQL_MODE;
`;

export async function dumpMySql(script: Script, client: DatabaseClient, schema: string): Promise<void> {
  const { session, write, options } = script;
  await useForDefinitions(session, schema);
  // The snapshot is only taken at this level.
  await exec(session, 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await exec(session, 'START TRANSACTION WITH CONSISTENT SNAPSHOT');

  const [[databaseCollation]] = await query(session, 'SELECT @@collation_database');
  await write(comment(`Dump of database ${schema} by OpenVSDB`));
  await write(`${comment(`Load it into an empty database. The original has COLLATE ${String(databaseCollation)}.`)}\n${HEADER}`);
  await warnAboutInvisible(script, schema);

  const objects = await client.listObjects(schema);
  for (const { name } of objects.filter((object) => object.type === 'table')) {
    checkCancelled(options);
    options.onProgress?.(name);
    await write(`\n${comment(`Table ${name}`)}${ended(await tableDefinition(session, name))}`);
    const info = await client.getTableInfo(schema, name, 'table');
    await writeRows(script, info, dumpColumns(info));
  }

  const set = settingsWriter(write);
  const program = (type: string, name: string) => writeProgram(script, set, String(databaseCollation), type, name);
  const inSchema = `= ${sqlLiteral(schema, 'mysql')}`;
  const unreadable = new Set<string>();
  const routines = await query(
    session,
    `SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.routines
     WHERE ROUTINE_SCHEMA ${inSchema} ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
  );
  for (const [type, name] of routines) {
    if (!(await program(String(type), String(name)))) {
      unreadable.add(String(name));
    }
  }

  const views = objects.filter((object) => object.type === 'view').map((view) => view.name);
  await writeViews(script, set, views, unreadable);

  // After the data: loading rows must not fire them.
  const triggers = await query(
    session,
    `SELECT TRIGGER_NAME FROM information_schema.triggers
     WHERE TRIGGER_SCHEMA ${inSchema}
     ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`,
  );
  for (const [name] of triggers) {
    await program('TRIGGER', String(name));
  }
  const events = await query(
    session,
    `SELECT EVENT_NAME FROM information_schema.events WHERE EVENT_SCHEMA ${inSchema} ORDER BY EVENT_NAME`,
  );
  for (const [name] of events) {
    await program('EVENT', String(name));
  }

  await write(FOOTER);
}

export async function dumpMySqlTable(
  script: Script,
  client: DatabaseClient,
  target: Omit<ExportTarget, 'page' | 'pageSize'>,
): Promise<number> {
  const { session, write } = script;
  await write(HEADER);
  if (target.objectType === 'table') {
    await exec(session, 'SET @grid_mode = @@sql_mode, @grid_zone = @@time_zone');
    await useForDefinitions(session, target.schema);
    await write(`\n${ended(await tableDefinition(session, target.table))}\n`);
    // Filters have to mean what they do in the grid.
    await exec(session, 'SET SESSION sql_mode = @grid_mode, time_zone = @grid_zone');
  }
  const info = await client.getTableInfo(target.schema, target.table, target.objectType);
  const written = await writeRows(script, info, dumpColumns(info), target);
  await write(FOOTER);
  return written;
}

/**
 * SHOW CREATE leaves names unqualified only for the current database, follows
 * the SQL mode in how it quotes, and shows default times in the session's zone.
 */
async function useForDefinitions(session: DatabaseSession, schema: string): Promise<void> {
  await exec(session, `USE ${quoteIdentifier('mysql', schema)}`);
  await exec(session, "SET SESSION sql_mode = '', time_zone = '+00:00'");
}

/** What the database computes itself is left out. */
function dumpColumns(info: TableInfo): DumpColumn[] {
  return info.columns
    .filter((column) => !column.isGenerated)
    .map((column) => ({ name: column.name, literal: (value) => sqlLiteral(value, 'mysql'), ...exactly(info, column) }));
}

function exactly(info: TableInfo, column: ColumnInfo): Pick<DumpColumn, 'expression'> & Partial<DumpColumn> {
  const name = quoteIdentifier('mysql', column.name);
  if (!column.isEditable) {
    // Spatial values only have a lossless form as raw bytes.
    return { expression: `HEX(${name})`, literal: (value) => (value === null ? 'NULL' : `0x${String(value)}`) };
  }
  switch (baseType(column.dataType)) {
    case 'timestamp':
      // In UTC, whatever the time zone of the session. 0 is the zero date.
      return {
        expression: `IF(UNIX_TIMESTAMP(${name}) = 0, '0000-00-00 00:00:00',
          TIMESTAMP '1970-01-01 00:00:00' + INTERVAL UNIX_TIMESTAMP(${name}) SECOND)`,
      };
    default:
      return { expression: selectedColumn('mysql', info.name, column.name) };
  }
}

/** The server leaves out what an account may not see, without a word. */
async function warnAboutInvisible(script: Script, schema: string): Promise<void> {
  const { session } = script;
  const held = new Set<string>();
  for (const [grant] of await query(session, 'SHOW GRANTS')) {
    const [, privileges, on] = /^GRANT (.+?) ON (\*|`(?:[^`]|``)+`)\.\* TO /.exec(String(grant)) ?? [];
    if (!privileges) {
      continue;
    }
    // Databases are granted by pattern.
    const pattern = on === '*' ? '%' : on.slice(1, -1).replaceAll('``', '`');
    const [[matches]] = await query(
      session,
      `SELECT ${sqlLiteral(schema, 'mysql')} LIKE ${sqlLiteral(pattern, 'mysql')}`,
    );
    if (Number(matches) === 1) {
      privileges.split(/,\s*/).forEach((privilege) => held.add(on === '*' ? `global ${privilege}` : privilege));
    }
  }
  const seenWith = {
    'tables and views': ['SELECT'],
    routines: ['EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE', 'global SELECT', 'global SHOW_ROUTINE'],
    triggers: ['TRIGGER'],
    events: ['EVENT'],
  };
  const unsure = Object.entries(seenWith)
    .filter(([, any]) => !['ALL PRIVILEGES', ...any].some((name) => held.has(name) || held.has(`global ${name}`)))
    .map(([what]) => what);
  if (unsure.length > 0) {
    await warn(
      script,
      `This account may not be allowed to see all of these in "${schema}": ${unsure.join(', ')}. ` +
        'Any it cannot see are missing from this file.',
    );
  }
}

type SetSettings = (wanted: Record<string, string>) => Promise<void>;

/** Writes a SET for the settings that are not like this already. */
function settingsWriter(write: Script['write']): SetSettings {
  const current: Record<string, string> = {};
  return async (wanted) => {
    const changed = Object.entries(wanted).filter(([name, value]) => current[name] !== value);
    if (changed.length > 0) {
      await write(`SET ${changed.map(([name, value]) => `${name} = ${sqlLiteral(value, 'mysql')}`).join(', ')};\n`);
      Object.assign(current, wanted);
    }
  };
}

/**
 * Write a routine, trigger, or event. They run in the SQL mode, time zone, and
 * collation they were created in. Returns false if it cannot be read.
 */
async function writeProgram(
  script: Script,
  set: SetSettings,
  databaseCollation: string,
  type: string,
  name: string,
): Promise<boolean> {
  const { write } = script;
  const title = `${type[0]}${type.slice(1).toLowerCase()}`;
  await write(`\n${comment(`${title} ${name}`)}`);
  const { rows, refusal } = await attempt(script, `SHOW CREATE ${type} ${quoteIdentifier('mysql', name)}`);
  const [, mode, ...rest] = rows[0] ?? [];
  // Only events have a time zone, before the statement.
  const [zone] = type === 'EVENT' ? rest.splice(0, 1) : [];
  const [ddl, , collation, createdWith] = rest;
  if (typeof ddl !== 'string') {
    const reason = refusal?.message ?? 'this account may not read its definition.';
    await warn(script, `${title} "${name}" is missing from this file: ${reason}`);
    return false;
  }
  // MySQL 8 no longer knows this mode, which was on by default before.
  const modes = String(mode).split(',').filter((item) => item !== 'NO_AUTO_CREATE_USER');
  await set({
    SQL_MODE: modes.join(','),
    COLLATION_CONNECTION: String(collation),
    ...(zone === undefined ? {} : { TIME_ZONE: String(zone) }),
  });
  const definition = `DELIMITER ;;\n${ended(withoutDefiner(ddl), ';;')}DELIMITER ;\n`;
  // Only if there is no way around it: not every account may do this.
  const otherDatabase = createdWith !== databaseCollation && declaresText(ddl);
  await write(
    otherDatabase
      ? `ALTER DATABASE COLLATE ${String(createdWith)};\n${definition}ALTER DATABASE COLLATE ${databaseCollation};\n`
      : definition,
  );
  return true;
}

/** Parameters and variables take their character set from the database, unless they name one. */
function declaresText(ddl: string): boolean {
  const tokens = significantTokens(ddl, 'mysql');
  return tokens.some(
    (token, index) =>
      (token.kind === 'word' && /^(?:n?(?:var)?char(?:acter)?|(?:tiny|medium|long)?text)$/i.test(token.text)) ||
      (isWord(token, 'ENUM', 'SET') && tokens[index + 1]?.text === '('),
  );
}

/** Creating a view that does not work fails, and would end the import there. */
async function writeViews(
  script: Script,
  set: SetSettings,
  names: string[],
  unreadable: Set<string>,
): Promise<void> {
  const { write } = script;
  const views = new Map<string, string>();
  const collations = new Map<string, string>();
  const missing = new Map<string, string>();
  for (const name of names) {
    const quoted = quoteIdentifier('mysql', name);
    const { rows, refusal } = await attempt(script, `SHOW CREATE VIEW ${quoted}`);
    const [, ddl, , collation] = rows[0] ?? [];
    views.set(name, withoutDefiner(String(ddl ?? '')));
    collations.set(name, String(collation));
    const problem = refusal ?? (await attempt(script, `SELECT 1 FROM ${quoted} LIMIT 0`)).refusal;
    // The definer is left out anyway, so it may be gone.
    if (problem && problem.code !== 'ER_NO_SUCH_USER') {
      missing.set(name, problem.message);
    }
  }

  for (const [name, ddl] of inDependencyOrder(views)) {
    const needed =
      viewsReadBy(ddl, views).find((view) => missing.has(view)) ??
      [...unreadable].find((routine) => ddl.includes(`${quoteIdentifier('mysql', routine)}(`));
    if (needed !== undefined && !missing.has(name)) {
      missing.set(name, `it needs "${needed}", which is missing too.`);
    }
    if (!missing.has(name)) {
      await write(`\n${comment(`View ${name}`)}`);
      await set({ SQL_MODE: SCRIPT_MODE, COLLATION_CONNECTION: collations.get(name) as string });
      await write(ended(ddl));
    }
  }
  for (const [name, reason] of missing) {
    await write('\n');
    await warn(script, `View "${name}" is missing from this file: ${reason}`);
    await write(commentedOut(views.get(name) || 'Its definition could not be read.'));
  }
}

/** Views may select from views; put each one after those it reads. */
export function inDependencyOrder(views: Map<string, string>): Array<[string, string]> {
  const ordered: Array<[string, string]> = [];
  const visited = new Set<string>();
  const visit = (name: string) => {
    if (visited.has(name)) {
      return;
    }
    visited.add(name);
    const ddl = views.get(name) as string;
    viewsReadBy(ddl, views).forEach(visit);
    ordered.push([name, ddl]);
  };
  [...views.keys()].forEach(visit);
  return ordered;
}

/** Columns and aliases can have the name of a view, so only where a table can be counts. */
function viewsReadBy(ddl: string, views: Map<string, string>): string[] {
  const tokens = significantTokens(ddl, 'mysql');
  return tokens
    .filter((token, index) => {
      const before = tokens[index - 1];
      const canBeTable = isWord(before, 'FROM', 'JOIN', 'STRAIGHT_JOIN') || before?.text === '(' || before?.text === ',';
      return token.kind === 'ident' && canBeTable && tokens[index + 1]?.text !== '.';
    })
    .map(identifierName)
    .filter((name) => views.has(name));
}

/** The account that created an object rarely exists where the dump is loaded. */
export function withoutDefiner(ddl: string): string {
  const account = String.raw`(?:\x60(?:[^\x60]|\x60\x60)*\x60|'(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s@]+)`;
  return ddl.replace(new RegExp(String.raw`^(CREATE\b[^(]*?)\s+DEFINER\s*=\s*${account}@${account}`, 'i'), '$1');
}

async function tableDefinition(session: DatabaseSession, name: string): Promise<string> {
  const [row] = await query(session, `SHOW CREATE TABLE ${quoteIdentifier('mysql', name)}`);
  return String(row[1]);
}
