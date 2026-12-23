import { HostTrust } from '../ssh/hostTrust';
import { openSshTunnel } from '../ssh/tunnel';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionMeta, isConnectionReadOnly } from '../types';
import { DatabaseClient } from './client';
import { MySqlClient } from './mysqlClient';
import { SqliteClient } from './sqliteClient';

interface CachedClient {
  signature: string;
  /** Shared by everyone who asks while the connection is still being made. */
  opening: Promise<DatabaseClient>;
  client?: DatabaseClient;
}

export class DbClientManager {
  private readonly cache = new Map<string, CachedClient>();

  constructor(
    private readonly connectionStore: ConnectionStore,
    private readonly hostTrust: HostTrust,
  ) {}

  /** Whether a working client already exists; used to avoid connecting eagerly. */
  hasClient(connectionId: string): boolean {
    return this.cache.get(connectionId)?.client?.isAlive() ?? false;
  }

  async getClient(connectionId: string): Promise<DatabaseClient> {
    const connection = await this.connectionStore.getConnection(connectionId);
    if (!connection) {
      throw new Error('Connection not found.');
    }

    const signature = signatureOf(connection);
    let cached = this.cache.get(connectionId);
    // An SSH tunnel does not come back by itself, so a client whose transport
    // died is replaced here instead of failing until the window is reloaded.
    if (cached && (cached.signature !== signature || (cached.client && !cached.client.isAlive()))) {
      void this.invalidate(connectionId);
      cached = undefined;
    }
    if (cached) {
      return cached.opening;
    }

    const entry: CachedClient = { signature, opening: this.open(connection) };
    this.cache.set(connectionId, entry);
    try {
      entry.client = await entry.opening;
      return entry.client;
    } catch (error) {
      if (this.cache.get(connectionId) === entry) {
        this.cache.delete(connectionId);
      }
      throw error;
    }
  }

  /** Consoles with uncommitted work, on one connection or on all of them. */
  openTransactionCount(connectionId?: string): number {
    const entries = connectionId === undefined ? [...this.cache.values()] : [this.cache.get(connectionId)];
    return entries.reduce((total, entry) => total + (entry?.client?.openTransactionCount() ?? 0), 0);
  }

  async invalidate(connectionId: string): Promise<void> {
    const cached = this.cache.get(connectionId);
    // Out of the cache first: nobody may pick up a client that is closing.
    this.cache.delete(connectionId);
    try {
      await (await cached?.opening)?.dispose();
    } catch {
      // It never opened, or closing failed; either way it is out of use.
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.cache.keys()].map((id) => this.invalidate(id)));
  }

  private async open(connection: ConnectionMeta): Promise<DatabaseClient> {
    const readOnly = isConnectionReadOnly(connection);
    if (connection.type === 'sqlite') {
      return SqliteClient.create(connection, readOnly);
    }

    const password = await this.connectionStore.getMySqlPassword(connection.id);
    if (!connection.sshTunnel?.enabled) {
      return new MySqlClient(connection, password, readOnly);
    }

    // The tunnel is opened first and torn down with the client: the pool
    // connects to the loopback forward instead of the real host.
    const tunnel = await openSshTunnel(
      connection.sshTunnel,
      connection.host,
      connection.port,
      await this.connectionStore.getSshSecret(connection.id),
      this.hostTrust,
    );
    return new MySqlClient(
      { ...connection, host: '127.0.0.1', port: tunnel.localPort, tunnelledHost: connection.host },
      password,
      readOnly,
      tunnel,
    );
  }
}

/** Everything that affects how we connect. Renaming or moving must not reconnect. */
function signatureOf(connection: ConnectionMeta): string {
  const { name: _name, folderId: _folderId, environment: _environment, ...rest } = connection;
  return JSON.stringify({ ...rest, readOnly: isConnectionReadOnly(connection) });
}
