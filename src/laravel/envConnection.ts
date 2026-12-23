import * as path from 'node:path';
import { ConnectionEnvironment, ConnectionInput, ConnectionMeta } from '../types';

export interface EnvConnection {
  /** Ready to save. Contains the password, so it stays out of webviews. */
  input: ConnectionInput;
  /** How settings meant for inside Docker were translated, if they were. */
  note?: string;
}

/** In the order Docker Compose looks for them. */
export const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];

/**
 * The database a Laravel project's `.env` points at, or undefined when it
 * names none that OpenVSDB can open.
 */
export function connectionFromEnv(
  envText: string,
  projectDir: string,
  composeText?: string,
): EnvConnection | undefined {
  const env = parseEnv(envText);
  const url = parseUrl(env.DB_URL ?? env.DATABASE_URL);
  const driver = url?.driver ?? env.DB_CONNECTION?.toLowerCase();
  const base = { name: nameOf(env, projectDir), environment: environmentOf(env.APP_ENV) };

  if (driver === 'sqlite') {
    const file = url?.database || env.DB_DATABASE || path.join('database', 'database.sqlite');
    if (file === ':memory:') {
      return undefined;
    }
    return { input: { type: 'sqlite', ...base, filePath: path.resolve(projectDir, file) } };
  }
  if (driver !== 'mysql' && driver !== 'mariadb') {
    return undefined;
  }

  const database = url?.database || env.DB_DATABASE;
  const user = url?.user || env.DB_USERNAME;
  if (!database || !user) {
    return undefined;
  }
  const host = url?.host || env.DB_HOST || '127.0.0.1';
  const port = toPort(url?.port) ?? toPort(env.DB_PORT) ?? 3306;
  const reachable = fromThisMachine(host, port, env, composeText);
  return {
    input: {
      type: 'mysql',
      ...base,
      host: reachable.host,
      port: reachable.port,
      user,
      password: url?.password || env.DB_PASSWORD || undefined,
      database,
    },
    note:
      reachable.host === host && reachable.port === port
        ? undefined
        : `${host}:${port} in Docker is ${reachable.host}:${reachable.port} from here`,
  };
}

/** Whether an existing connection already opens the same database. */
export function isSameDatabase(input: ConnectionInput, existing: ConnectionMeta): boolean {
  if (input.type === 'sqlite' || existing.type === 'sqlite') {
    return input.type === 'sqlite' && existing.type === 'sqlite' && input.filePath === path.resolve(existing.filePath);
  }
  return (
    localName(input.host) === localName(existing.host) &&
    input.port === existing.port &&
    input.database === existing.database &&
    !existing.sshTunnel?.enabled
  );
}

/** The parts of dotenv syntax Laravel projects use. */
export function parseEnv(text: string): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {};
  const expand = (value: string) =>
    value.replace(/(\\?)\$\{([A-Za-z_]\w*)\}/g, (whole, escaped: string, name: string) =>
      escaped ? whole.slice(1) : (values[name] ?? ''),
    );

  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const [, name, raw] = match;
    const quoted = /^'([^']*)'|^"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (quoted?.[1] !== undefined) {
      values[name] = quoted[1];
    } else if (quoted?.[2] !== undefined) {
      values[name] = expand(quoted[2]).replace(/\\(["\\$])/g, '$1');
    } else {
      const value = expand(raw.replace(/(^|\s)#.*$/, '').trim());
      values[name] = value === 'null' || value === '(null)' ? undefined : value;
    }
  }
  return values;
}

function parseUrl(value: string | undefined) {
  if (!value) {
    return undefined;
  }
  try {
    const url = new URL(value);
    const driver = url.protocol.replace(/:$/, '').toLowerCase();
    return {
      driver,
      host: url.hostname,
      port: url.port,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      // sqlite:///absolute/path keeps its slash, mysql://host/name does not.
      database: decodeURIComponent(driver === 'sqlite' ? url.pathname : url.pathname.replace(/^\//, '')),
    };
  } catch {
    return undefined;
  }
}

/**
 * `.env` is written for the application, which with Sail runs in a container
 * and reaches the database by its service name. From here that is a port
 * published on this machine.
 */
function fromThisMachine(
  host: string,
  port: number,
  env: Record<string, string | undefined>,
  composeText: string | undefined,
): { host: string; port: number } {
  if (host === 'host.docker.internal') {
    return { host: '127.0.0.1', port };
  }
  const isServiceName = /^[a-z][\w-]*$/i.test(host) && host.toLowerCase() !== 'localhost';
  if (!isServiceName || (composeText === undefined && !env.FORWARD_DB_PORT)) {
    return { host, port };
  }
  const published = composeText === undefined ? undefined : publishedPort(composeText, host, port, env);
  return { host: '127.0.0.1', port: published ?? toPort(env.FORWARD_DB_PORT) ?? port };
}

/** The host port a compose service publishes for `containerPort`. */
export function publishedPort(
  composeText: string,
  service: string,
  containerPort: number,
  env: Record<string, string | undefined>,
): number | undefined {
  const lines = composeText.split(/\r?\n/);
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const start = lines.findIndex((line) => new RegExp(`^\\s+["']?${service}["']?:\\s*(#.*)?$`).test(line));
  if (start === -1) {
    return undefined;
  }

  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.trim().startsWith('#') && indentOf(line) <= indentOf(lines[start])) {
      break;
    }
    const entry = /^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line)?.[1];
    // Interpolation defaults contain colons, so resolve those first.
    const resolved = entry?.replace(/\$\{(\w+)(?::?-([^}]*))?\}/g, (_, name: string, fallback?: string) =>
      env[name] || (fallback ?? ''),
    );
    const mapping = /^(?:[\d.]+:)?(\d+):(\d+)(?:\/tcp)?$/.exec(resolved ?? '');
    if (mapping && Number(mapping[2]) === containerPort) {
      return Number(mapping[1]);
    }
  }
  return undefined;
}

function nameOf(env: Record<string, string | undefined>, projectDir: string): string {
  const name = env.APP_NAME?.trim();
  return name && name !== 'Laravel' ? name : path.basename(projectDir);
}

function environmentOf(appEnv: string | undefined): ConnectionEnvironment | undefined {
  switch (appEnv?.toLowerCase()) {
    case 'local':
    case 'dev':
    case 'development':
    case 'testing':
      return 'local';
    case 'staging':
      return 'staging';
    case 'prod':
    case 'production':
      return 'prod';
    default:
      return undefined;
  }
}

function toPort(value: string | undefined): number | undefined {
  const port = Number(value);
  return value && Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function localName(host: string): string {
  const name = host.toLowerCase();
  return name === 'localhost' || name === '::1' ? '127.0.0.1' : name;
}
