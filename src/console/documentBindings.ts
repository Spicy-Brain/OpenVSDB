import { createHash } from 'node:crypto';
import type { Memento, Uri } from 'vscode';

const STATE_KEY = 'openvsdb.sqlDocumentConnections';
/** Short, because when VS Code quits it no longer takes what is saved in `dispose`. */
const SAVE_DELAY_MS = 20;

/** What is kept of an untitled document. A file is just its connection's id. */
interface SavedUntitled {
  connectionId: string;
  /** Hash of its text, to know it by when it comes back. */
  text: string;
}

type SavedBindings = Record<string, string | SavedUntitled>;

/**
 * Which connection each SQL document runs on, remembered per workspace.
 * That includes untitled documents, which VS Code restores after a restart.
 */
export class DocumentBindings {
  private readonly connections = new Map<string, string>();
  /**
   * Untitled documents of the last session. VS Code reuses names like
   * `Untitled-1`, and unrelated SQL must not inherit a connection, so these
   * count only once {@link documentOpened} has seen the same text again.
   */
  private readonly unconfirmed = new Map<string, SavedUntitled>();
  private saving: NodeJS.Timeout | undefined;

  /** `textOf` returns the text of an open document. */
  constructor(
    private readonly state: Memento,
    private readonly textOf: (uri: string) => string | undefined,
  ) {
    for (const [uri, saved] of Object.entries(state.get<SavedBindings>(STATE_KEY, {}))) {
      if (typeof saved === 'object') {
        this.unconfirmed.set(uri, saved);
      } else if (!isUntitled(uri) || this.textOf(uri)) {
        // Up to 0.2.0 untitled ones had no text to compare; being restored had to do.
        this.connections.set(uri, saved);
      }
    }
  }

  get(uri: Uri): string | undefined {
    return this.connections.get(uri.toString());
  }

  /** Every bound document. */
  uris(): string[] {
    return [...this.connections.keys()];
  }

  documentOpened(uri: Uri, text: string): void {
    const saved = this.unconfirmed.get(uri.toString());
    this.unconfirmed.delete(uri.toString());
    if (saved && saved.text === hashOf(text)) {
      this.connections.set(uri.toString(), saved.connectionId);
    }
  }

  /** The text of an untitled document is part of what is saved. */
  textChanged(uri: Uri): void {
    if (isUntitled(uri.toString()) && this.connections.has(uri.toString())) {
      this.saving ??= setTimeout(() => void this.save(), SAVE_DELAY_MS);
    }
  }

  async set(uri: Uri, connectionId: string): Promise<void> {
    this.connections.set(uri.toString(), connectionId);
    await this.save();
  }

  async delete(uri: Uri): Promise<void> {
    if (this.connections.delete(uri.toString())) {
      await this.save();
    }
  }

  async deleteConnection(connectionId: string): Promise<void> {
    for (const [uri, bound] of [...this.connections]) {
      if (bound === connectionId) {
        this.connections.delete(uri);
      }
    }
    await this.save();
  }

  dispose(): void {
    if (this.saving) {
      void this.save();
    }
  }

  private async save(): Promise<void> {
    clearTimeout(this.saving);
    this.saving = undefined;
    const saved: SavedBindings = Object.fromEntries(this.unconfirmed);
    for (const [uri, connectionId] of this.connections) {
      const text = isUntitled(uri) ? this.textOf(uri) : undefined;
      if (!isUntitled(uri)) {
        saved[uri] = connectionId;
      } else if (text) {
        saved[uri] = { connectionId, text: hashOf(text) };
      }
    }
    await this.state.update(STATE_KEY, saved);
  }
}

function isUntitled(uri: string): boolean {
  return uri.startsWith('untitled:');
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('base64');
}
