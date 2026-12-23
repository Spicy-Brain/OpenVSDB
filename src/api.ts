import type { ConnectionMeta } from './types';

/** Connection details shared with other extensions. No credentials are exposed. */
export interface SshEndpoint {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authMethod: 'password' | 'key' | 'agent';
  keyPath?: string;
  environment?: 'local' | 'staging' | 'prod';
}

export interface OpenVsdbApi {
  apiVersion: 1;
  listSshEndpoints(): Promise<SshEndpoint[]>;
  getSshEndpoint(id: string): Promise<SshEndpoint | undefined>;
}

export function toSshEndpoint(connection: ConnectionMeta): SshEndpoint | undefined {
  if (connection.type !== 'mysql' || !connection.sshTunnel?.enabled) {
    return undefined;
  }

  const tunnel = connection.sshTunnel;
  return {
    id: connection.id,
    name: connection.name,
    host: tunnel.host,
    port:
      Number.isInteger(tunnel.port) && tunnel.port >= 1 && tunnel.port <= 65535
        ? tunnel.port
        : 22,
    user: tunnel.user,
    authMethod: tunnel.authMethod,
    keyPath: tunnel.keyPath,
    environment: connection.environment,
  };
}
