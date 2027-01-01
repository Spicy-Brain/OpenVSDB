// Adds to the stand-in for `vscode` what the sidebar needs. Import this before
// any source file.
import './vscode';

/** Messages that need no answer: their kind and text. */
export const notifications: Array<[kind: 'info' | 'error', message: string]> = [];

let picked: { path: string; content: string } | undefined;

/** The file the user picks in every open dialog. */
export function answerPicks(file: { path: string; content: string }): void {
  picked = file;
}

const watchers: Array<{ pattern: RegExp; created: Array<() => void> }> = [];

/** Tells everyone who watches for such a file that it was created. */
export function createFile(path: string): void {
  watchers.filter(({ pattern }) => pattern.test(path)).forEach(({ created }) => created.forEach((handler) => handler()));
}

const nothing = () => ({ dispose: () => undefined });

const vscode = require('vscode');
vscode.EventEmitter ??= class {
  private handlers: Array<(value: unknown) => void> = [];
  readonly event = (handler: (value: unknown) => void) => this.handlers.push(handler);
  readonly fire = (value: unknown) => this.handlers.forEach((handler) => handler(value));
  readonly dispose = () => (this.handlers = []);
};
vscode.ProgressLocation = { Notification: 15 };
vscode.CompletionItemKind ??= {};
vscode.workspace = {
  ...vscode.workspace,
  fs: { readFile: async () => Buffer.from(picked!.content) },
  onDidChangeWorkspaceFolders: nothing,
  createFileSystemWatcher: (glob: string) => {
    const created: Array<() => void> = [];
    const name = glob.replace('**/', '').replaceAll('.', '\\.').replaceAll('*', '[^/]*');
    watchers.push({ pattern: new RegExp(`/${name}$`), created });
    return {
      onDidCreate: (handler: () => void) => created.push(handler),
      onDidChange: nothing,
      onDidDelete: nothing,
      ...nothing(),
    };
  },
};
vscode.window.showOpenDialog = async () => picked && [{ path: picked.path }];
vscode.window.withProgress = async (_options: unknown, work: (progress: unknown, token: unknown) => unknown) =>
  work(
    { report: () => undefined },
    { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) },
  );
for (const [name, kind] of [['showInformationMessage', 'info'], ['showErrorMessage', 'error']] as const) {
  const { [name]: show } = vscode.window;
  vscode.window[name] = async (message: string, ...items: unknown[]) => {
    notifications.push([kind, message]);
    return show(message, ...items);
  };
}
