import { ColumnInfo, FilterSpec, RawValue, SortSpec, TableInfo } from '../types';
import { BoundStatement } from './boundStatement';
import { ComparisonOperator, columnSql, comparison } from './columnValues';
import { SqlDialect } from './identifier';
import { Selection, orderOfIndex } from './indexOrder';

export interface ClauseBuildResult {
  sql: string;
  params: RawValue[];
}

type Table = Pick<TableInfo, 'name' | 'columns'>;

const COMPARISONS: Partial<Record<FilterSpec['operator'], ComparisonOperator>> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

function findColumn(table: Table, name: string): ColumnInfo {
  const column = table.columns.find((item) => item.name === name);
  if (!column) {
    throw new Error(`Unknown column in filter/sort: ${name}`);
  }
  return column;
}

/** One filter as a bare SQL condition (no WHERE keyword). */
function buildCondition(dialect: SqlDialect, filter: FilterSpec, table: Table): ClauseBuildResult {
  const column = findColumn(table, filter.column);
  const name = columnSql(dialect, table.name, column.name);
  // `%` and `_` in the text mean themselves. A backslash would not do as the
  // escape character: whether MySQL needs it doubled depends on the SQL mode.
  const text = String(filter.value ?? '').replace(/[%_|]/g, '|$&');
  const like = (pattern: string) => new BoundStatement([`${name} LIKE `, " ESCAPE '|'"], [pattern]);

  switch (filter.operator) {
    case 'contains':
      return like(`%${text}%`);
    case 'startsWith':
      return like(`${text}%`);
    case 'endsWith':
      return like(`%${text}`);
    case 'isNull':
      return { sql: `${name} IS NULL`, params: [] };
    case 'isNotNull':
      return { sql: `${name} IS NOT NULL`, params: [] };
  }

  const operator = COMPARISONS[filter.operator];
  if (!operator) {
    throw new Error(`Unsupported filter operator: ${String(filter.operator)}`);
  }
  if (!column.isEditable) {
    throw new Error(`"${column.name}" (${column.dataType}) cannot be filtered by value. Use WHERE instead.`);
  }
  return comparison(dialect, table.name, column, operator, filter.value ?? null, { bytes: filter.binary, typed: true });
}

/**
 * ORDER BY for a table view. In MySQL the key comes last, because rows that are
 * equal otherwise would be in a different order on every page. In front of it go
 * the columns with which an index can still deliver the rows, so that a page
 * does not take sorting the whole table.
 */
export function buildOrderByClause(
  dialect: SqlDialect,
  sort: SortSpec[],
  table: Table & Pick<TableInfo, 'writableKey' | 'indexes'>,
  selection: Selection = {},
): string {
  const order = sort.map((spec) => ({ ...spec, column: findColumn(table, spec.column).name }));
  // Without a sort, rows come in the order in which they are found. How to find
  // those of a filter MySQL decides for each page anew, so that some rows would
  // be on two pages and others on none. SQLite finds them the same way for every
  // page and leaves rows that sort the same in that order; with a longer ORDER BY
  // it would often sort the whole table instead of using an index.
  const isFiltered = Boolean(selection.filters?.length || selection.where?.trim());
  if (dialect === 'mysql' && (sort.length > 0 || isFiltered)) {
    const index = orderOfIndex(table, sort, selection);
    order.push(...(index?.rest ?? []));
    // After its own columns an index is in the order of the key.
    const direction = index ? (index.backwards ? 'desc' : 'asc') : (sort.at(-1)?.direction ?? 'asc');
    const missing = table.writableKey.columns.filter((name) => !order.some(({ column }) => column === name));
    order.push(...missing.map((column) => ({ column, direction })));
  }
  const terms = order.map(
    ({ column, direction }) => `${columnSql(dialect, table.name, column)} ${direction === 'desc' ? 'DESC' : 'ASC'}`,
  );
  return terms.length > 0 ? `ORDER BY ${terms.join(', ')}` : '';
}

/**
 * Combine the structured filters with a raw user-supplied WHERE clause (SQL
 * without the WHERE keyword). All conditions are ANDed together; the raw
 * clause is parenthesized and passed through verbatim.
 */
export function buildFilterClause(
  dialect: SqlDialect,
  options: Selection,
  table: Table,
): ClauseBuildResult {
  const conditions = (options.filters ?? []).map((filter) => buildCondition(dialect, filter, table));

  const parts = conditions.map((condition) => condition.sql);
  const raw = typeof options.where === 'string' ? options.where.trim() : '';
  if (raw) {
    // On its own line, so a trailing `-- comment` cannot swallow the bracket.
    parts.push(raw.includes('--') || raw.includes('#') ? `(${raw}\n)` : `(${raw})`);
  }

  if (parts.length === 0) {
    return { sql: '', params: [] };
  }

  return {
    sql: `WHERE ${parts.join(' AND ')}`,
    params: conditions.flatMap((condition) => condition.params),
  };
}
