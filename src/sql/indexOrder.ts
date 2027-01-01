import { FilterSpec, SortSpec, TableIndex, TableInfo } from '../types';
import { identifierName, isWord, significantTokens } from './lexer';

/** Which rows of a table to show. */
export interface Selection {
  filters?: FilterSpec[];
  where?: string;
}

interface IndexOrder {
  /** What the index sorts by after the columns of the sort. */
  rest: SortSpec[];
  /** Whether it has to be read from its end. */
  backwards: boolean;
}

/**
 * How an index can deliver the selected rows in the order of `sort`, so that
 * MySQL need not sort them all for every page. Without a sort, it is the index
 * that finds the rows. This only ever decides about speed.
 */
export function orderOfIndex(
  table: Pick<TableInfo, 'columns' | 'indexes'>,
  sort: SortSpec[],
  selection: Selection,
): IndexOrder | undefined {
  const { fixed, limited } = filteredColumns(table, selection);
  const varying = sort.filter(({ column }) => !fixed.has(column.toLowerCase()));
  const usable = (table.indexes ?? []).flatMap((index) => {
    const order = matchIndex(index, varying, fixed);
    if (!order) {
      return [];
    }
    const help = 2 * order.skipped + (limited.has(order.rest[0]?.column.toLowerCase()) ? 1 : 0);
    return varying.length > 0 || help > 0 ? [{ ...order, help }] : [];
  });
  const [best] = usable.sort((a, b) => b.help - a.help || a.rest.length - b.rest.length);
  return best;
}

function matchIndex(
  index: TableIndex,
  sort: SortSpec[],
  fixed: Set<string>,
): (IndexOrder & { skipped: number }) | undefined {
  let sorted = 0;
  let skipped = 0;
  let backwards: boolean | undefined;
  for (const { column, direction } of index) {
    const next = sort.at(sorted);
    if (next?.column === column) {
      const reversed = direction !== next.direction;
      if (reversed !== (backwards ?? reversed)) {
        return undefined;
      }
      backwards = reversed;
      sorted += 1;
    } else if ((next || sort.length === 0) && fixed.has(column.toLowerCase())) {
      skipped += 1;
    } else {
      break;
    }
  }
  if (sorted < sort.length) {
    return undefined;
  }
  const rest = index.slice(sorted + skipped).map(({ column, direction }): SortSpec => ({
    column,
    direction: (direction === 'desc') === Boolean(backwards) ? 'asc' : 'desc',
  }));
  return { rest, backwards: Boolean(backwards), skipped };
}

/**
 * Columns that have the same value in all of the rows, so that an index is
 * still in order after them, and columns whose index finds the rows.
 */
function filteredColumns({ columns }: Pick<TableInfo, 'columns'>, { filters = [], where = '' }: Selection) {
  const fixed = new Set<string>();
  const limited = new Set<string>();
  // No index finds the numbers or dates that start with a text.
  const isText = (name: string) => columns.some((item) => item.name === name && /char|text|binary|blob/i.test(item.dataType));
  for (const { column, operator } of filters) {
    if (operator === 'eq' || operator === 'isNull') {
      fixed.add(column.toLowerCase());
    } else if (operator === 'startsWith' ? isText(column) : operator !== 'contains' && operator !== 'endsWith') {
      limited.add(column.toLowerCase());
    }
  }
  const tokens = significantTokens(where, 'mysql');
  const isAlternative = tokens.some(
    (token, index) =>
      isWord(token, 'OR', 'XOR', 'SELECT') ||
      token.text === '|' ||
      (isWord(token, 'NOT') && !isWord(tokens[index + 1], 'NULL', 'IN', 'LIKE', 'BETWEEN')),
  );
  if (isAlternative) {
    // Then a comparison does not say something about all of the rows.
    return { fixed, limited };
  }
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (next?.text === '=') {
      fixed.add(identifierName(token).toLowerCase());
    } else if (next?.text === '<' || next?.text === '>' || isWord(next, 'BETWEEN', 'IN')) {
      limited.add(identifierName(token).toLowerCase());
    }
  });
  return { fixed, limited };
}
