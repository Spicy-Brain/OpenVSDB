import { HostTrust } from '../ssh/hostTrust';
import type { SshTunnel } from '../ssh/tunnel';
import { ConnectionStore } from '../state/connectionStore';
import { ConnectionMeta, isConnectionReadOnly } from '../types';
import { DatabaseClient } from './client';
import type { MySqlClient } from './mysqlClient';
import { MySqlTarget } from './mysqlOptions';
import { SqliteClient } from './sqliteClient';

interface CachedClient {
  signature: string;
  /** Shared by everyone who asks while the connection is still being made. */
  opening: Promise<DatabaseClient>;
  client?: DatabaseClient;
}

export class DbClientManager {
  private readonly cache = new Map<string, CachedClient>();

  /** Called each time somebody gets a working client, by the sidebar's own reads too. */
  onUse: (connection: ConnectionMeta) => void = () => undefined;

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
    let entry = this.cache.get(connectionId);
    // An SSH tunnel does not come back by itself, so a client whose transport
    // died is replaced here instead of failing until the window is reloaded.
    if (entry && (entry.signature !== signature || (entry.client && !entry.client.isAlive()))) {
      void this.invalidate(connectionId);
      entry = undefined;
    }
    entry ??= this.startOpening(connection, signature);
    const client = await entry.opening;
    this.onUse(connection);
    return client;
  }

  /** Consoles with uncommitted work, on one connection or on all of them. */
  openTransactionCount(connectionId?: string): number {
    const entries = connectionId === undefined ? [...this.cache.values()] : [this.cache.get(connectionId)];
    return entries.reduce((total, entry) => total + (entry?.client?.openTransactionCount() ?? 0), 0);
  }

  /** Close a connection. One that is still opening closes itself once it has. */
  async invalidate(connectionId: string): Promise<void> {
    const client = this.cache.get(connectionId)?.client;
    // Out of the cache first: nobody may pick up a client that is closing.
    this.cache.delete(connectionId);
    try {
      await client?.dispose();
    } catch {
      // It is out of use either way.
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.cache.keys()].map((id) => this.invalidate(id)));
  }

  private startOpening(connection: ConnectionMeta, signature: string): CachedClient {
    const isCurrent = () => this.cache.get(connection.id) === entry;
    const entry: CachedClient = {
      signature,
      opening: this.open(connection).then(
        (client) => {
          if (!isCurrent()) {
            // Closed again before it had opened.
            void client.dispose();
            throw new Error('The connection was closed.');
          }
          entry.client = client;
          return client;
        },
        (error) => {
          if (isCurrent()) {
            this.cache.delete(connection.id);
          }
          throw error;
        },
      ),
    };
    this.cache.set(connection.id, entry);
    return entry;
  }

  private async open(connection: ConnectionMeta): Promise<DatabaseClient> {
    const readOnly = isConnectionReadOnly(connection);
    if (connection.type === 'sqlite') {
      return SqliteClient.create(connection, readOnly);
    }

    // Loaded on first use, because the drivers they import take long to load.
    const { MySqlClient } = require('./mysqlClient') as typeof import('./mysqlClient');
    const password = await this.connectionStore.getMySqlPassword(connection.id, connection);
    let target: MySqlTarget = connection;
    let tunnel: SshTunnel | undefined;
    if (connection.sshTunnel?.enabled) {
      // The tunnel is opened first and torn down with the client: the pool
      // connects to the loopback forward instead of the real host.
      const { openSshTunnel } = require('../ssh/tunnel') as typeof import('../ssh/tunnel');
      tunnel = await openSshTunnel(
        connection.sshTunnel,
        connection.host,
        connection.port,
        await this.connectionStore.getSshSecret(connection.id, connection.sshTunnel),
        this.hostTrust,
      );
      target = { ...connection, host: '127.0.0.1', port: tunnel.localPort, tunnelledHost: connection.host };
    }

    let client: MySqlClient | undefined;
    try {
      client = new MySqlClient(target, password, readOnly, tunnel);
      // Its pool connects on first use. That happens here, so that a client
      // only counts as open once its server has answered.
      await client.listSchemas();
      return client;
    } catch (error) {
      void (client ?? tunnel)?.dispose();
      throw tunnel?.failure() ?? error;
    }
  }
}

/** Everything that affects how we connect. Renaming or moving must not reconnect. */
export function signatureOf(connection: ConnectionMeta): string {
  const { name: _name, folderId: _folderId, environment: _environment, ...rest } = connection;
  return JSON.stringify({ ...rest, readOnly: isConnectionReadOnly(connection) });
}
