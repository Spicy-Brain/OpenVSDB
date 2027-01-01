import { ConnectionInput, MySqlServer, SshTunnelOptions } from '../types';

/**
 * A connection as it is stored, or an error that says what is missing. SSL and
 * SSH settings are kept while they are switched off, and only checked when on.
 */
export function normalizeConnectionInput(input: ConnectionInput, mode: 'add' | 'edit'): ConnectionInput {
  if (mode === 'edit' && !input.id) {
    throw new Error('Connection id is required for edits.');
  }

  if (input.type === 'sqlite') {
    if (!input.name.trim()) {
      throw new Error('Connection name is required.');
    }
    if (!input.filePath.trim()) {
      throw new Error('SQLite database file is required.');
    }

    return {
      ...input,
      id: mode === 'edit' ? input.id : undefined,
      name: input.name.trim(),
      filePath: input.filePath.trim(),
    };
  }

  if (!input.name.trim()) {
    throw new Error('Connection name is required.');
  }
  if (!input.host.trim()) {
    throw new Error('MySQL host is required.');
  }
  if (!input.user.trim()) {
    throw new Error('MySQL user is required.');
  }
  if (!input.database.trim()) {
    throw new Error('MySQL database is required.');
  }

  if (input.sshTunnel?.enabled) {
    if (!input.sshTunnel.host.trim()) {
      throw new Error('SSH host is required when the tunnel is enabled.');
    }
    if (!input.sshTunnel.user.trim()) {
      throw new Error('SSH user is required when the tunnel is enabled.');
    }
    if (input.sshTunnel.authMethod === 'key' && !input.sshTunnel.keyPath?.trim()) {
      throw new Error('SSH private key path is required for key authentication.');
    }
  }

  return {
    ...input,
    id: mode === 'edit' ? input.id : undefined,
    name: input.name.trim(),
    host: input.host.trim(),
    user: input.user.trim(),
    database: input.database.trim(),
    port: Number.isFinite(input.port) && input.port > 0 ? input.port : 3306,
    sshTunnel: input.sshTunnel && {
      ...input.sshTunnel,
      host: input.sshTunnel.host.trim(),
      user: input.sshTunnel.user.trim(),
      port: Number.isFinite(input.sshTunnel.port) && input.sshTunnel.port > 0 ? input.sshTunnel.port : 22,
      keyPath: input.sshTunnel.keyPath?.trim() || undefined,
    },
  };
}

/** What a MySQL password is for: one server. Behind a tunnel, its host is a name on the SSH server. */
export function passwordTarget({ host, port, sshTunnel }: MySqlServer): string {
  const via = sshTunnel?.enabled ? [sshTunnel.host.toLowerCase(), sshTunnel.port] : [];
  return JSON.stringify([host.toLowerCase(), port, ...via]);
}

/** What an SSH secret is for: a login on one server, or one key file. */
export function sshSecretTarget(tunnel: SshTunnelOptions | undefined): string | undefined {
  switch (tunnel?.authMethod) {
    case 'password':
      return JSON.stringify(['password', tunnel.host.toLowerCase(), tunnel.port, tunnel.user]);
    case 'key':
      return JSON.stringify(['key', tunnel.keyPath]);
    default:
      return undefined;
  }
}
