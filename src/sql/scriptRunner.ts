import { DatabaseSession, QueryCancelledError } from '../db/client';
import { RawQueryResult } from '../types';
import { SqlStatement } from './statements';

export interface ScriptError {
  message: string;
  /** The statement that failed. Earlier ones ran; later ones did not. */
  statement: SqlStatement;
  statementIndex: number;
  cancelled: boolean;
}

export interface ScriptOutcome {
  results: RawQueryResult[];
  error?: ScriptError;
}

/**
 * Run statements one after another in a session, stopping at the first error.
 * Results from before the error are kept: those statements did run.
 */
export async function runStatements(
  session: DatabaseSession,
  statements: SqlStatement[],
  options: { maxRows: number; isCancelled?(): boolean },
): Promise<ScriptOutcome> {
  const results: RawQueryResult[] = [];
  for (const [statementIndex, statement] of statements.entries()) {
    try {
      // Cancelling only interrupts a statement if one happens to be running.
      if (options.isCancelled?.()) {
        throw new QueryCancelledError();
      }
      const produced = await session.run(statement.sql, { maxRows: options.maxRows });
      results.push(...produced.map((result) => ({ ...result, statementIndex })));
    } catch (error) {
      return {
        results,
        error: {
          message: error instanceof Error ? error.message : String(error),
          statement,
          statementIndex,
          cancelled: error instanceof QueryCancelledError,
        },
      };
    }
  }
  return { results };
}
