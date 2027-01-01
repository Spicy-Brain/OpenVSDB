import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import {
  ConnectionInput,
  ConnectionMeta,
  FolderMeta,
  MySqlConnectionInput,
  MySqlConnectionMeta,
  MySqlServer,
  SqliteConnectionInput,
  SqliteConnectionMeta,
  SshTunnelOptions,
} from '../types';
import { passwordTarget, sshSecretTarget } from './connectionInput';

const CONNECTIONS_STATE_KEY = 'dbExplorer.connections';
const FOLDERS_STATE_KEY = 'dbExplorer.folders';
const MYSQL_PASSWORD_SECRET_PREFIX = 'dbExplorer.mysql.password.';
const SSH_SECRET_PREFIX = 'dbExplorer.ssh.secret.';
/** Starts the value of a secret that says what it is for. No password looks like this. */
const LABELLED_SECRET = 'openvsdb:for:';

export class ConnectionStore {
  constructor(private readonly context: vscode.ExtensionContext) {
    // Connections and folders roam across machines via Settings Sync.
    // Passwords and SSH secrets deliberately stay in local SecretStorage —
    // secrets never sync, so a synced connection prompts again elsewhere.
    context.globalState.setKeysForSync([CONNECTIONS_STATE_KEY, FOLDERS_STATE_KEY]);
  }

  async listConnections(): Promise<ConnectionMeta[]> {
    const existing = this.context.globalState.get<ConnectionMeta[]>(CONNECTIONS_STATE_KEY);
    return Array.isArray(existing) ? existing : [];
  }

  async getConnection(connectionId: string): Promise<ConnectionMeta | undefined> {
    const items = await this.listConnections();
    return items.find((item) => item.id === connectionId);
  }

  async upsertConnection(input: ConnectionInput): Promise<ConnectionMeta> {
    if (input.type === 'mysql') {
      return this.upsertMySqlConnection(input);
    }

    return this.upsertSqliteConnection(input);
  }

  async removeConnection(connectionId: string): Promise<void> {
    const items = await this.listConnections();
    const next = items.filter((item) => item.id !== connectionId);
    await this.context.globalState.update(CONNECTIONS_STATE_KEY, next);
    await this.context.secrets.delete(this.passwordSecretKey(connectionId));
    await this.context.secrets.delete(this.sshSecretKey(connectionId));
  }

  /**
   * Persist a new connection order. `orderedIds` comes from the sidebar's
   * drag-and-drop; {@link applyOrder} tolerates a stale list (ids added or
   * removed in another window between the drag starting and the drop).
   */
  async reorderConnections(orderedIds: string[]): Promise<void> {
    const items = await this.listConnections();
    const next = applyOrder(items, orderedIds);
    await this.context.globalState.update(CONNECTIONS_STATE_KEY, next);
  }

  /**
   * Move a connection into a folder (or to the top level with `null`) and
   * apply the new global order in one write, so a drag that changes both
   * cannot be observed half-applied.
   */
  async moveConnection(connectionId: string, folderId: string | null, orderedIds: string[]): Promise<void> {
    const items = await this.listConnections();
    const next = applyMove(items, connectionId, folderId, orderedIds);
    await this.context.globalState.update(CONNECTIONS_STATE_KEY, next);
  }

  async listFolders(): Promise<FolderMeta[]> {
    const existing = this.context.globalState.get<FolderMeta[]>(FOLDERS_STATE_KEY);
    return Array.isArray(existing) ? existing : [];
  }

  async getFolder(folderId: string): Promise<FolderMeta | undefined> {
    const folders = await this.listFolders();
    return folders.find((folder) => folder.id === folderId);
  }

  async createFolder(name: string): Promise<FolderMeta> {
    const folders = await this.listFolders();
    const folder: FolderMeta = { id: randomUUID(), name };
    await this.context.globalState.update(FOLDERS_STATE_KEY, [...folders, folder]);
    return folder;
  }

  async renameFolder(folderId: string, name: string): Promise<void> {
    const folders = await this.listFolders();
    const next = folders.map((folder) => (folder.id === folderId ? { ...folder, name } : folder));
    await this.context.globalState.update(FOLDERS_STATE_KEY, next);
  }

  /** Delete a folder; its connections move back to the top level. */
  async removeFolder(folderId: string): Promise<void> {
    const folders = await this.listFolders();
    await this.context.globalState.update(
      FOLDERS_STATE_KEY,
      folders.filter((folder) => folder.id !== folderId),
    );

    const items = await this.listConnections();
    const next = items.map((item) => (item.folderId === folderId ? { ...item, folderId: undefined } : item));
    await this.context.globalState.update(CONNECTIONS_STATE_KEY, next);
  }

  async reorderFolders(orderedIds: string[]): Promise<void> {
    const folders = await this.listFolders();
    await this.context.globalState.update(FOLDERS_STATE_KEY, applyOrder(folders, orderedIds));
  }

  /**
   * The password that was entered for exactly this server. Settings change in
   * the form, in other windows, and through Settings Sync, and none of that may
   * send a password to another server.
   */
  async getMySqlPassword(connectionId: string, server: MySqlServer): Promise<string | undefined> {
    return this.readSecret(this.passwordSecretKey(connectionId), passwordTarget(server), async () => {
      const connection = await this.getConnection(connectionId);
      return connection?.type === 'mysql' ? passwordTarget(connection) : undefined;
    });
  }

