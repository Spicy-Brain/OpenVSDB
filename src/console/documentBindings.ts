import type { Memento, Uri } from 'vscode';

const STATE_KEY = 'openvsdb.sqlDocumentConnections';

/**
 * Which connection each SQL document runs on, remembered per workspace.
 * That includes untitled documents, which VS Code restores after a restart.
 */
export class DocumentBindings {
  private readonly connections: Map<string, string>;

  /**
   * `isOpen` tells whether an untitled document came back. VS Code reuses names
   * like `Untitled-1`, and unrelated SQL must not inherit a connection.
   */
  constructor(
    private readonly state: Memento,
    isOpen: (uri: string) => boolean,
  ) {
    const saved = Object.entries(state.get<Record<string, string>>(STATE_KEY, {}));
    this.connections = new Map(saved.filter(([uri]) => !uri.startsWith('untitled:') || isOpen(uri)));
  }

  get(uri: Uri): string | undefined {
    return this.connections.get(uri.toString());
  }

  /** Every bound document. */
  uris(): string[] {
    return [...this.connections.keys()];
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

  private async save(): Promise<void> {
    await this.state.update(STATE_KEY, Object.fromEntries(this.connections));
  }
}
