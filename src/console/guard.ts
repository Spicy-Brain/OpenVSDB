import { SqlDialect } from '../sql/identifier';
import { SqlStatement, allowedOnReadOnly, classifyStatement } from '../sql/statements';
import { ConnectionEnvironment } from '../types';

export type GuardVerdict =
  | { action: 'run' }
  | { action: 'block'; message: string }
  | { action: 'confirm'; message: string; details: string[] };

/**
 * What to do before running user-written SQL. A read-only connection is also
 * enforced by the database; checking here gives a clear message up front, and
 * stops a script before its first statement instead of half way through.
 */
export function guardStatements(
  statements: SqlStatement[],
  dialect: SqlDialect,
  connection: { name: string; environment?: ConnectionEnvironment; readOnly: boolean },
): GuardVerdict {
  if (connection.readOnly) {
    const refused = statements.find((statement) => !allowedOnReadOnly(statement.sql, dialect));
    if (refused) {
      return { action: 'block', message: refusal(connection.name, classifyStatement(refused.sql, dialect).verb) };
    }
    return { action: 'run' };
  }

  if (connection.environment !== 'prod') {
    return { action: 'run' };
  }

  const changes = statements
    .map((statement) => ({ statement, info: classifyStatement(statement.sql, dialect) }))
    .filter(({ info }) => info.kind === 'write' || info.kind === 'ddl');
  if (changes.length === 0) {
    return { action: 'run' };
  }

  // Not all of them may fit, so what does the most harm goes first.
  const harmful = ({ info }: (typeof changes)[number]) => info.unfiltered || /^(?:DROP|TRUNCATE)\b/.test(info.verb);
  const ordered = [...changes.filter(harmful), ...changes.filter((change) => !harmful(change))];
  const shown = ordered.slice(0, 8).map(({ statement, info }) => {
    const text = statement.sql.replace(/\s+/g, ' ');
    return `${info.unfiltered ? '⚠ No WHERE: ' : ''}${text.length > 120 ? `${text.slice(0, 120)}…` : text}`;
  });
  if (changes.length > shown.length) {
    shown.push(`…and ${changes.length - shown.length} more`);
  }
  return {
    action: 'confirm',
    message: `Run ${changes.length} change${changes.length === 1 ? '' : 's'} on PRODUCTION "${connection.name}"?`,
    details: shown,
  };
}

function refusal(name: string, verb: string): string {
  if (['SELECT', 'WITH', 'TABLE', 'VALUES', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC'].includes(verb)) {
    return (
      `"${name}" is read-only, and this ${verb} was not run because it may do more than read: ` +
      'lock rows, write a file, or call a function that acts on the server, such as SLEEP.'
    );
  }
  return `"${name}" is read-only, so ${verb} was not run. Turn read-only off in the connection's settings to allow changes.`;
}
