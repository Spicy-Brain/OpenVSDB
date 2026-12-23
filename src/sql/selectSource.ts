import { SqlDialect } from './identifier';
import { Token, identifierName, isWord, significantTokens } from './lexer';

/**
 * Detects whether a statement is a simple single-table SELECT, the shape whose
 * result rows map one-to-one onto table rows. Deliberately conservative: a
 * false negative leaves a grid read-only, a false positive writes to the wrong
 * rows. This only establishes the *shape*; which column each value came from is
 * taken from the server's own column metadata, never from names in the SQL.
 */
export interface SelectSource {
  schema?: string;
  table: string;
}

const DISQUALIFIERS = [
  'JOIN', 'STRAIGHT_JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'GROUP', 'HAVING', 'DISTINCT', 'DISTINCTROW', 'INTO',
];
const FROM_CLAUSE_END = ['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FOR', 'LOCK', 'WINDOW'];

export function parseSingleTableSelect(sql: string, dialect: SqlDialect): SelectSource | undefined {
  const tokens = significantTokens(sql, dialect);

  if (!isWord(tokens[0], 'SELECT') || tokens.some((token) => token.kind === 'execComment')) {
    return undefined;
  }
  if (tokens.some((token) => isWord(token, ...DISQUALIFIERS))) {
    return undefined;
  }
  // A second SELECT is a subquery, wherever it hides.
  if (tokens.filter((token) => isWord(token, 'SELECT')).length > 1) {
    return undefined;
  }

  const from = indexAtDepthZero(tokens, 0, (token) => isWord(token, 'FROM'));
  if (from === -1) {
    return undefined;
  }

  let index = from + 1;
  const first = tokens[index];
  if (!isIdentifier(first)) {
    return undefined;
  }
  let source: SelectSource = { table: identifierName(first) };
  index += 1;
  if (tokens[index]?.text === '.' && isIdentifier(tokens[index + 1])) {
    source = { schema: source.table, table: identifierName(tokens[index + 1]) };
    index += 2;
  }

  // The rest of the FROM clause may hold an alias, but not a second table
  // ("FROM a, b") or a table function's argument list.
  const clauseEnd = indexAtDepthZero(tokens, index, (token) => isWord(token, ...FROM_CLAUSE_END));
  const tail = tokens.slice(index, clauseEnd === -1 ? undefined : clauseEnd);
  if (tail.some((token) => token.text === ',' || token.text === '(')) {
    return undefined;
  }

  return source;
}

function isIdentifier(token: Token | undefined): token is Token {
  return token?.kind === 'word' || token?.kind === 'ident';
}

function indexAtDepthZero(tokens: Token[], from: number, matches: (token: Token) => boolean): number {
  let depth = 0;
  for (let index = from; index < tokens.length; index += 1) {
    if (tokens[index].text === '(') {
      depth += 1;
    } else if (tokens[index].text === ')') {
      depth -= 1;
    } else if (depth === 0 && matches(tokens[index])) {
      return index;
    }
  }
  return -1;
}
