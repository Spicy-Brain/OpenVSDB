import { SqlDialect } from '../sql/identifier';
import { readToken, significantTokens, skipSpace } from '../sql/lexer';
import { SqlStatement, splitStatements, statementAt } from '../sql/statements';

export interface RunRequest {
  statements: SqlStatement[];
  /** The text of the document, to which the statements' offsets refer. */
  script: string;
}

/** Where in a document something was asked for, in offsets. */
export type RunTarget =
  | { selections: Array<{ start: number; end: number }>; cursor: number }
  /** The start of the statement whose lens was clicked. */
  | { lens: number };

/** The statements that a run of a document, or of the statement in it, is about. */
export function buildRunRequest(
  script: string,
  statements: SqlStatement[],
  dialect: SqlDialect,
  what: 'document' | 'statement',
  target: RunTarget,
): RunRequest {
  if ('lens' in target) {
    // Never one nearby: the document may have changed since the lens was drawn.
    return { script, statements: statements.filter(({ start }) => start === target.lens) };
  }
  const selections = target.selections.filter(({ start, end }) => start < end);
  if (selections.length > 0) {
    return {
      script,
      statements: selections
        .sort((a, b) => a.start - b.start)
        .flatMap(({ start, end }) => splitPart(script, start, end, dialect, delimiterAt(statements, start))),
    };
  }
  if (what === 'document') {
    return { script, statements };
  }
  const statement = statementAt(statements, target.cursor);
  const found = statement && !inCommentBelow(script, statement, target.cursor, dialect);
  return { script, statements: found ? [statement] : [] };
}

/** Whether the cursor is in a comment on a later line than the statement, which it then has nothing to do with. */
function inCommentBelow(script: string, statement: SqlStatement, cursor: number, dialect: SqlDialect): boolean {
  const last = significantTokens(statement.sql, dialect).at(-1);
  const end = statement.start + (last?.end ?? 0);
  for (let pos = skipSpace(script, end); pos < cursor; ) {
    const token = readToken(script, pos, dialect);
    if (token.kind === 'comment' && cursor <= token.end) {
      return script.slice(end, token.start).includes('\n');
    }
    pos = skipSpace(script, token.end);
  }
  return false;
}

/** Statements in a part of a script, with offsets in the whole of it. */
function splitPart(
  script: string,
  from: number,
  to: number,
  dialect: SqlDialect,
  delimiter: string | undefined,
): SqlStatement[] {
  return splitStatements(script.slice(from, to), dialect, delimiter).map((statement) => ({
    ...statement,
    start: statement.start + from,
    end: statement.end + from,
    commentStart: statement.commentStart + from,
  }));
}

/** A DELIMITER line above still counts for the statement at `offset`. */
function delimiterAt(statements: SqlStatement[], offset: number): string | undefined {
  return statements.find(({ end }) => end > offset)?.delimiter;
}
