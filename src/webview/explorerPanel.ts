import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { DbClientManager } from '../db/clientManager';
import { testConnection } from '../db/testConnection';
import { promptAndExportDatabase } from '../export/exportService';
import { ConsoleManager } from '../console/consoleManager';
import { defaultSchemaOf } from '../console/completionProvider';
import { EnvSuggestions } from '../laravel/envSuggestions';
import { ImportOutcome, decodeScript, importScript } from '../sql/scriptImport';
import { allowedOnReadOnly, lineAt, splitStatements } from '../sql/statements';
import { HostTrust } from '../ssh/hostTrust';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionInput, ConnectionMeta, ConnectionTreeNode, isConnectionReadOnly } from '../types';
import { SidebarExtensionEvent, SidebarWebviewRequest } from './protocol';
import { TablePanelManager } from './tablePanelManager';
import { toUserError } from '../userError';
import { renderWebviewHtml } from './utils';

/**
 * The Database Explorer as a sidebar webview view. Hosts connection management
 * and the schema tree; opening a table delegates to {@link TablePanelManager},
 * which opens the grid as an editor tab. The webview persists its own UI state
 * (expanded schemas, selection, filter) via the webview state API, and the view
 * is registered with `retainContextWhenHidden` so switching views is cheap.
 */
