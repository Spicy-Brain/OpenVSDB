import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { QueryCancelledError } from '../db/client';
import { DbClientManager } from '../db/clientManager';
import { promptAndExportQueryResult } from '../export/exportService';
import { SqlDialect } from '../sql/identifier';
import { SqlStatement, classifyStatement, lineAt, toExplain } from '../sql/statements';
import { QueryHistoryStore } from '../state/queryHistoryStore';
import { ConnectionMeta, isConnectionReadOnly } from '../types';
import { QueryPanelEvent, QueryPanelRequest } from '../webview/protocol';
import { toUserError } from '../userError';
import { ConsoleRun, ConsoleSession } from './consoleSession';
import { guardStatements } from './guard';
import { ResultsPanel, toResultView } from './resultsPanel';
import { RunRequest } from './runRequest';

export interface ConsoleHost {
  readonly context: vscode.ExtensionContext;
  readonly clientManager: DbClientManager;
  readonly history: QueryHistoryStore;
  /** Data or structure visible to other connections changed. */
  databaseChanged(connectionId: string, structureChanged: boolean): void;
  consoleStateChanged(): void;
  revealDocument(uri: vscode.Uri): Promise<void>;
}

interface ShownResults {
  run: ConsoleRun;
  error: Extract<QueryPanelEvent, { kind: 'queryResults' }>['error'];
}

/**
 * One SQL document bound to one connection: its own database session, and a
 * results panel that opens on the first run.
 */
export class SqlConsole implements vscode.Disposable {
  private readonly session: ConsoleSession;
  private panel: ResultsPanel | undefined;
  /** Chosen in the results panel; the setting applies until then. */
  private chosenRowLimit: number | undefined;
  private lastRun: RunRequest | undefined;
  /** What the results panel shows. */
  private results: ShownResults | undefined;
  /** Edits in the results panel that are not submitted yet. */
  private stagedEdits = 0;
  private disposed = false;

  constructor(
    private readonly host: ConsoleHost,
    private documentUri: vscode.Uri,
    private connectionMeta: ConnectionMeta,
  ) {
    this.session = new ConsoleSession(
      () => host.clientManager.getClient(connectionMeta.id),
      () => this.stateChanged(),
    );
  }

  get uri(): vscode.Uri {
    return this.documentUri;
  }

  get connection(): ConnectionMeta {
    return this.connectionMeta;
  }

  get name(): string {
    return this.documentUri.path.split('/').pop() ?? 'SQL';
  }

  get dialect(): SqlDialect {
    return this.connection.type;
  }

  get running(): boolean {
    return this.session.running;
  }

  get transactionOpen(): boolean {
    return this.session.transactionOpen;
  }

  /** The database chosen with `USE`, if it was. */
  get database(): string | undefined {
    return this.session.database;
  }

  private get rowLimit(): number {
    return this.chosenRowLimit ?? vscode.workspace.getConfiguration('openvsdb').get<number>('query.rowLimit', 1000);
  }

