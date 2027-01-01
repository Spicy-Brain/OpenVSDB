import { SqlDialect } from './identifier';
import { Token, identifierName, isWord, readToken, significantTokens, skipSpace } from './lexer';
import { WRITE_VERBS, isPlainStatement, mainVerbOfCte, readsOnly, setsSessionOnly, withoutParentheses } from './readOnlyCheck';
import { BodyScanner, bodyScanner } from './routineBody';

export interface SqlStatement {
  /** Statement text without the delimiter or leading comments. */
  sql: string;
  /** Offsets of `sql` in the script it came from. */
  start: number;
  end: number;
  /** Where the comments above it begin; `start` when there are none. */
  commentStart: number;
  /** What ends it: `;`, unless a DELIMITER line said otherwise. */
  delimiter: string;
}

/** Tokens between two chances to do something else. */
const SLICE_TOKENS = 2000;
const SLICE_MS = 20;

/**
 * Split a script into statements, the way the mysql and sqlite3 clients would
 * run it: with trigger bodies, `DELIMITER`, `\G`, and `USE` without a
 * semicolon. Unlike the mysql client it also keeps `BEGIN … END` bodies
 * together where no DELIMITER was set. Comment-only chunks are dropped.
 */
export function splitStatements(script: string, dialect: SqlDialect, delimiter = ';'): SqlStatement[] {
  const splitting = split(script, dialect, delimiter);
  for (;;) {
    const step = splitting.next();
    if (step.done) {
      return step.value;
    }
  }
}

/** {@link splitStatements} for files of any size: lets other work run in between. */
export async function splitStatementsAsync(
  script: string,
  dialect: SqlDialect,
  { signal }: { signal?: AbortSignal } = {},
): Promise<SqlStatement[]> {
  const splitting = split(script, dialect, ';');
  let started = performance.now();
  for (;;) {
    signal?.throwIfAborted();
    const step = splitting.next();
    if (step.done) {
      return step.value;
    }
    if (performance.now() - started > SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      started = performance.now();
    }
  }
}

