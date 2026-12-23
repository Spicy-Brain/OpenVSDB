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
 * - MySQL has `#` comments and backslash escapes in strings; SQLite has neither.
 * - MySQL *executes* the contents of slash-star-bang comments, so those are not
 *   comments as far as safety is concerned.
 * - `"x"` is a string in MySQL and an identifier in SQLite, which also has `[x]`.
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

const WORD_START = /[A-Za-z_\u0080-\uffff$]/;
const WORD_PART = /[A-Za-z0-9_\u0080-\uffff$]/;
const DIGIT = /[0-9]/;

/** Read the token starting at `pos`, which must not be whitespace or the end. */
export function readToken(sql: string, pos: number, dialect: SqlDialect, stopAt?: string): Token {
  const ch = sql[pos];
  const next = sql[pos + 1];
  const token = (kind: TokenKind, end: number): Token => ({ kind, text: sql.slice(pos, end), start: pos, end });

  if (ch === '-' && next === '-') {
    const after = sql.charCodeAt(pos + 2);
    // MySQL: "-- " needs a whitespace/control character (or the end) after it.
    if (dialect === 'sqlite' || Number.isNaN(after) || after <= 0x20) {
      return token('comment', endOfLine(sql, pos));
    }
  }
  if (ch === '#' && dialect === 'mysql') {
    return token('comment', endOfLine(sql, pos));
  }
  if (ch === '/' && next === '*') {
    const close = sql.indexOf('*/', pos + 2);
    const end = close === -1 ? sql.length : close + 2;
    const executable = dialect === 'mysql' && /^\/\*M?!/.test(sql.slice(pos, pos + 4));
    return token(executable ? 'execComment' : 'comment', end);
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

  if (WORD_START.test(ch)) {
    let end = pos + 1;
    while (end < sql.length && WORD_PART.test(sql[end]) && !(stopAt && sql.startsWith(stopAt, end))) {
      end += 1;
    }
    return token('word', end);
  }

  if (DIGIT.test(ch) || (ch === '.' && next !== undefined && DIGIT.test(next))) {
    let end = pos + 1;
    while (end < sql.length && /[0-9A-Za-z_.]/.test(sql[end]) && !(stopAt && sql.startsWith(stopAt, end))) {
      // Exponents carry a sign: 1e-5 is one number.
      if (/[eE]/.test(sql[end]) && /[+-]/.test(sql[end + 1] ?? '') && !/^0x/i.test(sql.slice(pos, pos + 2))) {
        end += 1;
      }
      end += 1;
    }
    return token('number', end);
  }

  return token('punct', pos + 1);
}

/** All tokens of `sql`, whitespace dropped. */
export function tokenize(sql: string, dialect: SqlDialect): Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < sql.length) {
    if (isSpace(sql[pos])) {
      pos += 1;
      continue;
    }
    const token = readToken(sql, pos, dialect);
    tokens.push(token);
    pos = token.end;
  }
  return tokens;
}

/** Tokens that carry meaning, i.e. without comments. */
export function significantTokens(sql: string, dialect: SqlDialect): Token[] {
  return tokenize(sql, dialect).filter((token) => token.kind !== 'comment');
}

export function isSpace(ch: string): boolean {
  return /\s/.test(ch) || ch === '\ufeff';
}

/** The identifier a `word` or `ident` token names, with quoting removed. */
export function identifierName(token: Token): string {
  if (token.kind !== 'ident') {
    return token.text;
  }
  const quote = token.text[0];
  const inner = token.text.slice(1, -1);
  return quote === '[' ? inner : inner.replaceAll(quote + quote, quote);
}

export function isWord(token: Token | undefined, ...words: string[]): boolean {
  return token?.kind === 'word' && words.includes(token.text.toUpperCase());
}

function endOfLine(sql: string, pos: number): number {
  const newline = sql.indexOf('\n', pos);
  return newline === -1 ? sql.length : newline;
}

function endOfQuoted(sql: string, pos: number, quote: string, backslashEscapes: boolean): number {
  for (let i = pos + 1; i < sql.length; i += 1) {
    if (backslashEscapes && sql[i] === '\\') {
      i += 1;
    } else if (sql[i] === quote) {
      if (sql[i + 1] !== quote) {
        return i + 1;
      }
      i += 1;
    }
  }
  return sql.length;
}
