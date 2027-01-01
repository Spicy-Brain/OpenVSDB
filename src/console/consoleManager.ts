import * as vscode from 'vscode';
import { DbClientManager } from '../db/clientManager';
import { SqlStatement, splitStatements, toExplain } from '../sql/statements';
import { ConnectionStore } from '../state/connectionStore';
import { QueryHistoryStore } from '../state/queryHistoryStore';
import { SchemaCache } from '../state/schemaCache';
import { ConnectionMeta, isConnectionReadOnly } from '../types';
import { toUserError } from '../userError';
import { SqlCompletionProvider, defaultSchemaOf } from './completionProvider';
import { DocumentBindings } from './documentBindings';
import { RunRequest, buildRunRequest } from './runRequest';
import { SaveAsTracker } from './saveAsTracker';
import { ConsoleHost, SqlConsole } from './sqlConsole';

/** Past these sizes a document is a dump, and a lens per statement is noise. */
const LENS_MAX_LENGTH = 500_000;
const LENS_MAX_STATEMENTS = 300;
/** A tab closes just before VS Code tells that its file was renamed. */
const RENAME_GRACE_MS = 400;
/** Every document; without a scheme VS Code warns that one is missing. */
const SQL_DOCUMENTS: vscode.DocumentSelector = { language: 'sql', scheme: '*' };

/** Arguments of the statement lenses. */
interface StatementTarget {
  uri: string;
  offset: number;
}

/**
 * What a run command is given: by a lens its statement, by the menus of an
 * editor the URI of its document, and by a key or the palette nothing.
 */
type RunArgument = StatementTarget | vscode.Uri | undefined;

/**
 * Runs `.sql` editors on database connections. A document is bound to one
 * connection and gets its own {@link SqlConsole}; the editor stays a normal
 * one, so multi-cursor, vim keys, formatters, and Copilot keep working.
 */
