import { strict as assert } from 'assert';
import { DatabaseClient } from '../src/db/client';
import { ConnectionMeta, FolderMeta, SchemaNode } from '../src/types';
import { ExplorerSnapshot, ExplorerState } from '../src/webview/explorerState';

const connection = (id: string): ConnectionMeta => ({ id, name: id, type: 'sqlite', filePath: `/${id}.sqlite` });
const schemas = (...tables: string[]): SchemaNode[] => [
  { name: 'main', objects: tables.map((name) => ({ schema: 'main', name, type: 'table' })) },
];
/** Long enough for everything that does not wait for a database. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A promise that a test answers when it likes, or never. */
class Answer<T> {
  resolve!: (value: T) => void;
  reject!: (error: Error) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

class FakeClients {
  transactions = 0;
  onUse = (_id: string): void => undefined;
  readonly open = new Map<string, DatabaseClient>();
  readonly connecting = new Map<string, Answer<DatabaseClient>>();
  readonly calls: string[] = [];

  hasClient = (id: string) => this.open.has(id);
  openTransactionCount = () => this.transactions;

  getClient = (id: string): Promise<DatabaseClient> => {
    this.calls.push(`get ${id}`);
    return this.find(id).then((client) => {
      this.onUse(id);
      return client;
    });
  };

  private find(id: string): Promise<DatabaseClient> {
    const client = this.open.get(id);
    if (client) {
      return Promise.resolve(client);
    }
    const answer = this.connecting.get(id) ?? new Answer<DatabaseClient>();
    this.connecting.set(id, answer);
    return answer.promise.then((opened) => {
      if (this.connecting.get(id) === answer) {
        this.connecting.delete(id);
        this.open.set(id, opened);
      }
      return opened;
    });
  }

  invalidate = async (id: string) => {
    this.calls.push(`close ${id}`);
    this.open.delete(id);
    this.connecting.delete(id);
  };

  /** An open client; `tree` answers each listTree in turn. */
  add(id: string, tree: () => Promise<SchemaNode[]>): void {
    this.open.set(id, this.client(id, tree));
  }