  /** Run statements after the checks a connection calls for. */
  async run(request: RunRequest): Promise<void> {
    if (this.session.running) {
      const running = this.lastRun;
      const answer = await vscode.window.showWarningMessage(
        `"${this.name}" is still running a query.`,
        'Cancel Query',
      );
      // The question may be answered when that query is long over and another one runs.
      if (answer && this.lastRun === running) {
        await this.cancel();
      }
      return;
    }

    const verdict = guardStatements(request.statements, this.dialect, {
      name: this.connection.name,
      environment: this.connection.environment,
      readOnly: isConnectionReadOnly(this.connection),
    });
    if (verdict.action === 'block') {
      void vscode.window.showErrorMessage(verdict.message);
      return;
    }
    if (!(await this.mayDiscardEdits())) {
      return;
    }
    if (verdict.action === 'confirm') {
      const { message: title, details } = verdict;
      if (!(await confirmOnProduction({ title, action: 'Run on Production', details }))) {
        return;
      }
    }

    this.lastRun = request;
    this.openPanel();
    const startedAt = Date.now();
    let run: ConsoleRun;
    try {
      run = await this.session.run(request.statements, { maxRows: this.rowLimit });
    } catch (error) {
      this.reopenPanel(error instanceof QueryCancelledError);
      this.panel?.post({ kind: 'error', ...toUserError(error) });
      return;
    }
    await this.recordHistory(request, run, Date.now() - startedAt);
    this.announceLostTransaction(run);

    this.reopenPanel(run.error?.cancelled);
    this.results = {
      run,
      error: run.error && {
        message: run.error.message,
        sql: run.error.statement.sql.slice(0, 500),
        line: lineAt(request.script, run.error.statement.start),
        cancelled: run.error.cancelled,
      },
    };
    this.postResults();

    // Uncommitted work is invisible to the grids; they refresh on commit.
    const completed = request.statements.slice(0, run.error?.statementIndex);
    const kinds = completed.map((statement) => classifyStatement(statement.sql, this.dialect).kind);
    if (kinds.includes('ddl') || (kinds.some((kind) => kind !== 'read' && kind !== 'session') && !this.transactionOpen)) {
      this.host.databaseChanged(this.connection.id, kinds.includes('ddl'));
    }
  }

  /** A run replaces the results, and with them what was typed into them. */
  private async mayDiscardEdits(): Promise<boolean> {
    if (this.stagedEdits === 0) {
      return true;
    }
    const discard = 'Discard and Run';
    const answer = await vscode.window.showWarningMessage(
      `Discard ${this.stagedEdits} unsaved change${this.stagedEdits === 1 ? '' : 's'}?`,
      { modal: true, detail: `They are in the results of "${this.name}", which a new run replaces.` },
      discard,
    );
    return answer === discard;
  }

  private postResults(): void {
    if (this.results) {
      const { run, error } = this.results;
      this.panel?.post({ kind: 'queryResults', runId: run.id, results: run.results.map(toResultView), error });
    }
  }

  /** Edits made in a transaction go back to what they were when it is rolled back. */
  private postRolledBackEdits(): void {
    const changed = this.session.takeRolledBackEdits();
    changed.forEach((cells) => this.panel?.post({ kind: 'editsApplied', ...cells }));
    if (changed.length > 0) {
      this.panel?.post({ kind: 'info', message: 'Transaction rolled back.' });
    }
  }

  async explain(request: RunRequest): Promise<void> {
    const statements = request.statements.map((statement) => ({
      ...statement,
      sql: toExplain(statement.sql, this.dialect),
    }));
    const missing = statements.findIndex((statement) => statement.sql === undefined);
    if (missing !== -1) {
      const { verb } = classifyStatement(request.statements[missing].sql, this.dialect);
      void vscode.window.showErrorMessage(`${verb} has no query plan to explain.`);
      return;
    }
    await this.run({ ...request, statements: statements as SqlStatement[] });
  }

  async cancel(): Promise<void> {
    await this.session.cancel();
  }

  async finishTransaction(action: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    if (!this.transactionOpen) {
      return;
    }
    await this.session.finishTransaction(action);
    this.panel?.post({
      kind: 'info',
      message: action === 'COMMIT' ? 'Transaction committed.' : 'Transaction rolled back.',
    });
    if (action === 'COMMIT') {
      this.host.databaseChanged(this.connection.id, false);
    }
  }

  /** The connection's settings were edited. */
  updateConnection(connection: ConnectionMeta): void {
    this.connectionMeta = connection;
    this.stateChanged();
  }

  /** The document was saved under a new name. */
  moveTo(uri: vscode.Uri): void {
    this.documentUri = uri;
    this.panel?.setTitle(this.panelTitle);
    this.stateChanged();
  }

  reloadWebview(): void {
    this.panel?.reload();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.panel?.dispose();
    void this.session.dispose();
  }

  private get panelTitle(): string {
    return `Results: ${this.name}`;
  }

