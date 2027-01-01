import { SqlDialect } from './identifier';

/**
 * A small dialect-aware SQL lexer. It exists because "close enough" scanning is
 * not good enough for the things built on it: the read-only guard, statement
 * splitting, and editable-result detection all fail dangerously when the
 * scanner and the server disagree about where a string or comment ends.
 *
 * The rules that differ per dialect, and matter:
 * - MySQL only treats `--` as a comment when whitespace/control/end follows, so
 *   `1--1` is arithmetic; SQLite always treats it as a comment.
 * - MySQL ends a number with a point or exponent at the first character that
 *   does not fit, so `1.INTO` is two tokens, while `1st` is a name.
 * - MySQL has `#` comments and backslash escapes in strings; SQLite has neither.
 * - MySQL *executes* the contents of slash-star-bang comments, so those are not
 *   comments as far as safety is concerned.
 * - `"x"` is a string in MySQL and an identifier in SQLite, which also has `[x]`.
 * - MySQL servers can be set to other rules for quotes: see {@link hasOtherStringsIn}.
 */
export type TokenKind =
  /** Unquoted identifier or keyword. */
  | 'word'
  /** Quoted identifier. */
  | 'ident'
  | 'string'
  | 'number'
  | 'punct'
  | 'comment'
  /** MySQL executable comment: `/*!…`. The server runs what is inside. */
  | 'execComment';

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
}

const SQLITE_NUMBER = /0[xX][\w$\u0080-\uffff]*|(?:[eE][+-](?=\d)|[\w.$\u0080-\uffff])+/y;
/** `0x1f` and `0b01` (in lower case only), and integers with an exponent. */
const MYSQL_NUMBER = /(?:0x[\da-fA-F]+|0b[01]+)(?![\w$\u0080-\uffff])|\d+[eE][+-]?\d+/y;
/** The server reads past an exponent without digits, too. */
const MYSQL_DECIMAL = /\d*\.\d*(?:[eE][+-]?\d*)?/y;

/** Read the token starting at `pos`, which must not be whitespace or the end. */
export function readToken(sql: string, pos: number, dialect: SqlDialect, stopAt?: string): Token {
  const ch = sql[pos];
  const next = sql[pos + 1];
  const token = (kind: TokenKind, end: number): Token => ({ kind, text: sql.slice(pos, end), start: pos, end });

  if (ch === '-' && next === '-') {
    const after = sql.charCodeAt(pos + 2);
    // MySQL: "-- " needs a whitespace/control character (or the end) after it.
    if (dialect === 'sqlite' || Number.isNaN(after) || after <= 0x20 || after === 0x7f) {
      return token('comment', endOfLine(sql, pos));
    }
  }
  if (ch === '#' && dialect === 'mysql') {
    return token('comment', endOfLine(sql, pos));
  }
  if (ch === '/' && next === '*') {
    if (dialect === 'mysql' && sql[pos + 2] === '!') {
      return token('execComment', endOfExecutable(sql, pos));
    }
    const close = sql.indexOf('*/', pos + 2);
    // MariaDB's own form.
    const executable = dialect === 'mysql' && sql.startsWith('M!', pos + 2);
    return token(executable ? 'execComment' : 'comment', close === -1 ? sql.length : close + 2);
  }

  if (ch === "'") {
    return token('string', endOfQuoted(sql, pos, "'", dialect === 'mysql'));
  }
  if (ch === '"') {
    return dialect === 'mysql'
      ? token('string', endOfQuoted(sql, pos, '"', true))
      : token('ident', endOfQuoted(sql, pos, '"', false));
  }
  if (ch === '`') {
    return token('ident', endOfQuoted(sql, pos, '`', false));
  }
  if (ch === '[' && dialect === 'sqlite') {
    const close = sql.indexOf(']', pos + 1);
    return token('ident', close === -1 ? sql.length : close + 1);
  }

  const code = sql.charCodeAt(pos);
  if (isDigit(code) || (ch === '.' && isDigit(sql.charCodeAt(pos + 1)))) {
    const end = endOfNumber(sql, pos, dialect);
    // `1st` is a name in MySQL.
    return end === undefined
      ? token('word', beforeDelimiter(sql, pos, endOfWord(sql, pos), stopAt))
      : token('number', beforeDelimiter(sql, pos, end, stopAt));
  }
  if (isWordPart(code)) {
    return token('word', beforeDelimiter(sql, pos, endOfWord(sql, pos), stopAt));
  }

  return token('punct', pos + 1);
}

