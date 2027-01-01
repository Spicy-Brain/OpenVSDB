import * as net from 'node:net';
import { Connection, Server, utils } from 'ssh2';
import { HostTrust } from '../../src/ssh/hostTrust';
import { KnownKeys } from '../../src/ssh/hostKeys';
import { SshTunnelOptions } from '../../src/types';

type KeyPair = { private: string; public: string };

export interface TestSshServer {
  options: SshTunnelOptions;
  /** Passwords clients actually sent. */
  passwords: string[];
  /** What clients answered to `questions`. */
  answers: string[][];
  /** Raw public host key. */
  hostKey: Buffer;
  /** All of them, in the order of the `keys` option. */
  hostKeys: Buffer[];
  connections: Connection[];
  /** Those of `connections` that have not ended. */
  open: Set<Connection>;
  close(): Promise<void>;
}

// Not ed25519: ssh2 cannot read back about one in 500 of those it generates.
const KEY_BITS = { ecdsa: 256, rsa: 2048 };

interface ServerOptions {
  keys?: Array<keyof typeof KEY_BITS>;
  /** Do not forward anything. */
  refuse?: boolean;
  /** How to log in: with any password, without one, or by answering `questions`. */
  login?: 'password' | 'none' | 'keyboard-interactive';
  /** Asked one after the other. */
  questions?: Array<Array<{ prompt: string; echo: boolean }>>;
}

/** An SSH server that forwards to `targetPort`. */
export async function startSshServer(
  targetPort: number,
  port = 0,
  { keys = ['ecdsa'], refuse = false, login = 'password', questions = [] }: ServerOptions = {},
): Promise<TestSshServer> {
  const { generateKeyPairSync } = utils as unknown as {
    generateKeyPairSync(type: string, options: { bits: number }): KeyPair;
  };
  const pairs = keys.map((type) => generateKeyPairSync(type, { bits: KEY_BITS[type] }));
  const passwords: string[] = [];
  const answers: string[][] = [];
  const connections: Connection[] = [];
  const open = new Set<Connection>();
  const server = new Server({ hostKeys: pairs.map((pair) => pair.private) }, (client) => {
    connections.push(client);
    open.add(client);
    client.on('close', () => open.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (attempt) => {
      if (attempt.method === 'password') {
        passwords.push(attempt.password);
      }
      if (attempt.method !== login) {
        attempt.reject([login as 'password']);
        return;
      }
      const ask = (index: number) => {
        if (attempt.method !== 'keyboard-interactive' || index === questions.length) {
          attempt.accept();
          return;
        }
        attempt.prompt(questions[index], (given) => {
          answers.push(given);
          if (given.length === questions[index].length) {
            ask(index + 1);
          } else {
            attempt.reject();
          }
        });
      };
      ask(0);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject) => {
        if (refuse) {
          reject();
          return;
        }
        const channel = accept();
        const upstream = net.connect(targetPort, '127.0.0.1');
        upstream.on('error', () => channel.destroy());
        channel.on('error', () => undefined);
        channel.pipe(upstream).pipe(channel);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

  return {
    options: {
      enabled: true,
      host: '127.0.0.1',
      port: (server.address() as net.AddressInfo).port,
      user: 'deploy',
      authMethod: 'password',
    },
    passwords,
    answers,
    hostKey: rawKey(pairs[0]),
    hostKeys: pairs.map(rawKey),
    connections,
    open,
    close: async () => {
      connections.forEach((client) => client.end());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function rawKey(pair: KeyPair): Buffer {
  return Buffer.from(pair.public.split(' ')[1], 'base64');
}

/** In-memory trust: `answer` stands for the user's reply to the prompt. */
export function fakeTrust(answer: boolean, known: Partial<KnownKeys> = {}): HostTrust & { prompts: number } {
  const trusted = [...(known.trusted ?? [])];
  return {
    prompts: 0,
    knownKeys: async () => ({ trusted, revoked: known.revoked ?? [] }),
    async confirmNewKey(_host, _port, key) {
      this.prompts += 1;
      if (answer) {
        trusted.push(key);
      }
      return answer;
    },
  };
}
