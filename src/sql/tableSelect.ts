import { RawValue, TableInfo, TableQuery } from '../types';
import { selectedColumn } from './columnValues';
import { SqlDialect, quoteQualifiedIdentifier } from './identifier';
import { buildFilterClause, buildOrderByClause } from './queryFragments';
import { isReadOnlyStatement } from './statements';

type View = Pick<TableQuery, 'sort' | 'filters' | 'where'>;

/**
 * SELECT for a table view. `expressions` replaces the default column list;
 * without `page` every matching row is returned. On a `readOnly` connection the
 * WHERE that was typed is checked: it can end the condition and go on with
 * `INTO OUTFILE`, which the server does not count as a change.
 */
export function buildTableSelect(
  dialect: SqlDialect,
  info: TableInfo,
  view: View,
  options: { readOnly: boolean; expressions?: string[]; page?: { page: number; pageSize: number } },
): { sql: string; params: RawValue[] } {
  const where = buildFilterClause(dialect, view, info);
  const expressions =
    options.expressions ?? info.columns.map((column) => selectedColumn(dialect, info.name, column.name));

  const parts = [
    `SELECT ${expressions.join(', ')}`,
    `FROM ${quoteQualifiedIdentifier(dialect, info.schema, info.name)}`,
    where.sql,
    // Only pages have to fit together.
    buildOrderByClause(dialect, view.sort ?? [], info, options.page && view),
  ];
  if (options.page) {
    const { page, pageSize } = options.page;
    parts.push(`LIMIT ${pageSize} OFFSET ${page * pageSize}`);
  }
  const sql = parts.filter(Boolean).join(' ');
  if (options.readOnly && view.where?.trim() && !isReadOnlyStatement(sql, dialect)) {
    throw new Error('This WHERE does more than read, which is not possible here.');
  }
  return { sql, params: where.params };
}

/** Page numbers come from the webview; make sure they are usable in SQL. */
export function normalizePage(query: Pick<TableQuery, 'page' | 'pageSize'>): { page: number; pageSize: number } {
  return {
    page: Number.isFinite(query.page) ? Math.max(0, Math.trunc(query.page)) : 0,
    pageSize: Number.isFinite(query.pageSize) ? Math.max(1, Math.trunc(query.pageSize)) : 50,
  };
}
