import * as vscode from 'vscode';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionEnvironment, ConnectionInput } from '../types';
import { COMPOSE_FILES, EnvConnection, connectionFromEnv, isSameDatabase } from './envConnection';

const DISMISSED_KEY = 'openvsdb.dismissedEnvConnections';
/** A project arrives file by file, and should be looked at once. */
const SETTLE_MS = 300;

/** What the sidebar shows; everything secret stays on this side. */
export interface SuggestedConnection {
  id: string;
  name: string;
  detail: string;
  environment?: ConnectionEnvironment;
}

interface Found extends EnvConnection {
  suggestion: SuggestedConnection;
}

/**
 * Databases that Laravel projects in the workspace use and that have no
 * connection yet, read from their `.env` files.
 */
export class EnvSuggestions implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly watchers: vscode.Disposable[];
  private settling: NodeJS.Timeout | undefined;

  readonly onDidChange = this.changed.event;

  constructor(
    private readonly state: vscode.Memento,
    private readonly connectionStore: ConnectionStore,
  ) {
    const changed = () => {
      clearTimeout(this.settling);
      this.settling = setTimeout(() => this.changed.fire(), SETTLE_MS);
    };
    const env = vscode.workspace.createFileSystemWatcher('**/.env');
    env.onDidCreate(changed);
    env.onDidChange(changed);
    env.onDidDelete(changed);
    // The rest of what makes a suggestion can come after the .env file.
    const others = ['**/artisan', '**/database/*.sqlite'].map((pattern) => {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern, false, true, true);
      watcher.onDidCreate(changed);
      return watcher;
    });
    this.watchers = [env, ...others, vscode.workspace.onDidChangeWorkspaceFolders(changed)];
  }

  /** Suggestions the user has not dismissed. */
  async list(): Promise<SuggestedConnection[]> {
    const dismissed = this.dismissed();
    return (await this.find()).map(({ suggestion }) => suggestion).filter(({ id }) => !dismissed.includes(id));
  }

  async dismiss(id: string): Promise<void> {
    await this.state.update(DISMISSED_KEY, [...new Set([...this.dismissed(), id])]);
  }

  /** The complete connection, password included, for saving. */
  async resolve(id: string): Promise<ConnectionInput> {
    const found = (await this.find()).find(({ suggestion }) => suggestion.id === id);
    if (!found) {
      throw new Error('That .env file has changed. Try again.');
    }
    return found.input;
  }

  /** Let the user choose, including connections dismissed earlier. */
  async pick(): Promise<string | undefined> {
    const found = await this.find();
    if (found.length === 0) {
      void vscode.window.showInformationMessage(
        'No Laravel .env file in this workspace points at a MySQL or SQLite database without a connection.',
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      found.map(({ suggestion }) => ({ label: suggestion.name, detail: suggestion.detail, id: suggestion.id })),
      { title: 'Add a connection from .env' },
    );
    return picked?.id;
  }

  dispose(): void {
    clearTimeout(this.settling);
    this.changed.dispose();
    this.watchers.forEach((watcher) => watcher.dispose());
  }

  private dismissed(): string[] {
    return this.state.get<string[]>(DISMISSED_KEY, []);
  }

  private async find(): Promise<Found[]> {
    const connections = await this.connectionStore.listConnections();
    const files = await vscode.workspace.findFiles('**/artisan', '**/{vendor,node_modules,storage}/**', 20);
    const found = await Promise.all(files.map((file) => this.read(vscode.Uri.joinPath(file, '..'))));
    return found
      .filter((item) => item !== undefined)
      .filter(({ input }) => !connections.some((connection) => isSameDatabase(input, connection)));
  }

  private async read(projectDir: vscode.Uri): Promise<Found | undefined> {
    const envText = await readText(vscode.Uri.joinPath(projectDir, '.env'));
    if (envText === undefined) {
      return undefined;
    }
    let composeText: string | undefined;
    for (const name of COMPOSE_FILES) {
      composeText ??= await readText(vscode.Uri.joinPath(projectDir, name));
    }
    const connection = connectionFromEnv(envText, projectDir.fsPath, composeText);
    if (!connection) {
      return undefined;
    }

    const { input, note } = connection;
    // A SQLite file that was never created would only fail to open.
    if (input.type === 'sqlite' && !(await exists(vscode.Uri.file(input.filePath)))) {
      return undefined;
    }
    const address =
      input.type === 'mysql' ? `${input.user}@${input.host}:${input.port}/${input.database}` : input.filePath;
    // An absolute path fills the sidebar without saying more.
    const shown = input.type === 'mysql' ? address : vscode.workspace.asRelativePath(input.filePath);
    return {
      ...connection,
      suggestion: {
        id: `${projectDir.toString()}#${address}`,
        name: input.name,
        detail: note ? `${shown} (${note})` : shown,
        environment: input.environment,
      },
    };
  }
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  } catch {
    return undefined;
  }
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
