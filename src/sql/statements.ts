import { SqlDialect } from './identifier';
import { Token, isSpace, isWord, readToken, significantTokens } from './lexer';

export interface SqlStatement {
  /** Statement text without the delimiter or leading comments. */
  sql: string;
  /** Offsets of `sql` in the script it came from. */
  start: number;
  end: number;
}

/** CREATE targets whose body may contain semicolons between BEGIN and END. */
const COMPOUND_OBJECTS = ['TRIGGER', 'PROCEDURE', 'FUNCTION', 'EVENT'];
const SIMPLE_OBJECTS = ['TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'USER', 'ROLE', 'SERVER', 'VIRTUAL'];
/** `END IF`, `END LOOP`, … close blocks this splitter never counted as opened. */
const UNCOUNTED_BLOCKS = ['IF', 'LOOP', 'WHILE', 'REPEAT'];

/**
 * Split a script into statements. Understands trigger/procedure bodies
 * (`BEGIN … ; … END`) and the MySQL client's `DELIMITER` directive, so dumps
 * and trigger definitions run as one statement each. Comment-only chunks are
 * dropped.
 */
export function splitStatements(script: string, dialect: SqlDialect): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let delimiter = ';';
  let pos = 0;

  let start = -1;
  let end = -1;
  let firstWord = '';
  let compound: boolean | undefined;
  let depth = 0;

  const reset = () => {
    start = -1;
    end = -1;
    firstWord = '';
    compound = undefined;
    depth = 0;
  };
  const flush = () => {
    if (start !== -1) {
      statements.push({ sql: script.slice(start, end), start, end });
    }
    reset();
  };

  while (pos < script.length) {
    if (isSpace(script[pos])) {
      pos += 1;
      continue;
    }

    if (depth === 0 && script.startsWith(delimiter, pos)) {
      pos += delimiter.length;
      flush();
      continue;
    }

    const token = readToken(script, pos, dialect, delimiter === ';' ? undefined : delimiter);

    if (dialect === 'mysql' && start === -1 && isWord(token, 'DELIMITER')) {
      const newline = script.indexOf('\n', token.end);
      const lineEnd = newline === -1 ? script.length : newline;
      delimiter = script.slice(token.end, lineEnd).trim().split(/\s/)[0] || ';';
      pos = lineEnd;
      continue;
    }

    pos = token.end;
    if (token.kind === 'comment') {
      if (start !== -1) {
        end = token.end;
      }
      continue;
    }

    if (start === -1) {
      start = token.start;
      firstWord = token.kind === 'word' ? token.text.toUpperCase() : '';
    }
    end = token.end;

    if (token.kind !== 'word' || (firstWord !== 'CREATE' && firstWord !== 'ALTER')) {
      continue;
    }
    if (compound === undefined) {
      if (isWord(token, ...COMPOUND_OBJECTS)) {
        compound = true;
      } else if (isWord(token, ...SIMPLE_OBJECTS)) {
        compound = false;
      }
    } else if (compound) {
      if (isWord(token, 'BEGIN', 'CASE')) {
        depth += 1;
      } else if (isWord(token, 'END') && depth > 0) {
        const following = peekWord(script, pos, dialect);
        if (!following || !isWord(following, ...UNCOUNTED_BLOCKS)) {
          depth -= 1;
          if (following && isWord(following, 'CASE')) {
            pos = following.end;
            end = following.end;
          }
        }
      }
    }
  }

  flush();
  return statements;
}

function peekWord(script: string, pos: number, dialect: SqlDialect): Token | undefined {
  let at = pos;
  while (at < script.length && isSpace(script[at])) {
    at += 1;
  }
  return at < script.length ? readToken(script, at, dialect) : undefined;
}