function* split(script: string, dialect: SqlDialect, initialDelimiter: string): Generator<void, SqlStatement[]> {
  const statements: SqlStatement[] = [];
  let delimiter = initialDelimiter;
  let pos = 0;
  let steps = 0;
  /** Just past the last delimiter. */
  let previousEnd = 0;

  let commentStart = -1;
  let start = -1;
  let end = -1;
  let firstWord = '';
  let previous: Token | undefined;
  let body: BodyScanner | undefined;

  const flush = () => {
    if (start !== -1) {
      statements.push({
        sql: script.slice(start, end),
        start,
        end,
        commentStart: commentStart === -1 ? start : commentStart,
        delimiter,
      });
    }
    previousEnd = pos;
    commentStart = -1;
    start = -1;
    previous = undefined;
    body = undefined;
  };

  for (;;) {
    steps += 1;
    if (steps % SLICE_TOKENS === 0) {
      yield;
    }
    pos = skipSpace(script, pos);
    if (pos >= script.length) {
      break;
    }
    if (!body?.open && script.startsWith(delimiter, pos)) {
      pos += delimiter.length;
      flush();
      continue;
    }
    if (dialect === 'mysql' && script[pos] === '\\' && /[gG]/.test(script[pos + 1] ?? '')) {
      pos += 2;
      flush();
      continue;
    }
    // The client takes `USE shop` for complete at the end of its line.
    if (firstWord === 'USE' && previous && previous.start !== start && script.slice(end, pos).includes('\n')) {
      pos = end;
      flush();
      continue;
    }

    const token = readToken(script, pos, dialect, delimiter === ';' ? undefined : delimiter);

    if (dialect === 'mysql' && start === -1 && isWord(token, 'DELIMITER')) {
      const newline = script.indexOf('\n', token.end);
      pos = newline === -1 ? script.length : newline;
      const argument = /^\s*(?:(['"`])(.+?)\1|(\S+))/.exec(script.slice(token.end, pos));
      delimiter = argument?.[2] ?? argument?.[3] ?? delimiter;
      flush();
      continue;
    }

    pos = token.end;
    if (token.kind === 'comment') {
      if (start !== -1) {
        end = token.end;
      } else if (commentStart === -1 && !isTrailingComment(script, previousEnd, token)) {
        commentStart = token.start;
      }
      continue;
    }

    if (start === -1) {
      start = token.start;
      firstWord = token.kind === 'word' ? token.text.toUpperCase() : '';
      // With another delimiter, that one alone ends a statement.
      if (delimiter === ';' && (firstWord === 'CREATE' || firstWord === 'ALTER')) {
        body = bodyScanner(dialect);
      }
    } else if (firstWord === 'CREATE' && dialect === 'mysql' && isWord(previous, 'AS') && token.text[0] === '$') {
      pos = endOfDollarQuoted(script, token.start) ?? pos;
    }
    end = pos;
    previous = token;
    body?.read(token);
  }

  flush();
  return statements;
}

/** Whether a comment is about the statement that ended on the same line. */
function isTrailingComment(script: string, previousEnd: number, comment: Token): boolean {
  return (
    previousEnd > 0 && !comment.text.startsWith('/*') && !script.slice(previousEnd, comment.start).includes('\n')
  );
}

/** Where `$$ … $$` or `$js$ … $js$` ends: the body of a routine in another language. */
function endOfDollarQuoted(script: string, pos: number): number | undefined {
  const quote = /^\$[\w\u0080-\uffff]*\$/.exec(script.slice(pos, pos + 100))?.[0];
  if (!quote) {
    return undefined;
  }
  const close = script.indexOf(quote, pos + quote.length);
  return close === -1 ? script.length : close + quote.length;
}

/**
 * The statement at `offset`, counting the comments above it as part of it.
 * Between two statements it is the one before, whose end was just typed.
 */
export function statementAt(statements: SqlStatement[], offset: number): SqlStatement | undefined {
  return (
    statements.find((statement) => statement.commentStart <= offset && offset <= statement.end) ??
    statements.findLast((statement) => statement.start <= offset) ??
    statements[0]
  );
}

export type StatementKind =
  /** Provably reads only. */
  | 'read'
  /** Changes rows. */
  | 'write'
  /** Anything else that can change the database or server, including unknowns. */
  | 'ddl'
  | 'transaction'
  /** Harmless session state: USE, SET NAMES, SET @var. */
  | 'session';

export interface StatementInfo {
  kind: StatementKind;
  /** Leading keywords for messages, e.g. `DELETE`, `DROP TABLE`. */
  verb: string;
  /** UPDATE/DELETE without a WHERE: touches the whole table. */
  unfiltered: boolean;
}

/** Verbs that say enough on their own, however long the statement is. */
const STRUCTURE_VERBS = ['CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'RENAME'];

export function classifyStatement(sql: string, dialect: SqlDialect): StatementInfo {
  const info = (kind: StatementKind, verb: string, unfiltered = false): StatementInfo => ({ kind, verb, unfiltered });
  const [head, second] = firstWords(sql, dialect);
  if (head === 'INSERT' || head === 'REPLACE') {
    return info('write', head);
  }
  if (STRUCTURE_VERBS.includes(head)) {
    return info('ddl', [head, second].filter(Boolean).join(' '));
  }

  const tokens = significantTokens(sql, dialect);
  if (readsOnly(tokens, dialect)) {
    return info('read', head);
  }
  if (head === 'UPDATE' || head === 'DELETE') {
    return info('write', head, isUnfiltered(tokens));
  }
  if (!isPlainStatement(tokens)) {
    return info('ddl', head || 'statement');
  }

  switch (head) {
    case 'BEGIN':
    case 'COMMIT':
    case 'END':
    case 'ROLLBACK':
    case 'SAVEPOINT':
    case 'RELEASE':
      return info('transaction', head);
    case 'START':
      return info(second === 'TRANSACTION' ? 'transaction' : 'ddl', `START ${second}`.trim());
    case 'USE':
      return info('session', head);
    case 'SET':
      return info(setsSessionOnly(tokens) ? 'session' : 'ddl', head);
    case 'WITH': {
      const main = mainVerbOfCte(tokens) ?? head;
      const unfiltered = (main === 'UPDATE' || main === 'DELETE') && isUnfiltered(tokens);
      return info(WRITE_VERBS.includes(main) ? 'write' : 'ddl', main, unfiltered);
    }
    default:
      return info('ddl', head || 'statement');
  }
}

/** The first two words in upper case; empty where there is something else. */
function firstWords(sql: string, dialect: SqlDialect): [string, string] {
  const words: string[] = [];
  let pos = skipSpace(sql, 0);
  while (pos < sql.length && words.length < 2) {
    const token = readToken(sql, pos, dialect);
    pos = skipSpace(sql, token.end);
    if (token.kind !== 'comment' && (token.text !== '(' || words.length > 0)) {
      words.push(token.kind === 'word' ? token.text.toUpperCase() : '');
    }
  }
  return [words[0] ?? '', words[1] ?? ''];
}

/** No WHERE or LIMIT of its own; one in a subquery limits something else. */
function isUnfiltered(tokens: Token[]): boolean {
  return !withoutParentheses(tokens).some((token) => isWord(token, 'WHERE', 'LIMIT'));
}

export function isReadOnlyStatement(sql: string, dialect: SqlDialect): boolean {
  return readsOnly(significantTokens(sql, dialect), dialect);
}

/** The database a `USE` statement chooses; undefined for any other statement. */
export function usedDatabase(sql: string, dialect: SqlDialect): string | undefined {
  if (dialect !== 'mysql' || !/^use\b/i.test(sql)) {
    return undefined;
  }
  const name = significantTokens(sql, dialect)[1];
  return name && identifierName(name);
}

/**
 * Whether a statement leaves something in its session that later ones may rely
 * on: variables, settings, temporary tables, attached files. `USE` is not one.
 */
export function changesSession(sql: string, dialect: SqlDialect): boolean {
  const [head, second] = firstWords(sql, dialect);
  switch (head) {
    case 'SET':
      return second !== 'NAMES' || !usesUtf8(significantTokens(sql, dialect));
    case 'ATTACH':
    case 'LOCK':
    case 'PREPARE':
      return true;
    case 'CREATE':
      return second === 'TEMPORARY' || second === 'TEMP';
    case 'PRAGMA':
      return !isReadOnlyStatement(sql, dialect);
    case 'INSERT':
    case 'REPLACE':
      return false;
    default:
      return /:=|\binto\s+@/i.test(sql);
  }
}

/** `SET NAMES` with a character set in which every letter arrives as itself. */
function usesUtf8(setNames: Token[]): boolean {
  return /^['"]?utf8(?:mb[34])?['"]?$/i.test(setNames[2]?.text ?? '');
}

/** Whether a read-only connection may run this from a console. */
export function allowedOnReadOnly(sql: string, dialect: SqlDialect): boolean {
  const { kind, verb } = classifyStatement(sql, dialect);
  const words = kind === 'transaction' || kind === 'session' ? significantTokens(sql, dialect) : [];
  if (kind === 'transaction') {
    // START TRANSACTION READ WRITE would override the session's read-only mode.
    return !words.some((token, index) => isWord(token, 'READ') && isWord(words[index + 1], 'WRITE'));
  }
  if (verb === 'SET' && isWord(words[1], 'NAMES')) {
    // In other character sets a letter can turn into a quote or a backslash on
    // its way to the server, which then sees another statement than we do.
    return usesUtf8(words);
  }
  return kind === 'read' || kind === 'session';
}

/**
 * The EXPLAIN form of one statement, or undefined when it has none. Only ever
 * applied per statement: prefixing a whole script would explain the first
 * statement and *run* the rest.
 */
export function toExplain(sql: string, dialect: SqlDialect): string | undefined {
  const [head] = firstWords(sql, dialect);
  if (head === 'EXPLAIN') {
    return isReadOnlyStatement(sql, dialect) ? sql : undefined;
  }
  if (!['SELECT', 'WITH', 'TABLE', 'VALUES', ...WRITE_VERBS].includes(head)) {
    return undefined;
  }
  // SQLite answers plain EXPLAIN with opcodes; QUERY PLAN is the readable form.
  return `${dialect === 'sqlite' ? 'EXPLAIN QUERY PLAN' : 'EXPLAIN'} ${sql}`;
}

/** 1-based line number of `offset` in `text`. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') {
      line += 1;
    }
  }
  return line;
}
