import { constants } from 'node:buffer';
import { DatabaseSession, QueryCancelledError } from '../db/client';
import { ScriptError } from './scriptRunner';
import { SqlStatement, classifyStatement } from './statements';

export interface ImportOutcome {
  /** Statements that ran successfully. */
  completed: number;
  affectedRows: number;
  error?: ScriptError;
  /** Nothing the script did was kept, except as {@link partlyKept} says. */
  rolledBack: boolean;
  /** The rollback did not undo rows in tables without transactions, such as MyISAM. */
  partlyKept?: boolean;
  /** The script opened a transaction and never finished it; that part is undone. */
  unfinishedTransaction: boolean;
}

/**
 * The text of a script file. Refuses bytes that are not text: decoding them
 * anyway would replace them, and import damaged data without an error.
 */
export function decodeScript(bytes: Uint8Array): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    if (bytes.length > constants.MAX_STRING_LENGTH) {
      throw new Error(
        `This file is too large to import here: the limit is ${Math.floor(constants.MAX_STRING_LENGTH / 1024 / 1024)} MB. ` +
          'Load it with the "mysql" or "sqlite3" command-line client instead.',
      );
    }
    throw new Error(
      'The file is not UTF-8 text, so importing it would damage its data. For a dump with binary columns, ' +
        'create it with "mysqldump --hex-blob"; otherwise save the file as UTF-8 first.',
    );
  }
}

/**
 * Run a script file. When the script does not manage transactions itself and
 * the database can undo everything in it, it either applies completely or not
 * at all.
 */
export async function importScript(
  session: DatabaseSession,
  statements: SqlStatement[],
  options: { onProgress?(completed: number): void; isCancelled?(): boolean } = {},
): Promise<ImportOutcome> {
  const atomic = canRunAtomically(session, statements);
  const outcome: ImportOutcome = {
    completed: 0,
    affectedRows: 0,
    rolledBack: false,
    unfinishedTransaction: false,
  };

  if (atomic) {
    await session.run('BEGIN', { maxRows: 0 });
  }
  let inTransaction = false;
  for (const statement of statements) {
    inTransaction = session.transactionOpen;
    if (options.isCancelled?.()) {
      outcome.error = {
        message: 'Import cancelled.',
        statement,
        statementIndex: outcome.completed,
        cancelled: true,
      };
      break;
    }
    try {
      for (const { affectedRows } of await session.run(statement.sql, { maxRows: 0, scriptFile: true })) {
        outcome.affectedRows += affectedRows ?? 0;
      }
    } catch (error) {
      outcome.error = {
        message: error instanceof Error ? error.message : String(error),
        statement,
        statementIndex: outcome.completed,
        cancelled: error instanceof QueryCancelledError,
      };
      break;
    }
    outcome.completed += 1;
    options.onProgress?.(outcome.completed);
  }

  if (!session.isAlive()) {
    outcome.rolledBack = atomic;
    outcome.unfinishedTransaction = !atomic && inTransaction;
  } else if (session.transactionOpen) {
    if (atomic && !outcome.error) {
      await session.run('COMMIT', { maxRows: 0 });
    } else {
      await session.run('ROLLBACK', { maxRows: 0 });
      outcome.partlyKept = await rollbackWasIncomplete(session);
      outcome.rolledBack = atomic;
      outcome.unfinishedTransaction = !atomic;
    }
  } else if (outcome.error && inTransaction) {
    // The server gave up on the transaction by itself, as after a deadlock.
    outcome.rolledBack = atomic;
    outcome.unfinishedTransaction = !atomic;
  }
  return outcome;
}

const ER_WARNING_NOT_COMPLETE_ROLLBACK = 1196;

async function rollbackWasIncomplete(session: DatabaseSession): Promise<boolean> {
  if (session.dialect !== 'mysql') {
    return false;
  }
  const [{ rows }] = await session.run('SHOW WARNINGS', { maxRows: 100 });
  return rows.some(([, code]) => Number(code) === ER_WARNING_NOT_COMPLETE_ROLLBACK);
}

function canRunAtomically(session: DatabaseSession, statements: SqlStatement[]): boolean {
  return statements.every(({ sql }) => {
    const { kind, verb } = classifyStatement(sql, session.dialect);
    if (kind === 'transaction') {
      return false;
    }
    if (session.dialect === 'mysql') {
      // Structure changes commit whatever came before them.
      return kind !== 'ddl';
    }
    // SQLite undoes structure changes too, but these need to run outside.
    return !['PRAGMA', 'VACUUM', 'ATTACH', 'DETACH'].includes(verb);
  });
}