/** The statement at `offset`, preferring the one that ends right before it. */
export function statementAt(statements: SqlStatement[], offset: number): SqlStatement | undefined {
  return (
    statements.find((statement) => offset >= statement.start && offset <= statement.end + 1) ??
    [...statements].reverse().find((statement) => statement.start <= offset) ??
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

const WRITE_VERBS = ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'];

/** PRAGMAs that only report. Everything else may write or change behaviour. */
const READ_PRAGMAS = new Set([
  'collation_list', 'compile_options', 'database_list', 'foreign_key_check', 'foreign_key_list',
  'function_list', 'index_info', 'index_list', 'index_xinfo', 'integrity_check', 'module_list',
  'pragma_list', 'quick_check', 'table_info', 'table_list', 'table_xinfo',
]);

/**
 * Functions a "read" can call that affect the server, wait, or read files.
 * Rejected in read-only statements because SELECT is not enough of a guarantee.
 */
const UNSAFE_FUNCTIONS = new Set([
  'BENCHMARK', 'GET_LOCK', 'LOAD_EXTENSION', 'LOAD_FILE', 'MASTER_POS_WAIT', 'RELEASE_ALL_LOCKS',
  'RELEASE_LOCK', 'SLEEP', 'SOURCE_POS_WAIT', 'WAIT_FOR_EXECUTED_GTID_SET', 'WRITEFILE',
]);

export function classifyStatement(sql: string, dialect: SqlDialect): StatementInfo {
  const tokens = significantTokens(sql, dialect);
  const head = leadingWord(tokens);
  const second = tokens[1]?.kind === 'word' ? tokens[1].text.toUpperCase() : '';
  const info = (kind: StatementKind, verb: string, unfiltered = false): StatementInfo => ({ kind, verb, unfiltered });

  if (isReadOnlyStatement(sql, dialect)) {
    return info('read', head);
  }
  // The server runs what is inside /*! … */ too, whatever comes before it.
  if (tokens.some((token) => token.kind === 'execComment') && !WRITE_VERBS.includes(head)) {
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
      return info(isHarmlessSet(tokens) ? 'session' : 'ddl', head);
    case 'WITH': {
      const main = mainVerbOfCte(tokens) ?? head;
      return info(WRITE_VERBS.includes(main) ? 'write' : 'ddl', main, isUnfiltered(main, tokens));
    }
    default:
      if (WRITE_VERBS.includes(head)) {
        return info('write', head, isUnfiltered(head, tokens));
      }
      if (['CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'RENAME'].includes(head)) {
        return info('ddl', [head, second].filter(Boolean).join(' '));
      }
      return info('ddl', head || 'statement');
  }
}

/**
 * Whether one statement provably only reads. Deliberately conservative: a false
 * negative means a query has to be run elsewhere, a false positive means a
 * "read-only" connection or AI tool writes. Callers still run it on a session
 * the database itself has made read-only; this check is the first of two locks.
 */
export function isReadOnlyStatement(sql: string, dialect: SqlDialect): boolean {
  if (splitStatements(sql, dialect).length !== 1) {
    return false;
  }

  const tokens = significantTokens(sql, dialect);
  // The server executes what is inside /*! … */, and we don't parse it.
  if (tokens.some((token) => token.kind === 'execComment')) {
    return false;
  }
  return readsOnly(tokens, dialect);
}

function readsOnly(tokens: Token[], dialect: SqlDialect): boolean {
  switch (leadingWord(tokens)) {
    case 'SELECT':
    case 'VALUES':
    case 'TABLE':
      return isPureSelect(tokens);
    case 'WITH':
      return ['SELECT', 'VALUES', 'TABLE'].includes(mainVerbOfCte(tokens) ?? '') && isPureSelect(tokens);
    case 'SHOW':
      return dialect === 'mysql';
    case 'DESCRIBE':
    case 'DESC':
      return dialect === 'mysql';
    case 'EXPLAIN': {
      if (dialect === 'sqlite') {
        return true;
      }
      // EXPLAIN ANALYZE runs the statement it explains.
      const analyze = tokens.findIndex((token) => isWord(token, 'ANALYZE'));
      if (analyze === -1) {
        return true;
      }
      const inner = tokens.slice(analyze + 1);
      const body = inner.findIndex((token) => isWord(token, 'SELECT', 'WITH', 'TABLE', ...WRITE_VERBS));
      return body !== -1 && readsOnly(inner.slice(body), dialect);
    }
    case 'PRAGMA': {
      if (dialect !== 'sqlite' || tokens.some((token) => token.text === '=')) {
        return false;
      }
      const dotted = tokens[2]?.text === '.';
      const name = (dotted ? tokens[3] : tokens[1])?.text.toLowerCase() ?? '';
      return READ_PRAGMAS.has(name);
    }
    default:
      return false;
  }
}

/** A SELECT with no INTO, no row locks, and no calls to unsafe functions. */
function isPureSelect(tokens: Token[]): boolean {
  return !tokens.some((token, index) => {
    if (token.kind !== 'word') {
      return false;
    }
    const word = token.text.toUpperCase();
    if (word === 'INTO') {
      return true;
    }
    if (word === 'FOR' && isWord(tokens[index + 1], 'UPDATE', 'SHARE')) {
      return true;
    }
    if (word === 'LOCK' && isWord(tokens[index + 1], 'IN')) {
      return true;
    }
    return UNSAFE_FUNCTIONS.has(word) && tokens[index + 1]?.text === '(';
  });
}

/** The verb after a WITH clause's CTE list: the first one outside parentheses. */
function mainVerbOfCte(tokens: Token[]): string | undefined {
  let depth = 0;
  for (const token of tokens) {
    if (token.text === '(') {
      depth += 1;
    } else if (token.text === ')') {
      depth -= 1;
    } else if (depth === 0 && isWord(token, 'SELECT', 'VALUES', 'TABLE', ...WRITE_VERBS)) {
      return token.text.toUpperCase();
    }
  }
  return undefined;
}

function leadingWord(tokens: Token[]): string {
  const first = tokens.find((token) => token.text !== '(');
  return first?.kind === 'word' ? first.text.toUpperCase() : '';
}

function isUnfiltered(verb: string, tokens: Token[]): boolean {
  return (verb === 'UPDATE' || verb === 'DELETE') && !tokens.some((token) => isWord(token, 'WHERE', 'LIMIT'));
}

/** `SET NAMES x [COLLATE y]`, or a SET that assigns to user variables only. */
function isHarmlessSet(tokens: Token[]): boolean {
  if (isWord(tokens[1], 'NAMES')) {
    return tokens.length === 3 || (tokens.length === 5 && isWord(tokens[3], 'COLLATE'));
  }

  // One SET takes several assignments, and `SET @a = 1, GLOBAL b = 2` is not
  // harmless because of how it starts.
  const starts = [1];
  let depth = 0;
  tokens.forEach((token, index) => {
    if (token.text === '(') {
      depth += 1;
    } else if (token.text === ')') {
      depth -= 1;
    } else if (token.text === ',' && depth === 0) {
      starts.push(index + 1);
    }
  });
  return starts.every((index) => tokens[index]?.text === '@' && tokens[index + 1] && tokens[index + 1].text !== '@');
}

/** Whether a read-only connection may run this from a console. */
export function allowedOnReadOnly(sql: string, dialect: SqlDialect): boolean {
  const { kind } = classifyStatement(sql, dialect);
  if (kind === 'transaction') {
    // START TRANSACTION READ WRITE would override the session's read-only mode.
    const words = significantTokens(sql, dialect);
    return !words.some((token, index) => isWord(token, 'READ') && isWord(words[index + 1], 'WRITE'));
  }
  return kind === 'read' || kind === 'session';
}

/**
 * The EXPLAIN form of one statement, or undefined when it has none. Only ever
 * applied per statement: prefixing a whole script would explain the first
 * statement and *run* the rest.
 */
export function toExplain(sql: string, dialect: SqlDialect): string | undefined {
  const head = leadingWord(significantTokens(sql, dialect));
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
