import * as vscode from 'vscode';
import { toScalar } from '../db/valueCodec';
import { QueryPanelEvent, QueryPanelRequest, QueryResultView } from '../webview/protocol';
import { RawValue } from '../types';
import { toUserError } from '../userError';
import { renderWebviewHtml } from '../webview/utils';
import { ConsoleResult } from './consoleSession';
import { hasRowKey } from './resultEditing';

/** The webview beside a SQL document that shows what running it returned. */
export class ResultsPanel implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private disposed = false;
  private ready = false;
  /** Messages for the user from before the webview can listen; only the newest of a kind. */
  private readonly waiting = new Map<string, QueryPanelEvent>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private title: string,
    handle: (message: QueryPanelRequest) => Promise<void>,
    onDispose: () => void,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'dbExplorer.queryPanel',
      title,
      { preserveFocus: true, viewColumn: vscode.ViewColumn.Beside },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, 'media'),
          vscode.Uri.joinPath(context.extensionUri, 'dist'),
        ],
      },
    );
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'database.svg');

    const messages = this.panel.webview.onDidReceiveMessage(async (message: QueryPanelRequest) => {
      try {
        this.ready ||= message.kind === 'ready';
        await handle(message);
        if (message.kind === 'ready') {
          const events = [...this.waiting.values()];
          this.waiting.clear();
          events.forEach((event) => this.post(event));
        }
      } catch (error) {
        const { message: text, details } = toUserError(error);
        this.post({ kind: 'error', message: text, details, requestId: message.requestId });
      }
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      messages.dispose();
      onDispose();
    });
    this.reload();
  }

  post(event: QueryPanelEvent): void {
    if (this.disposed) {
      return;
    }
    if (!this.ready) {
      // State and results are sent when it is ready, whether it missed them or not.
      if (event.kind === 'info' || event.kind === 'error') {
        this.waiting.set(event.kind, event);
      }
      return;
    }
    void this.panel.webview.postMessage(event);
  }

  reveal(): void {
    if (!this.panel.visible) {
      this.panel.reveal(undefined, true);
    }
  }

  setTitle(title: string): void {
    this.title = title;
    this.panel.title = title;
  }

  reload(): void {
    this.ready = false;
    this.panel.webview.html = renderWebviewHtml(this.context, this.panel.webview, {
      scriptFile: 'dist/queryPanel.js',
      styleFiles: ['media/main.css', 'dist/queryPanel.css'],
      title: this.title,
      surface: 'panel',
    });
  }

  dispose(): void {
    if (!this.disposed) {
      this.panel.dispose();
    }
  }
}

export function toResultView({ result, sql, editable }: ConsoleResult): QueryResultView {
  return {
    statementIndex: result.statementIndex,
    sql: sql.length > 500 ? `${sql.slice(0, 500)}…` : sql,
    columns: result.columns,
    numeric: result.numeric ?? result.columns.map((_, index) => holdsNumbers(result.rows, index)),
    rows: result.rows.map((row) => row.map(toScalar)),
    rowCount: result.rowCount,
    truncated: result.truncated ?? false,
    affectedRows: result.affectedRows,
    lastInsertId: result.lastInsertId,
    durationMs: result.durationMs,
    editable: editable && {
      table: editable.info.name,
      columns: editable.columns.map(
        (column) => column && { dataType: column.dataType, nullable: column.nullable, isBinary: column.isBinary },
      ),
      lockedRows: result.rows.flatMap((row, index) => (hasRowKey(editable, row) ? [] : [index])),
    },
  };
}

/** SQLite has no types for what a query computes, only the values themselves. */
function holdsNumbers(rows: RawValue[][], index: number): boolean {
  const kinds = new Set(['number', 'bigint']);
  return (
    rows.some((row) => row[index] !== null) &&
    rows.every((row) => row[index] === null || kinds.has(typeof row[index]))
  );
}
