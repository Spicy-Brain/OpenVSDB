import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { DatabaseClient, RowConflictError } from '../db/client';
import { DbClientManager } from '../db/clientManager';
import { promptAndExportTable } from '../export/exportService';
import { buildUpdate } from '../sql/mutations';
import { ConnectionStore } from '../state/connectionStore';
import {
  FilterSpec,
  InsertRowRequest,
  RowData,
  RowUpdate,
  TableInfo,
  TableQuery,
  TableRelations,
  UpdateRowsRequest,
} from '../types';
import { TableMutation, TablePanelEvent, TablePanelRequest } from './protocol';
import { toUserError } from '../userError';
import { openTextInEditor, renderWebviewHtml } from './utils';

interface TablePanelTarget {
  connectionId: string;
  schema: string;
  objectName: string;
  objectType: 'table' | 'view';
  pageSize: number;
  /** Show only these rows, replacing whatever the panel was filtered by. */
  filters?: FilterSpec[];
}

interface ActiveTableState {
  connectionId: string;
  schema: string;
  table: string;
  objectType: 'table' | 'view';
  page: number;
  pageSize: number;
  sort?: TableQuery['sort'];
  filters?: TableQuery['filters'];
  where?: TableQuery['where'];
}

export class TablePanelManager implements vscode.Disposable {
  private readonly panels = new Map<string, TablePanelInstance>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    private readonly clientManager: DbClientManager,
  ) {}

  async openTable(target: TablePanelTarget): Promise<void> {
    const view: ActiveTableState = {
      connectionId: target.connectionId,
      schema: target.schema,
      table: target.objectName,
      objectType: target.objectType,
      page: 0,
      pageSize: Math.max(1, Math.min(500, target.pageSize)),
      filters: target.filters,
    };
    const existing = this.panels.get(panelKey(view));

    if (existing) {
      existing.reveal();
      await existing.show(target.filters);
      return;
    }
    this.addPanel(view);
  }

  private addPanel(view: ActiveTableState, edits: RowUpdate[] = []): void {
    const key = panelKey(view);
    const panel = new TablePanelInstance(
      this.context,
      this.connectionStore,
      this.clientManager,
      this,
      view,
      edits,
      () => {
        this.panels.delete(key);
      },
    );
    this.panels.set(key, panel);
  }

  /** A tab was closed with edits in it, which no webview can prevent. */
  async settleEdits(view: ActiveTableState, edits: RowUpdate[], problem?: string): Promise<void> {
    const count = countChanges(edits);
    const answer = await vscode.window.showWarningMessage(
      `${view.schema}.${view.table} was closed with ${count} unsaved change${count === 1 ? '' : 's'}.`,
      { modal: true, detail: problem ?? 'Reopen it to review and save them.' },
      'Reopen',
      'Discard',
    );
    // Cancel means not closing it after all, as it does for a file.
    if (answer === 'Discard') {
      return;
    }
    const opened = this.panels.get(panelKey(view));
    if (opened) {
      opened.reveal();
      opened.addEdits(edits);
    } else {
      this.addPanel(view, edits);
    }
  }

  /** How many edited cells the tables of a connection have that are not saved yet. */
  unsavedChanges(connectionId: string): number {
    return [...this.panels.values()]
      .filter((panel) => panel.connectionId === connectionId)
      .reduce((total, panel) => total + panel.unsavedChanges, 0);
  }

  async refreshAll(): Promise<void> {
    await Promise.all([...this.panels.values()].map((panel) => panel.refreshInBackground()));
  }

  /** Dev-only: re-render all open panels so rebuilt bundles are picked up. */
  reloadWebviews(): void {
    for (const panel of this.panels.values()) {
      panel.reloadWebview();
    }
  }

  async refreshConnection(connectionId: string, except?: TablePanelInstance): Promise<void> {
    await Promise.all(
      [...this.panels.values()]
        .filter((panel) => panel.connectionId === connectionId && panel !== except)
        .map((panel) => panel.refreshInBackground()),
    );
  }

  /** Close the tables of a removed connection. Edits in them have nowhere to go. */
  closeConnectionPanels(connectionId: string): void {
    for (const panel of [...this.panels.values()]) {
      if (panel.connectionId === connectionId) {
        panel.dispose();
      }
    }
  }

  dispose(): void {
    for (const panel of [...this.panels.values()]) {
      panel.dispose();
    }
    this.panels.clear();
  }
}