export class ConsoleManager implements vscode.Disposable, ConsoleHost {
  private readonly consoles = new Map<string, SqlConsole>();
  private readonly bindings: DocumentBindings;
  private readonly savedAs = new SaveAsTracker<vscode.Uri>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  private readonly databaseChangedEmitter = new vscode.EventEmitter<{
    connectionId: string;
    structureChanged: boolean;
  }>();
  private readonly connectionItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  private readonly transactionItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 91);
  private readonly parsed = new WeakMap<vscode.TextDocument, { version: number; statements: SqlStatement[] }>();

  /** A console changed data or structure that others may be showing. */
  readonly onDidChangeDatabase = this.databaseChangedEmitter.event;

  constructor(
    readonly context: vscode.ExtensionContext,
    private readonly connectionStore: ConnectionStore,
    readonly clientManager: DbClientManager,
    readonly history: QueryHistoryStore,
    private readonly schemaCache: SchemaCache,
  ) {
    this.bindings = new DocumentBindings(context.workspaceState, (uri) => findDocument(uri)?.getText());
    this.connectionItem.name = 'OpenVSDB Connection';
    this.connectionItem.command = 'dbExplorer.bindSqlDocument';
    this.transactionItem.name = 'OpenVSDB Transaction';
    this.transactionItem.command = 'dbExplorer.showOpenTransactions';
    this.transactionItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');

    const command = (id: string, run: (...args: never[]) => Promise<unknown>) =>
      vscode.commands.registerCommand(id, async (...args: never[]) => {
        try {
          await run(...args);
        } catch (error) {
          void vscode.window.showErrorMessage(toUserError(error).message);
        }
      });
    const closing = (work: Promise<void>) => {
      work.catch((error) => void vscode.window.showErrorMessage(toUserError(error).message));
    };
    this.disposables.push(
      this.connectionItem,
      this.transactionItem,
      this.lensesChanged,
      this.databaseChangedEmitter,
      // The menu of the view passes something of its own.
      command('dbExplorer.newQuery', (connectionId?: unknown) =>
        this.newQuery(typeof connectionId === 'string' ? connectionId : undefined),
      ),
      command('dbExplorer.bindSqlDocument', () => this.bindActiveDocument()),
      command('dbExplorer.runSqlDocument', (from: RunArgument) => this.runFrom('document', from)),
      command('dbExplorer.runSqlStatement', (from: RunArgument) => this.runFrom('statement', from)),
      command('dbExplorer.explainSqlStatement', (from: RunArgument) => this.runFrom('explain', from)),
      command('dbExplorer.cancelQuery', async (from?: vscode.Uri) => (await this.pick('running', from))?.cancel()),
      command('dbExplorer.commitTransaction', async (from?: vscode.Uri) =>
        (await this.pick('transactionOpen', from))?.finishTransaction('COMMIT'),
      ),
      command('dbExplorer.rollbackTransaction', async (from?: vscode.Uri) =>
        (await this.pick('transactionOpen', from))?.finishTransaction('ROLLBACK'),
      ),
      command('dbExplorer.showOpenTransactions', () => this.showOpenTransactions()),
      command('dbExplorer.queryHistory', () => this.pickHistory()),
      vscode.languages.registerCodeLensProvider(SQL_DOCUMENTS, {
        onDidChangeCodeLenses: this.lensesChanged.event,
        provideCodeLenses: (document) => this.codeLenses(document),
      }),
      vscode.languages.registerCompletionItemProvider(
        SQL_DOCUMENTS,
        new SqlCompletionProvider(
          schemaCache,
          (document) => this.connectionOf(document.uri),
          (document) => this.consoles.get(document.uri.toString())?.database,
        ),
        ...SqlCompletionProvider.triggerCharacters,
      ),
      vscode.window.onDidChangeActiveTextEditor(() => void this.updateStatus()),
      vscode.workspace.onDidOpenTextDocument((document) => {
        this.bindings.documentOpened(document.uri, document.getText());
        void this.updateStatus();
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.bindings.textChanged(document.uri)),
      vscode.workspace.onWillSaveTextDocument(({ document }) =>
        this.savedAs.willSave(document.uri, document.getText(), this.boundTexts()),
      ),
      vscode.workspace.onDidSaveTextDocument((document) =>
        this.savedAs.didSave(document.uri, document.getText(), this.boundTexts()),
      ),
      vscode.workspace.onDidRenameFiles(({ files }) => {
        this.filesRenamed(files).catch((error) => {
          void vscode.window.showErrorMessage(toUserError(error).message);
        });
      }),
      vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
        for (const uri of closed.map(textUriOf)) {
          // VS Code may keep a file's document for minutes after its tab.
          if (uri && uri.scheme !== 'untitled' && !isOpenInTab(uri)) {
            closing(this.fileClosed(uri));
          }
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        // Also fires when only the language changes; the document stays then.
        if (document.uri.scheme === 'untitled' && !vscode.workspace.textDocuments.includes(document)) {
          closing(this.untitledClosed(document.uri));
        }
      }),
    );
    vscode.workspace.textDocuments.forEach((document) =>
      this.bindings.documentOpened(document.uri, document.getText()),
    );
    void this.updateStatus();
  }

  /** Open an empty SQL document that runs on a connection. */
  async newQuery(connectionId?: string, sql = ''): Promise<void> {
    const connection =
      connectionId === undefined
        ? await this.pickConnection('New query on…')
        : await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      if (connectionId !== undefined) {
        throw new Error('Connection not found.');
      }
      return;
    }

    // Not given a name: VS Code would take it for the path to save to.
    const document = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
    // Bound before it is shown, so it never appears without its connection.
    await this.bindings.set(document.uri, connection.id);
    await vscode.window.showTextDocument(document);
    await this.updateStatus();
    this.warm(connection);
  }

  /** Settings of a connection changed; its consoles follow. */
  async connectionChanged(connectionId: string): Promise<void> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (connection) {
      this.consolesOf(connectionId).forEach((item) => item.updateConnection(connection));
    } else {
      this.consolesOf(connectionId).forEach((item) => this.close(item));
      await this.bindings.deleteConnection(connectionId);
    }
    this.schemaCache.invalidate(connectionId);
    await this.updateStatus();
  }

  /** Dev-only: re-render all open panels so rebuilt bundles are picked up. */
  reloadWebviews(): void {
    this.consoles.forEach((item) => item.reloadWebview());
  }

  databaseChanged(connectionId: string, structureChanged: boolean): void {
    if (structureChanged) {
      this.schemaCache.invalidate(connectionId);
    }
    this.databaseChangedEmitter.fire({ connectionId, structureChanged });
  }

  consoleStateChanged(): void {
    void this.updateStatus();
  }

  async revealDocument(uri: vscode.Uri): Promise<void> {
    const viewColumn = vscode.window.tabGroups.all.find((group) =>
      group.tabs.some((tab) => textUriOf(tab)?.toString() === uri.toString()),
    )?.viewColumn;
    await vscode.window.showTextDocument(uri, { viewColumn });
  }

  dispose(): void {
    [...this.consoles.values()].forEach((item) => this.close(item));
    this.bindings.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
  }

  // --- running -------------------------------------------------------------

  private async runFrom(what: 'document' | 'statement' | 'explain', from: RunArgument): Promise<void> {
    const lens = isStatementTarget(from) ? from : undefined;
    const editor = editorOf(lens ? lens.uri : from?.toString());
    if (editor?.document.languageId !== 'sql') {
      void vscode.window.showInformationMessage('Open a SQL document to run it with OpenVSDB.');
      return;
    }

    const { document } = editor;
    const connection = (await this.connectionOf(document.uri)) ?? (await this.bindDocument(document));
    if (!connection) {
      return;
    }

    const request = this.requestFor(editor, connection, what === 'document' ? what : 'statement', lens);
    if (request.statements.length === 0) {
      void vscode.window.showInformationMessage(
        what === 'document' || lens ? 'There is no SQL statement to run here.' : 'No statement at the cursor.',
      );
      return;
    }
    const sqlConsole = this.consoleFor(document, connection);
    await (what === 'explain' ? sqlConsole.explain(request) : sqlConsole.run(request));
    // Disconnecting ends a run, too, and must not be undone by this.
    if (this.clientManager.hasClient(connection.id)) {
      this.warm(connection);
    }
  }

  private requestFor(
    { document, selection, selections }: vscode.TextEditor,
    connection: ConnectionMeta,
    what: 'document' | 'statement',
    lens?: StatementTarget,
  ): RunRequest {
    return buildRunRequest(
      document.getText(),
      this.statementsOf(document, connection),
      connection.type,
      what,
      lens
        ? { lens: lens.offset }
        : {
            selections: selections.map(({ start, end }) => ({
              start: document.offsetAt(start),
              end: document.offsetAt(end),
            })),
            cursor: document.offsetAt(selection.active),
          },
    );
  }

  private statementsOf(document: vscode.TextDocument, connection: ConnectionMeta): SqlStatement[] {
    const cached = this.parsed.get(document);
    if (cached?.version === document.version) {
      return cached.statements;
    }
    const statements = splitStatements(document.getText(), connection.type);
    this.parsed.set(document, { version: document.version, statements });
    return statements;
  }

  private consoleFor(document: vscode.TextDocument, connection: ConnectionMeta): SqlConsole {
    const key = document.uri.toString();
    const existing = this.consoles.get(key);
    if (existing?.connection.id === connection.id) {
      return existing;
    }
    // Whatever it was left over from, this SQL must not run there.
    if (existing) {
      this.close(existing);
    }
    const sqlConsole = new SqlConsole(this, document.uri, connection);
    this.consoles.set(key, sqlConsole);
    return sqlConsole;
  }

  private consolesOf(connectionId: string): SqlConsole[] {
    return [...this.consoles.values()].filter((item) => item.connection.id === connectionId);
  }

  private close(sqlConsole: SqlConsole): void {
    const key = sqlConsole.uri.toString();
    if (this.consoles.get(key) === sqlConsole) {
      this.consoles.delete(key);
    }
    sqlConsole.dispose();
  }

  // --- closing and renaming ------------------------------------------------

  /** The open documents that have a connection. */
  private boundTexts(): Array<{ uri: vscode.Uri; text: string }> {
    return vscode.workspace.textDocuments
      .filter(({ uri }) => this.bindings.get(uri) !== undefined)
      .map((document) => ({ uri: document.uri, text: document.getText() }));
  }

  /** Files, or folders with files in them, got another path. */
  private async filesRenamed(files: ReadonlyArray<{ oldUri: vscode.Uri; newUri: vscode.Uri }>): Promise<void> {
    for (const { oldUri, newUri } of files) {
      for (const uri of this.bindings.uris()) {
        if (uri === oldUri.toString()) {
          await this.move(oldUri, newUri);
        } else if (uri.startsWith(`${oldUri.toString()}/`)) {
          const from = vscode.Uri.parse(uri, true);
          await this.move(from, vscode.Uri.joinPath(newUri, from.path.slice(oldUri.path.length)));
        }
      }
    }
    await this.updateStatus();
  }

  private async move(from: vscode.Uri, to: vscode.Uri): Promise<void> {
    const connectionId = this.bindings.get(from);
    if (connectionId !== undefined) {
      await this.bindings.delete(from);
      await this.handOver(from, to, connectionId);
    }
  }

  /** The document lives on under another name; so do its connection and session. */
  private async handOver(from: vscode.Uri, to: vscode.Uri, connectionId: string): Promise<void> {
    const sqlConsole = this.consoles.get(from.toString());
    if (sqlConsole) {
      this.consoles.delete(from.toString());
      this.consoles.set(to.toString(), sqlConsole);
      sqlConsole.moveTo(to);
    }
    await this.bindings.set(to, connectionId);
    await this.updateStatus();
  }

  /**
   * An untitled document is gone: discarded, or saved as a file. Its name is
   * free at once, and the next `Untitled-1` must find nothing of this one.
   */
  private async untitledClosed(uri: vscode.Uri): Promise<void> {
    const connectionId = this.bindings.get(uri);
    if (connectionId === undefined) {
      return;
    }
    const file = this.savedAsFree(uri, connectionId);
    if (file) {
      await Promise.all([this.bindings.delete(uri), this.handOver(uri, file, connectionId)]);
      // Saved because its tab was being closed, the file does not open.
      await this.closeUnlessOpen(file, connectionId);
      return;
    }

    const sqlConsole = this.consoles.get(uri.toString());
    this.consoles.delete(uri.toString());
    await this.bindings.delete(uri);
    if (sqlConsole) {
      await this.settleBeforeClosing(sqlConsole);
      this.close(sqlConsole);
    }
    await this.updateStatus();
  }

  /** The tab of a file is gone. The file keeps its connection for next time. */
  private async fileClosed(uri: vscode.Uri): Promise<void> {
    const connectionId = this.bindings.get(uri);
    if (connectionId === undefined) {
      return;
    }
    const copy = this.savedAsFree(uri, connectionId);
    if (copy) {
      await this.handOver(uri, copy, connectionId);
      return;
    }
    await this.closeUnlessOpen(uri, connectionId);
  }

  private async closeUnlessOpen(uri: vscode.Uri, connectionId: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, RENAME_GRACE_MS));
    // Moved to another editor group, or already taken care of as a rename.
    if (isOpenInTab(uri) || this.bindings.get(uri) !== connectionId) {
      return;
    }

    const sqlConsole = this.consoles.get(uri.toString());
    if (sqlConsole) {
      await this.settleBeforeClosing(sqlConsole);
      // It may have been opened again while the question was on screen.
      if (!isOpenInTab(uri)) {
        this.close(sqlConsole);
      }
    }
    await this.updateStatus();
  }

  /**
   * The file that a closing document was saved as. Not if that has a connection
   * of its own, unless both agree on it anyway.
   */
  private savedAsFree(closed: vscode.Uri, connectionId: string): vscode.Uri | undefined {
    const file = this.savedAs.targetOf(closed);
    const bound = file && this.bindings.get(file);
    return bound === undefined || (bound === connectionId && !this.consoles.has(String(file))) ? file : undefined;
  }

  private async settleBeforeClosing(sqlConsole: SqlConsole): Promise<void> {
    await sqlConsole.cancel();
    if (sqlConsole.transactionOpen) {
      const action = await askAboutTransaction(sqlConsole, `"${sqlConsole.name}" was closed with a transaction open.`, {
        closed: true,
      });
      await sqlConsole.finishTransaction(action ?? 'ROLLBACK');
    }
  }

  // --- binding -------------------------------------------------------------

  private async connectionOf(uri: vscode.Uri): Promise<ConnectionMeta | undefined> {
    const connectionId = this.bindings.get(uri);
    return connectionId === undefined ? undefined : this.connectionStore.getConnection(connectionId);
  }

  private async bindActiveDocument(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.languageId !== 'sql') {
      void vscode.window.showInformationMessage('Open a SQL document to choose its connection.');
      return;
    }
    await this.bindDocument(document);
  }

  private async bindDocument(document: vscode.TextDocument): Promise<ConnectionMeta | undefined> {
    const connection = await this.pickConnection('Run this SQL on…');
    if (!connection) {
      return undefined;
    }

    const sqlConsole = this.consoles.get(document.uri.toString());
    if (sqlConsole && sqlConsole.connection.id !== connection.id) {
      if (sqlConsole.transactionOpen) {
        const action = await askAboutTransaction(sqlConsole, `"${sqlConsole.name}" has a transaction open.`);
        if (!action) {
          return undefined;
        }
        await sqlConsole.cancel();
        await sqlConsole.finishTransaction(action);
      }
      this.close(sqlConsole);
    }
    await this.bindings.set(document.uri, connection.id);
    this.parsed.delete(document);
    await this.updateStatus();
    this.warm(connection);
    return connection;
  }

  private async pickConnection(title: string): Promise<ConnectionMeta | undefined> {
    const connections = await this.connectionStore.listConnections();
    if (connections.length === 0) {
      const add = 'Add Connection';
      const answer = await vscode.window.showInformationMessage('There are no database connections yet.', add);
      if (answer === add) {
        await vscode.commands.executeCommand('dbExplorer.addConnection');
      }
      return undefined;
    }

    const picked = await vscode.window.showQuickPick(
      connections.map((connection) => ({
        label: `$(${connection.type === 'mysql' ? 'server' : 'database'}) ${connection.name}`,
        description: [environmentName(connection), isConnectionReadOnly(connection) && 'read-only']
          .filter(Boolean)
          .join(' · '),
        detail:
          connection.type === 'mysql'
            ? `${connection.user}@${connection.host}:${connection.port}/${connection.database}`
            : connection.filePath,
        connection,
      })),
      { title, placeHolder: 'Choose a connection', matchOnDetail: true },
    );
    return picked?.connection;
  }

  /** Connect and load names in the background, so autocomplete is ready. */
  private warm(connection: ConnectionMeta): void {
    this.clientManager
      .getClient(connection.id)
      .then(() =>
        Promise.all([
          this.schemaCache.schemas(connection.id),
          this.schemaCache.columns(connection.id, defaultSchemaOf(connection)),
        ]),
      )
      // Running a query reports the same problem, where it matters.
      .catch(() => undefined);
  }

  // --- status bar, lenses, pickers -----------------------------------------

  private async updateStatus(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    const isSql = document?.languageId === 'sql';
    const connection = isSql ? await this.connectionOf(document.uri) : undefined;
    // Another update may have overtaken this one while it waited.
    if (document !== vscode.window.activeTextEditor?.document) {
      return;
    }

    const active = isSql ? this.consoles.get(document.uri.toString()) : undefined;
    const setContext = (key: string, value: boolean) =>
      vscode.commands.executeCommand('setContext', `openvsdb.${key}`, value);
    void setContext('sqlBound', connection !== undefined);
    void setContext('running', active?.running ?? false);
    void setContext('transactionOpen', active?.transactionOpen ?? false);

    if (isSql) {
      const readOnly = connection && isConnectionReadOnly(connection);
      const tier = connection?.environment === 'prod' ? '[PROD] ' : '';
      this.connectionItem.text = connection
        ? `$(${readOnly ? 'lock' : 'database'}) ${tier}${connection.name}`
        : '$(database) Select connection';
      this.connectionItem.tooltip = connection
        ? `This SQL runs on "${connection.name}"${readOnly ? ' (read-only)' : ''}. Click to change.`
        : 'Choose the OpenVSDB connection this SQL runs on';
      this.connectionItem.show();
    } else {
      this.connectionItem.hide();
    }

    const open = [...this.consoles.values()].filter((item) => item.transactionOpen);
    if (open.length > 0) {
      this.transactionItem.text =
        open.length === 1 ? '$(warning) Transaction open' : `$(warning) ${open.length} transactions open`;
      this.transactionItem.tooltip = `Uncommitted changes in ${open.map((item) => item.name).join(', ')}`;
      this.transactionItem.show();
    } else {
      this.transactionItem.hide();
    }
    this.lensesChanged.fire();
  }

  private async codeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    // Old versions shown in a diff are not something to run.
    if (document.uri.scheme === 'git') {
      return [];
    }
    const top = new vscode.Range(0, 0, 0, 0);
    const connection = await this.connectionOf(document.uri);
    if (!connection) {
      return [
        new vscode.CodeLens(top, {
          title: '$(database) Select OpenVSDB connection…',
          command: 'dbExplorer.bindSqlDocument',
        }),
      ];
    }

    const lenses = [
      new vscode.CodeLens(top, {
        title: `$(database) ${connection.environment === 'prod' ? '[PROD] ' : ''}${connection.name}`,
        tooltip: 'Change the connection',
        command: 'dbExplorer.bindSqlDocument',
      }),
      new vscode.CodeLens(top, {
        title: '$(run-all) Run all',
        tooltip: 'Run the whole script, or the selection',
        command: 'dbExplorer.runSqlDocument',
      }),
      new vscode.CodeLens(top, { title: '$(history) History', command: 'dbExplorer.queryHistory' }),
    ];
    if (document.getText().length > LENS_MAX_LENGTH) {
      return lenses;
    }
    const statements = this.statementsOf(document, connection);
    if (statements.length > LENS_MAX_STATEMENTS) {
      return lenses;
    }
    for (const statement of statements) {
      const start = document.positionAt(statement.start);
      const range = new vscode.Range(start, start);
      const target: StatementTarget = { uri: document.uri.toString(), offset: statement.start };
      lenses.push(
        new vscode.CodeLens(range, {
          title: '$(play) Run',
          command: 'dbExplorer.runSqlStatement',
          arguments: [target],
        }),
      );
      if (toExplain(statement.sql, connection.type) !== undefined) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: 'Explain',
            command: 'dbExplorer.explainSqlStatement',
            arguments: [target],
          }),
        );
      }
    }
    return lenses;
  }

  /** The console a command is meant for: that of `from`, or the active one, or the only match. */
  private async pick(state: 'running' | 'transactionOpen', from?: vscode.Uri): Promise<SqlConsole | undefined> {
    const uri = (from ?? vscode.window.activeTextEditor?.document.uri)?.toString();
    const wanted = uri === undefined ? undefined : this.consoles.get(uri);
    if (wanted?.[state]) {
      return wanted;
    }
    if (from) {
      const name = from.path.split('/').pop();
      void vscode.window.showInformationMessage(
        state === 'running' ? `No query of "${name}" is running.` : `"${name}" has no transaction open.`,
      );
      return undefined;
    }
    const matches = [...this.consoles.values()].filter((item) => item[state]);
    if (matches.length === 0) {
      void vscode.window.showInformationMessage(
        state === 'running' ? 'No query is running.' : 'No transaction is open.',
      );
      return undefined;
    }
    if (matches.length === 1) {
      return matches[0];
    }
    const picked = await vscode.window.showQuickPick(
      matches.map((item) => ({ label: item.name, description: item.connection.name, item })),
      { placeHolder: state === 'running' ? 'Cancel which query?' : 'Which transaction?' },
    );
    return picked?.item;
  }

  private async showOpenTransactions(): Promise<void> {
    const sqlConsole = await this.pick('transactionOpen');
    if (!sqlConsole) {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(check) Commit', run: () => sqlConsole.finishTransaction('COMMIT') },
        { label: '$(discard) Roll back', run: () => sqlConsole.finishTransaction('ROLLBACK') },
        { label: '$(go-to-file) Show the SQL', run: () => this.revealDocument(sqlConsole.uri) },
      ],
      { placeHolder: `Transaction of "${sqlConsole.name}" on ${sqlConsole.connection.name}` },
    );
    await picked?.run();
  }

  private async pickHistory(): Promise<void> {
    const entries = await this.history.list();
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('No query history yet.');
      return;
    }

    const editor = vscode.window.activeTextEditor;
    const connection = editor?.document.languageId === 'sql' ? await this.connectionOf(editor.document.uri) : undefined;
    // This connection's queries first; the others stay reachable below.
    const ordered = [
      ...entries.filter((entry) => entry.connectionId === connection?.id),
      ...entries.filter((entry) => entry.connectionId !== connection?.id),
    ];
    const picked = await vscode.window.showQuickPick(
      ordered.map((entry) => ({
        label: entry.sql.replace(/\s+/g, ' ').slice(0, 80),
        description: `${entry.connectionName} · ${formatAge(entry.runAt)}${entry.ok ? '' : ' · failed'}`,
        detail: entry.sql.length > 200 ? `${entry.sql.slice(0, 200)}…` : entry.sql,
        entry,
      })),
      {
        title: 'Query history',
        placeHolder: 'Search past queries',
        matchOnDetail: true,
        matchOnDescription: true,
      },
    );
    if (!picked) {
      return;
    }
    if (editor && connection) {
      await editor.edit((edit) => edit.replace(editor.selection, picked.entry.sql));
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      return;
    }
    const known = await this.connectionStore.getConnection(picked.entry.connectionId);
    await this.newQuery(known?.id, picked.entry.sql);
  }
}

