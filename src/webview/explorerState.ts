import { DbClientManager, signatureOf } from '../db/clientManager';
import type { EnvSuggestions, SuggestedConnection } from '../laravel/envSuggestions';
import type { ConnectionStore } from '../state/connectionStore';
import { ConnectionMeta, ConnectionTreeNode, FolderMeta, SchemaNode, isConnectionReadOnly } from '../types';
import { toUserError } from '../userError';

export interface ExplorerSnapshot {
  tree: ConnectionTreeNode[];
  connections: ConnectionMeta[];
  folders: FolderMeta[];
  suggestions: SuggestedConnection[];
}

interface Tree {
  /** Of the connection as it was when this was read. */
  signature: string;
  status: 'connecting' | 'connected' | 'error';
  message?: string;
  schemas: SchemaNode[];
}

/**
 * What the sidebar shows. It is sent as it is known right now, and again when
 * more arrives. Every connection loads on its own, so a server that does not
 * answer holds up nothing but its own card.
 */
export class ExplorerState {
  /** What is known per connection; none for one that is not connected. */
  private readonly trees = new Map<string, Tree>();
  private suggested: SuggestedConnection[] = [];
  private suggestionSearch = 0;
  private lastPost = 0;
  /** The stored connections and folders that were sent last. */
  private shown: string | undefined;

  constructor(
    private readonly store: Pick<ConnectionStore, 'listConnections' | 'listFolders'>,
    private readonly clients: Pick<DbClientManager, 'hasClient' | 'getClient' | 'invalidate' | 'openTransactionCount'>,
    private readonly suggestions: Pick<EnvSuggestions, 'list'>,
    private readonly send: (snapshot: ExplorerSnapshot) => void,
  ) {}

  /** Send what is known. Reads no database. */
  async post(): Promise<void> {
    this.lastPost += 1;
    const post = this.lastPost;
    const [connections, folders] = await this.stored();
    if (post !== this.lastPost) {
      return;
    }
    this.forgetOutdated(connections);
    this.shown = JSON.stringify([connections, folders]);
    const tree = connections.map((connection) => this.node(connection));
    this.send({ tree, connections, folders, suggestions: this.suggested });
  }

  /** Read again whatever is connected, or just one connection. Connects nothing. */
  async refresh(connectionId?: string): Promise<void> {
    for (const connection of await this.store.listConnections()) {
      if ((connectionId ?? connection.id) === connection.id && this.clients.hasClient(connection.id)) {
        void this.load(connection);
      }
    }
    await this.post();
  }

  /**
   * Somebody got a client for this connection; if its card says something else,
   * read the tree again. If that fails, the next attempt is at the next use.
   */
  async used(connection: ConnectionMeta): Promise<void> {
    const tree = this.trees.get(connection.id);
    if (tree?.status === 'error' || tree?.signature !== signatureOf(connection)) {
      void this.load(connection);
      await this.post();
    }
  }

  /** Connect from scratch. Resolves when that has worked or failed. */
  async connect(connectionId: string): Promise<void> {
    void this.clients.invalidate(connectionId);
    const connection = (await this.store.listConnections()).find(({ id }) => id === connectionId);
    const loaded = connection && this.load(connection);
    await this.post();
    await loaded;
  }

  async disconnect(connectionId: string): Promise<void> {
    void this.clients.invalidate(connectionId);
    this.trees.delete(connectionId);
    await this.post();
  }

  /** Take one off the list right away, before the next search confirms it. */
  dropSuggestion(id: string): void {
    this.suggested = this.suggested.filter((suggestion) => suggestion.id !== id);
  }

  /** Look for suggestions again. */
  async findSuggestions(): Promise<void> {
    this.suggestionSearch += 1;
    const search = this.suggestionSearch;
    // An extra; the sidebar must work without it.
    const found = await this.suggestions.list().catch(() => []);
    if (search === this.suggestionSearch) {
      this.suggested = found;
      await this.post();
    }
  }

  /** Another window, or Settings Sync, may have changed what is stored. */
  async checkStore(): Promise<void> {
    if (this.shown !== undefined && this.shown !== JSON.stringify(await this.stored())) {
      await Promise.all([this.post(), this.findSuggestions()]);
    }
  }

  private stored(): Promise<[ConnectionMeta[], FolderMeta[]]> {
    return Promise.all([this.store.listConnections(), this.store.listFolders()]);
  }

  /**
   * Takes the place of a load that is still running; its answer is then ignored.
   * Until this one ends, the last tree stays, unless it is of another database.
   */
  private async load(connection: ConnectionMeta): Promise<void> {
    const { id } = connection;
    const signature = signatureOf(connection);
    const known = this.trees.get(id);
    const last = known?.signature === signature ? known : undefined;
    const loading: Tree = {
      signature,
      status: last?.status === 'connected' && this.clients.hasClient(id) ? 'connected' : 'connecting',
      schemas: last?.schemas ?? [],
    };
    this.trees.set(id, loading);
    const loaded = await this.read(id);
    if (this.trees.get(id) === loading) {
      this.trees.set(id, { signature, ...loaded });
      await this.post();
    }
  }

  private async read(connectionId: string): Promise<Omit<Tree, 'signature'>> {
    try {
      const client = await this.clients.getClient(connectionId);
      return { status: 'connected', schemas: await client.listTree() };
    } catch (error) {
      return { status: 'error', message: toUserError(error).message, schemas: [] };
    }
  }

  /** Drop the trees that no longer hold for the connections as they are stored now. */
  private forgetOutdated(connections: ConnectionMeta[]): void {
    const signatures = new Map(connections.map((connection) => [connection.id, signatureOf(connection)]));
    for (const [id, { signature, status }] of this.trees) {
      if (signature !== signatures.get(id)) {
        // Changed in another window or by Settings Sync. Closing the connection
        // would undo what is not committed here yet, so that is kept until later.
        if (this.clients.openTransactionCount(id) === 0) {
          void this.clients.invalidate(id);
          this.trees.delete(id);
        }
      } else if (status === 'connected' && !this.clients.hasClient(id)) {
        // A dropped SSH tunnel comes back when the connection is used again.
        this.trees.delete(id);
      }
    }
  }

  private node(connection: ConnectionMeta): ConnectionTreeNode {
    const tree = this.trees.get(connection.id);
    return {
      connectionId: connection.id,
      connectionType: connection.type,
      name: connection.name,
      folderId: connection.folderId,
      environment: connection.environment,
      readOnly: isConnectionReadOnly(connection),
      status: tree?.status ?? 'disconnected',
      message: tree?.message,
      schemas: tree?.schemas ?? [],
    };
  }
}
