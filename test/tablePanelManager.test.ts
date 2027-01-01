import { strict as assert } from 'assert';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { StubPanel, dialogs, panels, resetVsCode } from './helpers/vscode';
import { DatabaseClient, RowConflictError } from '../src/db/client';
import { RowUpdate, TableInfo, TableQuery, TableQueryResult, UpdateRowsRequest } from '../src/types';
import { TablePanelManager } from '../src/webview/tablePanelManager';
import { TestDatabase, createSqliteDatabase, setUp } from './helpers/databases';

/** A query the test answers when it wants to. */
interface PendingQuery {
  query: TableQuery;
  signal: AbortSignal;
  answer(rows?: number): Promise<void>;
  fail(error: Error): Promise<void>;
}

/** Lets everything that can go on without the test go on. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await nextTurn();
  }
}

const update = (id: number, name: string): RowUpdate => ({
  key: { kind: 'primary', values: { id } },
  changes: { name },
  original: { name: 'before' },
});

describe('TablePanelManager', () => {
  let queries: PendingQuery[];
  let counts: number;
  let countRows: () => Promise<number | undefined>;
  let updateRows: (request: UpdateRowsRequest) => Promise<void>;
  let manager: TablePanelManager;

  beforeEach(() => {
    resetVsCode();
    queries = [];
    counts = 0;
    countRows = async () => 300;
    updateRows = async () => undefined;

    const info = (query: TableQuery): TableInfo => ({
      schema: query.schema,
      name: query.table,
      objectType: 'table',
      columns: [],
      writableKey: { kind: 'primary', columns: ['id'] },
      readOnly: false,
    });
    const client: Partial<DatabaseClient> = {
      dialect: 'sqlite',
      queryTableRows: (query, _type, signal) =>
        new Promise<TableQueryResult>((resolve, reject) => {
          queries.push({
            query,
            signal: signal!,
            answer: async (count = query.pageSize) => {
              const row = (index: number) => ({ key: null, values: { id: query.page * query.pageSize + index } });
              const rows = Array.from({ length: count }, (_, index) => row(index));
              resolve({ info: info(query), rows, page: query.page, pageSize: query.pageSize });
              await settle();
            },
            fail: async (error) => {
              reject(error);
              await settle();
            },
          });
        }),
      countTableRows: () => {
        counts += 1;
        return countRows();
      },
      getRelations: async () => ({ references: [], referencedBy: [] }),
      updateRows: (request) => updateRows(request),
    };
    manager = managerFor(client);
  });

  const managerFor = (client: Partial<DatabaseClient>) =>
    new TablePanelManager(
      { extensionUri: { path: '/extension' } } as never,
      { getConnection: async () => ({ id: 'shop', name: 'Shop' }) } as never,
      { getClient: async () => client } as never,
    );

  /** Open a table and have its page say it is there, as a webview does. */
  async function openTable(name = 'books', schema = 'main'): Promise<StubPanel> {
    await manager.openTable({ connectionId: 'shop', schema, objectName: name, objectType: 'table', pageSize: 50 });
    const panel = panels.at(-1)!;
    panel.receive({ kind: 'ready', requestId: 'ready' });
    await settle();
    return panel;
  }

  async function openLoadedTable(name?: string): Promise<StubPanel> {
    const panel = await openTable(name);
    await queries.at(-1)!.answer();
    return panel;
  }

  async function send(panel: StubPanel, message: Record<string, unknown>): Promise<void> {
    panel.receive(message);
    await settle();
  }

  const shown = (panel: StubPanel) =>
    panel.sent
      .filter(({ kind }) => kind === 'tableData')
      .map(({ requestId, page, where, background }) => ({ requestId, page, where, background }));

  const sentKinds = (panel: StubPanel) => panel.sent.map(({ kind }) => kind);

  describe('loading', () => {
    it('lets a refresh wait for the view the user asked for, then refreshes that one', async () => {
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'filter', page: 0, pageSize: 50, where: 'a = 1' });
      void manager.refreshConnection('shop');
      void manager.refreshConnection('shop');
      await settle();
      assert.equal(queries.length, 2);
      assert.equal(queries[1].signal.aborted, false);

      await queries[1].answer();
      assert.equal(queries.length, 3, 'one refresh is enough for both');
      await queries[2].answer();
      assert.deepEqual(shown(panel).slice(1), [
        { requestId: 'filter', page: 0, where: 'a = 1', background: false },
        { requestId: undefined, page: 0, where: 'a = 1', background: true },
      ]);
    });

    it('lets a refresh wait for the first rows, too', async () => {
      const panel = await openTable();
      void manager.refreshConnection('shop');
      await settle();
      await queries[0].answer();
      assert.equal(shown(panel)[0].background, false);
    });

    it('refreshes the old view when the one asked for fails', async () => {
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'filter', page: 0, pageSize: 50, where: 'nope = 1' });
      void manager.refreshConnection('shop');
      await queries[1].fail(new Error('no such column: nope'));
      const error = panel.sent.find(({ kind }) => kind === 'error');
      assert.equal(error?.requestId, 'filter');
      await queries[2].answer();
      assert.deepEqual(shown(panel).at(-1), { requestId: undefined, page: 0, where: undefined, background: true });
    });

    it('stops a load the user no longer waits for, and ignores its answer', async () => {
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'second', page: 1, pageSize: 50 });
      await send(panel, { kind: 'queryTableRows', requestId: 'third', page: 2, pageSize: 50 });
      assert.equal(queries[1].signal.aborted, true);
      await queries[2].answer();
      await queries[1].answer();
      assert.deepEqual(
        shown(panel).map(({ requestId }) => requestId),
        ['ready', 'third'],
      );
    });

    it('starts a refresh again when more changes while it reads', async () => {
      const panel = await openLoadedTable();
      void manager.refreshConnection('shop');
      await settle();
      void manager.refreshConnection('shop');
      await settle();
      assert.equal(queries[1].signal.aborted, true);
      await queries[2].answer();
      assert.equal(shown(panel).length, 2);
    });

    it('refreshes what is on its way, not what is left behind', async () => {
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'second', page: 1, pageSize: 50 });
      await send(panel, { kind: 'refreshTable', requestId: 'refresh' });
      await queries.at(-1)!.answer();
      assert.deepEqual(shown(panel).at(-1), { requestId: 'refresh', page: 1, where: undefined, background: false });
    });

    it('stops loading when the tab is closed', async () => {
      const panel = await openTable();
      panel.close();
      assert.equal(queries[0].signal.aborted, true);
      await queries[0].answer();
      assert.deepEqual(sentKinds(panel), []);
    });

    it('goes to the last page when the one asked for is gone, and says when that fails', async () => {
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'far', page: 9, pageSize: 50 });
      await queries[1].answer(0);
      assert.equal(queries[2].query.page, 5);
      await queries[2].fail(new Error('Connection lost.'));
      const { kind, requestId } = panel.sent.at(-1)!;
      assert.deepEqual({ kind, requestId }, { kind: 'error', requestId: 'far' });
    });

    it('says on every page that counting took too long', async () => {
      countRows = async () => undefined;
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'second', page: 1, pageSize: 50 });
      await queries[1].answer();
      assert.deepEqual(sentKinds(panel), ['tableData', 'tableCount', 'tableData', 'tableCount']);
      assert.equal(counts, 1);
    });
  });

  describe('changes', () => {
    it('keeps the page the user asked for while a change was being saved', async () => {
      let saved = () => {};
      updateRows = () => new Promise((resolve) => (saved = resolve));
      const panel = await openLoadedTable();
      const payload = { schema: 'main', table: 'books', updates: [update(1, 'after')] };
      await send(panel, { kind: 'updateRows', requestId: 'save', payload });
      await send(panel, { kind: 'queryTableRows', requestId: 'second', page: 1, pageSize: 50 });
      saved();
      await settle();
      await queries[1].answer();
      await queries[2].answer();
      assert.deepEqual(
        shown(panel).slice(1).map(({ requestId, page }) => ({ requestId, page })),
        [
          { requestId: 'second', page: 1 },
          { requestId: undefined, page: 1 },
        ],
      );
    });

    it('refreshes the other tables of the connection, which may have changed along', async () => {
      const books = await openLoadedTable('books');
      const reviews = await openLoadedTable('reviews');
      const payload = { schema: 'main', table: 'books', updates: [update(1, 'after')] };
      await send(books, { kind: 'updateRows', requestId: 'save', payload });
      assert.deepEqual(queries.slice(2).map(({ query }) => query.table).sort(), ['books', 'reviews']);
      await queries[2].answer();
      await queries[3].answer();
      assert.equal(shown(reviews).length, 2);
    });

    it('names the row whose edits were refused', async () => {
      const refused = update(2, 'x').key;
      updateRows = async () => {
        throw new RowConflictError('Row id = 2 no longer exists.', refused);
      };
      const panel = await openLoadedTable();
      const payload = { schema: 'main', table: 'books', updates: [update(2, 'x')] };
      await send(panel, { kind: 'updateRows', requestId: 'save', payload });
      assert.deepEqual(panel.sent.at(-1)?.refused, refused);
    });
  });

  describe('edits that are not saved yet', () => {
    const edits = [update(1, 'one'), update(2, 'two')];
    const stage = (panel: StubPanel) => send(panel, { kind: 'stagedEdits', requestId: 'edits', edits });
    const restored = (panel: StubPanel) => panel.sent.find(({ kind }) => kind === 'stagedEdits')?.edits;

    it('come back when the page starts anew', async () => {
      const panel = await openLoadedTable();
      await stage(panel);
      assert.equal(restored(panel), undefined);
      await send(panel, { kind: 'ready', requestId: 'again' });
      assert.deepEqual(restored(panel), edits);
    });

    it('are marked in the title', async () => {
      const panel = await openLoadedTable();
      await stage(panel);
      assert.equal(panel.title, '● Shop: main.books');
      await send(panel, { kind: 'stagedEdits', requestId: 'none', edits: [] });
      assert.equal(panel.title, 'Shop: main.books');
    });

    it('are asked about when the tab is closed, and return with it', async () => {
      dialogs.answer = () => 'Reopen';
      const panel = await openLoadedTable();
      await send(panel, { kind: 'queryTableRows', requestId: 'second', page: 1, pageSize: 50 });
      await queries.at(-1)!.answer();
      await stage(panel);
      panel.close();
      await settle();
      assert.deepEqual(dialogs.shown.map(({ message, items }) => [message, ...items]), [
        ['main.books was closed with 2 unsaved changes.', 'Reopen', 'Discard'],
      ]);

      const reopened = panels[1];
      await send(reopened, { kind: 'ready', requestId: 'ready' });
      assert.deepEqual(restored(reopened), edits);
      assert.equal(queries.at(-1)!.query.page, 1);
    });

    it('are kept when the question is dismissed', async () => {
      const panel = await openLoadedTable();
      await stage(panel);
      panel.close();
      await settle();
      assert.equal(panels.length, 2);
    });

    it('go only when the user says so', async () => {
      dialogs.answer = () => 'Discard';
      const panel = await openLoadedTable();
      await stage(panel);
      panel.close();
      await settle();
      assert.equal(panels.length, 1);
    });

    it('go to the tab that was opened while the question was on screen', async () => {
      let answer = (_: string) => {};
      dialogs.answer = () => new Promise((resolve) => (answer = resolve));
      const panel = await openLoadedTable();
      await stage(panel);
      panel.close();
      await settle();
      const second = await openLoadedTable();
      answer('Reopen');
      await settle();
      assert.equal(panels.length, 2);
      assert.deepEqual(restored(second), edits);
    });

    it('are not asked about when closing overtakes the answer to saving them', async () => {
      let saved = () => {};
      updateRows = () => new Promise((resolve) => (saved = resolve));
      const panel = await openLoadedTable();
      await stage(panel);
      const payload = { schema: 'main', table: 'books', updates: edits };
      await send(panel, { kind: 'updateRows', requestId: 'save', payload });
      panel.close();
      await settle();
      assert.equal(dialogs.shown.length, 0);
      saved();
      await settle();
      assert.equal(dialogs.shown.length, 0);
    });

    it('are asked about with the reason when that saving fails', async () => {
      let failed = (_: Error) => {};
      updateRows = () => new Promise((_, reject) => (failed = reject));
      const panel = await openLoadedTable();
      await stage(panel);
      const payload = { schema: 'main', table: 'books', updates: edits };
      await send(panel, { kind: 'updateRows', requestId: 'save', payload });
      panel.close();
      failed(new Error('Row id = 2 no longer exists.'));
      await settle();
      assert.equal(dialogs.shown[0].detail, 'Row id = 2 no longer exists.');
    });

    it('can be counted before their connection is removed, which asks nothing more', async () => {
      const panel = await openLoadedTable();
      await stage(panel);
      assert.equal(manager.unsavedChanges('shop'), 2);
      assert.equal(manager.unsavedChanges('other'), 0);
      manager.closeConnectionPanels('shop');
      await settle();
      assert.equal(dialogs.shown.length, 0);
    });
  });

  describe('duplicating a row', () => {
    let database: TestDatabase;
    let client: DatabaseClient;

    beforeEach(async () => {
      database = await createSqliteDatabase();
      client = await database.open();
      await setUp(
        client,
        `CREATE TABLE codes (code TEXT PRIMARY KEY, name TEXT);
         CREATE TABLE pairs (a INTEGER, b INTEGER, note TEXT, PRIMARY KEY (a, b));
         CREATE TABLE numbered (id INTEGER PRIMARY KEY, "constructor" TEXT, "__proto__" TEXT);
         CREATE TABLE guids (id TEXT PRIMARY KEY, name TEXT);
         CREATE TRIGGER new_guid AFTER INSERT ON guids WHEN NEW.id IS NULL BEGIN UPDATE guids SET id = 'g' || NEW.rowid WHERE rowid = NEW.rowid; END;
         INSERT INTO guids (name) VALUES ('one');
         INSERT INTO codes VALUES ('x', 'one');
         INSERT INTO pairs VALUES (1, 2, 'n');
         INSERT INTO numbered VALUES (1, 'red', 'p');`,
      );
      manager = managerFor(client);
    });

    afterEach(() => database.cleanUp());

    async function duplicate(table: string): Promise<{ answer?: string; rows: unknown[] }> {
      const query = { schema: 'main', table, page: 0, pageSize: 10 };
      const [row] = (await client.queryTableRows(query, 'table')).rows;
      const panel = await openTable(table);
      panel.receive({ kind: 'duplicateRow', requestId: 'copy', row });
      const answered = () => panel.sent.find(({ requestId }) => requestId === 'copy');
      while (!answered()) {
        await settle();
      }
      const { rows } = await client.queryTableRows(query, 'table');
      return { answer: answered()?.message, rows: rows.map(({ values }) => Object.values(values)) };
    }

    it('refuses a copy that would get no key', async () => {
      const codes = await duplicate('codes');
      assert.match(codes.answer ?? '', /Enter a value for "code"/);
      assert.equal(codes.rows.length, 1);
      assert.match((await duplicate('pairs')).answer ?? '', /Enter a value for "a"/);
    });

    it('leaves the key to a trigger that fills it in', async () => {
      assert.deepEqual((await duplicate('guids')).rows, [['g1', 'one'], ['g2', 'one']]);
    });

    it('copies the rest of a row that is numbered, whatever its columns are called', async () => {
      const { answer, rows } = await duplicate('numbered');
      assert.equal(answer, 'Row duplicated.');
      assert.deepEqual(rows, [
        [1, 'red', 'p'],
        [2, 'red', 'p'],
      ]);
    });
  });
});
