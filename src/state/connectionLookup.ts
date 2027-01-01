import { ConnectionMeta } from '../types';

/**
 * The connections a name or id may mean. Names need not be unique, so there
 * can be several; an exact match goes before one that differs in case.
 */
export function matchConnections(connections: ConnectionMeta[], nameOrId: string): ConnectionMeta[] {
  const byId = connections.filter(({ id }) => id === nameOrId);
  return byId.length > 0 ? byId : matchName(connections, nameOrId);
}

/** Everything called `name`, or what only differs from it in case. */
export function matchName<T extends { name: string }>(items: T[], name: string): T[] {
  const exact = items.filter((item) => item.name === name);
  return exact.length > 0 ? exact : items.filter((item) => item.name.toLowerCase() === name.toLowerCase());
}

export function environmentLabel({ environment }: ConnectionMeta): string | undefined {
  return environment === 'prod' ? 'PRODUCTION' : environment;
}

/** What tells connections of the same name apart, e.g. "PRODUCTION, root@db:3306/shop". */
export function describeConnection(connection: ConnectionMeta): string {
  const environment = environmentLabel(connection);
  const address =
    connection.type === 'mysql'
      ? `${connection.user}@${connection.host}:${connection.port}/${connection.database}`
      : connection.filePath;
  return environment ? `${environment}, ${address}` : address;
}
