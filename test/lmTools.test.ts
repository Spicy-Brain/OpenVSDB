import { strict as assert } from 'assert';
import * as net from 'node:net';
import type { ExtensionContext } from 'vscode';
import './helpers/vscode';
import { DbClientManager } from '../src/db/clientManager';
import { ConnectionStore } from '../src/state/connectionStore';
import { ConnectionMeta } from '../src/types';
import { fakeTrust } from './helpers/sshServer';

type Tool = { invoke(options: { input: object }, token: object): Promise<unknown> };
class CancellationError extends Error {}

describe('chat tools and a server that is away', () => {
  const tools = new Map<string, Tool>();
  let connection: ConnectionMeta;
  let cancel: () => void;
  const token = {
    onCancellationRequested: (handler: () => void) => {
      cancel = handler;
      return { dispose: () => (cancel = () => undefined) };
    },
  };

  before(() => {
    Object.assign(require('vscode'), {
      CancellationError,
      lm: { registerTool: (name: string, tool: Tool) => void tools.set(name, tool) },
    });
    // It copies what the module has when it is loaded.
    const { registerLanguageModelTools } = require('../src/ai/lmTools') as typeof import('../src/ai/lmTools');
    const store = {
      listConnections: async () => [connection],
      getConnection: async () => connection,
      getMySqlPassword: async () => undefined,
    } as unknown as ConnectionStore;
    registerLanguageModelTools(
      { subscriptions: [] } as unknown as ExtensionContext,
      store,
      new DbClientManager(store, fakeTrust(false)),
    );
  });

  const server = (port: number): ConnectionMeta => ({
    id: 's', name: 'Shop', type: 'mysql', host: '127.0.0.1', port, user: 'root', database: 'shop',
  });
  const calls: Array<[string, object]> = [
    ['openvsdb_listSchemas', {}],
    ['openvsdb_describeTable', { table: 'users' }],
    ['openvsdb_query', { sql: 'SELECT 1' }],
  ];

  it('stop as soon as the user cancels', async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => sockets.push(socket.on('error', () => undefined)));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    connection = server((silent.address() as net.AddressInfo).port);
    try {
      for (const [name, input] of calls) {
        const running = tools.get(name)!.invoke({ input }, token);
        setTimeout(() => cancel(), 20);
        await assert.rejects(running, CancellationError, name);
      }
    } finally {
      sockets.forEach((socket) => socket.destroy());
      silent.close();
    }
  });

  it('say what is wrong in words', async () => {
    connection = server(1);
    for (const [name, input] of calls) {
      await assert.rejects(tools.get(name)!.invoke({ input }, token), /The server refused the connection\. Check the host/, name);
    }
  });
});
