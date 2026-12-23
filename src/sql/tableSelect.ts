import { RawValue, TableInfo, TableQuery } from '../types';
import { SqlDialect, quoteIdentifier, quoteQualifiedIdentifier } from './identifier';
import { buildFilterClause, buildOrderByClause } from './queryFragments';

type View = Pick<TableQuery, 'sort' | 'filters' | 'where'>;

/**
 * SELECT for a table view. `expressions` replaces the default column list;
 * without `page` every matching row is returned.
 */
export function buildTableSelect(
  dialect: SqlDialect,
  info: TableInfo,
  view: View,
  options: { expressions?: string[]; page?: { page: number; pageSize: number } } = {},
): { sql: string; params: RawValue[] } {
  const allowedColumns = new Set(info.columns.map((column) => column.name));
  const where = buildFilterClause(dialect, view, allowedColumns);
  const expressions =
    options.expressions ?? info.columns.map((column) => quoteIdentifier(dialect, column.name));

  const parts = [
    `SELECT ${expressions.join(', ')}`,
    `FROM ${quoteQualifiedIdentifier(dialect, info.schema, info.name)}`,
    where.sql,
    buildOrderByClause(dialect, view.sort, allowedColumns),
  ];
  if (options.page) {
    const { page, pageSize } = options.page;
    parts.push(`LIMIT ${pageSize} OFFSET ${page * pageSize}`);
  }
  return { sql: parts.filter(Boolean).join(' '), params: where.params };
}

/** Page numbers come from the webview; make sure they are usable in SQL. */
export function normalizePage(query: Pick<TableQuery, 'page' | 'pageSize'>): { page: number; pageSize: number } {
  return {
    page: Number.isFinite(query.page) ? Math.max(0, Math.trunc(query.page)) : 0,
    pageSize: Number.isFinite(query.pageSize) ? Math.max(1, Math.trunc(query.pageSize)) : 50,
  };
}