  /** The SSH password or key passphrase that was entered for exactly this tunnel. */
  async getSshSecret(connectionId: string, tunnel: SshTunnelOptions | undefined): Promise<string | undefined> {
    return this.readSecret(this.sshSecretKey(connectionId), sshSecretTarget(tunnel), async () => {
      const connection = await this.getConnection(connectionId);
      return connection?.type === 'mysql' ? sshSecretTarget(connection.sshTunnel) : undefined;
    });
  }

  private async upsertMySqlConnection(input: MySqlConnectionInput): Promise<MySqlConnectionMeta> {
    const id = input.id ?? randomUUID();
    // Looked up first: unlabelled ones belong to the settings before this.
    const password =
      input.password || (input.clearPassword ? undefined : await this.getMySqlPassword(id, input));
    const sshSecret =
      input.sshPassword || (input.clearSshPassword ? undefined : await this.getSshSecret(id, input.sshTunnel));
    const items = await this.listConnections();

    const meta: MySqlConnectionMeta = {
      id,
      type: 'mysql',
      name: input.name,
      // Editing a connection must not eject it from its folder.
      folderId: items.find((item) => item.id === id)?.folderId,
      environment: input.environment,
      readOnly: input.readOnly,
      host: input.host,
      port: input.port,
      user: input.user,
      database: input.database,
      ssl: input.ssl,
      allowClearTextAuth: input.allowClearTextAuth,
      sshTunnel: input.sshTunnel,
    };

    await this.updateConnectionList(items, meta);

    await this.storeSecret(this.passwordSecretKey(id), passwordTarget(input), password);
    await this.storeSecret(this.sshSecretKey(id), sshSecretTarget(input.sshTunnel), sshSecret);
    return meta;
  }

  private async upsertSqliteConnection(input: SqliteConnectionInput): Promise<SqliteConnectionMeta> {
    const items = await this.listConnections();
    const id = input.id ?? randomUUID();

    const meta: SqliteConnectionMeta = {
      id,
      type: 'sqlite',
      name: input.name,
      folderId: items.find((item) => item.id === id)?.folderId,
      environment: input.environment,
      readOnly: input.readOnly,
      filePath: input.filePath,
    };

    await this.updateConnectionList(items, meta);
    await this.context.secrets.delete(this.passwordSecretKey(id));
    await this.context.secrets.delete(this.sshSecretKey(id));
    return meta;
  }

  private async updateConnectionList(existing: ConnectionMeta[], nextConnection: ConnectionMeta): Promise<void> {
    const index = existing.findIndex((item) => item.id === nextConnection.id);
    const next = [...existing];

    if (index >= 0) {
      next[index] = nextConnection;
    } else {
      next.push(nextConnection);
    }

    await this.context.globalState.update(CONNECTIONS_STATE_KEY, next);
  }

  /** A stored secret, if it is for `target`. Version 0.2 did not say what they are for; `savedTarget` does. */
  private async readSecret(
    key: string,
    target: string | undefined,
    savedTarget: () => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const stored = await this.context.secrets.get(key);
    if (!target || !stored) {
      return undefined;
    }
    if (stored.startsWith(LABELLED_SECRET)) {
      const [label, secret] = JSON.parse(stored.slice(LABELLED_SECRET.length)) as [string, string];
      return label === target ? secret : undefined;
    }
    if ((await savedTarget()) !== target) {
      return undefined;
    }
    await this.storeSecret(key, target, stored);
    return stored;
  }

  /** Stores a secret with what it is for, or removes it when there is none. */
  private async storeSecret(key: string, target: string | undefined, secret: string | undefined): Promise<void> {
    if (target && secret) {
      await this.context.secrets.store(key, LABELLED_SECRET + JSON.stringify([target, secret]));
    } else {
      await this.context.secrets.delete(key);
    }
  }

  private passwordSecretKey(connectionId: string): string {
    return `${MYSQL_PASSWORD_SECRET_PREFIX}${connectionId}`;
  }

  private sshSecretKey(connectionId: string): string {
    return `${SSH_SECRET_PREFIX}${connectionId}`;
  }
}

/**
 * Returns `items` reordered to match `orderedIds`. Ids in `orderedIds` that are
 * absent from `items` are ignored; items whose id is absent from `orderedIds`
 * keep their original relative order at the end. Pure, so it is unit-tested
 * directly.
 */
export function applyOrder<T extends { id: string }>(items: T[], orderedIds: string[]): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: T[] = [];

  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item) {
      ordered.push(item);
      byId.delete(id);
    }
  }

  // Preserve original order for anything the caller didn't mention.
  for (const item of items) {
    if (byId.has(item.id)) {
      ordered.push(item);
    }
  }

  return ordered;
}

/**
 * {@link applyOrder} plus a folder assignment for the moved item — the list
 * transform behind {@link ConnectionStore.moveConnection}. Pure, so it is
 * unit-tested directly. A `folderId` of `null` moves the item to the top level.
 */
export function applyMove<T extends { id: string; folderId?: string }>(
  items: T[],
  movedId: string,
  folderId: string | null,
  orderedIds: string[],
): T[] {
  return applyOrder(items, orderedIds).map((item) =>
    item.id === movedId ? { ...item, folderId: folderId ?? undefined } : item,
  );
}
