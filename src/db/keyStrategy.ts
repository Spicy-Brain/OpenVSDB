import { WritableKeyInfo } from '../types';

export interface UniqueIndexCandidate {
  /**
   * Index parts in order. A null part is an expression (`lower(email)`), which
   * no column can stand in for.
   */
  columns: Array<string | null>;
  nullable: boolean;
}

export function chooseWritableKey(params: {
  primaryKeyColumns: string[];
  uniqueIndexCandidates: UniqueIndexCandidate[];
  /** Name that addresses the implicit row id, when the table has one. */
  rowIdColumn?: string;
}): WritableKeyInfo {
  if (params.primaryKeyColumns.length > 0) {
    return { kind: 'primary', columns: [...params.primaryKeyColumns] };
  }

  for (const candidate of params.uniqueIndexCandidates) {
    // Dropping an expression part would leave columns that are not unique on
    // their own: UNIQUE(tenant_id, lower(email)) must not become "tenant_id".
    const columns = candidate.columns.filter((column): column is string => column !== null);
    if (columns.length > 0 && columns.length === candidate.columns.length && !candidate.nullable) {
      return { kind: 'unique', columns };
    }
  }

  if (params.rowIdColumn) {
    return { kind: 'rowid', columns: [params.rowIdColumn] };
  }

  return {
    kind: 'none',
    columns: [],
    reason: 'No primary key or non-null unique index was found. Editing and deleting are disabled.',
  };
}
