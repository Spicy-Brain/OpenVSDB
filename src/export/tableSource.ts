import { DatabaseSession } from '../db/client';
import { fromScalar } from '../db/valueCodec';
import { buildTableSelect } from '../sql/tableSelect';
import { FilterSpec, RawValue, RowData, SortSpec, TableInfo } from '../types';

/** The table view an export starts from: current page, sort, and filters. */
export interface ExportTarget {
  schema: string;
  table: string;
  objectType: 'table' | 'view';
  page: number;
  pageSize: number;
  sort?: SortSpec[];
  filters?: FilterSpec[];
  where?: string;
}

/** Human summary of the filters/sort an export will honour, for QuickPicks. */
export function describeActiveView(target: ExportTarget): string | undefined {
  const parts: string[] = [];
  const filterCount = target.filters?.length ?? 0;
  if (filterCount > 0) {
    parts.push(`${filterCount} filter${filterCount === 1 ? '' : 's'}`);
  }
  if (target.where?.trim()) {
    parts.push('raw WHERE');
  }
  if (target.sort?.length) {
    parts.push(`sorted by ${target.sort.map((spec) => spec.column).join(', ')}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Every row of a table view, read from one consistent query. */
export function streamTableView(
  session: DatabaseSession,
  info: TableInfo,
  view: Pick<ExportTarget, 'sort' | 'filters' | 'where'>,
): AsyncIterable<RawValue[]> {
  const { sql, params } = buildTableSelect(session.dialect, info, view, { readOnly: session.readOnly });
  return session.stream(sql, params);
}

/** Grid rows back as database values, in `info.columns` order. */
export function rawRows(info: TableInfo, rows: RowData[]): RawValue[][] {
  return rows.map((row) =>
    info.columns.map((column) =>
      fromScalar(row.values[column.name] ?? null, row.binary?.includes(column.name) ?? false),
    ),
  );
}

/** Grid rows for INSERT statements, without what the database computes itself. */
export function insertableRows(info: TableInfo, rows: RowData[]): { columns: string[]; rows: RawValue[][] } {
  const columns = info.columns.filter((column) => !column.isGenerated);
  const values = rawRows({ ...info, columns }, rows);
  // The grid shows spatial values in a form the database does not read back.
  const lossy = columns.find((column, index) => !column.isEditable && values.some((row) => row[index] !== null));
  if (lossy) {
    throw new Error(
      `Column "${lossy.name}" holds spatial values. As SQL, they can only be exported with the entire table.`,
    );
  }
  return { columns: columns.map((column) => column.name), rows: values };
}
