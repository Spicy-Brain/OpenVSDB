import { toScalar } from '../db/valueCodec';
import { describeConnection, environmentLabel, matchConnections, matchName } from '../state/connectionLookup';
import { ConnectionMeta, RawQueryResult } from '../types';

/** Enough to read; one stored file would otherwise fill the whole chat. */
const MAX_VALUE_LENGTH = 1000;
const MAX_ANSWER_LENGTH = 100_000;

/**
 * The connection a tool call refers to. With one saved connection it is
 * implicit; otherwise a missing, unknown or ambiguous name gives instructions
 * (as a string) that the model can act on.
 */
export function chooseConnection(connections: ConnectionMeta[], nameOrId: string | undefined): ConnectionMeta | string {
  if (connections.length === 0) {
    return 'No database connections are configured in OpenVSDB.';
  }
  if (!nameOrId) {
    return connections.length === 1
      ? connections[0]
      : `Multiple connections exist. Call again with "connection" set to the id of one of these:\n${list(connections)}`;
  }

  const matches = matchConnections(connections, nameOrId);
  if (matches.length === 1) {
    return matches[0];
  }
  return matches.length === 0
    ? `No connection named "${nameOrId}". Available:\n${list(connections)}`
    : `Several connections are named "${nameOrId}". Ask the user which one is meant, then call again with "connection" set to its id:\n${list(matches)}`;
}

/** Markdown that asks the user to approve a query, naming what it will run on. */
export function describeQuery(target: ConnectionMeta | string, sql: string): string {
  const where =
    typeof target === 'string'
      ? 'No single connection was chosen, so this will not run'
      : `Run on **${escapeMarkdown(target.name)}** (${escapeMarkdown(describeConnection(target))})`;
  // Longer than any fence in the SQL, which could otherwise end the block and
  // continue with text of its own.
  const longest = Math.max(0, ...[...sql.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${where}:\n\n${fence}sql\n${sql}\n${fence}`;
}

/** A result as a markdown table, cut to a size a model can use. */
export function describeResult(result: RawQueryResult | undefined, connectionName: string): string {
  if (!result || result.columns.length === 0) {
    return 'The statement returned no result set.';
  }
  const lines = [line(result.columns), `| ${result.columns.map(() => '---').join(' | ')} |`];
  let length = 0;
  let shown = 0;
  for (const row of result.rows) {
    const text = line(row.map((value) => shorten(String(toScalar(value) ?? 'NULL'))));
    length += text.length;
    if (length > MAX_ANSWER_LENGTH) {
      break;
    }
    lines.push(text);
    shown += 1;
  }
  if (shown < result.rowCount) {
    const rows = result.truncated ? `the first ${result.rowCount} rows` : 'these rows';
    lines.push('', `(only ${shown} of ${rows} are shown, the rest would be too long; select fewer columns or rows)`);
  } else if (result.truncated) {
    lines.push('', `(truncated: only the first ${result.rowCount} rows are shown)`);
  } else {
    lines.push('');
  }
  lines.push(`${result.rowCount} row(s) in ${result.durationMs}ms on "${connectionName}".`);
  return lines.join('\n');
}

/** Leaves out users, servers and paths, except where a name alone does not say which connection it is. */
function list(connections: ConnectionMeta[]): string {
  return connections
    .map((connection) => {
      const shared = matchName(connections, connection.name).length > 1;
      const about = shared ? describeConnection(connection) : environmentLabel(connection);
      return `- "${connection.name}"${about ? ` (${about})` : ''}, id ${connection.id}`;
    })
    .join('\n');
}

function line(cells: string[]): string {
  return `| ${cells.map((cell) => cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
}

function shorten(text: string): string {
  if (text.length <= MAX_VALUE_LENGTH) {
    return text;
  }
  // Half of a character pair at the cut would not be valid text.
  const start = text.slice(0, MAX_VALUE_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
  return `${start}… (cut, ${text.length.toLocaleString('en')} characters)`;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()<>#+\-.!|~]/g, '\\$&');
}
