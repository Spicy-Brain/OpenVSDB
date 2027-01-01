import type * as mysql from 'mysql2/promise';
import { HostTrust } from '../ssh/hostTrust';
import type { SshTunnel } from '../ssh/tunnel';
import { normalizeConnectionInput } from '../state/connectionInput';
import type { ConnectionStore } from '../state/connectionStore';
import { ConnectionInput } from '../types';
import { toUserError } from '../userError';
import { MySqlTarget, buildMySqlConnectionOptions } from './mysqlOptions';
import { SqliteProcess } from './sqliteProcess';

export interface TestConnectionResult {
  ok: boolean;
  message: string;
}

/**
 * Try to connect the way saving these form values would, and report the
 * outcome. A password field left empty keeps the stored one when a connection
 * is edited, unless it was entered for another server.
 */
export async function testConnection(
  form: ConnectionInput,
  hostTrust: HostTrust,
  secrets: Pick<ConnectionStore, 'getMySqlPassword' | 'getSshSecret'>,
): Promise<TestConnectionResult> {
  try {
    // A name is all that may still be missing: connecting does not need it.
    const input = normalizeConnectionInput({ ...form, name: form.name.trim() || 'Test' }, form.id ? 'edit' : 'add');
    if (input.type === 'sqlite') {
      const version = await testSqlite(input.filePath);
      return { ok: true, message: `Connected — SQLite ${version}.` };
    }

    const password =
      input.password ||
      (input.id && !input.clearPassword ? await secrets.getMySqlPassword(input.id, input) : undefined);
    let tunnel: SshTunnel | undefined;
    let target: MySqlTarget = input;

    if (input.sshTunnel?.enabled) {
      const sshSecret =
        input.sshPassword ||
        (input.id && !input.clearSshPassword ? await secrets.getSshSecret(input.id, input.sshTunnel) : undefined);
      // Loaded on first use, because the drivers take long to load.
      const { openSshTunnel } = require('../ssh/tunnel') as typeof import('../ssh/tunnel');
      tunnel = await openSshTunnel(input.sshTunnel, input.host, input.port, sshSecret, hostTrust);
      target = { ...input, host: '127.0.0.1', port: tunnel.localPort, tunnelledHost: input.host };
    }

    try {
      const version = await testMySql(target, password);
      return {
        ok: true,
        message: `Connected — MySQL server ${version}${tunnel ? ' (via SSH tunnel)' : ''}.`,
      };
    } catch (error) {
      throw tunnel?.failure() ?? error;
    } finally {
      await tunnel?.dispose();
    }
  } catch (error) {
    return { ok: false, message: toUserError(error).message };
  }
}

async function testMySql(input: MySqlTarget, password: string | undefined): Promise<string> {
  const { createConnection } = require('mysql2/promise') as typeof mysql;
  const connection = await createConnection({
    ...buildMySqlConnectionOptions(input, password),
    connectTimeout: 8000,
  });

  try {
    const [rows] = await connection.query<mysql.RowDataPacket[]>('SELECT VERSION() AS version');
    return String(rows[0]?.version ?? 'unknown version');
  } finally {
    await connection.end().catch(() => connection.destroy());
  }
}

async function testSqlite(filePath: string): Promise<string> {
  const host = await SqliteProcess.open(filePath, true);
  try {
    const [[version]] = await host.rows('SELECT sqlite_version()');
    return String(version);
  } finally {
    host.close(new Error('Done.'));
  }
}
