import * as vscode from 'vscode';
import { SqlDialect } from '../sql/identifier';
import { isWord, significantTokens } from '../sql/lexer';

const HISTORY_STATE_KEY = 'dbExplorer.queryHistory';
const HISTORY_LIMIT = 200;
/** A pasted dump is not worth remembering, and state is loaded at every start. */
const MAX_SQL_LENGTH = 100_000;

export interface QueryHistoryEntry {
  connectionId: string;
  connectionName: string;
  sql: string;
  /** ISO timestamp of the run. */
  runAt: string;
  durationMs?: number;
  ok: boolean;
  error?: string;
}

/**
 * Rolling log of SQL run from the editor, newest
 * first. Kept local — history routinely contains data-revealing literals, so
 * it is deliberately not registered for Settings Sync.
 */
export class QueryHistoryStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  async list(): Promise<QueryHistoryEntry[]> {
    const existing = this.context.globalState.get<QueryHistoryEntry[]>(HISTORY_STATE_KEY);
    return Array.isArray(existing) ? existing : [];
  }

  async record(entry: QueryHistoryEntry, dialect: SqlDialect): Promise<void> {
    // Passwords belong in secret storage, not in a list of recent queries.
    if (entry.sql.length > MAX_SQL_LENGTH || holdsPassword(entry.sql, dialect)) {
      return;
    }
    const next = pushHistoryEntry(await this.list(), entry, HISTORY_LIMIT);
    await this.context.globalState.update(HISTORY_STATE_KEY, next);
  }

  async clear(): Promise<void> {
    await this.context.globalState.update(HISTORY_STATE_KEY, []);
  }
}

/**
 * Prepend `entry`, deduplicating an identical statement re-run against the
 * same connection (the old occurrence is dropped so the list stays a set of
 * distinct statements ordered by most recent run), and cap the length.
 * Pure, so it is unit-tested directly.
 */
export function pushHistoryEntry(
  existing: QueryHistoryEntry[],
  entry: QueryHistoryEntry,
  limit: number,
): QueryHistoryEntry[] {
  const withoutDuplicate = existing.filter(
    (item) => !(item.connectionId === entry.connectionId && item.sql === entry.sql),
  );
  return [entry, ...withoutDuplicate].slice(0, limit);
}

/** `IDENTIFIED BY '…'`, `SET PASSWORD FOR …`, `MASTER_PASSWORD = '…'`, `PASSWORD('…')` */
function holdsPassword(sql: string, dialect: SqlDialect): boolean {
  // What is in `/*! … */` runs, too.
  const tokens = significantTokens(sql.replace(/\/\*M?!\d*([\s\S]*?)\*\//g, ' $1 '), dialect);
  return tokens.some((token, index) => {
    const next = tokens[index + 1];
    if (isWord(token, 'IDENTIFIED')) {
      return isWord(next, 'BY', 'WITH', 'VIA');
    }
    // A name, quoted or not, but no text that ends like one.
    if (!/password[`"\]]?$/i.test(token.text)) {
      return false;
    }
    const value = next && /^[=(]$/.test(next.text) ? tokens[index + 2] : next;
    const hasValue = value?.kind === 'string' && value.text.length > 2;
    return hasValue || (isWord(next, 'FOR') && isWord(tokens[index - 1], 'SET'));
  });
}