  client(id: string, tree: () => Promise<SchemaNode[]>): DatabaseClient {
    return {
      listTree: () => {
        this.calls.push(`list ${id}`);
        return tree();
      },
    } as unknown as DatabaseClient;
  }
}

function setUp(...ids: string[]) {
  const store = {
    connections: ids.map(connection),
    folders: [] as FolderMeta[],
    listConnections: async () => store.connections,
    listFolders: async () => store.folders,
  };
  const clients = new FakeClients();
  const suggestions = { list: async () => [] as Array<{ id: string; name: string; detail: string }> };
  const sent: ExplorerSnapshot[] = [];
  const state = new ExplorerState(store, clients, suggestions, (snapshot) => sent.push(snapshot));
  clients.onUse = (id) => void state.used(store.connections.find((connection) => connection.id === id)!);
  /** What the sidebar shows at the moment, e.g. "a connected: users, orders". */
  const shown = () =>
    (sent.at(-1)?.tree ?? []).map((node) =>
      [node.name, node.status, ...node.schemas.flatMap(({ objects }) => objects.map(({ name }) => name))].join(' '),
    );
  return { store, clients, suggestions, sent, state, shown };
}

const silent = () => new Promise<never>(() => undefined);

describe('ExplorerState', () => {
  it('shows a connection as connecting before its server has answered', async () => {
    const { clients, state, shown } = setUp('a');
    const connected = state.connect('a');
    await settle();
    assert.deepEqual(shown(), ['a connecting']);

    clients.connecting.get('a')!.resolve(clients.client('a', async () => schemas('users')));
    await connected;
    assert.deepEqual(shown(), ['a connected users']);
  });

  it('lets a silent server hold up nothing but its own card', async () => {
    const { store, clients, state, shown } = setUp('silent', 'stuck', 'good');
    clients.add('stuck', silent);
    void state.connect('silent');
    void state.refresh();
    const connected = state.connect('good');
    await settle();
    clients.connecting.get('good')!.resolve(clients.client('good', async () => schemas('users')));
    await connected;
    assert.deepEqual(shown(), ['silent connecting', 'stuck connecting', 'good connected users']);

    store.folders = [{ id: 'f', name: 'Folder' }];
    await state.post();
    await state.disconnect('silent');
    assert.deepEqual(shown(), ['silent disconnected', 'stuck connecting', 'good connected users']);
  });

  it('needs no database for what only touches the list', async () => {
    const { store, clients, sent, state, shown } = setUp('a', 'b');
    clients.add('a', async () => schemas('users'));
    await state.refresh();
    await settle();
    clients.calls.length = 0;

    store.connections = [...store.connections].reverse();
    store.folders = [{ id: 'f', name: 'Folder' }];
    await state.post();
    assert.deepEqual(shown(), ['b disconnected', 'a connected users']);
    assert.deepEqual(sent.at(-1)?.folders, store.folders);
    assert.deepEqual(clients.calls, []);
  });

  it('keeps the last tree on screen while it reads a new one', async () => {
    const { clients, state, shown } = setUp('a');
    const answers = [new Answer<SchemaNode[]>(), new Answer<SchemaNode[]>()];
    let asked = 0;
    clients.add('a', () => answers[asked++].promise);
    answers[0].resolve(schemas('old'));
    await state.refresh();
    await settle();

    await state.refresh('a');
    assert.deepEqual(shown(), ['a connected old']);
    answers[1].resolve(schemas('new'));
    await settle();
    assert.deepEqual(shown(), ['a connected new']);
  });

  it('ignores an answer that a newer one has overtaken', async () => {
    const { clients, state, shown } = setUp('a');
    const slow = new Answer<SchemaNode[]>();
    const answers = [slow.promise, Promise.resolve(schemas('new'))];
    clients.add('a', () => answers.shift()!);
    await state.refresh();
    await state.refresh();
    await settle();
    slow.resolve(schemas('old'));
    await settle();
    assert.deepEqual(shown(), ['a connected new']);
  });

  it('does not bring back what was disconnected or removed in the meantime', async () => {
    const { store, clients, state, shown } = setUp('a', 'b');
    const slow = new Answer<SchemaNode[]>();
    clients.add('a', () => slow.promise);
    clients.add('b', () => slow.promise);
    await state.refresh();

    await state.disconnect('a');
    store.connections = [connection('a')];
    await state.disconnect('b');
    slow.resolve(schemas('late'));
    await settle();
    assert.deepEqual(shown(), ['a disconnected']);
  });

  it('is not confused by a list that was read before a removal', async () => {
    const { store, state, shown } = setUp('a');
    const before = new Answer<ConnectionMeta[]>();
    const { listConnections } = store;
    store.listConnections = () => before.promise;
    const early = state.post();
    store.listConnections = listConnections;
    store.connections = [];
    await state.post();
    before.resolve([connection('a')]);
    await early;
    assert.deepEqual(shown(), []);
  });

  it('does not try a server again that could not be reached', async () => {
    const { clients, sent, state, shown } = setUp('a');
    const connected = state.connect('a');
    await settle();
    clients.connecting.get('a')!.reject(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    await connected;
    clients.connecting.clear();
    assert.deepEqual(shown(), ['a error']);
    assert.match(sent.at(-1)!.tree[0].message ?? '', /did not answer/);

    clients.calls.length = 0;
    await state.refresh();
    await state.post();
    assert.deepEqual(clients.calls, []);

    // Then a query tab got through.
    clients.add('a', async () => schemas('users'));
    await clients.getClient('a');
    await settle();
    assert.deepEqual(shown(), ['a connected users']);
  });

  it('does not ask over and over when reading a tree fails', async () => {
    const { clients, state, shown } = setUp('a');
    clients.add('a', () => Promise.reject(new Error('no')));
    await state.refresh();
    await settle();
    await state.post();
    await settle();
    assert.deepEqual(shown(), ['a error']);
    assert.deepEqual(clients.calls, ['get a', 'list a']);
  });

  it('believes a grid that gets through where reading the tree failed', async () => {
    const { clients, state, shown } = setUp('a');
    let up = false;
    clients.add('a', () => (up ? Promise.resolve(schemas('users')) : Promise.reject(new Error('no'))));
    await state.refresh();
    await settle();
    clients.calls.length = 0;

    await clients.getClient('a');
    await settle();
    assert.deepEqual(shown(), ['a error']);
    assert.deepEqual(clients.calls, ['get a', 'get a', 'list a'], 'one more read for one more use');

    up = true;
    await clients.getClient('a');
    await settle();
    assert.deepEqual(shown(), ['a connected users']);
    clients.calls.length = 0;
    await clients.getClient('a');
    await settle();
    assert.deepEqual(clients.calls, ['get a']);
  });

  it('shows that a grid has connected again after a disconnect', async () => {
    const { clients, state, shown } = setUp('a');
    clients.add('a', async () => schemas('users'));
    await state.refresh();
    await settle();
    await state.disconnect('a');
    assert.deepEqual(shown(), ['a disconnected']);

    const grid = clients.getClient('a');
    clients.connecting.get('a')!.resolve(clients.client('a', async () => schemas('users')));
    await grid;
    await settle();
    assert.deepEqual(shown(), ['a connected users']);
  });

  it('shows a connection as closed once its tunnel has dropped', async () => {
    const { clients, state, shown } = setUp('a');
    clients.add('a', async () => schemas('users'));
    await state.refresh();
    await settle();
    clients.open.delete('a');
    await state.post();
    assert.deepEqual(shown(), ['a disconnected']);
  });

  it('forgets the tree of another database', async () => {
    const { store, clients, state, shown } = setUp('a');
    clients.add('a', async () => schemas('users'));
    await state.refresh();
    await settle();
    void state.connect('a');
    await settle();
    assert.deepEqual(shown(), ['a connecting users']);
    store.connections = [{ ...connection('a'), filePath: '/other.sqlite' } as ConnectionMeta];
    void state.connect('a');
    await settle();
    assert.deepEqual(shown(), ['a connecting']);
  });

  it('adds suggestions when they are found, without waiting for them', async () => {
    const { suggestions, sent, state } = setUp('a');
    const found = new Answer<Array<{ id: string; name: string; detail: string }>>();
    suggestions.list = () => found.promise;
    void state.findSuggestions();
    await state.refresh();
    assert.deepEqual(sent.at(-1)?.suggestions, []);
    found.resolve([{ id: 's', name: 'Shop', detail: '' }]);
    await settle();
    assert.deepEqual(sent.at(-1)?.suggestions.map(({ id }) => id), ['s']);

    state.dropSuggestion('s');
    await state.post();
    assert.deepEqual(sent.at(-1)?.suggestions, []);
  });

  it('notices what another window has stored', async () => {
    const { store, sent, state, shown } = setUp('a');
    await state.post();
    await state.checkStore();
    assert.equal(sent.length, 1, 'nothing changed, so nothing is drawn again');
    store.connections = [...store.connections, connection('b')];
    await state.checkStore();
    assert.deepEqual(shown(), ['a disconnected', 'b disconnected']);
  });

  describe('when another window changes a connection', () => {
    const connected = async () => {
      const setup = setUp('a', 'b');
      setup.clients.add('a', async () => schemas('users'));
      setup.clients.add('b', async () => schemas('orders'));
      await setup.state.refresh();
      await settle();
      setup.clients.calls.length = 0;
      return setup;
    };
    const moved = { ...connection('a'), name: 'a moved', filePath: '/other.sqlite' } as ConnectionMeta;

    it('no longer shows the tables of the old database', async () => {
      const { store, clients, state, shown } = await connected();
      store.connections = [moved, connection('b')];
      await state.checkStore();
      await settle();
      assert.deepEqual(shown(), ['a moved disconnected', 'b connected orders']);
      assert.deepEqual(clients.calls, ['close a']);
    });

    it('closes what was removed', async () => {
      const { store, clients, state, shown } = await connected();
      store.connections = [connection('b')];
      await state.checkStore();
      assert.deepEqual(shown(), ['b connected orders']);
      assert.deepEqual(clients.calls, ['close a']);
    });

    it('stays connected if only the name is new', async () => {
      const { store, clients, state, shown } = await connected();
      store.connections = [{ ...connection('a'), name: 'renamed' }, connection('b')];
      await state.checkStore();
      assert.deepEqual(shown(), ['renamed connected users', 'b connected orders']);
      assert.deepEqual(clients.calls, []);
    });

    it('reads the new database on a refresh', async () => {
      const { store, state, shown } = await connected();
      store.connections = [moved, connection('b')];
      await state.refresh();
      assert.deepEqual(shown(), ['a moved connecting', 'b connected orders']);
      await settle();
      assert.deepEqual(shown(), ['a moved connected users', 'b connected orders']);
    });

    it('does not roll back a transaction that is open here', async () => {
      const { store, clients, state, shown } = await connected();
      clients.transactions = 1;
      store.connections = [moved, connection('b')];
      await state.checkStore();
      assert.deepEqual(shown(), ['a moved connected users', 'b connected orders']);
      assert.deepEqual(clients.calls, []);

      clients.transactions = 0;
      clients.add('a', async () => schemas('elsewhere'));
      await clients.getClient('a');
      await settle();
      assert.deepEqual(shown(), ['a moved connected elsewhere', 'b connected orders']);
    });
  });
});