function textUriOf(tab: vscode.Tab): vscode.Uri | undefined {
  return tab.input instanceof vscode.TabInputText ? tab.input.uri : undefined;
}

function isOpenInTab(uri: vscode.Uri | string): boolean {
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some((tab) => textUriOf(tab)?.toString() === uri.toString()),
  );
}

function findDocument(uri: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri);
}

/** The editor of a document, and of two the active one, whose selection counts. */
function editorOf(uri: string | undefined): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  return uri === undefined || active?.document.uri.toString() === uri
    ? active
    : vscode.window.visibleTextEditors.find(({ document }) => document.uri.toString() === uri);
}

function isStatementTarget(value: RunArgument): value is StatementTarget {
  return value !== undefined && 'offset' in value;
}

function environmentName({ environment }: ConnectionMeta): string | undefined {
  return environment === 'prod' ? 'production' : environment;
}

/**
 * What to do with uncommitted work that is about to lose its session. Undefined
 * when the question was dismissed, which is not offered once it is `closed`.
 */
async function askAboutTransaction(
  { connection }: SqlConsole,
  message: string,
  { closed = false } = {},
): Promise<'COMMIT' | 'ROLLBACK' | undefined> {
  const production = connection.environment === 'prod';
  const commit = { title: production ? 'Commit on PRODUCTION' : 'Commit' };
  // Instead of a "Cancel", which would not say what happens. Not on production:
  // VS Code moves this one to the end, and Enter would commit.
  const rollBack = { title: 'Roll Back', isCloseAffordance: closed && !production };
  const answer = await vscode.window.showWarningMessage(
    message,
    {
      modal: true,
      detail: production
        ? `Its changes on PRODUCTION "${connection.name}" are not saved yet${closed ? ', and are rolled back unless you commit them' : ''}.`
        : `Its changes on "${connection.name}" are not saved yet.`,
    },
    // Enter takes the first.
    ...(production ? [rollBack, commit] : [commit, rollBack]),
  );
  return answer && (answer === commit ? 'COMMIT' : 'ROLLBACK');
}

function formatAge(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (!Number.isFinite(minutes)) {
    return iso;
  }
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
