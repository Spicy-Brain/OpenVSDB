// Fixture responder for the browser harness (see media/vscodeApi.js).
// Speaks the same message protocol as the extension host (src/webview/protocol.ts):
// each webview request maps to an array of extension events dispatched back.
// The table fixture is mutable, so edits/inserts/deletes behave like a live DB.
//
// Loaded before the webview bundle by the dev/*.html pages, which set
// window.__dbxSurface. Add ?prod, ?readonly (table), or ?single (query) to the
// address to see those states, and ?theme= (see theme.js) for another theme.
(() => {
  const FIRST = ['Ada', 'Grace', 'Alan', 'Edsger', 'Barbara', 'Donald', 'Margaret', 'Tony', 'Radia', 'Vint'];
  const LAST = ['Lovelace', 'Hopper', 'Turing', 'Dijkstra', 'Liskov', 'Knuth', 'Hamilton', 'Hoare', 'Perlman', 'Cerf'];
  const ROLES = ['Owner', 'Admin', 'Member', 'Viewer'];

  const column = (name, dataType, options = {}) => ({
    name,
    dataType,
    nullable: false,
    isPrimaryKey: false,
    isUniqueKey: false,
    isAutoIncrement: false,
    isGenerated: false,
    isBinary: false,
    isEditable: true,
    ...options,
  });

  const columns = [
    column('id', 'INTEGER', { isPrimaryKey: true, isUniqueKey: true, isAutoIncrement: true }),
    column('name', 'TEXT'),
    column('email', 'TEXT', { nullable: true, isUniqueKey: true }),
    column('role', 'TEXT', { defaultValue: "'Member'" }),
    column('account_id', 'INTEGER', { nullable: true }),
    column('active', 'tinyint(1)', { defaultValue: '1' }),
    column('score', 'double', { nullable: true }),
    // A dot and markup in a name must be shown as they are.
    column('meta.payload', 'json', { nullable: true }),
    column('created_at', 'datetime'),
    column('<b>notes</b>', 'TEXT', { nullable: true }),
    column('initials', 'TEXT', { nullable: true, isGenerated: true }),
  ];

  const relations = {
    references: [
      { constraint: 'fk_account', schema: 'main', table: 'accounts', columns: [{ local: 'account_id', foreign: 'id' }] },
    ],
    referencedBy: [
      { constraint: 'fk_events', schema: 'main', table: 'events', columns: [{ local: 'id', foreign: 'user_id' }] },
    ],
  };

  let nextId = 138;
  const rows = [];
  for (let i = 1; i <= 137; i += 1) {
    const first = FIRST[i % FIRST.length];
    const last = LAST[(i * 3) % LAST.length];
    rows.push({
      id: i,
      name: `${first} ${last}`,
      email: i % 9 === 0 ? null : `${first.toLowerCase()}.${last.toLowerCase()}${i}@example.com`,
      role: ROLES[i % ROLES.length],
      account_id: i % 4 === 0 ? null : (i % 12) + 1,
      active: i % 3 === 0 ? 0 : 1,
      score: i % 7 === 0 ? null : Math.round(((i * 37) % 1000) + ((i * 13) % 10) * 0.1 * 10) / 10,
      'meta.payload':
        i % 11 === 0
          ? JSON.stringify({ plan: 'pro', flags: { beta: i % 2 === 0, seats: i % 20 }, tags: ['alpha', 'db'] })
          : null,
      created_at: `2026-0${(i % 6) + 1}-${String((i % 27) + 1).padStart(2, '0')} 0${i % 10}:${String((i * 7) % 60).padStart(2, '0')}:00`,
      '<b>notes</b>': i % 5 === 0 ? `Imported batch ${Math.ceil(i / 20)}\nneeds review` : null,
      initials: `${first[0]}${last[0]}`,
    });
  }

  const tableInfo = () => ({
    schema: 'main',
    name: 'users',
    objectType: 'table',
    columns,
    writableKey: { kind: 'primary', columns: ['id'] },
    readOnly: location.search.includes('readonly'),
    readOnlyReason: 'This connection is read-only.',
  });

  function toRowData(record) {
    return { key: { kind: 'primary', values: { id: record.id } }, values: { ...record } };
  }

  function compareValues(a, b) {
    if (a === b) return 0;
    if (a === null || a === undefined) return -1;
    if (b === null || b === undefined) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b));
  }

  function matchesFilter(record, filter) {
    const { column, operator, value } = filter;
    const v = record[column];
    switch (operator) {
      case 'eq': return String(v) === String(value);
      case 'neq': return String(v) !== String(value);
      case 'gt': return compareValues(v, value) > 0;
      case 'gte': return compareValues(v, value) >= 0;
      case 'lt': return compareValues(v, value) < 0;
      case 'lte': return compareValues(v, value) <= 0;
      case 'contains': return v !== null && String(v).toLowerCase().includes(String(value ?? '').toLowerCase());
      case 'startsWith': return v !== null && String(v).toLowerCase().startsWith(String(value ?? '').toLowerCase());
      case 'endsWith': return v !== null && String(v).toLowerCase().endsWith(String(value ?? '').toLowerCase());
      case 'isNull': return v === null || v === undefined;
      case 'isNotNull': return v !== null && v !== undefined;
      default: return true;
    }
  }

  function applyFilters(list, filters) {
    if (!Array.isArray(filters) || filters.length === 0) return list;
    return list.filter((record) => filters.every((filter) => matchesFilter(record, filter)));
  }

  const literal = (value) =>
    value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

  function updateSql(table, changes, id) {
    const sets = Object.entries(changes).map(([name, value]) => `"${name}" = ${literal(value)}`);
    return `UPDATE "main"."${table}" SET ${sets.join(', ')} WHERE "id" = ${id};`;
  }

  /** Rows, then the count, as the host sends them. */
  function table(query, extra = {}) {
    const { totalCount, ...data } = tableData(query);
    return [{ ...data, background: false, ...extra }, { kind: 'tableCount', totalCount }];
  }

  // Tests call these to act as another client of the same database.
  window.__dbxFixtures = {
    rows,
    refreshInBackground() {
      for (const data of table(lastQuery, { background: true })) {
        window.dispatchEvent(new MessageEvent('message', { data }));
      }
    },
  };

  function tableData(query = {}) {
    const page = Math.max(0, query.page || 0);
    const pageSize = Math.max(1, query.pageSize || 50);

    let filtered = applyFilters(rows.slice(), query.filters);
    if (query.where) {
      // The harness cannot evaluate raw SQL; it just narrates that it would.
      console.log(`[fixtures] raw WHERE ignored in harness: ${query.where}`);
    }

    const sort = Array.isArray(query.sort) ? query.sort : [];
    if (sort.length) {
      filtered.sort((a, b) => {
        for (const spec of sort) {
          const cmp = compareValues(a[spec.column], b[spec.column]);
          if (cmp !== 0) return spec.direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    return {
      kind: 'tableData',
      connectionId: 'fixture-conn',
      environment: location.search.includes('prod') ? 'prod' : 'local',
      info: tableInfo(),
      relations,
      rows: filtered.slice(page * pageSize, page * pageSize + pageSize).map(toRowData),
      page,
      pageSize,
      totalCount: filtered.length,
      sort: sort.length ? sort : undefined,
      filters: Array.isArray(query.filters) && query.filters.length ? query.filters : undefined,
      where: query.where,
    };
  }

  let lastQuery = {};

  function handleTableMessage(message) {
    switch (message.kind) {
      case 'ready':
      case 'refreshTable':
        return table(lastQuery);

      case 'queryTableRows':
        if (/^bad/.test(message.where ?? '')) {
          return [{ kind: 'error', message: 'no such column: bad' }];
        }
        lastQuery = message;
        return table(message);

      case 'insertRow': {
        if (!message.payload.values.name) {
          return [{ kind: 'error', message: 'NOT NULL constraint failed: users.name' }];
        }
        rows.push({ ...blankRecord(), ...message.payload.values, id: nextId++ });
        return [{ kind: 'mutationApplied', mutation: 'insert', message: 'Row inserted.' }, ...table(lastQuery)];
      }

      case 'duplicateRow': {
        rows.push({ ...blankRecord(), ...message.row.values, id: nextId++ });
        return [{ kind: 'mutationApplied', mutation: 'duplicate', message: 'Row duplicated.' }, ...table(lastQuery)];
      }

      case 'previewUpdates':
        return [{
          kind: 'updatePreview',
          statements: message.payload.updates.map(({ key, changes }) => updateSql('users', changes, key.values.id)),
        }];

      case 'updateRows': {
        const found = message.payload.updates.map((update) => ({
          ...update,
          target: rows.find((record) => record.id === update.key.values.id),
        }));
        // All or nothing, like the host.
        const conflict = found.some(
          ({ target, original }) =>
            !target || Object.entries(original).some(([name, value]) => String(target[name]) !== String(value)),
        );
        if (conflict) {
          return [{ kind: 'error', message: 'A row was changed by someone else since it was loaded. Nothing was saved.' }];
        }
        found.forEach(({ target, changes }) => Object.assign(target, changes));
        return [{ kind: 'mutationApplied', mutation: 'update', message: 'Changes applied.' }, ...table(lastQuery)];
      }

      case 'deleteRows': {
        const ids = new Set(message.payload.keys.map((key) => key.values.id));
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (ids.has(rows[i].id)) rows.splice(i, 1);
        }
        return [
          { kind: 'mutationApplied', mutation: 'delete', message: `${ids.size} row(s) deleted.` },
          ...table(lastQuery),
        ];
      }

      case 'openRelated':
        return [{ kind: 'info', message: `[harness] Would open ${message.table} where ${JSON.stringify(message.filters)}` }];

      case 'viewDdl':
        return [{
          kind: 'ddl',
          connectionId: 'fixture-conn',
          schema: 'main',
          objectName: 'users',
          objectType: 'table',
          ddl: 'CREATE TABLE users (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  email TEXT UNIQUE,\n  role TEXT NOT NULL DEFAULT \'Member\',\n  active TINYINT(1) NOT NULL DEFAULT 1,\n  score DOUBLE,\n  payload JSON,\n  created_at DATETIME NOT NULL,\n  notes TEXT\n)',
        }];

      case 'openDdlInEditor':
        return [{ kind: 'info', message: '[harness] Would open DDL in an editor tab.' }];

      case 'exportTable':
        return [{
          kind: 'info',
          message: `[harness] Would export (${message.selection.length} selected row(s) offered).`,
        }];

      // The host only keeps these for when the page goes away.
      case 'stagedEdits':
        return [];

      default:
        return [{ kind: 'info', message: `[harness] Unhandled request: ${message.kind}` }];
    }
  }

  function blankRecord() {
    return { id: 0, name: '', email: null, role: 'Member', account_id: null, active: 1, score: null, 'meta.payload': null, created_at: '2026-07-02 00:00:00', '<b>notes</b>': null, initials: null };
  }

  const connections = [
    { id: 'fixture-conn', name: 'Northwind Mobile', type: 'sqlite', filePath: '/tmp/northwind.sqlite', folderId: 'fixture-folder', environment: 'local' },
    { id: 'fixture-mysql', name: 'Production API', type: 'mysql', host: 'db.internal', port: 3306, user: 'app', database: 'api', environment: 'prod' },
    { id: 'fixture-staging', name: 'Staging DB', type: 'sqlite', filePath: '/tmp/staging.sqlite', folderId: 'fixture-folder', environment: 'staging' },
  ];

  const folders = [{ id: 'fixture-folder', name: 'Northwind' }];
  let nextFolderNumber = 1;

  // Schema payloads applied to a node when its connection "connects".
  const fixtureSchemas = {
    'fixture-conn': [
      {
        name: 'main',
        objects: [
          { schema: 'main', name: 'accounts', type: 'table' },
          { schema: 'main', name: 'events', type: 'table' },
          { schema: 'main', name: 'jobs', type: 'table' },
          { schema: 'main', name: 'migrations', type: 'table' },
          { schema: 'main', name: 'users', type: 'table' },
          { schema: 'main', name: 'active_users', type: 'view' },
        ],
      },
    ],
    'fixture-staging': [
      {
        name: 'main',
        objects: [
          { schema: 'main', name: 'feature_flags', type: 'table' },
          { schema: 'main', name: 'sessions', type: 'table' },
        ],
      },
    ],
  };

  // Mutable so the reorder/connect handlers can reflect changes back to the
  // webview, mirroring how the host re-emits `state`.
  const treeNodes = [
    {
      connectionId: 'fixture-conn',
      connectionType: 'sqlite',
      name: 'Northwind Mobile',
      folderId: 'fixture-folder',
      environment: 'local',
      status: 'connected',
      schemas: fixtureSchemas['fixture-conn'],
    },
    {
      connectionId: 'fixture-mysql',
      connectionType: 'mysql',
      name: 'Production API',
      environment: 'prod',
      readOnly: true,
      status: 'disconnected',
      schemas: [],
    },
    {
      connectionId: 'fixture-staging',
      connectionType: 'sqlite',
      name: 'Staging DB',
      folderId: 'fixture-folder',
      environment: 'staging',
      status: 'disconnected',
      schemas: [],
    },
  ];

  let suggestions = [
    { id: 'env-1', name: 'Bookshop', detail: 'sail@127.0.0.1:33061/bookshop (mysql:3306 in Docker is 127.0.0.1:33061 from here)', environment: 'local' },
  ];

  function treeState() {
    // A copy, as after a real message: the nodes change while it is on its way.
    return structuredClone({ kind: 'state', connections, tree: treeNodes, folders, suggestions });
  }

  function handleExplorerMessage(message) {
    switch (message.kind) {
      case 'ready':
      case 'refreshTree':
        return [treeState()];

      case 'openTable':
        return [{ kind: 'info', message: `[harness] Would open ${message.schema}.${message.objectName} — see dev/table.html.` }];

      case 'selectConnectionForEdit': {
        const connection = connections.find((item) => item.id === message.connectionId);
        return connection
          ? [{ kind: 'connectionSelectedForEdit', connection }]
          : [{ kind: 'error', message: 'Connection not found.' }];
      }

      case 'pickSqliteFile':
        return [{ kind: 'sqliteFilePicked', filePath: '/tmp/sample.sqlite' }];

      case 'exportDatabase':
        return [{ kind: 'info', message: '[harness] Would export the database as a SQL dump.' }];

      case 'importSql':
        return [{ kind: 'info', message: '[harness] Would import a SQL file (host-side dialog).' }];

      case 'newQuery':
        return [{ kind: 'info', message: '[harness] Would open a SQL document in an editor tab.' }];

      case 'addSuggestion':
      case 'dismissSuggestion':
        suggestions = suggestions.filter((item) => item.id !== message.id);
        return [treeState()];

      case 'testConnection': {
        const conn = message.connection;
        if (conn.type === 'sqlite') {
          return conn.filePath
            ? [{ kind: 'testConnectionResult', ok: true, message: 'Connected — SQLite 3.45.1.' }]
            : [{ kind: 'testConnectionResult', ok: false, message: 'SQLite database file is required.' }];
        }
        return conn.host === 'db.internal'
          ? [{ kind: 'testConnectionResult', ok: false, message: 'MySQL connection refused. Check host, port, and network access.' }]
          : [{ kind: 'testConnectionResult', ok: true, message: 'Connected — MySQL server 8.4.0.' }];
      }

      case 'saveConnection':
        if (!message.connection.name) {
          return [{ kind: 'error', message: 'Connection name is required.' }];
        }
        return [{ kind: 'connectionSaved' }, { kind: 'info', message: `[harness] Connection "${message.connection.name}" saved (not persisted).` }, treeState()];

      case 'removeConnection':
        return [{ kind: 'info', message: '[harness] Connection removed (not persisted).' }, treeState()];

      case 'connectConnection': {
        const node = treeNodes.find((item) => item.connectionId === message.connectionId);
        if (!node) {
          return [{ kind: 'error', message: 'Connection not found.' }];
        }
        node.status = 'connecting';
        delete node.message;
        setTimeout(() => {
          if (node.connectionId === 'fixture-mysql') {
            node.status = 'error';
            node.message = 'MySQL connection refused. Check host, port, and network access.';
          } else {
            node.status = 'connected';
            node.schemas = fixtureSchemas[node.connectionId] || [];
          }
          window.dispatchEvent(new MessageEvent('message', { data: treeState() }));
        }, 800);
        return [treeState()];
      }

      case 'disconnectConnection': {
        const node = treeNodes.find((item) => item.connectionId === message.connectionId);
        if (node) {
          node.status = 'disconnected';
          node.schemas = [];
          delete node.message;
        }
        return [treeState()];
      }

      case 'reorderConnections': {
        const rank = new Map(message.orderedIds.map((id, index) => [id, index]));
        const byRank = (getId) => (a, b) => (rank.get(getId(a)) ?? 0) - (rank.get(getId(b)) ?? 0);
        connections.sort(byRank((item) => item.id));
        treeNodes.sort(byRank((item) => item.connectionId));
        return [treeState()];
      }

      case 'moveConnection': {
        const rank = new Map(message.orderedIds.map((id, index) => [id, index]));
        const byRank = (getId) => (a, b) => (rank.get(getId(a)) ?? 0) - (rank.get(getId(b)) ?? 0);
        connections.sort(byRank((item) => item.id));
        treeNodes.sort(byRank((item) => item.connectionId));
        const folderId = message.folderId || undefined;
        for (const item of connections) {
          if (item.id === message.connectionId) item.folderId = folderId;
        }
        for (const node of treeNodes) {
          if (node.connectionId === message.connectionId) node.folderId = folderId;
        }
        return [treeState()];
      }

      case 'createFolder': {
        // The real host prompts for a name with a native input box.
        folders.push({ id: `fixture-folder-${nextFolderNumber}`, name: `New folder ${nextFolderNumber}` });
        nextFolderNumber += 1;
        return [{ kind: 'info', message: '[harness] Folder created (host would prompt for a name).' }, treeState()];
      }

      case 'renameFolder': {
        const folder = folders.find((item) => item.id === message.folderId);
        if (folder) folder.name = `${folder.name} (renamed)`;
        return [{ kind: 'info', message: '[harness] Folder renamed (host would prompt for a name).' }, treeState()];
      }

      case 'removeFolder': {
        const index = folders.findIndex((item) => item.id === message.folderId);
        if (index !== -1) folders.splice(index, 1);
        for (const item of connections) {
          if (item.folderId === message.folderId) delete item.folderId;
        }
        for (const node of treeNodes) {
          if (node.folderId === message.folderId) delete node.folderId;
        }
        return [{ kind: 'info', message: '[harness] Folder removed (host would confirm first).' }, treeState()];
      }

      case 'reorderFolders': {
        const rank = new Map(message.orderedIds.map((id, index) => [id, index]));
        folders.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
        return [treeState()];
      }

      default:
        return [{ kind: 'info', message: `[harness] Unhandled request: ${message.kind}` }];
    }
  }

  // The results panel shows one editable SELECT, one plain one, a write, and
  // an error, inside an open transaction.
  const consoleState = {
    kind: 'consoleState',
    source: 'orders.sql',
    connectionName: 'Northwind Mobile',
    dialect: 'sqlite',
    environment: location.search.includes('prod') ? 'prod' : 'staging',
    readOnly: false,
    rowLimit: 1000,
    running: false,
    transactionOpen: true,
  };

  let runId = 0;

  function queryResults() {
    runId += 1;
    const text = (nullable) => ({ dataType: 'TEXT', nullable, isBinary: false });
    const results = [
      {
        statementIndex: 0,
        sql: 'SELECT id, name, email, role, score\nFROM users',
        columns: ['id', 'name', 'email', 'role', 'score'],
        numeric: [true, false, false, false, true],
        rows: rows.slice(0, 20).map((r) => [r.id, r.name, r.email, r.role, r.score]),
        rowCount: 20,
        truncated: true,
        durationMs: 12,
        editable: {
          table: 'users',
          columns: [null, text(false), text(true), text(false), { dataType: 'double', nullable: true, isBinary: false }],
          lockedRows: [2],
        },
      },
      {
        statementIndex: 1,
        sql: "SELECT count(*), count(*), '<b>x</b>' AS \"a.b\" FROM users",
        columns: ['count(*)', 'count(*)', 'a.b'],
        numeric: [true, true, false],
        rows: [[137, '9007199254740993', '<b>x</b>']],
        rowCount: 1,
        truncated: false,
        durationMs: 3,
      },
      {
        statementIndex: 2,
        sql: 'UPDATE users SET active = 1',
        columns: [],
        numeric: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        affectedRows: 137,
        durationMs: 1250,
      },
    ];
    if (location.search.includes('single')) {
      return { kind: 'queryResults', runId, results: results.slice(0, 1) };
    }
    return {
      kind: 'queryResults',
      runId,
      results,
      error: { message: 'no such table: nope', sql: 'SELECT * FROM nope', line: 9, cancelled: false },
    };
  }

  function handleQueryMessage(message) {
    switch (message.kind) {
      case 'ready':
        return [consoleState, queryResults()];

      case 'runAgain':
        return [{ ...consoleState, running: true }, consoleState, queryResults()];

      case 'commit':
      case 'rollback':
        consoleState.transactionOpen = false;
        return [consoleState, { kind: 'info', message: `[harness] ${message.kind}` }];

      case 'setRowLimit':
        consoleState.rowLimit = message.rowLimit;
        return [consoleState];

      case 'previewEdits': {
        const names = ['id', 'name', 'email', 'role', 'score'];
        return [{
          kind: 'updatePreview',
          runId: message.runId,
          resultIndex: message.resultIndex,
          statements: message.edits.map(({ rowIndex, changes }) =>
            updateSql(
              'users',
              Object.fromEntries(Object.entries(changes).map(([index, value]) => [names[index], value])),
              rows[rowIndex].id,
            ),
          ),
        }];
      }

      case 'applyEdits':
        return [{ kind: 'editsApplied', runId: message.runId, resultIndex: message.resultIndex, rows: message.edits }];

      case 'exportResult':
        return [{ kind: 'info', message: `[harness] Would export result ${message.resultIndex + 1}.` }];

      case 'stagedEdits':
        return [];

      default:
        return [{ kind: 'info', message: `[harness] Unhandled request: ${message.kind}` }];
    }
  }

  window.__dbxMockResponder = (message) => {
    if (window.__dbxSurface === 'explorer') return handleExplorerMessage(message);
    if (window.__dbxSurface === 'query') return handleQueryMessage(message);
    return handleTableMessage(message);
  };
})();
