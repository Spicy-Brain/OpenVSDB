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
  /** Raw public host key. */
  hostKey: Buffer;
  connections: Connection[];
  close(): Promise<void>;
}

/** An SSH server that accepts any password and forwards to `targetPort`. */
export async function startSshServer(targetPort: number, port = 0): Promise<TestSshServer> {
  // Not ed25519: ssh2 cannot read back about one in 500 of those it generates.
  const { generateKeyPairSync } = utils as unknown as {
    generateKeyPairSync(type: string, options: { bits: number }): KeyPair;
  };
  const key = generateKeyPairSync('ecdsa', { bits: 256 });
  const passwords: string[] = [];
  const connections: Connection[] = [];
  const server = new Server({ hostKeys: [key.private] }, (client) => {
    connections.push(client);
    client.on('error', () => undefined);
    client.on('authentication', (attempt) => {
      if (attempt.method !== 'password') {
        attempt.reject(['password']);
        return;
      }
      passwords.push(attempt.password);
      attempt.accept();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept) => {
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
    hostKey: Buffer.from(key.public.split(' ')[1], 'base64'),
    connections,
    close: async () => {
      connections.forEach((client) => client.end());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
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
