import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { toSshEndpoint, type OpenVsdbApi } from './api';
import { registerLanguageModelTools } from './ai/lmTools';
import { ConsoleManager } from './console/consoleManager';
import { DbClientManager } from './db/clientManager';
import { EnvSuggestions } from './laravel/envSuggestions';
import { SshHostTrust } from './ssh/hostTrust';
import { describeConnection, matchConnections } from './state/connectionLookup';
import { ConnectionStore } from './state/connectionStore';
import { QueryHistoryStore } from './state/queryHistoryStore';
import { SchemaCache } from './state/schemaCache';
import { ConnectionMeta } from './types';
import { ExplorerViewProvider } from './webview/explorerPanel';
import { TablePanelManager } from './webview/tablePanelManager';

/** Long enough to stop running queries on the server; VS Code waits 5 seconds. */
const CLOSE_TIMEOUT_MS = 3000;

let clients: DbClientManager | undefined;

export function activate(context: vscode.ExtensionContext): OpenVsdbApi {
  const connectionStore = new ConnectionStore(context);
  const queryHistory = new QueryHistoryStore(context);
  const hostTrust = new SshHostTrust(context.globalState);
  const clientManager = new DbClientManager(connectionStore, hostTrust);
  clients = clientManager;
  const schemaCache = new SchemaCache(clientManager);
  const tablePanels = new TablePanelManager(context, connectionStore, clientManager);
  const consoles = new ConsoleManager(context, connectionStore, clientManager, queryHistory, schemaCache);
  const suggestions = new EnvSuggestions(context.workspaceState, connectionStore);
  const explorer = new ExplorerViewProvider(
    context,
    connectionStore,
    clientManager,
    tablePanels,
    consoles,
    suggestions,
    hostTrust,
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ExplorerViewProvider.viewId, explorer, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // What a SQL document changed should show up everywhere else.
    consoles.onDidChangeDatabase(({ connectionId, structureChanged }) => {
      void tablePanels.refreshConnection(connectionId);
      if (structureChanged) {
        void explorer.refresh(connectionId);
      }
    }),
    suggestions.onDidChange(() => void explorer.refreshSuggestions()),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) {
        void explorer.checkStore();
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('dbExplorer.open', () => explorer.focus()),
    vscode.commands.registerCommand('dbExplorer.refresh', async () => {
      schemaCache.invalidate();
      await Promise.all([explorer.refresh(), tablePanels.refreshAll()]);
    }),
    vscode.commands.registerCommand('dbExplorer.addConnection', () => {
      explorer.requestAddConnection();
    }),
    vscode.commands.registerCommand('dbExplorer.addLaravelConnection', () => explorer.addLaravelConnection()),
    vscode.commands.registerCommand('dbExplorer.forgetSshHostKey', () => hostTrust.promptAndForget()),
    vscode.commands.registerCommand('dbExplorer.clearQueryHistory', async () => {
      const clear = 'Clear History';
      const answer = await vscode.window.showWarningMessage(
        'Clear the query history of all connections?',
        { modal: true },
        clear,
      );
      if (answer === clear) {
        await queryHistory.clear();
      }
    }),
  );

  registerLanguageModelTools(context, connectionStore, clientManager);

  // Deep links: vscode://<extension-id>/open?connection=<name-or-id>
  // [&schema=…&table=…&type=view] — opens a table grid, or a new SQL
  // document when no table is given.
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        if (uri.path !== '/open') {
          return;
        }

        const params = new URLSearchParams(uri.query);
        const target = params.get('connection') ?? '';
        const matches = matchConnections(await connectionStore.listConnections(), target);
        if (matches.length === 0) {
          void vscode.window.showErrorMessage(`OpenVSDB: no connection matching "${target}".`);
          return;
        }
        const connection = matches.length === 1 ? matches[0] : await pickConnection(matches);
        if (!connection) {
          return;
        }

        const table = params.get('table');
        if (!table) {
          await consoles.newQuery(connection.id);
          return;
        }

        await tablePanels.openTable({
          connectionId: connection.id,
          schema: params.get('schema') || (connection.type === 'mysql' ? connection.database : 'main'),
          objectName: table,
          objectType: params.get('type') === 'view' ? 'view' : 'table',
          pageSize: 50,
        });
      },
    }),
  );

  // Dev loop: when the esbuild watcher rewrites dist/, reload any open webview
  // panels so the new bundles are picked up without restarting the host.
  // Note: fs.watch, not vscode.workspace.createFileSystemWatcher — the latter
  // watches the Extension Development Host's *workspace*, not this extension's
  // install directory.
  if (context.extensionMode === vscode.ExtensionMode.Development) {
    try {
      const distDir = path.join(context.extensionPath, 'dist');
      let debounce: NodeJS.Timeout | undefined;
      const watcher = fs.watch(distDir, () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          explorer.reloadWebview();
          tablePanels.reloadWebviews();
          consoles.reloadWebviews();
        }, 300);
      });

      context.subscriptions.push(
        new vscode.Disposable(() => {
          clearTimeout(debounce);
          watcher.close();
        }),
      );
    } catch {
      // dist/ may not exist before the first build; skip auto-reload silently.
    }
  }

  context.subscriptions.push(
    new vscode.Disposable(() => {
      explorer.dispose();
      suggestions.dispose();
      tablePanels.dispose();
      consoles.dispose();
      void clientManager.disposeAll();
    }),
  );

  return {
    apiVersion: 1,
    listSshEndpoints: async () =>
      (await connectionStore.listConnections())
        .map(toSshEndpoint)
        .filter((endpoint): endpoint is NonNullable<typeof endpoint> => endpoint !== undefined),
    getSshEndpoint: async (id) => {
      const connection = await connectionStore.getConnection(id);
      return connection ? toSshEndpoint(connection) : undefined;
    },
  };
}

/** Everything else is disposed through extension subscriptions. */
export async function deactivate(): Promise<void> {
  // A server goes on with a query whose client has just gone away.
  await Promise.race([clients?.disposeAll(), new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS))]);
}

async function pickConnection(connections: ConnectionMeta[]): Promise<ConnectionMeta | undefined> {
  const picked = await vscode.window.showQuickPick(
    connections.map((connection) => ({ label: connection.name, detail: describeConnection(connection), connection })),
    { placeHolder: 'Several connections have this name. Which one?' },
  );
  return picked?.connection;
}
