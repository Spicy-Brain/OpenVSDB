import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client, ConnectConfig } from 'ssh2';
import { SshTunnelOptions } from '../types';
import { toUserError } from '../userError';
import { HostKeyVerdict, checkHostKey, fingerprint, preferredAlgorithms } from './hostKeys';
import { HostTrust } from './hostTrust';

export interface SshTunnel {
  /** Loopback port to connect the database driver to. */
  localPort: number;
  /** False once the SSH session has ended; the tunnel does not reconnect. */
  isAlive(): boolean;
  /**
   * Why the SSH server did not reach the database on the last attempt. The
   * driver only sees that its connection was closed.
   */
  failure(): Error | undefined;
  dispose(): Promise<void>;
}

const ADMINISTRATIVELY_PROHIBITED = 1;

/**
 * Open an SSH connection and a loopback TCP server that forwards every
 * accepted socket to `targetHost:targetPort` through it. The database driver
 * then connects to `127.0.0.1:localPort` as if the server were local.
 *
 * `secret` is the SSH password (authMethod 'password') or the private-key
 * passphrase (authMethod 'key', optional for unencrypted keys).
 */
export async function openSshTunnel(
  options: SshTunnelOptions,
  targetHost: string,
  targetPort: number,
  secret: string | undefined,
  trust: HostTrust,
): Promise<SshTunnel> {
  const client = await connectVerified(options, secret, trust);
  const sockets = new Set<net.Socket>();
  let alive = true;
  let failure: Error | undefined;

  const server = net.createServer({ noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // The driver can hang up before the channel is open.
    socket.on('error', () => socket.destroy());

    client.forwardOut('127.0.0.1', socket.remotePort ?? 0, targetHost, targetPort, (error, stream) => {
      failure = error && forwardingError(error, `${targetHost}:${targetPort}`);
      if (error || socket.destroyed) {
        stream?.destroy();
        socket.destroy();
        return;
      }
      stream.on('error', () => socket.destroy());
      stream.on('close', () => socket.destroy());
      socket.on('close', () => stream.destroy());
      socket.pipe(stream).pipe(socket);
    });
  });

  const stop = () => {
    alive = false;
    server.close();
    // Drivers would otherwise wait on a dead forward until their own timeout.
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  client.on('error', stop);
  client.on('close', stop);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    client.end();
    throw error;
  }

  return {
    localPort: (server.address() as net.AddressInfo).port,
    isAlive: () => alive,
    failure: () => failure,
    dispose: async () => {
      stop();
      client.end();
    },
  };
}

/**
 * Connect, but only to a server whose key is known or that the user confirms.
 * Without this, anyone who can answer for the host name gets the SSH password
 * and everything the database connection carries.
 */
async function connectVerified(
  options: SshTunnelOptions,
  secret: string | undefined,
  trust: HostTrust,
): Promise<Client> {
  const address = `${options.host}:${options.port}`;

  for (let attempt = 0; ; attempt += 1) {
    const known = await trust.knownKeys(options.host, options.port);
    let refused: { key: Buffer; verdict: HostKeyVerdict } | undefined;

    const config: ConnectConfig = {
      ...buildConnectConfig(options, secret),
      hostVerifier: (key: Buffer) => {
        const verdict = checkHostKey(key, known);
        if (verdict !== 'trusted') {
          refused = { key: Buffer.from(key), verdict };
        }
        return verdict === 'trusted';
      },
    };
    const preferred = preferredAlgorithms(known);
    if (preferred.length > 0) {
      // Applied in this order. ssh2 leaves an algorithm that is already on its
      // list where it is, so take these off before putting them in front.
      config.algorithms = {
        serverHostKey: { remove: preferred as never, prepend: preferred as never, append: [] },
      };
    }

    try {
      return await connect(config);
    } catch (error) {
      if (!refused) {
        if (options.authMethod === 'password' && !secret && isLoginFailure(error)) {
          throw new Error("Enter the SSH password in the connection's SSH settings.");
        }
        throw new Error(`SSH connection failed: ${toUserError(error).message}`, { cause: error });
      }
      if (refused.verdict !== 'unknown') {
        throw new Error(
          refused.verdict === 'revoked'
            ? `The SSH key of ${address} is marked as revoked. Not connecting.`
            : `The SSH key of ${address} has changed (now ${fingerprint(refused.key)}). Someone may be intercepting the connection. If the server was rebuilt, remove its old key from known_hosts or run "OpenVSDB: Forget SSH Host Key".`,
        );
      }
      // The connection is closed while the user decides, so the login timeout
      // is not running. The accepted key is then enforced on the second try.
      if (attempt > 0 || !(await trust.confirmNewKey(options.host, options.port, refused.key))) {
        throw new Error(`The SSH server ${address} was not trusted. Not connected.`);
      }
    }
  }
}

function isLoginFailure(error: unknown): boolean {
  return (error as { level?: string }).level === 'client-authentication';
}

function connect(config: ConnectConfig): Promise<Client> {
  const client = new Client();
  // Some servers want the password as the answer to a question. More than one
  // hidden question is about something else, such as a one-time code.
  let asked = false;
  client.on('keyboard-interactive', (_name, _instructions, _language, prompts, answer) => {
    const forPassword = !asked && prompts.length === 1 && !prompts[0].echo;
    asked = true;
    answer(forPassword ? [config.password!] : []);
  });
  return new Promise((resolve, reject) => {
    // Stays attached: an error without a listener would take the host down.
    client.on('error', (error) => {
      client.end();
      reject(error);
    });
    client.once('close', () => reject(new Error('The server closed the connection.')));
    client.once('ready', () => {
      // Queries are small packets. Held back until the previous one has been
      // acknowledged, each of them would take some 40 ms longer.
      client.setNoDelay(true);
      resolve(client);
    });
    client.connect(config);
  });
}

function forwardingError(error: Error, target: string): Error {
  if ((error as { reason?: unknown }).reason === ADMINISTRATIVELY_PROHIBITED) {
    return new Error(`The SSH server does not allow connections to ${target}.`);
  }
  const reason = error.message.replace(/^\(SSH\) Channel open failure:\s*/, '');
  return new Error(`The SSH server could not reach ${target}${reason && `: ${reason}`}.`);
}

function buildConnectConfig(options: SshTunnelOptions, secret: string | undefined): ConnectConfig {
  const config: ConnectConfig = {
    host: options.host,
    port: options.port,
    username: options.user,
    readyTimeout: 10000,
    keepaliveInterval: 15000,
  };

  switch (options.authMethod) {
    case 'password':
      // Without one, the server is only asked whether it wants none.
      if (secret) {
        config.password = secret;
        config.tryKeyboard = true;
      }
      break;

    case 'key': {
      if (!options.keyPath) {
        throw new Error('SSH key authentication requires a private key path.');
      }
      config.privateKey = fs.readFileSync(expandHome(options.keyPath));
      if (secret) {
        config.passphrase = secret;
      }
      break;
    }

    case 'agent':
      config.agent = process.env.SSH_AUTH_SOCK;
      if (!config.agent) {
        throw new Error('SSH agent authentication requires SSH_AUTH_SOCK to be set.');
      }
      break;
  }

  return config;
}

function expandHome(filePath: string): string {
  if (filePath === '~' || filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(1));
  }
  return filePath;
}
