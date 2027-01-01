import { strict as assert } from 'assert';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionContext, Memento } from 'vscode';
import { StubPanel, dialogs, lists, panels, picks, resetVsCode } from './helpers/vscode';
import { StubUri, Workbench } from './helpers/workbench';
import { ConsoleManager } from '../src/console/consoleManager';
import type { DatabaseClient } from '../src/db/client';
import type { DbClientManager } from '../src/db/clientManager';
import type { ConnectionStore } from '../src/state/connectionStore';
import { QueryHistoryStore } from '../src/state/queryHistoryStore';
import type { SchemaCache } from '../src/state/schemaCache';
import type { ConnectionMeta } from '../src/types';
import { TestDatabase, createSqliteDatabase, setUp } from './helpers/databases';

const DEV = '$(database) Dev';
const SHOP = '$(database) Shop';
const ENDLESS = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';

function memento(): Memento {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void values.set(key, value),
  } as Memento;
}

/** Waits until `check` no longer throws. */
async function eventually(check: () => void | Promise<void>): Promise<void> {
  for (let left = 100; left > 0; left -= 1) {
    try {
      return await check();
    } catch {
      await delay(20);
    }
  }
  return check();
}

describe('ConsoleManager', function () {
  this.timeout(15_000);
  let database: TestDatabase;
  let client: DatabaseClient;
  let workbench: Workbench;
  let manager: ConsoleManager;
  let connections: ConnectionMeta[];
  /** Whether the connections have a client, and how often one was asked for. */
  let clients: { connected: boolean; asked: number };

  beforeEach(async () => {
    resetVsCode();
    workbench = new Workbench();
    database = await createSqliteDatabase();
    client = await database.open();
    await setUp(
      client,
      `CREATE TABLE hits (n INTEGER);
       INSERT INTO hits VALUES (0);
       CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
       INSERT INTO users VALUES (1, 'ann'), (2, 'bob'), (3, 'cyd');`,
    );
    const file = { type: 'sqlite', filePath: database.filePath };
    connections = [
      { id: 'dev', name: 'Dev', ...file },
      { id: 'shop', name: 'Shop', ...file, environment: 'prod', readOnly: false },
    ] as ConnectionMeta[];
    const context = {
      workspaceState: memento(),
      globalState: memento(),
      extensionUri: StubUri.file('/extension'),
    } as unknown as ExtensionContext;
    clients = { connected: true, asked: 0 };
    manager = new ConsoleManager(
      context,
      {
        listConnections: async () => connections,
        getConnection: async (id: string) => connections.find((connection) => connection.id === id),
      } as unknown as ConnectionStore,
      {
        hasClient: () => clients.connected,
        getClient: async () => {
          clients.asked += 1;
          return client;
        },
      } as unknown as DbClientManager,
      new QueryHistoryStore(context),
      { invalidate: () => undefined, schemas: async () => [], columns: async () => [] } as unknown as SchemaCache,
    );
  });

  afterEach(async () => {
    manager.dispose();
    await database.cleanUp();
  });

  /** Opens a document that runs on a connection. */
  const openOn = async (connection: string, path: string, sql: string) => {
    const uri = workbench.open(path, sql);
    picks.push(connection);
    await workbench.run('bindSqlDocument');
    return uri;
  };
  const panelOf = (name: string): StubPanel => panels.findLast(({ title }) => title === `Results: ${name}`)!;
  /** Statements that ran for a document, as its results panel lists them. */
  const resultsOf = (name: string): string[] => {
    const panel = panelOf(name);
    panel?.receive({ kind: 'ready', requestId: 'ready' });
    const event = panel?.sent.findLast(({ kind }) => kind === 'queryResults');
    return (event?.results ?? []).map(({ sql }: { sql: string }) => sql);
  };
  const hits = async () => {
    const { rows } = await client.queryTableRows({ schema: 'main', table: 'hits', page: 0, pageSize: 1 }, 'table');
    return rows[0].values.n;
  };

  describe('running', () => {
    it('asks for a connection when the menu of the view opens a query', async () => {
      picks.push(DEV);
      await workbench.run('newQuery', { whatever: 'VS Code passes along' });
      assert.deepEqual(lists, [[DEV, SHOP]]);
      assert.equal(await workbench.headline(workbench.activeUri!), DEV);
    });

    it('runs the statement of the lens, not its neighbour on the same line', async () => {
      const uri = await openOn(DEV, '/a.sql', "UPDATE hits SET n = 1;SELECT 'harmless';");
      const [, second] = await workbench.runLenses(uri);
      await workbench.run('runSqlStatement', second);
      assert.deepEqual(resultsOf('a.sql'), ["SELECT 'harmless'"]);
      assert.equal(await hits(), 0);
    });

    it('runs every selection, also from the context menu', async () => {
      const uri = await openOn(DEV, '/a.sql', 'SELECT 1; SELECT 2; SELECT 3;');
      workbench.select([20, 28], [0, 8]);
      await workbench.run('runSqlStatement', uri);
      assert.deepEqual(resultsOf('a.sql'), ['SELECT 1', 'SELECT 3']);
    });

    it('acts on the document whose button was clicked, not on the one with the focus', async () => {
      const left = await openOn(DEV, '/left.sql', "SELECT 'left'");
      await openOn(DEV, '/right.sql', 'BEGIN; UPDATE hits SET n = 1;');
      await workbench.run('runSqlDocument');
      await workbench.run('runSqlDocument', left, { groupId: 0 });
      assert.deepEqual(resultsOf('left.sql'), ["SELECT 'left'"]);

      await workbench.run('commitTransaction', left);
      assert.deepEqual(
        dialogs.shown.map(({ message }) => message),
        ['"left.sql" has no transaction open.'],
      );
      await workbench.run('rollbackTransaction');
      assert.equal(await hits(), 0);
    });

    it('follows the row limit setting until one is chosen in the panel', async () => {
      await openOn(DEV, '/a.sql', 'SELECT * FROM users');
      const rows = async () => {
        await workbench.run('runSqlDocument');
        resultsOf('a.sql');
        return panelOf('a.sql').sent.findLast(({ kind }) => kind === 'queryResults')!.results[0].rowCount;
      };
      assert.equal(await rows(), 3);
      workbench.settings['query.rowLimit'] = 2;
      assert.equal(await rows(), 2);
      panelOf('a.sql').receive({ kind: 'setRowLimit', rowLimit: 1, requestId: 'limit' });
      assert.equal(await rows(), 1);
    });
  });

  describe('results panel', () => {
    const sentBy = (panel: StubPanel, wanted: string) => panel.sent.filter(({ kind }) => kind === wanted);

    it('gets its results again when it starts anew, with the edits made since', async () => {
      await openOn(DEV, '/a.sql', 'SELECT * FROM users');
      await workbench.run('runSqlDocument');
      const panel = panelOf('a.sql');
      panel.receive({ kind: 'ready', requestId: 'first' });
      const [{ runId }] = sentBy(panel, 'queryResults');
      const edits = [{ rowIndex: 1, changes: { 1: 'BOB' } }];
      panel.receive({ kind: 'applyEdits', runId, resultIndex: 0, edits, requestId: 'edit' });
      await eventually(() => assert.equal(sentBy(panel, 'editsApplied').length, 1));

      panel.receive({ kind: 'ready', requestId: 'second' });
      const shown = sentBy(panel, 'queryResults');
      assert.equal(shown.length, 2);
      assert.equal(shown[1].runId, runId);
      assert.deepEqual(shown[1].results[0].rows, [
        [1, 'ann'],
        [2, 'BOB'],
        [3, 'cyd'],
      ]);
    });

    it('takes back edits that were rolled back', async () => {
      await openOn(DEV, '/a.sql', 'BEGIN; SELECT * FROM users');
      await workbench.run('runSqlDocument');
      const panel = panelOf('a.sql');
      panel.receive({ kind: 'ready', requestId: 'first' });
      const [{ runId, results }] = sentBy(panel, 'queryResults');
      const resultIndex = results.length - 1;
      const edits = [{ rowIndex: 1, changes: { 1: 'BOB' } }];
      panel.receive({ kind: 'applyEdits', runId, resultIndex, edits, requestId: 'edit' });
      await eventually(() => assert.equal(sentBy(panel, 'editsApplied').length, 1));

      await workbench.run('rollbackTransaction');
      const [, takenBack] = sentBy(panel, 'editsApplied');
      assert.equal(takenBack.rows[0].rowIndex, 1);
      assert.deepEqual(Object.values(takenBack.rows[0].changes), ['bob']);
    });

    it('asks before a run replaces edits that are not saved', async () => {
      await openOn(DEV, '/a.sql', 'SELECT * FROM users');
      await workbench.run('runSqlDocument');
      const panel = panelOf('a.sql');
      panel.receive({ kind: 'ready', requestId: 'first' });
      panel.receive({ kind: 'stagedEdits', count: 2, requestId: 'staged' });

      await workbench.run('runSqlDocument');
      assert.deepEqual(dialogs.shown.at(-1)?.message, 'Discard 2 unsaved changes?');
      assert.equal(sentBy(panel, 'queryResults').length, 1);

      dialogs.answer = () => 'Discard and Run';
      await workbench.run('runSqlDocument');
      assert.equal(sentBy(panel, 'queryResults').length, 2);
    });

    /** Runs until `finish` is called. */
    const runSlowly = async (path: string) => {
      const uri = await openOn(DEV, path, 'SELECT 1');
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const openSession = client.openSession.bind(client);
      client.openSession = async (options) => {
        await finished;
        return openSession(options);
      };
      const running = workbench.run('runSqlDocument');
      await eventually(() => assert.equal(panels.length, 1));
      return { uri, running, finish };
    };

    it('opens again with the outcome when it was closed while the query ran', async () => {
      const { running, finish } = await runSlowly('/a.sql');
      panels[0].close();
      finish();
      await running;
      assert.deepEqual(resultsOf('a.sql'), ['SELECT 1']);
    });

    it('stays closed when the document was closed too', async () => {
      const { uri, running } = await runSlowly('/a.sql');
      panels[0].close();
      workbench.close(uri);
      await running;
      assert.equal(panels.length, 1);
    });

    it('stays closed when the connection was removed', async () => {
      const { running, finish } = await runSlowly('/a.sql');
      panels[0].close();
      connections.splice(0);
      await manager.connectionChanged('dev');
      finish();
      await running;
      assert.equal(panels.length, 1);
    });

    it('offers to cancel what is still running', async () => {
      await openOn(
        DEV,
        '/a.sql',
        ENDLESS,
      );
      const running = workbench.run('runSqlDocument');
      await eventually(() => assert.equal(panels.length, 1));
      dialogs.answer = () => 'Cancel Query';
      await workbench.run('runSqlDocument');
      await running;
      assert.deepEqual(dialogs.shown[0].items, ['Cancel Query']);
    });

    it('leaves a later run alone when that offer is answered late', async () => {
      const { uri, running, finish } = await runSlowly('/a.sql');
      let answer!: (choice: string) => void;
      dialogs.answer = () => new Promise((resolve) => (answer = resolve));
      const asking = workbench.run('runSqlDocument');
      await eventually(() => assert.equal(dialogs.shown.length, 1));
      finish();
      await running;

      panels[0].receive({ kind: 'ready', requestId: 'ready' });
      workbench.edit(uri, ENDLESS);
      const later = workbench.run('runSqlDocument');
      const isRunning = () => sentBy(panels[0], 'consoleState').at(-1)?.running;
      await eventually(() => assert.equal(isRunning(), true));
      answer('Cancel Query');
      await asking;
      await delay(200);
      assert.equal(isRunning(), true);

      panels[0].receive({ kind: 'cancelQuery', requestId: 'cancel' });
      await later;
      assert.equal(isRunning(), false);
    });

    it('does not connect again after a run that ended with its connection', async () => {
      const { running, finish } = await runSlowly('/a.sql');
      clients = { connected: false, asked: 0 };
      finish();
      await running;
      assert.equal(clients.asked, 0);
    });
  });

  describe('a document that gets another name', () => {
    const goesOnAs = async (uri: StubUri) => {
      await eventually(async () => assert.equal(await workbench.headline(uri), DEV));
      await workbench.run('commitTransaction', uri);
      assert.equal(await hits(), 7);
      assert.deepEqual(dialogs.shown, []);
    };

    it('keeps its connection when it was untitled, also when it was empty', async () => {
      for (const [path, sql] of [
        ['/full.sql', 'SELECT 1'],
        ['/empty.sql', ''],
      ]) {
        await manager.newQuery('dev', sql);
        const untitled = workbench.activeUri!;
        const saved = workbench.saveAs(untitled, path);
        await eventually(async () => assert.equal(await workbench.headline(saved), DEV));
        assert.match(await workbench.headline(untitled), /Select OpenVSDB connection/);
      }
    });

    it('keeps its connection when it is saved without formatting', async () => {
      await manager.newQuery('dev', 'SELECT 1');
      const saved = workbench.saveAs(workbench.activeUri!, '/a.sql', { formats: false });
      await eventually(async () => assert.equal(await workbench.headline(saved), DEV));
    });

    it('takes its open transaction along to a Save As, and leaves the original its connection', async () => {
      const original = await openOn(DEV, '/a.sql', 'BEGIN; UPDATE hits SET n = 7;');
      await workbench.run('runSqlDocument');
      await goesOnAs(workbench.saveAs(original, '/copy.sql'));
      assert.equal(await workbench.headline(original), DEV);
    });

    it('takes its open transaction along when it is renamed', async () => {
      const original = await openOn(DEV, '/a.sql', 'BEGIN; UPDATE hits SET n = 7;');
      await workbench.run('runSqlDocument');
      await goesOnAs(workbench.rename(original, '/b.sql'));
      assert.match(await workbench.headline(original), /Select OpenVSDB connection/);
    });

    it('is not taken for another one with the same text', async () => {
      const twin = workbench.open('/twin.sql', 'SELECT 1');
      const original = await openOn(DEV, '/a.sql', 'SELECT 1');
      workbench.close(original);
      await delay(500);
      assert.match(await workbench.headline(twin), /Select OpenVSDB connection/);
      assert.equal(await workbench.headline(original), DEV);
    });
  });

  describe('with a transaction open', () => {
    it('is asked about when an untitled document is saved because its tab closes', async () => {
      await manager.newQuery('dev', 'BEGIN; UPDATE hits SET n = 9;');
      await workbench.run('runSqlDocument');
      dialogs.answer = () => 'Commit';
      const saved = workbench.saveAs(workbench.activeUri!, '/a.sql', { opens: false });
      await eventually(async () => assert.equal(await hits(), 9));
      assert.equal(dialogs.shown[0].message, '"a.sql" was closed with a transaction open.');
      assert.equal(await workbench.headline(saved), DEV);
    });

    it('does not commit with Enter when a document on production is closed', async () => {
      const uri = await openOn(SHOP, '/a.sql', 'BEGIN; UPDATE hits SET n = 9;');
      picks.push('$(warning) Run on Production');
      await workbench.run('runSqlDocument');
      workbench.close(uri);
      await eventually(() => assert.equal(dialogs.shown.length, 1));
      assert.deepEqual(dialogs.shown[0].items, ['Roll Back', 'Commit on PRODUCTION']);
      assert.match(dialogs.shown[0].detail ?? '', /on PRODUCTION "Shop" .* rolled back unless you commit/);
      assert.equal(await hits(), 0);
    });

    it('is rolled back when the connection is removed, and its document is free for another', async () => {
      const uri = await openOn(DEV, '/a.sql', 'BEGIN; UPDATE hits SET n = 5;');
      await workbench.run('runSqlDocument');
      const [removed] = connections.splice(0, 1);
      await manager.connectionChanged('dev');
      await eventually(async () => assert.equal(await hits(), 0));
      connections.push(removed);
      assert.match(await workbench.headline(uri), /Select OpenVSDB connection/);
      await workbench.run('commitTransaction');
      assert.equal(dialogs.shown.at(-1)?.message, 'No transaction is open.');
    });

    it('stays as it is when the question about changing the connection is dismissed', async () => {
      const uri = await openOn(DEV, '/a.sql', 'BEGIN; UPDATE hits SET n = 3;');
      await workbench.run('runSqlDocument');
      picks.push(SHOP);
      await workbench.run('bindSqlDocument');
      assert.equal(dialogs.shown[0].message, '"a.sql" has a transaction open.');
      assert.equal(await workbench.headline(uri), DEV);
      await workbench.run('commitTransaction');
      assert.equal(await hits(), 3);
    });
  });
});
