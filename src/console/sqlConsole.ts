import * as vscode from 'vscode';
import { confirmOnProduction } from '../confirmProduction';
import { DbClientManager } from '../db/clientManager';
import { promptAndExportQueryResult } from '../export/exportService';
import { SqlDialect } from '../sql/identifier';
import { SqlStatement, classifyStatement, lineAt, toExplain } from '../sql/statements';
import { QueryHistoryStore } from '../state/queryHistoryStore';
import { ConnectionMeta, isConnectionReadOnly } from '../types';
import { QueryPanelRequest } from '../webview/protocol';
import { toUserError } from '../userError';
import { ConsoleRun, ConsoleSession } from './consoleSession';
import { guardStatements } from './guard';
import { ResultsPanel, toResultView } from './resultsPanel';

export interface ConsoleHost {
  readonly context: vscode.ExtensionContext;
  readonly clientManager: DbClientManager;
  readonly history: QueryHistoryStore;
  /** Data or structure visible to other connections changed. */
  databaseChanged(connectionId: string, structureChanged: boolean): void;
  consoleStateChanged(): void;
  revealDocument(uri: vscode.Uri): Promise<void>;
}

export interface RunRequest {
  statements: SqlStatement[];
  /** The text the statements' offsets refer to. */
  script: string;
  /** Line of the document on which `script` begins. */
  firstLine: number;
}

/**
 * One SQL document bound to one connection: its own database session, and a
 * results panel that opens on the first run.
 */
export class SqlConsole implements vscode.Disposable {
  private readonly session: ConsoleSession;
  private panel: ResultsPanel | undefined;
  private rowLimit: number;
  private lastRun: RunRequest | undefined;
  private disposed = false;

  constructor(
    private readonly host: ConsoleHost,
    private documentUri: vscode.Uri,
    private connectionMeta: ConnectionMeta,
  ) {
    this.rowLimit = vscode.workspace.getConfiguration('openvsdb').get<number>('query.rowLimit', 1000);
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

  /** Run statements after the checks a connection calls for. */
  async run(request: RunRequest): Promise<void> {
    if (this.session.running) {
      const answer = await vscode.window.showWarningMessage(
        `"${this.name}" is still running a query.`,
        'Cancel It',
      );
      if (answer) {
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
    if (verdict.action === 'confirm') {
      const { message: title, details } = verdict;
      if (!(await confirmOnProduction({ title, action: 'Run on Production', details }))) {
        return;
      }
    }

    this.lastRun = request;
    const panel = this.openPanel();
    const startedAt = Date.now();
    let run: ConsoleRun;
    try {
      run = await this.session.run(request.statements, { maxRows: this.rowLimit });
    } catch (error) {
      panel.post({ kind: 'error', ...toUserError(error) });
      return;
    }
    await this.recordHistory(request, run, Date.now() - startedAt);
    this.announceLostTransaction(run);

    panel.post({
      kind: 'queryResults',
      runId: run.id,
      results: run.results.map(toResultView),
      error: run.error && {
        message: run.error.message,
        sql: run.error.statement.sql.slice(0, 500),
        line: request.firstLine + lineAt(request.script, run.error.statement.start) - 1,
        cancelled: run.error.cancelled,
      },
    });

    // Uncommitted work is invisible to the grids; they refresh on commit.
    const completed = request.statements.slice(0, run.error?.statementIndex);
    const kinds = completed.map((statement) => classifyStatement(statement.sql, this.dialect).kind);
    if (kinds.includes('ddl') || (kinds.some((kind) => kind !== 'read' && kind !== 'session') && !this.transactionOpen)) {
      this.host.databaseChanged(this.connection.id, kinds.includes('ddl'));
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
      },
    );
    this.stateChanged();
    return this.panel;
  }

  private async handleMessage(message: QueryPanelRequest): Promise<void> {
    const { requestId } = message;
    switch (message.kind) {
      case 'ready':
        this.stateChanged();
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
        this.rowLimit = Math.max(1, Math.trunc(message.rowLimit) || 1000);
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
        const outcome = await promptAndExportQueryResult(this.dialect, result, sql, () =>
          this.session.streamAgain(message.runId, message.resultIndex),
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
    this.host.consoleStateChanged();
    if (!this.session.running) {
      this.announceLostTransaction();
    }
  }

  private announceLostTransaction(run?: ConsoleRun): void {
    // Cancelling says what became of the transaction by itself.
    if (this.session.takeLostTransaction() && !run?.error?.cancelled) {
      void vscode.window.showWarningMessage(
        `The connection of "${this.name}" was closed with a transaction open. Its uncommitted changes were rolled back.`,
      );
    }
  }

  private async recordHistory(request: RunRequest, run: ConsoleRun, durationMs: number): Promise<void> {
    try {
      await this.host.history.record({
        connectionId: this.connection.id,
        connectionName: this.connection.name,
        sql: request.statements.map((statement) => statement.sql).join(';\n'),
        runAt: new Date().toISOString(),
        durationMs,
        ok: run.error === undefined,
        error: run.error?.message,
      });
    } catch {
      // History is best-effort; never let it break a query run.
    }
  }
}
