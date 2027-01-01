import { strict as assert } from 'assert';
import type { ExtensionContext, WebviewView } from 'vscode';
import { answerPicks, notifications } from './helpers/explorer';
import { dialogs, resetVsCode } from './helpers/vscode';
import { DbClientManager } from '../src/db/clientManager';
import { EnvSuggestions } from '../src/laravel/envSuggestions';
import { ConsoleManager } from '../src/console/consoleManager';
import { ConnectionStore } from '../src/state/connectionStore';
import { ConnectionInput, ConnectionMeta } from '../src/types';
import { ExplorerViewProvider } from '../src/webview/explorerPanel';
import { SidebarExtensionEvent } from '../src/webview/protocol';
import { TablePanelManager } from '../src/webview/tablePanelManager';
import { createSqliteDatabase, mysqlTarget, setUp, testDatabases } from './helpers/databases';
import { fakeTrust } from './helpers/sshServer';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('ExplorerViewProvider', () => {
  let connections: ConnectionMeta[];
  let sent: SidebarExtensionEvent[];
  let send: (message: Record<string, unknown>) => Promise<void>;
  let manager: DbClientManager;

  let unsaved: number;

  const open = (clients: DbClientManager) => {
    const store = {
      listConnections: async () => connections,
      getConnection: async (id: string) => connections.find((connection) => connection.id === id),
      listFolders: async () => [],
      upsertConnection: async (input: ConnectionInput) => {
        const saved = { ...input, id: input.id ?? 'new' } as ConnectionMeta;
        connections = [...connections.filter(({ id }) => id !== saved.id), saved];
        return saved;
      },
    } as unknown as ConnectionStore;
    const quiet = {
      connectionChanged: async () => undefined,
      databaseChanged: () => undefined,
      refreshConnection: async () => undefined,
      unsavedChanges: () => unsaved,
      list: async () => [],
    };
    const explorer = new ExplorerViewProvider(
      { extensionUri: { path: '/extension' } } as unknown as ExtensionContext,
      store,
      clients,
      quiet as unknown as TablePanelManager,
      quiet as unknown as ConsoleManager,
      quiet as unknown as EnvSuggestions,
      fakeTrust(true),
    );
    explorer.resolveWebviewView({
      webview: {
        asWebviewUri: (uri: unknown) => uri,
        onDidReceiveMessage: (handler: typeof send) => {
          send = handler;
          return { dispose: () => undefined };
        },
        postMessage: async (event: SidebarExtensionEvent) => void sent.push(event),
      },
      onDidDispose: () => ({ dispose: () => undefined }),
    } as unknown as WebviewView);
    return explorer;
  };

  beforeEach(() => {
    resetVsCode();
    notifications.length = 0;
    connections = [];
    sent = [];
    unsaved = 0;
  });
  afterEach(() => manager?.disposeAll());

  it('answers a save at once, whatever the server does', async () => {
    const silent = {
      hasClient: () => false,
      getClient: () => new Promise(() => undefined),
      invalidate: async () => undefined,
      openTransactionCount: () => 0,
    } as unknown as DbClientManager;
    open(silent);
    void send({ kind: 'saveConnection', mode: 'add', connection: { type: 'sqlite', name: 'Shop', filePath: '/x' }, requestId: 'r' });
    await settle();
    const last = sent.at(-1);
    assert.deepEqual(last?.kind === 'state' && last.tree.map(({ name, status }) => [name, status]), [['Shop', 'connecting']]);
    assert.ok(sent.some(({ kind }) => kind === 'connectionSaved'));

    void send({ kind: 'refreshTree', requestId: 'r' });
    sent.length = 0;
    await settle();
    assert.equal(sent.at(-1)?.kind, 'state');
  });

  it('says what removing a connection would lose', async () => {
    connections = [{ id: 'shop', name: 'Shop', type: 'sqlite', filePath: '/x' } as ConnectionMeta];
    open({ hasClient: () => false, openTransactionCount: () => 0 } as unknown as DbClientManager);
    const ask = async () => {
      await send({ kind: 'removeConnection', connectionId: 'shop', requestId: 'r' });
      const { message, detail } = dialogs.shown.at(-1)!;
      return [message, detail];
    };
    assert.deepEqual(await ask(), ['Remove connection "Shop"?', undefined]);
    unsaved = 2;
    assert.deepEqual(await ask(), ['Remove connection "Shop"?', '2 unsaved changes in its open tables will be lost.']);
  });

  describe('importing', () => {
    let database: Awaited<ReturnType<typeof createSqliteDatabase>>;

    beforeEach(async () => {
      database = await createSqliteDatabase();
      const client = await database.open();
      await setUp(client, 'CREATE TABLE a (id INTEGER PRIMARY KEY)');
      connections = [{ id: 's', name: 'Shop', type: 'sqlite', filePath: database.filePath }];
      manager = new DbClientManager({ getConnection: async () => connections[0] } as unknown as ConnectionStore, fakeTrust(true));
      open(manager);
      dialogs.answer = () => 'Run';
    });
    afterEach(() => database.cleanUp());

    const importing = async (script: string) => {
      answerPicks({ path: '/files/dump.sql', content: script });
      await send({ kind: 'importSql', connectionId: 's', requestId: 'r' });
    };

    it('names the database, and announces the outcome outside the sidebar', async () => {
      await importing('INSERT INTO a VALUES (1);\nINSERT INTO a VALUES (2);');
      assert.match(dialogs.shown[0].detail ?? '', new RegExp(`^Database: ${database.filePath}`));
      assert.deepEqual(notifications, [['info', 'Import finished: 2 statements, 2 rows affected.']]);
      assert.deepEqual(sent.filter(({ kind }) => kind === 'info' || kind === 'error'), []);
    });

    it('announces where and why it failed', async () => {
      await importing('INSERT INTO a VALUES (1);\nINSERT INTO a VALUES (1);');
      assert.deepEqual(notifications, [
        ['error', 'Import failed: dump.sql, line 2: UNIQUE constraint failed: a.id. Nothing was changed.'],
      ]);
    });

    it('says what a rollback could not undo', async function () {
      const mysql = testDatabases.find(({ name }) => name === 'MySQL');
      if (!mysql) {
        return this.skip();
      }
      const url = new URL(process.env.OPENVSDB_TEST_MYSQL!);
      const server = await mysql.create();
      try {
        await setUp(await server.open(), 'CREATE TABLE a (id INT PRIMARY KEY) ENGINE=MyISAM');
        connections = [{ id: 's', name: 'Shop', type: 'mysql', ...mysqlTarget(url) }];
        manager = new DbClientManager(
          { getConnection: async () => connections[0], getMySqlPassword: async () => url.password } as unknown as ConnectionStore,
          fakeTrust(true),
        );
        open(manager);

        await importing('INSERT INTO a VALUES (1);\nINSERT INTO a VALUES (1);');
        await importing('START TRANSACTION;\nINSERT INTO a VALUES (2);');
        const [failed, finished] = notifications.map(([, message]) => message);
        assert.match(failed, /line 2: Duplicate entry .* Its changes were undone, except in tables without transactions/);
        assert.match(finished, /that part was rolled back, except in tables without transactions/);
      } finally {
        await manager.disposeAll();
        await server.cleanUp();
      }
    });

    it('asks before a disconnect stops it', async () => {
      let release!: () => void;
      dialogs.answer = (message) =>
        message.startsWith('Run') ? new Promise((resolve) => (release = () => resolve(undefined))) : undefined;
      const running = importing('INSERT INTO a VALUES (1);');
      while (!release) {
        await settle();
      }
      await manager.getClient('s');
      await send({ kind: 'disconnectConnection', connectionId: 's', requestId: 'r' });
      assert.match(dialogs.shown.at(-1)!.message, /import or export is still running/);
      assert.equal(manager.hasClient('s'), true, 'the answer was no');
      release();
      await running;

      await send({ kind: 'disconnectConnection', connectionId: 's', requestId: 'r' });
      assert.equal(manager.hasClient('s'), false);
    });
  });
});
