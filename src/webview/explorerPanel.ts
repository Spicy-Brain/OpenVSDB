import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { DbClientManager } from '../db/clientManager';
import { testConnection } from '../db/testConnection';
import { promptAndExportDatabase } from '../export/exportService';
import { ConsoleManager } from '../console/consoleManager';
import { defaultSchemaOf } from '../console/completionProvider';
import { EnvSuggestions } from '../laravel/envSuggestions';
import { SqlDialect } from '../sql/identifier';
import { ImportOutcome, decodeScript, importScript } from '../sql/scriptImport';
import { SqlStatement, allowedOnReadOnly, lineAt, splitStatementsAsync } from '../sql/statements';
import { HostTrust } from '../ssh/hostTrust';
import { normalizeConnectionInput } from '../state/connectionInput';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionInput, ConnectionMeta, isConnectionReadOnly } from '../types';
import { ExplorerState } from './explorerState';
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
  private readonly state: ExplorerState;
  /** Imports and exports that are running. */
  private readonly transfers = new Set<{ connectionId: string }>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    private readonly clientManager: DbClientManager,
    private readonly tablePanels: TablePanelManager,
    private readonly consoles: ConsoleManager,
    private readonly suggestions: EnvSuggestions,
    private readonly hostTrust: HostTrust,
  ) {
    this.state = new ExplorerState(connectionStore, clientManager, suggestions, (snapshot) =>
      this.postEvent({ kind: 'state', ...snapshot }),
    );
    clientManager.onUse = (connection) => {
      if (this.view) {
        void this.state.used(connection);
      }
    };
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    // Before the options: they would load an empty page, and VS Code logs that it
    // has no content security policy.
    webviewView.webview.html = this.buildHtml(webviewView.webview);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
      ],
    };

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

  /** Show what is stored and in the databases now, of one connection or of all. */
  async refresh(connectionId?: string): Promise<void> {
    if (this.view) {
      await this.state.refresh(connectionId);
    }
  }

  async refreshSuggestions(): Promise<void> {
    if (this.view) {
      await this.state.findSuggestions();
    }
  }

  /** Show what another window has added, changed or removed. */
  async checkStore(): Promise<void> {
    if (this.view) {
      await this.state.checkStore();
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
          void this.state.findSuggestions();
          await this.state.refresh();
          return;

        case 'saveConnection':
          await this.saveConnection(message.connection, message.mode, message.requestId);
          return;

        case 'removeConnection':
          await this.removeConnection(message.connectionId, message.requestId);
          return;

        case 'reorderConnections':
          await this.connectionStore.reorderConnections(message.orderedIds);
          await this.state.post();
          return;

        case 'connectConnection':
          // Doubles as "reload connection": fresh client, fresh tree.
          if (await this.confirmClosing(message.connectionId, 'Reload')) {
            await this.state.connect(message.connectionId);
          }
          return;

        case 'disconnectConnection':
          // Closes the client (pools, SSH tunnels). Open grids and SQL documents
          // stay open and reconnect on their next action.
          if (await this.confirmClosing(message.connectionId, 'Disconnect')) {
            await this.state.disconnect(message.connectionId);
          }
          return;

        case 'moveConnection':
          await this.connectionStore.moveConnection(message.connectionId, message.folderId, message.orderedIds);
          await this.state.post();
          return;

        case 'createFolder':
          await this.createFolder();
          return;

        case 'renameFolder':
          await this.renameFolder(message.folderId);
          return;

        case 'removeFolder':
          await this.removeFolder(message.folderId);
          return;

        case 'reorderFolders':
          await this.connectionStore.reorderFolders(message.orderedIds);
          await this.state.post();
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
          await this.transfer('Export', message.connectionId, (connection) => this.exportDatabase(connection));
          return;

        case 'importSql':
          await this.transfer('Import', message.connectionId, (connection) => this.importSql(connection));
          return;

        case 'newQuery':
          await this.consoles.newQuery(message.connectionId);
          return;

        case 'addSuggestion':
          await this.addSuggestion(message.id, message.requestId);
          return;

        case 'dismissSuggestion':
          await this.suggestions.dismiss(message.id);
          await this.state.findSuggestions();
          return;

        case 'testConnection': {
          const result = await testConnection(message.connection, this.hostTrust, this.connectionStore);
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

  // Folder names come from native input boxes: webview prompt() is blocked in
  // the VS Code webview sandbox, same as the confirmation modals.
  private async createFolder(): Promise<void> {
    const name = await vscode.window.showInputBox({
      prompt: 'Folder name',
      placeHolder: 'e.g. Northwind, Acme Mobile',
      validateInput: (value) => (value.trim() ? undefined : 'Folder name is required.'),
    });
    if (name === undefined) {
      return;
    }

    await this.connectionStore.createFolder(name.trim());
    await this.state.post();
  }

  private async renameFolder(folderId: string): Promise<void> {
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
    await this.state.post();
  }

  private async removeFolder(folderId: string): Promise<void> {
    const folder = await this.connectionStore.getFolder(folderId);
    if (!folder) {
      throw new Error('Folder not found.');
    }

    const choice = await vscode.window.showWarningMessage(
      `Remove folder "${folder.name}"? Its connections move back to the top level.`,
      { modal: true },
      'Remove',
    );
    if (choice !== 'Remove') {
      return;
    }

    await this.connectionStore.removeFolder(folderId);
    await this.state.post();
  }

  /** What closing a connection would cut off, or undefined if nothing. */
  private closingWouldStop(connectionId: string): { what: string; consequences: string } | undefined {
    const transferring = [...this.transfers].some((transfer) => transfer.connectionId === connectionId);
    const transactions = this.clientManager.openTransactionCount(connectionId);
    if (!transferring && transactions === 0) {
      return undefined;
    }
    return {
      what: transferring
        ? 'An import or export is still running'
        : `${transactions === 1 ? 'A transaction is' : `${transactions} transactions are`} still open`,
      consequences: [
        ...(transferring ? ['It will be stopped.'] : []),
        ...(transactions > 0 ? ['Uncommitted changes will be rolled back.'] : []),
      ].join(' '),
    };
  }

  private async confirmClosing(connectionId: string, action: string): Promise<boolean> {
    const stopped = this.closingWouldStop(connectionId);
    if (!stopped) {
      return true;
    }
    const answer = await vscode.window.showWarningMessage(
      `${stopped.what} on this connection.`,
      { modal: true, detail: stopped.consequences },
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
    if (normalized.id && !(await this.confirmClosing(normalized.id, 'Save and Reconnect'))) {
      this.postEvent({ kind: 'operationCancelled' }, requestId);
      return;
    }
    const saved = await this.connectionStore.upsertConnection(normalized);
    this.postEvent({ kind: 'connectionSaved' }, requestId);
    this.postEvent(
      {
        kind: 'info',
        message: mode === 'add' ? `Connection "${saved.name}" added.` : `Connection "${saved.name}" updated.`,
      },
      requestId,
    );

    await Promise.all([
      // Connect right away: the user just acted on this connection and expects
      // to see its tree (or the failure) without a second click.
      this.state.connect(saved.id),
      this.state.findSuggestions(),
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
    const input = await this.suggestions.resolve(id);
    this.state.dropSuggestion(id);
    await this.saveConnection(input, 'add', requestId);
  }

  private async removeConnection(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    const name = connection?.name ?? 'this connection';
    const stopped = this.closingWouldStop(connectionId);
    const unsaved = this.tablePanels.unsavedChanges(connectionId);
    const consequences = [
      stopped && `${stopped.what}. ${stopped.consequences}`,
      unsaved > 0 && `${count(unsaved, 'unsaved change')} in its open tables will be lost.`,
    ].filter(Boolean);
    const choice = await vscode.window.showWarningMessage(
      `Remove connection "${name}"?`,
      { modal: true, detail: consequences.join('\n') || undefined },
      'Remove',
    );
    if (choice !== 'Remove') {
      return;
    }

    await this.connectionStore.removeConnection(connectionId);
    await this.state.disconnect(connectionId);
    this.tablePanels.closeConnectionPanels(connectionId);
    this.postEvent({ kind: 'info', message: 'Connection removed.' }, requestId);
    await Promise.all([this.consoles.connectionChanged(connectionId), this.state.findSuggestions()]);
  }

  private async selectConnectionForEdit(connectionId: string, requestId?: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      throw new Error('Connection not found.');
    }

    this.postEvent({ kind: 'connectionSelectedForEdit', connection }, requestId);
  }

  /** Run an import or export and announce how it went, wherever the sidebar is scrolled to. */
  private async transfer(
    kind: 'Import' | 'Export',
    connectionId: string,
    run: (connection: ConnectionMeta) => Promise<string | undefined>,
  ): Promise<void> {
    const running = { connectionId };
    this.transfers.add(running);
    try {
      const connection = await this.connectionStore.getConnection(connectionId);
      if (!connection) {
        throw new Error('Connection not found.');
      }
      const outcome = await run(connection);
      if (outcome) {
        void vscode.window.showInformationMessage(outcome);
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`${kind} failed: ${toUserError(error).message}`);
    } finally {
      this.transfers.delete(running);
    }
  }

  private async importSql(connection: ConnectionMeta): Promise<string | undefined> {
    const selected = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import SQL',
      filters: { SQL: ['sql'], 'All Files': ['*'] },
    });
    const fileUri = selected?.[0];
    if (!fileUri) {
      return undefined;
    }

    const fileName = fileUri.path.split('/').pop() ?? 'file';
    const file = await readScript(fileUri, fileName, connection.type);
    if (!file) {
      return undefined;
    }
    const { script, statements } = file;
    if (statements.length === 0) {
      return `${fileName} contains no SQL statements.`;
    }
    if (
      isConnectionReadOnly(connection) &&
      statements.some((statement) => !allowedOnReadOnly(statement.sql, connection.type))
    ) {
      throw new Error(
        `"${connection.name}" is read-only. Turn read-only off in the connection's settings to import into it.`,
      );
    }

    const total = count(statements.length, 'statement');
    const target = `Database: ${connection.type === 'mysql' ? connection.database : connection.filePath}`;
    const warning = 'This may change or delete existing data.';
    const confirmed =
      connection.environment === 'prod'
        ? await confirmOnProduction({
            title: `Run ${total} from "${fileName}" on PRODUCTION "${connection.name}"?`,
            action: 'Run on Production',
            details: [target, warning],
          })
        : (await vscode.window.showWarningMessage(
            `Run ${total} from "${fileName}" on "${connection.name}"?`,
            { modal: true, detail: `${target}\n\n${warning}` },
            'Run',
          )) === 'Run';
    if (!confirmed) {
      return undefined;
    }

    const client = await this.clientManager.getClient(connection.id);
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
          // New tables/data may exist now, even after a failure.
          this.consoles.databaseChanged(connection.id, true);
        }
      },
    );

    const { error } = outcome;
    if (!error) {
      const except = outcome.partlyKept ? `, except in ${NO_TRANSACTIONS}` : '';
      const unfinished = outcome.unfinishedTransaction
        ? ` The script left a transaction open; that part was rolled back${except}.`
        : '';
      return `Import finished: ${count(outcome.completed, 'statement')}, ${count(outcome.affectedRows, 'row')} affected.${unfinished}`;
    }
    const remains = whatRemains(outcome, statements.length);
    if (error.cancelled) {
      return `Import cancelled. ${remains}`;
    }
    const line = lineAt(script, error.statement.start);
    throw new Error(`${fileName}, line ${line}: ${error.message.replace(/\.$/, '')}. ${remains}`);
  }

  private async exportDatabase(connection: ConnectionMeta): Promise<string | undefined> {
    const client = await this.clientManager.getClient(connection.id);
    return promptAndExportDatabase(client, connection.name, defaultSchemaOf(connection));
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

/** The statements of a script file, or undefined if the user cancelled. */
async function readScript(
  uri: vscode.Uri,
  fileName: string,
  dialect: SqlDialect,
): Promise<{ script: string; statements: SqlStatement[] } | undefined> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Reading ${fileName}`, cancellable: true },
    async (_progress, token) => {
      const abort = new AbortController();
      const cancelling = token.onCancellationRequested(() => abort.abort());
      try {
        const script = decodeScript(await vscode.workspace.fs.readFile(uri));
        const statements = await splitStatementsAsync(script, dialect, { signal: abort.signal });
        return token.isCancellationRequested ? undefined : { script, statements };
      } catch (error) {
        if (token.isCancellationRequested) {
          return undefined;
        }
        throw error;
      } finally {
        cancelling.dispose();
      }
    },
  );
}

const NO_TRANSACTIONS = 'tables without transactions, such as MyISAM';

/** What an import that stopped early left in the database. */
function whatRemains(outcome: ImportOutcome, total: number): string {
  if (outcome.rolledBack) {
    return outcome.partlyKept ? `Its changes were undone, except in ${NO_TRANSACTIONS}.` : 'Nothing was changed.';
  }
  const undone = outcome.unfinishedTransaction ? ', except the transaction it stopped in' : '';
  const kept = outcome.partlyKept ? ` That transaction's changes to ${NO_TRANSACTIONS}, were kept too.` : '';
  return `${outcome.completed.toLocaleString()} of ${count(total, 'statement')} ran before that and were kept${undone}.${kept}`;
}

function count(amount: number, noun: string): string {
  return `${amount.toLocaleString()} ${noun}${amount === 1 ? '' : 's'}`;
}
