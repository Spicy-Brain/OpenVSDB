// The part of VS Code around documents: editors, tabs, saving. Import it like
// `./vscode`, which it adds to. Events come in the order VS Code sends them.
import { picks } from './vscode';

type Handler = (value: any) => unknown;

class Emitter {
  private readonly handlers = new Set<Handler>();
  readonly event = (handler: Handler) => {
    this.handlers.add(handler);
    return { dispose: () => this.handlers.delete(handler) };
  };
  fire = (value?: unknown) => this.handlers.forEach((handler) => void handler(value));
  dispose = () => this.handlers.clear();
}

export class StubUri {
  private constructor(
    readonly scheme: string,
    readonly path: string,
  ) {}
  static file = (path: string) => new StubUri('file', path);
  static untitled = (name: string) => new StubUri('untitled', name);
  static joinPath = ({ scheme, path }: StubUri, ...parts: string[]) => new StubUri(scheme, [path, ...parts].join('/'));
  static parse(text: string): StubUri {
    const [, scheme, path] = /^(\w+):(?:\/\/)?(.*)$/.exec(text)!;
    return new StubUri(scheme, path);
  }
  toString = () => (this.scheme === 'untitled' ? `untitled:${this.path}` : `${this.scheme}://${this.path}`);
}

class TabInputText {
  constructor(readonly uri: StubUri) {}
}

interface Position {
  line: number;
  character: number;
}

export class StubDocument {
  readonly languageId = 'sql';
  version = 1;
  constructor(
    readonly uri: StubUri,
    private text: string,
  ) {}
  getText = () => this.text;
  setText(text: string): void {
    this.text = text;
    this.version += 1;
  }
  positionAt(offset: number): Position {
    const lines = this.text.slice(0, offset).split('\n');
    return { line: lines.length - 1, character: lines[lines.length - 1].length };
  }
  offsetAt({ line, character }: Position): number {
    const above = this.text.split('\n').slice(0, line);
    return above.reduce((length, text) => length + text.length + 1, character);
  }
}

interface Editor {
  document: StubDocument;
  selection?: unknown;
  selections?: unknown[];
}

const vscode = require('vscode') as Record<string, any>;

const { showWarningMessage } = vscode.window;
/** Enter takes the first button, and the one for Escape is always the last. */
vscode.window.showWarningMessage = (message: string, ...rest: Array<{ isCloseAffordance?: boolean }>) =>
  showWarningMessage(
    message,
    ...rest.filter((item) => !item.isCloseAffordance),
    ...rest.filter((item) => item.isCloseAffordance),
  );

// Source files read these while they load.
Object.assign(vscode, {
  Uri: StubUri,
  TabInputText,
  EventEmitter: Emitter,
  ThemeColor: class {},
  Range: class {},
  CodeLens: class {
    constructor(
      readonly range: unknown,
      readonly command: unknown,
    ) {}
  },
  StatusBarAlignment: {},
  CompletionItemKind: {},
  QuickPickItemKind: {},
  commands: {},
  languages: {},
});

/** Every editor stands in a group of its own, so all are visible; the last one has the focus. */
export class Workbench {
  readonly settings: Record<string, unknown> = {};
  private readonly commands = new Map<string, (...args: unknown[]) => Promise<void>>();
  private readonly events = {
    opened: new Emitter(),
    closed: new Emitter(),
    changed: new Emitter(),
    willSave: new Emitter(),
    saved: new Emitter(),
    renamed: new Emitter(),
    focused: new Emitter(),
    tabs: new Emitter(),
  };
  private documents: StubDocument[] = [];
  private editors: Editor[] = [];
  private untitled = 0;
  private lenses: any;

  constructor() {
    const { events } = this;
    const nothing = { dispose: () => undefined };
    Object.assign(vscode.commands, {
      registerCommand: (id: string, run: (...args: unknown[]) => Promise<void>) => {
        this.commands.set(id, run);
        return nothing;
      },
      executeCommand: async () => undefined,
    });
    Object.assign(vscode.languages, {
      registerCodeLensProvider: (_selector: unknown, provider: unknown) => {
        this.lenses = provider;
        return nothing;
      },
      registerCompletionItemProvider: () => nothing,
    });
    Object.assign(vscode.workspace, {
      onDidOpenTextDocument: events.opened.event,
      onDidCloseTextDocument: events.closed.event,
      onDidChangeTextDocument: events.changed.event,
      onWillSaveTextDocument: events.willSave.event,
      onDidSaveTextDocument: events.saved.event,
      onDidRenameFiles: events.renamed.event,
      getConfiguration: () => ({ get: (key: string, fallback: unknown) => this.settings[key] ?? fallback }),
      openTextDocument: async ({ content }: { content: string }) => {
        this.untitled += 1;
        return this.add(StubUri.untitled(`Untitled-${this.untitled}`), content);
      },
    });
    Object.assign(vscode.window, {
      onDidChangeActiveTextEditor: events.focused.event,
      createStatusBarItem: () => ({ ...nothing, show: () => undefined, hide: () => undefined }),
      showTextDocument: async (document: StubDocument) => this.focus(document),
      createQuickPick,
      tabGroups: { onDidChangeTabs: events.tabs.event },
    });
    const live = { configurable: true, enumerable: true };
    Object.defineProperty(vscode.workspace, 'textDocuments', { ...live, get: () => this.documents });
    Object.defineProperty(vscode.window, 'visibleTextEditors', { ...live, get: () => this.editors });
    Object.defineProperty(vscode.window, 'activeTextEditor', { ...live, get: () => this.editors.at(-1) });
    Object.defineProperty(vscode.window.tabGroups, 'all', {
      get: () => this.editors.map(({ document }) => ({ tabs: [{ input: new TabInputText(document.uri) }] })),
    });
  }

