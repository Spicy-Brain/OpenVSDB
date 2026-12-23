import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { toSshEndpoint, type OpenVsdbApi } from './api';
import { registerLanguageModelTools } from './ai/lmTools';
import { ConsoleManager } from './console/consoleManager';
import { DbClientManager } from './db/clientManager';
import { EnvSuggestions } from './laravel/envSuggestions';
import { SshHostTrust } from './ssh/hostTrust';
import { ConnectionStore } from './state/connectionStore';
import { QueryHistoryStore } from './state/queryHistoryStore';
import { SchemaCache } from './state/schemaCache';
import { ExplorerViewProvider } from './webview/explorerPanel';
import { TablePanelManager } from './webview/tablePanelManager';

export function activate(context: vscode.ExtensionContext): OpenVsdbApi {
  const connectionStore = new ConnectionStore(context);
  const queryHistory = new QueryHistoryStore(context);
  const hostTrust = new SshHostTrust(context.globalState);
  const clientManager = new DbClientManager(connectionStore, hostTrust);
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
        void explorer.refresh();
      }
    }),
    suggestions.onDidChange(() => void explorer.refresh()),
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
        const target = params.get('connection');
        const connections = await connectionStore.listConnections();
        const connection = connections.find(
          (item) => item.id === target || item.name.toLowerCase() === (target ?? '').toLowerCase(),
        );
        if (!connection) {
          void vscode.window.showErrorMessage(`OpenVSDB: no connection matching "${target ?? ''}".`);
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

export function deactivate(): void {
  // Resources are disposed through extension subscriptions.
}
