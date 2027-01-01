import { SqlDialect } from './identifier';
import { Token, identifierName, isWord, tokenize } from './lexer';
import { splitStatements, usedDatabase } from './statements';

export interface TableReference {
  schema?: string;
  table: string;
  alias?: string;
}

export interface CompletionContext {
  /** Names before the cursor, `a.b.|` → ['a', 'b']. Empty when unqualified. */
  qualifier: string[];
  /** A table name is expected here, not an expression. */
  expectsTable: boolean;
  /** Tables the statement mentions anywhere, including after the cursor. */
  tables: TableReference[];
  /** The database that a `USE` above the statement chooses. */
  database?: string;
}

const BEFORE_TABLE = ['FROM', 'JOIN', 'STRAIGHT_JOIN', 'INTO', 'UPDATE', 'TABLE', 'DESCRIBE', 'DESC', 'TRUNCATE'];
const INTRODUCES_TABLE = ['FROM', 'JOIN', 'STRAIGHT_JOIN', 'INTO', 'UPDATE'];
/** Functions with a FROM of their own, as in `EXTRACT(YEAR FROM created)`. */
const TAKES_FROM = ['EXTRACT', 'MID', 'SUBSTR', 'SUBSTRING', 'TRIM'];
/** Words that can follow a table name and are not its alias. */
const NOT_AN_ALIAS = [
  'WHERE', 'ON', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'STRAIGHT_JOIN', 'GROUP',
  'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'SET', 'VALUES', 'VALUE', 'SELECT', 'FOR',
  'LOCK', 'WINDOW', 'FORCE', 'USE', 'IGNORE', 'PARTITION', 'DEFAULT', 'RETURNING', 'INDEXED', 'NOT',
];

/** What can be completed at `offset`, or undefined inside strings and comments. */
export function completionContext(
  script: string,
  offset: number,
  dialect: SqlDialect,
): CompletionContext | undefined {
  const above = splitStatements(script, dialect).filter(({ start }) => start <= offset);
  const current = above.at(-1);
  // Past the end but not past a delimiter, `SELECT * FROM |` is still going on.
  const inside = current && (offset <= current.end || script.slice(current.end, offset).trim() === '');
  const start = inside ? current.start : offset;
  const text = inside ? script.slice(start, Math.max(current.end, offset)) : '';

  // The lexer needs the whole script to know whether we are in a comment that
  // belongs to no statement.
  const outer = tokenize(script, dialect).find((token) => offset > token.start && offset <= token.end);
  if (outer && isOpaque(outer, offset)) {
    return undefined;
  }

  const tokens = tokenize(text, dialect).filter((token) => token.kind !== 'comment');
  const cursor = offset - start;
  const before = tokens.filter((token) => token.end <= cursor || token.start < cursor);
  // Leave out the word being typed.
  if (before.length > 0 && isName(before[before.length - 1]) && before[before.length - 1].end >= cursor) {
    before.pop();
  }

  const qualifier: string[] = [];
  while (before.length >= 2 && before[before.length - 1].text === '.' && isName(before[before.length - 2])) {
    qualifier.unshift(identifierName(before[before.length - 2]));
    before.splice(-2);
  }

  const databases = above.flatMap(({ sql, end }) => (end < offset && usedDatabase(sql, dialect)) || []);
  return {
    qualifier,
    expectsTable: expectsTable(before),
    tables: tableReferences(tokens),
    database: databases.at(-1),
  };
}

export function tableReferences(tokens: Token[]): TableReference[] {
  const references: TableReference[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isWord(tokens[index], ...INTRODUCES_TABLE) || meansSomethingElse(tokens, index)) {
      continue;
    }
    const isList = isWord(tokens[index], 'FROM', 'UPDATE');
    let at = index + 1;
    for (;;) {
      const parsed = readReference(tokens, at);
      if (!parsed) {
        break;
      }
      references.push(parsed.reference);
      at = parsed.next;
      if (!isList || tokens[at]?.text !== ',') {
        break;
      }
      at += 1;
    }
  }
  return references;
}

/** `ON DUPLICATE KEY UPDATE`, `FOR UPDATE`, and the FROM of a function. */
function meansSomethingElse(tokens: Token[], index: number): boolean {
  if (isWord(tokens[index], 'UPDATE')) {
    return isWord(tokens[index - 1], 'KEY', 'FOR');
  }
  return isWord(tokens[index], 'FROM') && isWord(calledAround(tokens, index), ...TAKES_FROM);
}

/** The word before the parenthesis that is open at `index`. */
function calledAround(tokens: Token[], index: number): Token | undefined {
  let depth = 0;
  for (let at = index - 1; at > 0; at -= 1) {
    if (tokens[at].text === ')') {
      depth += 1;
    } else if (tokens[at].text === '(') {
      if (depth === 0) {
        return tokens[at - 1];
      }
      depth -= 1;
    }
  }
  return undefined;
}

function readReference(tokens: Token[], start: number): { reference: TableReference; next: number } | undefined {
  let at = start;
  if (!isName(tokens[at]) || isWord(tokens[at], ...NOT_AN_ALIAS)) {
    return undefined;
  }
  let reference: TableReference = { table: identifierName(tokens[at]) };
  at += 1;
  if (tokens[at]?.text === '.' && isName(tokens[at + 1])) {
    reference = { schema: reference.table, table: identifierName(tokens[at + 1]) };
    at += 2;
  }
  const hasAs = isWord(tokens[at], 'AS');
  const alias = tokens[hasAs ? at + 1 : at];
  if (isName(alias) && !isWord(alias, ...NOT_AN_ALIAS)) {
    reference.alias = identifierName(alias);
    at += hasAs ? 2 : 1;
  }
  return { reference, next: at };
}

function expectsTable(before: Token[]): boolean {
  const last = before[before.length - 1];
  if (isWord(last, ...BEFORE_TABLE)) {
    // `ORDER BY x DESC` is a direction, not DESCRIBE.
    return (!isWord(last, 'DESC') || before.length === 1) && !meansSomethingElse(before, before.length - 1);
  }
  if (last?.text !== ',') {
    return false;
  }
  // A comma continues a table list only directly inside a FROM clause.
  let depth = 0;
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const token = before[index];
    if (token.text === ')') {
      depth += 1;
    } else if (token.text === '(') {
      if (depth === 0) {
        return false;
      }
      depth -= 1;
    } else if (depth === 0 && isWord(token, 'FROM')) {
      return true;
    } else if (depth === 0 && isWord(token, 'SELECT', 'WHERE', 'ON', 'SET', 'ORDER', 'GROUP', 'HAVING', 'VALUES')) {
      return false;
    }
  }
  return false;
}

function isName(token: Token | undefined): token is Token {
  return token?.kind === 'word' || token?.kind === 'ident';
}

function isOpaque(token: Token, offset: number): boolean {
  if (token.kind === 'string') {
    // Right after the closing quote is outside again.
    return offset < token.end || token.text.length < 2 || token.text[0] !== token.text[token.text.length - 1];
  }
  if (token.kind === 'comment') {
    return !token.text.startsWith('/*') || offset < token.end || !token.text.endsWith('*/');
  }
  return false;
}
