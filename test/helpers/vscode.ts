// Stands in for the `vscode` module, which only exists inside VS Code. Import
// this before any source file that needs it.
import * as fs from 'node:fs/promises';
import Module from 'node:module';

type Handler<T> = (value: T) => unknown;

function emitter<T>() {
  const handlers = new Set<Handler<T>>();
  return {
    event: (handler: Handler<T>) => {
      handlers.add(handler);
      return { dispose: () => handlers.delete(handler) };
    },
    fire: (value: T) => handlers.forEach((handler) => void handler(value)),
  };
}

/** A webview tab: `sent` is what the extension posted, `receive` is the page talking back. */
export interface StubPanel {
  title: string;
  sent: Array<Record<string, any>>;
  receive(message: Record<string, unknown>): void;
  close(): void;
}

/** Every webview panel created, oldest first. */
export const panels: StubPanel[] = [];

/** Every message box shown, and what the user chose in it. */
export const dialogs: {
  shown: Array<{ message: string; detail?: string; items: string[] }>;
  answer: (message: string) => string | undefined | Promise<string | undefined>;
} = { shown: [], answer: () => undefined };

/** What the user picks, in order: the label of an item, a path, or a text. Then they cancel. */
export const picks: string[] = [];

/** Every list shown in a quick pick, as labels. */
export const lists: string[][] = [];

export const clipboard = { text: '' };

/** Cancels what is running with a progress notification. */
export let cancelProgress: () => void = () => undefined;

export function resetVsCode(): void {
  picks.length = 0;
  lists.length = 0;
  panels.length = 0;
  dialogs.shown.length = 0;
  dialogs.answer = () => undefined;
}

class Uri {
  private constructor(readonly path: string) {}
  static file = (path: string) => new Uri(path);
  static joinPath = (uri: Uri, ...parts: string[]) => new Uri([uri.path, ...parts].join('/'));
  readonly scheme = 'file';
  get fsPath() {
    return this.path;
  }
  toString = () => this.path;
}

class Disposable {
  constructor(readonly dispose: () => void) {}
  static from = (...items: Array<{ dispose(): void }>) => new Disposable(() => items.forEach((item) => item.dispose()));
}

function createWebviewPanel(_type: string, title: string) {
  const messages = emitter<Record<string, unknown>>();
  const closed = emitter<void>();
  let open = true;
  const panel = {
    title,
    sent: [] as StubPanel['sent'],
    visible: true,
    webview: {
      html: '',
      cspSource: '',
      asWebviewUri: (uri: Uri) => uri,
      onDidReceiveMessage: messages.event,
      postMessage: async (message: Record<string, unknown>) => {
        // Messages are copied on their way, never shared.
        panel.sent.push(structuredClone(message));
        return true;
      },
    },
    reveal: () => undefined,
    onDidDispose: closed.event,
    dispose: () => {
      if (open) {
        open = false;
        closed.fire();
      }
    },
    close: () => panel.dispose(),
    receive: (message: Record<string, unknown>) => messages.fire(structuredClone(message)),
  };
  panels.push(panel);
  return panel;
}

async function showMessage(message: string, ...rest: Array<string | { title?: string; detail?: string }>) {
  const items = rest.filter((item) => typeof item === 'string' || item.title !== undefined);
  const options = rest.find((item) => typeof item === 'object' && item.title === undefined);
  const label = (item: (typeof items)[number]) => (typeof item === 'string' ? item : item.title!);
  dialogs.shown.push({
    message,
    detail: typeof options === 'object' ? options.detail : undefined,
    items: items.map(label),
  });
  const answer = await dialogs.answer(message);
  return items.find((item) => label(item) === answer);
}

async function showQuickPick(items: Array<string | { label: string }>) {
  const label = (item: (typeof items)[number]) => (typeof item === 'string' ? item : item.label);
  lists.push(items.map(label));
  const choice = picks.shift();
  return items.find((item) => label(item) === choice);
}

async function pickPath() {
  const path = picks.shift();
  return path === undefined ? undefined : Uri.file(path);
}

async function withProgress(_options: unknown, task: (progress: object, token: object) => Promise<unknown>) {
  const cancelled = emitter<void>();
  cancelProgress = () => cancelled.fire();
  return task({ report: () => undefined }, { onCancellationRequested: cancelled.event });
}

const vscode = {
  Uri,
  Disposable,
  ViewColumn: { Active: -1, Beside: -2 },
  window: {
    createWebviewPanel,
    showWarningMessage: showMessage,
    showErrorMessage: showMessage,
    showInformationMessage: showMessage,
    showQuickPick,
    showInputBox: async () => picks.shift(),
    showSaveDialog: pickPath,
    showOpenDialog: async () => [await pickPath()].filter(Boolean),
    withProgress,
  },
  ProgressLocation: { Notification: 15 },
  env: {
    clipboard: {
      writeText: async (text: string) => {
        clipboard.text = text;
      },
    },
  },
  workspace: {
    fs: { readDirectory: async (uri: Uri) => (await fs.readdir(uri.path)).map((name) => [name, 1]) },
  },
};

const own = { ...vscode, window: { ...vscode.window }, workspace: { ...vscode.workspace } };

/** Other helpers replace parts of this stand-in for the whole run. Puts its own parts back until the result is called. */
export function useOwnParts(): () => void {
  const replaced = { ...vscode };
  Object.assign(vscode, own);
  return () => void Object.assign(vscode, replaced);
}

const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = function (request, ...rest) {
  return request === 'vscode' ? vscode : load.call(this, request, ...rest);
};
