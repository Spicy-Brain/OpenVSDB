import * as mysql from 'mysql2/promise';
import { HostTrust } from '../ssh/hostTrust';
import { SshTunnel, openSshTunnel } from '../ssh/tunnel';
import { ConnectionInput } from '../types';
import { toUserError } from '../userError';
import { MySqlTarget, buildMySqlConnectionOptions } from './mysqlOptions';
import { SqliteProcess } from './sqliteProcess';

export interface TestConnectionResult {
  ok: boolean;
  message: string;
}

/**
 * Try to connect with (possibly unsaved) form values and report the outcome.
 * The resolver callbacks supply saved secrets when the user is editing a
 * connection and left the password/passphrase fields blank ("keep existing").
 */
export async function testConnection(
  input: ConnectionInput,
  hostTrust: HostTrust,
  resolveStoredPassword: () => Promise<string | undefined>,
  resolveStoredSshSecret: () => Promise<string | undefined>,
): Promise<TestConnectionResult> {
  try {
    if (input.type === 'sqlite') {
      const version = await testSqlite(input.filePath.trim());
      return { ok: true, message: `Connected — SQLite ${version}.` };
    }

    const password = input.password || (input.id ? await resolveStoredPassword() : undefined);
    let tunnel: SshTunnel | undefined;
    let target: MySqlTarget = input;

    if (input.sshTunnel?.enabled) {
      const sshSecret = input.sshPassword || (input.id ? await resolveStoredSshSecret() : undefined);
      tunnel = await openSshTunnel(input.sshTunnel, input.host, input.port, sshSecret, hostTrust);
      target = { ...input, host: '127.0.0.1', port: tunnel.localPort, tunnelledHost: input.host };
    }

    try {
      const version = await testMySql(target, password);
      return {
        ok: true,
        message: `Connected — MySQL server ${version}${tunnel ? ' (via SSH tunnel)' : ''}.`,
      };
    } finally {
      await tunnel?.dispose();
    }
  } catch (error) {
    return { ok: false, message: toUserError(error).message };
  }
}

async function testMySql(input: MySqlTarget, password: string | undefined): Promise<string> {
  const connection = await mysql.createConnection({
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
