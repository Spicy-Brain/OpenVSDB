import { DbClientManager } from '../db/clientManager';

const TTL_MS = 5 * 60_000;

export interface SchemaColumn {
  table: string;
  column: string;
  dataType: string;
}

/**
 * Table and column names for autocomplete. Reads only from connections that
 * are already open, so typing never opens one (or asks to trust an SSH host).
 */
export class SchemaCache {
  private readonly entries = new Map<string, { value: Promise<unknown>; expires: number }>();

  constructor(private readonly clientManager: DbClientManager) {}

  async schemas(connectionId: string): Promise<string[]> {
    return (await this.load(connectionId, '', (client) => client.listSchemas())) ?? [];
  }

  async columns(connectionId: string, schema: string): Promise<SchemaColumn[]> {
    return (await this.load(connectionId, `schema:${schema}`, (client) => client.listColumns(schema))) ?? [];
  }

  invalidate(connectionId?: string): void {
    for (const key of [...this.entries.keys()]) {
      if (connectionId === undefined || key.startsWith(`${connectionId}\0`)) {
        this.entries.delete(key);
      }
    }
  }

  private async load<T>(
    connectionId: string,
    part: string,
    read: (client: Awaited<ReturnType<DbClientManager['getClient']>>) => Promise<T>,
  ): Promise<T | undefined> {
    const key = `${connectionId}\0${part}`;
    const cached = this.entries.get(key);
    if (cached && cached.expires > Date.now()) {
      return cached.value as Promise<T>;
    }
    if (!this.clientManager.hasClient(connectionId)) {
      return undefined;
    }
    const value = this.clientManager.getClient(connectionId).then(read);
    this.entries.set(key, { value, expires: Date.now() + TTL_MS });
    try {
      return await value;
    } catch {
      // Autocomplete without names beats an error for every key press.
      this.entries.delete(key);
      return undefined;
    }
  }
}
