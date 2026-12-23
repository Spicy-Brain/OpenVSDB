import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { DatabaseClient } from '../db/client';
import { DbClientManager } from '../db/clientManager';
import { promptAndExportTable } from '../export/exportService';
import { buildUpdate } from '../sql/mutations';
import { ConnectionStore } from '../state/connectionStore';
import { FilterSpec, InsertRowRequest, RowData, TableInfo, TableQuery, TableRelations } from '../types';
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
    const key = this.toPanelKey(target);
    const existing = this.panels.get(key);

    if (existing) {
      existing.reveal();
      await existing.show(target.filters);
      return;
    }

    const panel = new TablePanelInstance(
      this.context,
      this.connectionStore,
      this.clientManager,
      this,
      target,
      () => {
        this.panels.delete(key);
      },
    );

    this.panels.set(key, panel);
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

  async refreshConnection(connectionId: string): Promise<void> {
    await Promise.all(
      [...this.panels.values()]
        .filter((panel) => panel.connectionId === connectionId)
        .map((panel) => panel.refreshInBackground()),
    );
  }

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

  private toPanelKey(target: TablePanelTarget): string {
    return JSON.stringify([target.connectionId, target.schema, target.objectType, target.objectName]);
  }
}

class TablePanelInstance implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;
  private activeTable: ActiveTableState;
  /** Bumped by every load, so a slow answer cannot replace a newer one. */
  private version = 0;
  /** Row count of the last filters counted; dropped when rows may have changed. */
  private count: { filters: string; total: number | undefined } | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    private readonly clientManager: DbClientManager,
    private readonly tablePanels: TablePanelManager,
    target: TablePanelTarget,
    private readonly onDispose: () => void,
  ) {
    this.activeTable = {
      connectionId: target.connectionId,
      schema: target.schema,
      table: target.objectName,
      objectType: target.objectType,
      page: 0,
      pageSize: Math.max(1, Math.min(500, target.pageSize)),
      filters: target.filters,
    };

    this.panel = vscode.window.createWebviewPanel(
      'dbExplorer.tablePanel',
      this.buildTitle(),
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
      this.panel.onDidDispose(() => {
        this.disposed = true;
        vscode.Disposable.from(...this.disposables).dispose();
        this.onDispose();
      }),
    );
  }

  get connectionId(): string {
    return this.activeTable.connectionId;
  }

  reveal(): void {
    this.panel.reveal(undefined, false);
  }

  /** Reload the table, narrowed to `filters` when given. */
  async show(filters?: FilterSpec[]): Promise<void> {
    const next = filters
      ? { ...this.activeTable, page: 0, filters, where: undefined, sort: undefined }
      : this.activeTable;
    try {
      this.count = undefined;
      await this.load(next);
    } catch (error) {
      this.postError(error);
    }
  }

  /** Something else changed the data; do not disturb what is being typed. */
  async refreshInBackground(): Promise<void> {
    try {
      this.count = undefined;
      await this.load(this.activeTable, { background: true });
    } catch {
      // The panel keeps its rows; the next explicit refresh reports the problem.
    }
  }

  dispose(): void {
    if (!this.disposed) {
      this.panel.dispose();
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
      title: this.buildTitle(),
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
      case 'refreshTable':
        this.count = undefined;
        await this.load(this.activeTable, { requestId });
        await this.updateTitle();
        return;

      case 'queryTableRows':
        await this.load(
          {
            ...this.activeTable,
            page: Math.max(0, message.page),
            pageSize: Math.max(1, Math.min(500, message.pageSize)),
            sort: message.sort,
            filters: message.filters,
            where: message.where,
          },
          { requestId },
        );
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
        const client = await this.client();
        await client.updateRows(message.payload);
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
    this.count = undefined;
    await this.load(this.activeTable, { requestId });
  }

  /** A row's values without what the database assigns itself. */
  private async copyOf(client: DatabaseClient, row: RowData): Promise<InsertRowRequest> {
    const info = await this.tableInfo(client);
    const values: InsertRowRequest['values'] = {};
    for (const column of info.columns) {
      if (column.isPrimaryKey || column.isAutoIncrement || column.isGenerated) {
        continue;
      }
      const value = row.values[column.name] ?? null;
      if (!column.isEditable && value !== null) {
        throw new Error(`This row cannot be duplicated: "${column.name}" (${column.dataType}) cannot be copied.`);
      }
      values[column.name] = value;
    }
    return { schema: info.schema, table: info.name, values, binary: row.binary };
  }

  /**
   * Show `target`. It only becomes the active view once its rows have arrived,
   * so a filter the database rejects leaves the panel where it was.
   */
  private async load(
    target: ActiveTableState,
    { requestId, background = false }: { requestId?: string; background?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.version += 1;
    const { version } = this;
    try {
      const client = await this.client();
      const [result, relations, connection] = await Promise.all([
        client.queryTableRows(target, target.objectType),
        this.relationsOf(client, target),
        this.connectionStore.getConnection(target.connectionId),
      ]);
      if (version !== this.version) {
        return;
      }

      const filters = JSON.stringify([target.filters, target.where]);
      const seen = result.page * result.pageSize + result.rows.length;
      if (result.rows.length === 0 && result.page > 0) {
        // Rows were deleted and this page no longer exists: go to the last one.
        const total = (await client.countTableRows(target, target.objectType)) ?? 0;
        if (version === this.version) {
          const page = Math.min(result.page - 1, Math.max(0, Math.ceil(total / result.pageSize) - 1));
          await this.load({ ...target, page }, { requestId, background });
        }
        return;
      }
      if (result.rows.length < result.pageSize) {
        this.count = { filters, total: seen };
      }

      this.activeTable = {
        ...target,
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
          connectionId: target.connectionId,
          environment: connection?.environment,
          info: result.info,
          relations,
          rows: result.rows,
          page: result.page,
          pageSize: result.pageSize,
          totalCount: known?.total,
          sort: target.sort,
          filters: target.filters,
          where: target.where,
          background,
        },
        requestId,
      );

      // Counting a big table can take far longer than reading a page of it.
      if (!known) {
        const total = await client.countTableRows(target, target.objectType).catch(() => undefined);
        if (version === this.version) {
          this.count = { filters, total };
          this.postEvent({ kind: 'tableCount', totalCount: total });
        }
      }
    } catch (error) {
      if (version === this.version) {
        throw error;
      }
    }
  }

  private async relationsOf(client: DatabaseClient, target: ActiveTableState): Promise<TableRelations> {
    if (target.objectType === 'view') {
      return { references: [], referencedBy: [] };
    }
    // Navigation is an extra; the rows must show without it.
    return client
      .getRelations(target.schema, target.table)
      .catch((): TableRelations => ({ references: [], referencedBy: [] }));
  }

  private postError(error: unknown, requestId?: string): void {
    const { message, details } = toUserError(error);
    this.postEvent({ kind: 'error', message, details }, requestId);
  }

  private postEvent(event: TablePanelEvent, requestId?: string): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage({ ...event, requestId });
    }
  }

  private async updateTitle(): Promise<void> {
    const connection = await this.connectionStore.getConnection(this.activeTable.connectionId);
    this.panel.title = connection
      ? `${connection.name}: ${this.activeTable.schema}.${this.activeTable.table}`
      : this.buildTitle();
  }

  private buildTitle(): string {
    return `${this.activeTable.schema}.${this.activeTable.table}`;
  }
}