  get activeUri(): StubUri | undefined {
    return this.editors.at(-1)?.document.uri;
  }

  /** What stands above a document: the first lens. */
  async headline(uri: StubUri): Promise<string> {
    const document = this.find(uri) ?? new StubDocument(uri, '');
    return (await this.lenses.provideCodeLenses(document))[0].command.title;
  }

  /** What clicking a "Run" lens passes to its command. */
  async runLenses(uri: StubUri): Promise<unknown[]> {
    const lenses: Array<{ command: { title: string; arguments: unknown[] } }> = await this.lenses.provideCodeLenses(
      this.find(uri),
    );
    return lenses.filter(({ command }) => command.title === '$(play) Run').map((lens) => lens.command.arguments[0]);
  }

  open(path: string, text = ''): StubUri {
    const uri = StubUri.file(path);
    this.focus(this.find(uri) ?? this.add(uri, text));
    return uri;
  }

  /** Select from offset to offset; the first is the main selection. */
  select(...ranges: Array<[number, number]>): void {
    const editor = this.editors.at(-1)!;
    const at = (offset: number) => editor.document.positionAt(offset);
    editor.selections = ranges.map(([start, end]) => ({ start: at(start), end: at(end), active: at(end) }));
    editor.selection = editor.selections[0];
  }

  /**
   * Save As, or saving an untitled document. Without `formats` it is "Save
   * without Formatting", without `opens` the answer to closing the tab.
   */
  saveAs(from: StubUri, path: string, { formats = true, opens = true } = {}): StubUri {
    const source = this.find(from)!;
    const uri = StubUri.file(path);
    const target = this.find(uri) ?? this.add(uri, '');
    this.type(target, source.getText());
    if (formats) {
      this.events.willSave.fire({ document: target });
      // As a formatter or `files.insertFinalNewline` does.
      this.type(target, `${source.getText()}\n`);
    }
    this.events.saved.fire(target);
    if (from.scheme === 'untitled') {
      this.type(source, '');
    }
    if (opens) {
      this.focus(target);
    }
    this.close(from);
    return uri;
  }

  edit(uri: StubUri, text: string): void {
    this.type(this.find(uri)!, text);
  }

  rename(from: StubUri, path: string): StubUri {
    const text = this.find(from)!.getText();
    this.close(from);
    const uri = this.open(path, text);
    this.events.renamed.fire({ files: [{ oldUri: from, newUri: uri }] });
    return uri;
  }

  close(uri: StubUri): void {
    const document = this.find(uri)!;
    const tabCloses = () => {
      this.editors = this.editors.filter((editor) => editor.document !== document);
      this.events.tabs.fire({ closed: [{ input: new TabInputText(uri) }] });
    };
    const documentCloses = () => {
      this.documents = this.documents.filter((item) => item !== document);
      this.events.closed.fire(document);
    };
    const events = [tabCloses, documentCloses];
    (uri.scheme === 'untitled' ? events.reverse() : events).forEach((event) => event());
  }

  async run(command: string, ...args: unknown[]): Promise<void> {
    await this.commands.get(`dbExplorer.${command}`)!(...args);
  }

  private find(uri: StubUri): StubDocument | undefined {
    return this.documents.find((document) => String(document.uri) === String(uri));
  }

  private add(uri: StubUri, text: string): StubDocument {
    const document = new StubDocument(uri, text);
    this.documents = [...this.documents, document];
    this.events.opened.fire(document);
    return document;
  }

  private type(document: StubDocument, text: string): void {
    document.setText(text);
    this.events.changed.fire({ document });
  }

  private focus(document: StubDocument): void {
    const editor = this.editors.find((item) => item.document === document) ?? { document };
    this.editors = [...this.editors.filter((item) => item !== editor), editor];
    if (!editor.selection) {
      this.select([0, 0]);
    }
    this.events.focused.fire(editor);
  }
}

/** Takes the next of `picks`, or is closed without a choice. */
function createQuickPick() {
  const accepted = new Emitter();
  const hidden = new Emitter();
  const picker = {
    items: [] as Array<{ label: string }>,
    selectedItems: [] as Array<{ label: string }>,
    onDidChangeValue: () => undefined,
    onDidAccept: accepted.event,
    onDidHide: hidden.event,
    dispose: () => undefined,
    hide: () => hidden.fire(),
    show: () => {
      const choice = picks.shift();
      picker.selectedItems = picker.items.filter(({ label }) => label === choice);
      accepted.fire();
      hidden.fire();
    },
  };
  return picker;
}
