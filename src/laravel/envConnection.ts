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
  const url = parseUrl(env.DB_URL ?? databaseUrlBeforeLaravel11(env.DATABASE_URL));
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
  if (!reachable) {
    return undefined;
  }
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

/** The parts of dotenv syntax Laravel projects use, with the values its `env()` gives. */
export function parseEnv(text: string): Record<string, string | undefined> {
  const values: Record<string, string> = {};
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
      values[name] = expand(raw.replace(/#.*$/, '').trim());
    }
  }
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, meaningOf(value)]));
}

/** Laravel reads these words as values, in quotes too. */
function meaningOf(value: string): string | undefined {
  switch (value.toLowerCase()) {
    case 'null':
    case '(null)':
      return undefined;
    case 'empty':
    case '(empty)':
      return '';
    default:
      return value;
  }
}

/** Newer versions leave DATABASE_URL to other tools, so it may be about another database. */
function databaseUrlBeforeLaravel11(value: string | undefined): string | undefined {
  return /^(mysql|mariadb|sqlite):/i.test(value ?? '') ? value : undefined;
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
      host: url.hostname.replace(/^\[|\]$/g, ''),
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
 * published on this machine, or nothing if the service publishes none.
 */
function fromThisMachine(
  host: string,
  port: number,
  env: Record<string, string | undefined>,
  composeText: string | undefined,
): { host: string; port: number } | undefined {
  if (host === 'host.docker.internal') {
    return { host: '127.0.0.1', port };
  }
  const forwarded = toPort(env.FORWARD_DB_PORT);
  if (composeText === undefined || !composeService(composeText, host)) {
    // Sail's own setting is the only sign that a bare name is a service.
    const isServiceName = /^[a-z][\w-]*$/i.test(host) && host.toLowerCase() !== 'localhost';
    return isServiceName && forwarded ? { host: '127.0.0.1', port: forwarded } : { host, port };
  }
  const published = publishedPort(composeText, host, port, env) ?? forwarded;
  return published ? { host: '127.0.0.1', port: published } : undefined;
}

/** The host port a compose service publishes for `containerPort`. */
export function publishedPort(
  composeText: string,
  host: string,
  containerPort: number,
  env: Record<string, string | undefined>,
): number | undefined {
  const ports = yamlBlock(composeService(composeText, host) ?? [], 'ports') ?? [];
  // Interpolation defaults contain colons, so resolve those first.
  const resolved = ports
    .join('\n')
    .replace(/\$\{(\w+)(?::?-([^}]*))?\}/g, (_, name: string, fallback?: string) => env[name] || (fallback ?? ''));

  for (const entry of resolved.split(/^\s*-\s*/m)) {
    const field = (name: string) => new RegExp(`^\\s*${name}:\\s*["']?(\\d+)`, 'm').exec(entry)?.[1];
    const short = /^["']?(?:[\d.]+:)?(\d+):(\d+)(?:\/tcp)?["']?\s*$/.exec(entry);
    const [published, target] = short ? [short[1], short[2]] : [field('published'), field('target')];
    if (published && Number(target) === containerPort) {
      return Number(published);
    }
  }
  return undefined;
}

/** The service other containers reach as `host`: by its own name, its container's, or an alias. */
function composeService(composeText: string, host: string): string[] | undefined {
  const lines = composeText
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .filter((line) => line.trim());
  const services = yamlBlock(lines, 'services') ?? [];
  const isAlsoCalled = (service: string[]) =>
    [...service.join('\n').matchAll(/^\s*(?:container_name|aliases):((?:\s*-\s*\S+)+|.*)/gm)].some(([, names]) =>
      names.match(/[\w.-]+/g)?.includes(host),
    );
  return (
    yamlBlock(services, host) ??
    services
      .map((line) => yamlBlock(services, /^\s*["']?([\w.-]+)["']?\s*:\s*$/.exec(line)?.[1] ?? ''))
      .find((service) => service && isAlsoCalled(service))
  );
}

/**
 * The lines below `key:`, which has to be on the outermost level of `lines`.
 * An inline list is returned as one item per line.
 */
function yamlBlock(lines: string[], key: string): string[] | undefined {
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const level = Math.min(...lines.map(indentOf));
  const valueOf = (line: string) =>
    indentOf(line) === level ? /^\s*(["']?)([\w.-]+)\1\s*:(?:\s+(.*))?$/.exec(line) : undefined;

  const start = lines.findIndex((line) => valueOf(line)?.[2] === key);
  if (start === -1) {
    return undefined;
  }
  const inline = valueOf(lines[start])?.[3]?.trim();
  if (inline?.startsWith('[')) {
    return inline.replace(/^\[|\]$/g, '').split(',').map((item) => `- ${item.trim()}`);
  }
  const below = lines.slice(start + 1);
  // Items of a list may start on the level of its key.
  const end = below.findIndex((line) => indentOf(line) < level || valueOf(line));
  return end === -1 ? below : below.slice(0, end);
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