  private openPanel(): ResultsPanel {
    if (this.panel) {
      this.panel.reveal();
      return this.panel;
    }
    this.panel = new ResultsPanel(
      this.host.context,
      this.panelTitle,
      (message) => this.handleMessage(message),
      () => {
        this.panel = undefined;
        this.stagedEdits = 0;
      },
    );
    this.results = undefined;
    this.stateChanged();
    return this.panel;
  }

  /** Closed while a query ran, the panel would leave its outcome unseen. */
  private reopenPanel(cancelled = false): void {
    if (!this.panel && !this.disposed && !cancelled) {
      this.openPanel();
    }
  }

  private async handleMessage(message: QueryPanelRequest): Promise<void> {
    const { requestId } = message;
    switch (message.kind) {
      case 'ready':
        // Not only the first time: moving the tab to a new window starts it anew.
        this.stateChanged();
        this.postResults();
        return;
      case 'stagedEdits':
        this.stagedEdits = message.count;
        return;
      case 'cancelQuery':
        return this.cancel();
      case 'runAgain':
        return this.lastRun && this.run(this.lastRun);
      case 'commit':
        return this.finishTransaction('COMMIT');
      case 'rollback':
        return this.finishTransaction('ROLLBACK');
      case 'setRowLimit':
        this.chosenRowLimit = Math.max(1, Math.trunc(message.rowLimit) || 1000);
        this.stateChanged();
        return;
      case 'showSource':
        return this.host.revealDocument(this.uri);

      case 'previewEdits': {
        const { runId, resultIndex, edits } = message;
        const statements = this.session.previewEdits(runId, resultIndex, edits);
        this.panel?.post({ kind: 'updatePreview', runId, resultIndex, statements, requestId });
        return;
      }

      case 'applyEdits': {
        const { runId, resultIndex, edits } = message;
        const rows = await this.session.applyEdits(runId, resultIndex, edits);
        this.panel?.post({ kind: 'editsApplied', runId, resultIndex, rows, requestId });
        if (!this.transactionOpen) {
          this.host.databaseChanged(this.connection.id, false);
        }
        return;
      }

      case 'exportResult': {
        const { result, sql } = this.session.resultOf(message.runId, message.resultIndex);
        const outcome = await promptAndExportQueryResult(
          this.dialect,
          result,
          sql,
          () => this.session.streamAgain(message.runId, message.resultIndex),
          () => this.session.cancel(),
        );
        if (outcome) {
          this.panel?.post({ kind: 'info', message: outcome, requestId });
        }
        return;
      }
    }
  }

  private stateChanged(): void {
    if (this.disposed) {
      return;
    }
    this.panel?.post({
      kind: 'consoleState',
      source: this.name,
      connectionName: this.connection.name,
      dialect: this.dialect,
      environment: this.connection.environment,
      readOnly: isConnectionReadOnly(this.connection),
      rowLimit: this.rowLimit,
      running: this.session.running,
      transactionOpen: this.session.transactionOpen,
    });
    this.postRolledBackEdits();
    this.host.consoleStateChanged();
    if (!this.session.running) {
      this.announceLostTransaction();
    }
  }

  private announceLostTransaction(run?: ConsoleRun): void {
    // Cancelling says what became of the transaction by itself, in the results panel.
    if (this.session.takeLostTransaction() && !(this.panel && run?.error?.cancelled)) {
      void vscode.window.showWarningMessage(
        `The connection of "${this.name}" was closed with a transaction open. Its uncommitted changes were rolled back.`,
      );
    }
  }

  private async recordHistory(request: RunRequest, run: ConsoleRun, durationMs: number): Promise<void> {
    try {
      await this.host.history.record(
        {
          connectionId: this.connection.id,
          connectionName: this.connection.name,
          sql: request.statements.map((statement) => statement.sql).join(';\n'),
          runAt: new Date().toISOString(),
          durationMs,
          ok: run.error === undefined,
          error: run.error?.message,
        },
        this.dialect,
      );
    } catch {
      // History is best-effort; never let it break a query run.
    }
  }
}