export class ExplorerViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'dbExplorer.home';

  private view: vscode.WebviewView | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private pendingAddConnection = false;
  /** Last explicit-connect failure per connection, shown on the tree card. */
  private readonly connectErrors = new Map<string, string>();
  /** Bumped by every tree load, so a slow one cannot replace a newer one. */
  private stateVersion = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    private readonly clientManager: DbClientManager,
    private readonly tablePanels: TablePanelManager,
    private readonly consoles: ConsoleManager,
    private readonly suggestions: EnvSuggestions,
    private readonly hostTrust: HostTrust,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
      ],
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    this.disposables.push(
      webviewView.webview.onDidReceiveMessage(async (message: SidebarWebviewRequest) => {
        await this.handleMessage(message);
        if (message.kind === 'ready' && this.pendingAddConnection) {
          this.pendingAddConnection = false;
          this.postEvent({ kind: 'triggerAddConnection' });
        }
      }),
      webviewView.onDidDispose(() => {
        this.view = undefined;
        vscode.Disposable.from(...this.disposables).dispose();
        this.disposables.length = 0;
      }),
    );
  }

  /** Reveal the explorer view in the sidebar (resolving it if needed). */
  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`${ExplorerViewProvider.viewId}.focus`);
  }

  async refresh(): Promise<void> {
    if (this.view) {
      await this.postState();
    }
  }

  /** Dev-only: re-render the webview HTML so a rebuilt bundle is picked up. */
  reloadWebview(): void {
    if (this.view) {
      this.view.webview.html = this.buildHtml(this.view.webview);
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    return renderWebviewHtml(this.context, webview, {
      scriptFile: 'dist/main.js',
      styleFiles: ['media/main.css', 'dist/main.css'],
      title: 'Database Explorer',
      surface: 'sidebar',
    });
  }

  requestAddConnection(): void {
    if (this.view) {
      this.view.show?.(false);
      this.postEvent({ kind: 'triggerAddConnection' });
      return;
    }

    // Defer until the view resolves and its webview signals it is ready.
    this.pendingAddConnection = true;
    void this.focus();
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
    this.disposables.length = 0;
    this.view = undefined;
  }

  private async handleMessage(message: SidebarWebviewRequest): Promise<void> {
    try {
      switch (message.kind) {
        case 'ready':
        case 'refreshTree':
          await this.postState(message.requestId);
          return;

        case 'saveConnection':
          await this.saveConnection(message.connection, message.mode, message.requestId);
          return;

        case 'removeConnection':
          await this.removeConnection(message.connectionId, message.requestId);
          return;

        case 'reorderConnections':
          await this.connectionStore.reorderConnections(message.orderedIds);
          await this.postState(message.requestId);
          return;

        case 'connectConnection':
          await this.connectConnection(message.connectionId, message.requestId);
          return;

        case 'disconnectConnection':
          // Closes the client (pools, SSH tunnels). Open grids and SQL documents
          // stay open and reconnect on their next action.
          if (!(await this.confirmLosingTransactions(message.connectionId, 'Disconnect'))) {
            return;
          }
          await this.clientManager.invalidate(message.connectionId);
          this.connectErrors.delete(message.connectionId);
          await this.postState(message.requestId);
          return;

        case 'moveConnection':
          await this.connectionStore.moveConnection(message.connectionId, message.folderId, message.orderedIds);
          await this.postState(message.requestId);
          return;

        case 'createFolder':
          await this.createFolder(message.requestId);
          return;

        case 'renameFolder':
          await this.renameFolder(message.folderId, message.requestId);
          return;

        case 'removeFolder':
          await this.removeFolder(message.folderId, message.requestId);
          return;

        case 'reorderFolders':
          await this.connectionStore.reorderFolders(message.orderedIds);
          await this.postState(message.requestId);
          return;

        case 'pickSqliteFile': {
          const filePath = await this.pickSqliteFile();
          this.postEvent({ kind: 'sqliteFilePicked', filePath }, message.requestId);
          return;
        }

        case 'selectConnectionForEdit':
          await this.selectConnectionForEdit(message.connectionId, message.requestId);
          return;

        case 'exportDatabase':
          await this.exportDatabase(message.connectionId, message.requestId);
          return;

        case 'importSql':
          await this.importSql(message.connectionId, message.requestId);
          return;

        case 'newQuery':
          await this.consoles.newQuery(message.connectionId);
          return;

        case 'addSuggestion':
          await this.addSuggestion(message.id, message.requestId);
          return;

        case 'dismissSuggestion':
          await this.suggestions.dismiss(message.id);
          await this.postState(message.requestId);
          return;

        case 'testConnection': {
          const result = await testConnection(
            message.connection,
            this.hostTrust,
            () =>
              message.connection.type === 'mysql' && message.connection.id
                ? this.connectionStore.getMySqlPassword(message.connection.id)
                : Promise.resolve(undefined),
            () =>
              message.connection.type === 'mysql' && message.connection.id
                ? this.connectionStore.getSshSecret(message.connection.id)
                : Promise.resolve(undefined),
          );
          this.postEvent(
            { kind: 'testConnectionResult', ok: result.ok, message: result.message },
            message.requestId,
          );
          return;
        }

        case 'openTable':
          await this.tablePanels.openTable({
            connectionId: message.connectionId,
            schema: message.schema,
            objectName: message.objectName,
            objectType: message.objectType,
            pageSize: message.pageSize,
          });
          return;
      }
    } catch (error) {
      const { message: text, details } = toUserError(error);
      this.postEvent({ kind: 'error', message: text, details }, message.requestId);
    }
  }

  private async postState(requestId?: string): Promise<void> {
    this.stateVersion += 1;
    const version = this.stateVersion;
    const [tree, connections, folders, suggestions] = await Promise.all([
      this.buildTree(),
      this.connectionStore.listConnections(),
      this.connectionStore.listFolders(),
      // An extra; the sidebar must work without it.
      this.suggestions.list().catch(() => []),
    ]);
    if (version === this.stateVersion) {
      this.postEvent({ kind: 'state', tree, connections, folders, suggestions }, requestId);
    }
  }

  // Folder names come from native input boxes: webview prompt() is blocked in
  // the VS Code webview sandbox, same as the confirmation modals.
  private async createFolder(requestId?: string): Promise<void> {
    const name = await vscode.window.showInputBox({
      prompt: 'Folder name',
      placeHolder: 'e.g. Northwind, Acme Mobile',
      validateInput: (value) => (value.trim() ? undefined : 'Folder name is required.'),
    });
    if (name === undefined) {
      return;
    }

    await this.connectionStore.createFolder(name.trim());
    await this.postState(requestId);
  }

  private async renameFolder(folderId: string, requestId?: string): Promise<void> {
    const folder = await this.connectionStore.getFolder(folderId);
    if (!folder) {
      throw new Error('Folder not found.');
    }

    const name = await vscode.window.showInputBox({
      prompt: 'Folder name',
      value: folder.name,
      validateInput: (value) => (value.trim() ? undefined : 'Folder name is required.'),
    });
    if (name === undefined) {
      return;
    }

    await this.connectionStore.renameFolder(folderId, name.trim());
    await this.postState(requestId);
  }

  private async removeFolder(folderId: string, requestId?: string): Promise<void> {
    const folder = await this.connectionStore.getFolder(folderId);
    if (!folder) {
      throw new Error('Folder not found.');
    }

    const choice = await vscode.window.showWarningMessage(
      `Remove folder "${folder.name}"? Its connections move back to the top level.`,
      { modal: true },
      'Remove folder',
    );
    if (choice !== 'Remove folder') {
      return;
    }

    await this.connectionStore.removeFolder(folderId);
    await this.postState(requestId);
  }

  private async buildTree(): Promise<ConnectionTreeNode[]> {
    const connections = await this.connectionStore.listConnections();
    return Promise.all(connections.map((connection) => this.buildConnectionNode(connection)));
  }

  private async buildConnectionNode(connection: ConnectionMeta): Promise<ConnectionTreeNode> {
    const node = {
      connectionId: connection.id,
      connectionType: connection.type,
      name: connection.name,
      folderId: connection.folderId,
      environment: connection.environment,
      readOnly: isConnectionReadOnly(connection),
      schemas: [],
    };
    // No client yet: stay disconnected instead of eagerly connecting to every
    // database when the sidebar loads. A failed explicit connect is remembered
    // so the card can show why.
    if (!this.clientManager.hasClient(connection.id)) {
      const message = this.connectErrors.get(connection.id);
      return { ...node, status: message ? 'error' : 'disconnected', message };
    }

    try {
      const client = await this.clientManager.getClient(connection.id);
      const schemas: ConnectionTreeNode['schemas'] = [];
      for (const schema of await client.listSchemas()) {
        const objects = await client.listObjects(schema);
        if (objects.length > 0) {
          schemas.push({ name: schema, objects });
        }
      }
      return { ...node, status: 'connected', schemas };
    } catch (error) {
      return { ...node, status: 'error', message: toUserError(error).message };
    }
  }

  /**
   * Connect (or reconnect) one connection. The client is rebuilt from scratch
   * so this doubles as a "reload connection": fresh client, fresh schema list.
   */
  private async connectConnection(connectionId: string, requestId?: string): Promise<void> {
    if (await this.confirmLosingTransactions(connectionId, 'Reload')) {
      await this.reconnect(connectionId);
    }
    await this.postState(requestId);
  }

  private async reconnect(connectionId: string): Promise<void> {
    await this.clientManager.invalidate(connectionId);
    try {
      await this.clientManager.getClient(connectionId);
      this.connectErrors.delete(connectionId);
    } catch (error) {
      this.connectErrors.set(connectionId, toUserError(error).message);
    }
  }

  /** Closing a connection undoes whatever its SQL documents have not committed. */
  private async confirmLosingTransactions(connectionId: string, action: string): Promise<boolean> {
    const count = this.clientManager.openTransactionCount(connectionId);
    if (count === 0) {
      return true;
    }
    const answer = await vscode.window.showWarningMessage(
      `${count === 1 ? 'A transaction is' : `${count} transactions are`} still open on this connection.`,
      { modal: true, detail: 'Uncommitted changes will be rolled back.' },
      action,
    );
    return answer === action;
  }

  private async saveConnection(
    input: ConnectionInput,
    mode: 'add' | 'edit',
    requestId?: string,
  ): Promise<void> {
    const normalized = normalizeConnectionInput(input, mode);
    if (normalized.id && !(await this.confirmLosingTransactions(normalized.id, 'Save and Reconnect'))) {
      this.postEvent({ kind: 'operationCancelled' }, requestId);
      return;
    }
    const saved = await this.connectionStore.upsertConnection(normalized);
    this.postEvent({ kind: 'connectionSaved' }, requestId);

    // Connect right away: the user just acted on this connection and expects
    // to see its tree (or the failure) without a second click.
    await this.reconnect(saved.id);
    this.postEvent(
      {
        kind: 'info',
        message: mode === 'add' ? `Connection "${saved.name}" added.` : `Connection "${saved.name}" updated.`,
      },
      requestId,
    );

    await Promise.all([
      this.postState(requestId),
      this.tablePanels.refreshConnection(saved.id),
      this.consoles.connectionChanged(saved.id),
    ]);
  }

  /** Command: choose among the databases of the workspace's Laravel projects. */
  async addLaravelConnection(): Promise<void> {
    const id = await this.suggestions.pick();
    if (id !== undefined) {
      await this.addSuggestion(id);
      await this.focus();
    }
  }

  private async addSuggestion(id: string, requestId?: string): Promise<void> {
    await this.saveConnection(await this.suggestions.resolve(id), 'add', requestId);
  }

  private async removeConnection(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    const name = connection?.name ?? 'this connection';
    const open = this.clientManager.openTransactionCount(connectionId);
    const choice = await vscode.window.showWarningMessage(
      `Remove connection "${name}"?`,
      {
        modal: true,
        detail: open > 0 ? 'It has a transaction open. Uncommitted changes will be rolled back.' : undefined,
      },
      'Remove',
    );
    if (choice !== 'Remove') {
      return;
    }

    await this.connectionStore.removeConnection(connectionId);
    await this.clientManager.invalidate(connectionId);
    this.connectErrors.delete(connectionId);
    this.tablePanels.closeConnectionPanels(connectionId);
    await this.consoles.connectionChanged(connectionId);

    this.postEvent({ kind: 'info', message: 'Connection removed.' }, requestId);
    await this.postState(requestId);
  }

  private async selectConnectionForEdit(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      throw new Error('Connection not found.');
    }

    this.postEvent({ kind: 'connectionSelectedForEdit', connection }, requestId);
  }

  private async importSql(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      throw new Error('Connection not found.');
    }

    const selected = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import SQL',
      filters: { SQL: ['sql'], 'All Files': ['*'] },
    });
    const fileUri = selected?.[0];
    if (!fileUri) {
      return;
    }

    const script = decodeScript(await vscode.workspace.fs.readFile(fileUri));
    const statements = splitStatements(script, connection.type);
    if (statements.length === 0) {
      this.postEvent({ kind: 'info', message: 'The selected file contains no SQL statements.' }, requestId);
      return;
    }
    if (
      isConnectionReadOnly(connection) &&
      statements.some((statement) => !allowedOnReadOnly(statement.sql, connection.type))
    ) {
      throw new Error(
        `"${connection.name}" is read-only. Turn read-only off in the connection's settings to import into it.`,
      );
    }

    const fileName = fileUri.path.split('/').pop() ?? 'file';
    const total = count(statements.length, 'statement');
    const warning = 'This may change or delete existing data.';
    const confirmed =
      connection.environment === 'prod'
        ? await confirmOnProduction({
            title: `Run ${total} from "${fileName}" on PRODUCTION "${connection.name}"?`,
            action: 'Run on Production',
            details: [warning],
          })
        : (await vscode.window.showWarningMessage(
            `Run ${total} from "${fileName}" on "${connection.name}"?`,
            { modal: true, detail: warning },
            'Run',
          )) === 'Run';
    if (!confirmed) {
      return;
    }

    const client = await this.clientManager.getClient(connectionId);
    const outcome = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Importing ${fileName} into "${connection.name}"`,
        cancellable: true,
      },
      async (progress, token) => {
        const session = await client.openSession();
        const cancelling = token.onCancellationRequested(() => void session.cancel());
        let reported = 0;
        try {
          return await importScript(session, statements, {
            isCancelled: () => token.isCancellationRequested,
            onProgress: (completed) => {
              const percent = Math.floor((completed / statements.length) * 100);
              if (percent > reported) {
                progress.report({ increment: percent - reported, message: `${completed.toLocaleString()} of ${total}` });
                reported = percent;
              }
            },
          });
        } finally {
          cancelling.dispose();
          await session.dispose();
        }
      },
    );

    const { error } = outcome;
    const message = describeImport(outcome, statements.length);
    if (error && !error.cancelled) {
      this.postEvent({ kind: 'error', message }, requestId);
      void vscode.window.showErrorMessage(
        `Importing ${fileName} failed at line ${lineAt(script, error.statement.start)}: ${error.message}. ${message}`,
      );
    } else {
      this.postEvent({ kind: 'info', message }, requestId);
    }

    // New tables/data may exist now, even after a failure.
    this.consoles.databaseChanged(connectionId, true);
  }

  private async exportDatabase(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      throw new Error('Connection not found.');
    }

    const client = await this.clientManager.getClient(connectionId);
    const outcome = await promptAndExportDatabase(client, connection.name, defaultSchemaOf(connection));
    if (outcome) {
      this.postEvent({ kind: 'info', message: outcome }, requestId);
    }
  }

  private async pickSqliteFile(): Promise<string | undefined> {
    const selected = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Select SQLite Database',
      filters: {
        'SQLite Database': ['db', 'sqlite', 'sqlite3'],
        'All Files': ['*'],
      },
    });

    return selected?.[0]?.fsPath;
  }

  private postEvent(event: SidebarExtensionEvent, requestId?: string): void {
    if (!this.view) {
      return;
    }

    void this.view.webview.postMessage({
      ...event,
      requestId,
    });
  }
}

function describeImport(outcome: ImportOutcome, total: number): string {
  if (!outcome.error) {
    const unfinished = outcome.unfinishedTransaction
      ? ' The script left a transaction open; that part was rolled back.'
      : '';
    return `Import finished: ${count(outcome.completed, 'statement')}, ${count(outcome.affectedRows, 'row')} affected.${unfinished}`;
  }
  const how = outcome.error.cancelled ? 'Import cancelled' : 'Import stopped';
  if (outcome.rolledBack) {
    return `${how}. Nothing was changed.`;
  }
  return `${how} after ${outcome.completed.toLocaleString()} of ${count(total, 'statement')}. What ran before that was kept${
    outcome.unfinishedTransaction ? ', except the transaction it was in' : ''
  }.`;
}

function count(amount: number, noun: string): string {
  return `${amount.toLocaleString()} ${noun}${amount === 1 ? '' : 's'}`;
}

function normalizeConnectionInput(input: ConnectionInput, mode: 'add' | 'edit'): ConnectionInput {
  if (mode === 'edit' && !input.id) {
    throw new Error('Connection id is required for edits.');
  }

  if (input.type === 'sqlite') {
    if (!input.name.trim()) {
      throw new Error('Connection name is required.');
    }
    if (!input.filePath.trim()) {
      throw new Error('SQLite database file is required.');
    }

    return {
      ...input,
      id: mode === 'edit' ? input.id : undefined,
      name: input.name.trim(),
      filePath: input.filePath.trim(),
    };
  }

  if (!input.name.trim()) {
    throw new Error('Connection name is required.');
  }
  if (!input.host.trim()) {
    throw new Error('MySQL host is required.');
  }
  if (!input.user.trim()) {
    throw new Error('MySQL user is required.');
  }
  if (!input.database.trim()) {
    throw new Error('MySQL database is required.');
  }

  if (input.sshTunnel?.enabled) {
    if (!input.sshTunnel.host.trim()) {
      throw new Error('SSH host is required when the tunnel is enabled.');
    }
    if (!input.sshTunnel.user.trim()) {
      throw new Error('SSH user is required when the tunnel is enabled.');
    }
    if (input.sshTunnel.authMethod === 'key' && !input.sshTunnel.keyPath?.trim()) {
      throw new Error('SSH private key path is required for key authentication.');
    }
  }

  return {
    ...input,
    id: mode === 'edit' ? input.id : undefined,
    name: input.name.trim(),
    host: input.host.trim(),
    user: input.user.trim(),
    database: input.database.trim(),
    port: Number.isFinite(input.port) && input.port > 0 ? input.port : 3306,
    sshTunnel: input.sshTunnel?.enabled
      ? {
          ...input.sshTunnel,
          host: input.sshTunnel.host.trim(),
          user: input.sshTunnel.user.trim(),
          port:
            Number.isFinite(input.sshTunnel.port) && input.sshTunnel.port > 0 ? input.sshTunnel.port : 22,
          keyPath: input.sshTunnel.keyPath?.trim() || undefined,
        }
      : undefined,
  };
}