function panelKey({ connectionId, schema, objectType, table }: ActiveTableState): string {
  return JSON.stringify([connectionId, schema, objectType, table]);
}

function countChanges(edits: RowUpdate[]): number {
  return edits.reduce((total, { changes }) => total + Object.keys(changes).length, 0);
}

class TablePanelInstance implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;
  private name: string;
  /** The load in progress. Aborting it stops its queries and makes its answers late. */
  private loading = new AbortController();
  /** What the user asked to see, until its rows are there. Nothing else may load meanwhile. */
  private requested: { view: ActiveTableState; settled: Promise<void> } | undefined;
  /** A refresh that has not started loading yet. */
  private nextRefresh: Promise<void> | undefined;
  /** Edits on their way to the database. */
  private saving: Promise<void> | undefined;
  /** Row count of the last filters counted; dropped when rows may have changed. */
  private count: { filters: string; total: number | undefined } | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    private readonly clientManager: DbClientManager,
    private readonly tablePanels: TablePanelManager,
    /** What is shown. */
    private activeTable: ActiveTableState,
    /** What the page has staged. It keeps no copy that survives being moved or closed. */
    private edits: RowUpdate[],
    private readonly onDispose: () => void,
  ) {
    this.name = this.tableName;
    this.panel = vscode.window.createWebviewPanel(
      'dbExplorer.tablePanel',
      this.name,
      {
        preserveFocus: false,
        viewColumn: vscode.ViewColumn.Active,
      },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, 'media'),
          vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
        ],
      },
    );

    this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'database.svg');
    this.panel.webview.html = this.buildHtml();

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(async (message: TablePanelRequest) => {
        await this.handleMessage(message);
      }),
      this.panel.onDidDispose(() => void this.closed()),
    );
  }

  get connectionId(): string {
    return this.activeTable.connectionId;
  }

  get unsavedChanges(): number {
    return countChanges(this.edits);
  }

  reveal(): void {
    this.panel.reveal(undefined, false);
  }

  /** Reload the table, narrowed to `filters` when given. */
  async show(filters?: FilterSpec[]): Promise<void> {
    const view = this.latestView;
    try {
      this.count = undefined;
      await this.open(filters ? { ...view, page: 0, filters, where: undefined, sort: undefined } : view);
    } catch (error) {
      this.postError(error);
    }
  }

  /** Something else changed the data; do not disturb what is being typed. */
  async refreshInBackground(): Promise<void> {
    try {
      await this.refresh();
    } catch {
      // The panel keeps its rows; the next explicit refresh reports the problem.
    }
  }

  /** Take over edits from a tab of the same table that was closed. */
  addEdits(edits: RowUpdate[]): void {
    this.edits = [...this.edits, ...edits];
    this.postEvent({ kind: 'stagedEdits', edits: this.edits });
    this.showTitle();
  }

  /** Close without asking about edits. */
  dispose(): void {
    if (!this.disposed) {
      this.edits = [];
      this.panel.dispose();
    }
  }

  private async closed(): Promise<void> {
    this.disposed = true;
    this.loading.abort();
    vscode.Disposable.from(...this.disposables).dispose();
    this.onDispose();
    // Closing right after submitting: the answer decides what is left to save.
    const problem = await this.saving?.then(
      () => undefined,
      (error) => toUserError(error).message,
    );
    if (this.edits.length > 0) {
      await this.tablePanels.settleEdits(this.activeTable, this.edits, problem);
    }
  }

  /** Dev-only: reload the webview HTML; the 'ready' round-trip repopulates it. */
  reloadWebview(): void {
    if (!this.disposed) {
      this.panel.webview.html = this.buildHtml();
    }
  }

  private buildHtml(): string {
    return renderWebviewHtml(this.context, this.panel.webview, {
      scriptFile: 'dist/tablePanel.js',
      styleFiles: ['media/main.css', 'dist/tablePanel.css'],
      title: this.tableName,
      surface: 'panel',
    });
  }

  private async handleMessage(message: TablePanelRequest): Promise<void> {
    try {
      await this.respond(message);
    } catch (error) {
      this.postError(error, message.requestId);
    }
  }

  private async respond(message: TablePanelRequest): Promise<void> {
    const { requestId } = message;
    switch (message.kind) {
      case 'ready':
        // Also sent by a page that starts anew, as it does when its tab moves to another window.
        await this.saving?.catch(() => undefined);
        if (this.edits.length > 0) {
          this.postEvent({ kind: 'stagedEdits', edits: this.edits });
        }
        await this.reload(requestId);
        return;

      case 'refreshTable':
        await this.reload(requestId);
        return;

      case 'queryTableRows':
        await this.open(
          {
            ...this.activeTable,
            page: Math.max(0, message.page),
            pageSize: Math.max(1, Math.min(500, message.pageSize)),
            sort: message.sort,
            filters: message.filters,
            where: message.where,
          },
          requestId,
        );
        return;

      case 'stagedEdits':
        this.edits = message.edits;
        this.showTitle();
        return;

      case 'insertRow':
        await this.mutate('insert', requestId, 'Insert 1 row into', 'Insert', async (client) => {
          await client.insertRow(message.payload);
          return 'Row inserted.';
        });
        return;

      case 'duplicateRow':
        await this.mutate('duplicate', requestId, 'Duplicate 1 row of', 'Duplicate', async (client) => {
          await client.insertRow(await this.copyOf(client, message.row));
          return 'Row duplicated.';
        });
        return;

      case 'previewUpdates': {
        const client = await this.client();
        const info = await this.tableInfo(client);
        const statements = message.payload.updates.flatMap((update) => {
          const statement = buildUpdate(client.dialect, info, update);
          return statement ? [`${statement.toLiteralSql(client.dialect)};`] : [];
        });
        this.postEvent({ kind: 'updatePreview', statements }, requestId);
        return;
      }

      case 'updateRows': {
        // Already confirmed: the panel shows the statements before it sends this.
        this.saving = this.save(message.payload);
        try {
          await this.saving;
        } finally {
          this.saving = undefined;
        }
        await this.mutationDone('update', 'Changes applied.', requestId);
        return;
      }

      case 'deleteRows': {
        const count = message.payload.keys.length;
        const rows = `${count} row${count === 1 ? '' : 's'}`;
        await this.mutate(
          'delete',
          requestId,
          `Delete ${rows} from`,
          'Delete',
          async (client) => {
            await client.deleteRows(message.payload);
            return `${rows} deleted.`;
          },
          { alwaysConfirm: true },
        );
        return;
      }

      case 'openRelated':
        await this.tablePanels.openTable({
          connectionId: this.activeTable.connectionId,
          schema: message.schema,
          objectName: message.table,
          objectType: 'table',
          pageSize: this.activeTable.pageSize,
          filters: message.filters,
        });
        return;

      case 'viewDdl': {
        const { connectionId, schema, table, objectType } = this.activeTable;
        const ddl = await (await this.client()).getDdl(schema, table, objectType);
        this.postEvent({ kind: 'ddl', connectionId, schema, objectName: table, objectType, ddl }, requestId);
        return;
      }

      case 'openDdlInEditor':
        await openTextInEditor('sql', message.ddl);
        return;

      case 'exportTable': {
        const outcome = await promptAndExportTable(await this.client(), this.activeTable, message.selection);
        if (outcome) {
          this.postEvent({ kind: 'info', message: outcome }, requestId);
        }
        return;
      }
    }
  }

  private async save(payload: UpdateRowsRequest): Promise<void> {
    const client = await this.client();
    await client.updateRows(payload);
    // The page takes no edits while it waits for this, so these were all.
    this.edits = [];
    this.showTitle();
  }

  private client(): Promise<DatabaseClient> {
    return this.clientManager.getClient(this.activeTable.connectionId);
  }

  private tableInfo(client: DatabaseClient): Promise<TableInfo> {
    const { schema, table, objectType } = this.activeTable;
    return client.getTableInfo(schema, table, objectType);
  }

  /** Change rows, after a confirmation if it cannot be undone or is production. */
  private async mutate(
    mutation: TableMutation,
    requestId: string | undefined,
    what: string,
    button: string,
    work: (client: DatabaseClient) => Promise<string>,
    { alwaysConfirm = false } = {},
  ): Promise<void> {
    const connection = await this.connectionStore.getConnection(this.activeTable.connectionId);
    const production = connection?.environment === 'prod';
    if (production || alwaysConfirm) {
      const question = `${what} ${this.activeTable.schema}.${this.activeTable.table}`;
      const warning = alwaysConfirm ? 'This cannot be undone.' : undefined;
      const confirmed = production
        ? await confirmOnProduction({
            title: `${question} on PRODUCTION "${connection.name}"?`,
            action: `${button} on Production`,
            details: warning ? [warning] : [],
          })
        : (await vscode.window.showWarningMessage(`${question}?`, { modal: true, detail: warning }, button)) === button;
      // After a dialog VS Code gives the focus back to the tab, but not to the page in it. The
      // production question also ends by a click elsewhere, and the focus belongs there then.
      if (!production) {
        this.reveal();
      }
      if (!confirmed) {
        this.postEvent({ kind: 'operationCancelled' }, requestId);
        return;
      }
    }
    const message = await work(await this.client());
    await this.mutationDone(mutation, message, requestId);
  }

  private async mutationDone(mutation: TableMutation, message: string, requestId?: string): Promise<void> {
    this.postEvent({ kind: 'mutationApplied', mutation, message }, requestId);
    // Foreign keys and triggers can change other tables along with this one.
    void this.tablePanels.refreshConnection(this.connectionId, this);
    await this.refresh();
  }

  /** A row's values without what the database assigns itself. */
  private async copyOf(client: DatabaseClient, row: RowData): Promise<InsertRowRequest> {
    const info = await this.tableInfo(client);
    const key = info.columns.filter((column) => column.isPrimaryKey);
    const numbered =
      key.some((column) => column.isAutoIncrement) ||
      // SQLite numbers these too, whether or not they say AUTOINCREMENT.
      (client.dialect === 'sqlite' && key.length === 1 && key[0].dataType.toUpperCase() === 'INTEGER');

    const values = info.columns.flatMap((column) => {
      const value = row.values[column.name] ?? null;
      if (column.isAutoIncrement || column.isGenerated) {
        return [];
      }
      if (column.isPrimaryKey) {
        // Another key column that is numbered makes the copy unique already.
        return numbered && key.length > 1 ? [[column.name, value]] : [];
      }
      if (!column.isEditable && value !== null) {
        throw new Error(`This row cannot be duplicated: "${column.name}" (${column.dataType}) cannot be copied.`);
      }
      return [[column.name, value]];
    });
    return { schema: info.schema, table: info.name, values: Object.fromEntries(values), binary: row.binary };
  }

  // --- loading -------------------------------------------------------------

  /** What the user last asked to see, whether or not it is on screen yet. */
  private get latestView(): ActiveTableState {
    return this.requested?.view ?? this.activeTable;
  }

  /** Show what the user asked for, instead of anything still loading. */
  private async open(view: ActiveTableState, requestId?: string): Promise<void> {
    const rows = this.load(view, { requestId });
    const requested = { view, settled: rows.catch(() => undefined) };
    this.requested = requested;
    try {
      await rows;
    } finally {
      if (this.requested === requested) {
        this.requested = undefined;
      }
    }
  }

  private async reload(requestId: string): Promise<void> {
    this.count = undefined;
    await Promise.all([this.open(this.latestView, requestId), this.updateName()]);
  }

  /** Load what is shown again, after anything the user is waiting for. */
  private refresh(): Promise<void> {
    this.nextRefresh ??= (async () => {
      do {
        await this.requested?.settled;
      } while (this.requested);
      this.nextRefresh = undefined;
      this.count = undefined;
      await this.load(this.activeTable, { background: true });
    })();
    return this.nextRefresh;
  }

  /** Stop the load in progress; the signal is for the one that takes its place. */
  private startLoading(): AbortSignal {
    this.loading.abort();
    this.loading = new AbortController();
    return this.loading.signal;
  }

  /**
   * Resolves once the rows of `view` are on screen. Only then it becomes the
   * active view, so a filter the database rejects leaves the panel where it was.
   */
  private async load(
    view: ActiveTableState,
    { requestId, background = false }: { requestId?: string; background?: boolean },
    signal = this.startLoading(),
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    try {
      const client = await this.client();
      const [result, relations, connection] = await Promise.all([
        client.queryTableRows(view, view.objectType, signal),
        this.relationsOf(client, view),
        this.connectionStore.getConnection(view.connectionId),
      ]);
      if (signal.aborted) {
        return;
      }

      if (result.rows.length === 0 && result.page > 0) {
        // Rows were deleted and this page no longer exists: go to the last one.
        const total = (await client.countTableRows(view, view.objectType, signal)) ?? 0;
        if (!signal.aborted) {
          const page = Math.min(result.page - 1, Math.max(0, Math.ceil(total / result.pageSize) - 1));
          await this.load({ ...view, page }, { requestId, background }, signal);
        }
        return;
      }
      const filters = JSON.stringify([view.filters, view.where]);
      if (result.rows.length < result.pageSize) {
        this.count = { filters, total: result.page * result.pageSize + result.rows.length };
      }

      this.activeTable = {
        ...view,
        schema: result.info.schema,
        table: result.info.name,
        objectType: result.info.objectType,
        page: result.page,
        pageSize: result.pageSize,
      };
      const known = this.count?.filters === filters ? this.count : undefined;
      this.postEvent(
        {
          kind: 'tableData',
          connectionId: view.connectionId,
          environment: connection?.environment,
          info: result.info,
          relations,
          rows: result.rows,
          page: result.page,
          pageSize: result.pageSize,
          totalCount: known?.total,
          sort: view.sort,
          filters: view.filters,
          where: view.where,
          background,
        },
        requestId,
      );
      if (known?.total === undefined) {
        void this.showCount(client, view, filters, known, signal);
      }
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }

  /** Counting a big table can take far longer than reading a page of it. */
  private async showCount(
    client: DatabaseClient,
    view: ActiveTableState,
    filters: string,
    /** Set if counting these rows took too long before. */
    known: { total: number | undefined } | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const total = known
      ? known.total
      : await client.countTableRows(view, view.objectType, signal).catch(() => undefined);
    if (!signal.aborted) {
      this.count = { filters, total };
      this.postEvent({ kind: 'tableCount', totalCount: total });
    }
  }

  private async relationsOf(client: DatabaseClient, view: ActiveTableState): Promise<TableRelations> {
    if (view.objectType === 'view') {
      return { references: [], referencedBy: [] };
    }
    // Navigation is an extra; the rows must show without it.
    return client
      .getRelations(view.schema, view.table)
      .catch((): TableRelations => ({ references: [], referencedBy: [] }));
  }

  private postError(error: unknown, requestId?: string): void {
    const { message, details } = toUserError(error);
    const refused = error instanceof RowConflictError ? error.key : undefined;
    this.postEvent({ kind: 'error', message, details, refused }, requestId);
  }

  private postEvent(event: TablePanelEvent, requestId?: string): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage({ ...event, requestId });
    }
  }

  private async updateName(): Promise<void> {
    const connection = await this.connectionStore.getConnection(this.activeTable.connectionId);
    this.name = connection ? `${connection.name}: ${this.tableName}` : this.tableName;
    this.showTitle();
  }

  private showTitle(): void {
    if (!this.disposed) {
      // VS Code marks unsaved files with a dot, but offers webviews no such mark.
      this.panel.title = this.edits.length > 0 ? `● ${this.name}` : this.name;
    }
  }

  private get tableName(): string {
    return `${this.activeTable.schema}.${this.activeTable.table}`;
  }
}