/** All tokens of `sql`, whitespace dropped. */
export function tokenize(sql: string, dialect: SqlDialect): Token[] {
  const tokens: Token[] = [];
  let pos = skipSpace(sql, 0);
  while (pos < sql.length) {
    const token = readToken(sql, pos, dialect);
    tokens.push(token);
    pos = skipSpace(sql, token.end);
  }
  return tokens;
}

/** Tokens that carry meaning, i.e. without comments. */
export function significantTokens(sql: string, dialect: SqlDialect): Token[] {
  return tokenize(sql, dialect).filter((token) => token.kind !== 'comment');
}

/**
 * Whether a MySQL server in this `sql_mode` ends a quoted text in `sql` at
 * another place than we do. As long as it does not, everything after it means
 * the same to both.
 */
export function hasOtherStringsIn(sql: string, sqlMode: string): boolean {
  const modes = sqlMode.split(',');
  const quotes = modes.includes('NO_BACKSLASH_ESCAPES') ? `'"` : modes.includes('ANSI_QUOTES') ? '"' : '';
  return (
    quotes !== '' &&
    sql.includes('\\') &&
    tokenize(sql, 'mysql').some(({ kind, text, start, end }) =>
      kind === 'execComment'
        ? text.includes('\\')
        : kind === 'string' && quotes.includes(text[0]) && endOfQuoted(sql, start, text[0], false) !== end,
    )
  );
}

/** Only ASCII counts, as on the servers: a no-break space is part of a name. */
export function isSpace(ch: string): boolean {
  return ch === ' ' || (ch >= '\t' && ch <= '\r') || ch === '\ufeff';
}

/** The next position that is not whitespace. */
export function skipSpace(sql: string, pos: number): number {
  let at = pos;
  while (at < sql.length && isSpace(sql[at])) {
    at += 1;
  }
  return at;
}

/** What a token names, with quoting removed. In places for a name, SQLite and MySQL's ANSI_QUOTES take strings too. */
export function identifierName(token: Token): string {
  if (token.kind !== 'ident' && token.kind !== 'string') {
    return token.text;
  }
  const quote = token.text[0];
  const inner = token.text.slice(1, -1);
  return quote === '[' ? inner : inner.replaceAll(quote + quote, quote);
}

export function isWord(token: Token | undefined, ...words: string[]): boolean {
  return token?.kind === 'word' && words.includes(token.text.toUpperCase());
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** Letters, digits, `_`, `$`, and everything that is not ASCII. */
function isWordPart(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    isDigit(code) ||
    code === 0x5f ||
    code === 0x24 ||
    code >= 0x80
  );
}

function endOfWord(sql: string, pos: number): number {
  let at = pos;
  while (isWordPart(sql.charCodeAt(at))) {
    at += 1;
  }
  return at;
}

/** The mysql client finds its delimiter in the middle of a word, too. */
function beforeDelimiter(sql: string, pos: number, end: number, delimiter: string | undefined): number {
  const at = delimiter ? sql.slice(pos + 1, end + delimiter.length - 1).indexOf(delimiter) : -1;
  return at === -1 ? end : pos + 1 + at;
}

/** Undefined when it is not a number but a name that starts with a digit. */
function endOfNumber(sql: string, pos: number, dialect: SqlDialect): number | undefined {
  let end = pos;
  while (isDigit(sql.charCodeAt(end))) {
    end += 1;
  }
  const isDecimal = sql[end] === '.';
  if (!isDecimal && !isWordPart(sql.charCodeAt(end))) {
    return end;
  }
  const pattern = dialect === 'sqlite' ? SQLITE_NUMBER : isDecimal ? MYSQL_DECIMAL : MYSQL_NUMBER;
  pattern.lastIndex = pos;
  return pattern.test(sql) ? pattern.lastIndex : undefined;
}

/** What is inside runs, so a closing mark in a string or comment there does not count. */
function endOfExecutable(sql: string, pos: number): number {
  let at = skipSpace(sql, pos + 3);
  while (at < sql.length) {
    if (sql.startsWith('*/', at)) {
      return at + 2;
    }
    at = skipSpace(sql, readToken(sql, at, 'mysql').end);
  }
  return sql.length;
}

function endOfLine(sql: string, pos: number): number {
  const newline = sql.indexOf('\n', pos);
  return newline === -1 ? sql.length : newline;
}

function endOfQuoted(sql: string, pos: number, quote: string, backslashEscapes: boolean): number {
  const quoteCode = quote.charCodeAt(0);
  for (let at = pos + 1; at < sql.length; at += 1) {
    const code = sql.charCodeAt(at);
    if (backslashEscapes && code === 0x5c) {
      at += 1;
    } else if (code === quoteCode) {
      if (sql.charCodeAt(at + 1) !== quoteCode) {
        return at + 1;
      }
      at += 1;
    }
  }
  return sql.length;
}
