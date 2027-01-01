import * as fs from 'node:fs';
import * as net from 'node:net';
import * as mysql from 'mysql2';
import { MySqlConnectionMeta } from '../types';

/** Connection fields shared by saved metas and yet-unsaved form input. */
export interface MySqlTarget {
  host: string;
  port: number;
  user: string;
  database: string;
  ssl?: MySqlConnectionMeta['ssl'];
  /** The real server when `host` is the near end of an SSH tunnel. */
  tunnelledHost?: string;
  allowClearTextAuth?: boolean;
}

/**
 * mysql2 options for a target, shared by the pool, console sessions, and the
 * connection test so all three authenticate and decode values identically.
 */
export function buildMySqlConnectionOptions(
  target: MySqlTarget,
  password: string | undefined,
): mysql.ConnectionOptions {
  const { host, port } = target;
  const certificateName = (target.ssl?.enabled && target.ssl.serverName) || target.tunnelledHost || host;
  return {
    host,
    port,
    // The driver looks for `host` on the certificate, so give it that name and
    // make the connection to the real address here.
    ...(target.ssl?.enabled && certificateName !== host
      ? { host: certificateName, stream: () => net.connect({ host, port, noDelay: true, keepAlive: true }) }
      : {}),
    user: target.user,
    password,
    database: target.database || undefined,
    ssl: buildMySqlSslConfig(target),

    // Statements are split on the client. Leaving this on would let anything
    // that slips past a check smuggle in a second statement.
    multipleStatements: false,

    // Values must survive a round trip unchanged. JS dates shift by the local
    // time zone and drop microseconds, JS numbers round past 2^53, and parsed
    // JSON loses the stored text, so keep all of them as the server sent them.
    dateStrings: true,
    supportBigNumbers: true,
    jsonStrings: true,

    // The server keeps a limited number for all its clients together, and every
    // filter and sort makes another one. The driver would hold on to 16,000.
    maxPreparedStatements: 100,

    // mysql_clear_password hands the server the plain password; LDAP and PAM
    // servers need it, everyone else should refuse it. The driver only checks
    // this flag, so leave it out entirely unless the user opted in.
    ...(target.allowClearTextAuth ? { enableCleartextPlugin: true } : {}),

    // Without TLS, MySQL 8 logins fetch a key from the server to encrypt the
    // password with. Someone in between could send their own, so that is only
    // fine where nobody is: on this machine, or at the end of an SSH tunnel.
    allowPublicKeyRetrieval: isLoopback(host) || target.allowClearTextAuth === true,
  };
}

function isLoopback(host: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(host.trim());
}

function buildMySqlSslConfig(target: MySqlTarget): mysql.ConnectionOptions['ssl'] {
  if (!target.ssl?.enabled) {
    return undefined;
  }

  const { ssl } = target;
  return {
    rejectUnauthorized: ssl.rejectUnauthorized,
    // Without this, a certificate for any other server would do.
    verifyIdentity: ssl.rejectUnauthorized && ssl.verifyServerName !== false,
    ...(ssl.caPath ? { ca: fs.readFileSync(ssl.caPath, 'utf8') } : {}),
    ...(ssl.certPath ? { cert: fs.readFileSync(ssl.certPath, 'utf8') } : {}),
    ...(ssl.keyPath ? { key: fs.readFileSync(ssl.keyPath, 'utf8') } : {}),
  };
}
