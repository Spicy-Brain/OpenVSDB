import {
  ConnectionEnvironment,
  ConnectionInput,
  ConnectionMeta,
  ConnectionTreeNode,
  DeleteRowsRequest,
  FolderMeta,
  InsertRowRequest,
  FilterSpec,
  RowData,
  RowKey,
  RowUpdate,
  Scalar,
  SortSpec,
  TableInfo,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import type { SuggestedConnection } from '../laravel/envSuggestions';

export interface RequestBase {
  requestId: string;
}

export type SidebarWebviewRequest =
  | ({ kind: 'ready' } & RequestBase)
  | ({ kind: 'refreshTree' } & RequestBase)
  | ({ kind: 'saveConnection'; mode: 'add' | 'edit'; connection: ConnectionInput } & RequestBase)
  | ({ kind: 'removeConnection'; connectionId: string } & RequestBase)
  | ({ kind: 'reorderConnections'; orderedIds: string[] } & RequestBase)
  | ({ kind: 'connectConnection'; connectionId: string } & RequestBase)
  | ({ kind: 'disconnectConnection'; connectionId: string } & RequestBase)
  | ({
      kind: 'moveConnection';
      connectionId: string;
      /** Destination folder, or null for the top level. */
      folderId: string | null;
      orderedIds: string[];
    } & RequestBase)
  | ({ kind: 'createFolder' } & RequestBase)
  | ({ kind: 'renameFolder'; folderId: string } & RequestBase)
  | ({ kind: 'removeFolder'; folderId: string } & RequestBase)
  | ({ kind: 'reorderFolders'; orderedIds: string[] } & RequestBase)
  | ({ kind: 'pickSqliteFile' } & RequestBase)
  | ({
      kind: 'openTable';
      connectionId: string;
      schema: string;
      objectName: string;
      objectType: 'table' | 'view';
      pageSize: number;
    } & RequestBase)
  | ({ kind: 'selectConnectionForEdit'; connectionId: string } & RequestBase)
  | ({ kind: 'exportDatabase'; connectionId: string } & RequestBase)
  | ({ kind: 'importSql'; connectionId: string } & RequestBase)
  | ({ kind: 'newQuery'; connectionId: string } & RequestBase)
  /** Save the connection found in a project's .env. */
  | ({ kind: 'addSuggestion'; id: string } & RequestBase)
  | ({ kind: 'dismissSuggestion'; id: string } & RequestBase)
  | ({ kind: 'testConnection'; connection: ConnectionInput } & RequestBase);

export interface EventBase {
  requestId?: string;
}

export type SidebarExtensionEvent =
  | ({
      kind: 'state';
      tree: ConnectionTreeNode[];
      connections: ConnectionMeta[];
      folders: FolderMeta[];
      suggestions: SuggestedConnection[];
    } & EventBase)
  /** The form's values were valid and are stored; it can close. */
  | ({ kind: 'connectionSaved' } & EventBase)
  /** The user declined a confirmation. */
  | ({ kind: 'operationCancelled' } & EventBase)
  | ({ kind: 'sqliteFilePicked'; filePath?: string } & EventBase)
  | ({ kind: 'connectionSelectedForEdit'; connection: ConnectionMeta } & EventBase)
  | ({ kind: 'triggerAddConnection' } & EventBase)
  | ({ kind: 'testConnectionResult'; ok: boolean; message: string } & EventBase)
  | ({ kind: 'info'; message: string } & EventBase)
  | ({ kind: 'error'; message: string; details?: string } & EventBase);

export type TablePanelRequest =
  | ({ kind: 'ready' } & RequestBase)
  | ({ kind: 'refreshTable' } & RequestBase)
  | ({
      kind: 'queryTableRows';
      page: number;
      pageSize: number;
      sort?: SortSpec[];
      filters?: FilterSpec[];
      where?: string;
    } & RequestBase)
  /** Every edit not saved yet, whenever they change; the page can go away at any moment. */
  | ({ kind: 'stagedEdits'; edits: RowUpdate[] } & RequestBase)
  | ({ kind: 'insertRow'; payload: InsertRowRequest } & RequestBase)
  | ({ kind: 'duplicateRow'; row: RowData } & RequestBase)
  /** Ask for the SQL that `updateRows` would run with the same payload. */
  | ({ kind: 'previewUpdates'; payload: UpdateRowsRequest } & RequestBase)
  | ({ kind: 'updateRows'; payload: UpdateRowsRequest } & RequestBase)
  | ({ kind: 'deleteRows'; payload: DeleteRowsRequest } & RequestBase)
  /** Follow a foreign key to the rows on its other side. */
  | ({ kind: 'openRelated'; schema: string; table: string; filters: FilterSpec[] } & RequestBase)
  | ({ kind: 'viewDdl' } & RequestBase)
  | ({ kind: 'openDdlInEditor'; title: string; ddl: string } & RequestBase)
  | ({ kind: 'exportTable'; selection: RowData[] } & RequestBase);

export type TableMutation = 'insert' | 'duplicate' | 'update' | 'delete';

export type TablePanelEvent =
  | ({
      kind: 'tableData';
      connectionId: string;
      environment?: ConnectionEnvironment;
      info: TableInfo;
      relations: TableRelations;
      rows: RowData[];
      page: number;
      pageSize: number;
      /** Set when already known; otherwise a `tableCount` event follows. */
      totalCount?: number;
      sort?: SortSpec[];
      filters?: FilterSpec[];
      where?: string;
      /** Nobody asked for this in the panel, so it must not disturb typing. */
      background: boolean;
    } & EventBase)
  /** Edits staged before the page was reloaded or its tab reopened. */
  | ({ kind: 'stagedEdits'; edits: RowUpdate[] } & EventBase)
  /** Without `totalCount`, counting took too long. */
  | ({ kind: 'tableCount'; totalCount?: number } & EventBase)
  | ({
      kind: 'ddl';
      connectionId: string;
      schema: string;
      objectName: string;
      objectType: 'table' | 'view';
      ddl: string;
    } & EventBase)
  | ({ kind: 'updatePreview'; statements: string[] } & EventBase)
  | ({ kind: 'mutationApplied'; mutation: TableMutation; message: string } & EventBase)
  /** The user declined a confirmation. */
  | ({ kind: 'operationCancelled' } & EventBase)
  | ({ kind: 'info'; message: string } & EventBase)
  | ({
      kind: 'error';
      message: string;
      details?: string;
      /** The row whose edits were refused, when that is the reason. */
      refused?: RowKey;
    } & EventBase);

/** One column of an editable query result; null in its place = read-only. */
export interface QueryEditableColumn {
  dataType: string;
  nullable: boolean;
  isBinary: boolean;
}

/** One result of a console run, as shown in the results panel. */
export interface QueryResultView {
  /** Position in the script, for "Statement 3". */
  statementIndex: number;
  sql: string;
  columns: string[];
  /** Per column, whether it holds numbers. */
  numeric: boolean[];
  rows: Scalar[][];
  rowCount: number;
  truncated: boolean;
  affectedRows?: number;
  lastInsertId?: Scalar;
  durationMs: number;
  /** Set when the rows can be edited in place. */
  editable?: {
    table: string;
    columns: Array<QueryEditableColumn | null>;
    /** Rows whose key is NULL and that therefore cannot be edited. */
    lockedRows: number[];
  };
}

/** Changes to one result row, by column index. */
export interface QueryRowEdit {
  rowIndex: number;
  changes: Record<number, Scalar>;
}

export type QueryPanelRequest =
  | ({ kind: 'ready' } & RequestBase)
  | ({ kind: 'cancelQuery' } & RequestBase)
  | ({ kind: 'runAgain' } & RequestBase)
  | ({ kind: 'commit' } & RequestBase)
  | ({ kind: 'rollback' } & RequestBase)
  | ({ kind: 'setRowLimit'; rowLimit: number } & RequestBase)
  | ({ kind: 'showSource' } & RequestBase)
  /** How many edits wait for review, so that nothing replaces them unasked. */
  | ({ kind: 'stagedEdits'; count: number } & RequestBase)
  | ({ kind: 'previewEdits'; runId: number; resultIndex: number; edits: QueryRowEdit[] } & RequestBase)
  | ({ kind: 'applyEdits'; runId: number; resultIndex: number; edits: QueryRowEdit[] } & RequestBase)
  | ({ kind: 'exportResult'; runId: number; resultIndex: number } & RequestBase);

export type QueryPanelEvent =
  | ({
      kind: 'consoleState';
      /** File name of the SQL document the results belong to. */
      source: string;
      connectionName: string;
      dialect: 'mysql' | 'sqlite';
      environment?: ConnectionEnvironment;
      readOnly: boolean;
      rowLimit: number;
      running: boolean;
      transactionOpen: boolean;
    } & EventBase)
  | ({
      kind: 'queryResults';
      /** Requests about these results repeat it, so none hits newer ones. */
      runId: number;
      results: QueryResultView[];
      /** Where and why the script stopped; `results` holds what ran before. */
      error?: { message: string; sql: string; line: number; cancelled: boolean };
    } & EventBase)
  | ({ kind: 'updatePreview'; runId: number; resultIndex: number; statements: string[] } & EventBase)
  /** The edited cells as stored by the database. */
  | ({ kind: 'editsApplied'; runId: number; resultIndex: number; rows: QueryRowEdit[] } & EventBase)
  | ({ kind: 'operationCancelled' } & EventBase)
  | ({ kind: 'info'; message: string } & EventBase)
  | ({ kind: 'error'; message: string; details?: string } & EventBase);
