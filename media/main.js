import '@vscode/codicons/dist/codicon.css';
import { applyEnvironment, createStatusBar } from './shared.js';
import { losesPassword, passwordHint, sshSecretHint } from './secretHints';
import { getVsCodeApi } from './vscodeApi.js';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { attachClosestEdge, extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge';

(() => {
  const vscode = getVsCodeApi();

  // UI state survives the view being hidden, collapsed, or the window reloading.
  const persisted = vscode.getState() || {};

  const state = {
    tree: [],
    folders: [],
    // Databases found in .env files that have no connection yet.
    suggestions: [],
    /** The table opened last; see `objectKey`. */
    selectedKey: persisted.selectedKey,
    filterTerm: persisted.filterTerm || '',
    collapsedSchemas: new Set(persisted.collapsedSchemas || []),
    collapsedFolders: new Set(persisted.collapsedFolders || []),
    // Per-connection table search terms, keyed by connectionId.
    connectionSearch: persisted.connectionSearch || {},
    form: {
      editingId: undefined,
      /** The MySQL connection as it was saved, which its stored secrets are for. */
      saved: undefined,
      askedForPassword: false,
      // Whether the read-only box still follows the environment.
      readOnlyFollows: true,
      /** Something was typed that closing the form would lose. */
      changed: false,
      warned: false,
      /** Ids of the requests that wait for an answer. Other answers are not for this form. */
      saving: undefined,
      testing: undefined,
    },
  };

  function persistUiState() {
    vscode.setState({
      selectedKey: state.selectedKey,
      filterTerm: state.filterTerm,
      collapsedSchemas: [...state.collapsedSchemas],
      collapsedFolders: [...state.collapsedFolders],
      connectionSearch: state.connectionSearch,
    });
  }

  // Which connections have their table-search row open (session-only; a saved
  // term reopens the row on reload via the seed below).
  const openSearches = new Set(
    Object.keys(state.connectionSearch).filter((id) => state.connectionSearch[id]),
  );

  function schemaKey(connectionId, schemaName) {
    return `${connectionId}::${schemaName}`;
  }

  function objectKey(connectionId, schemaName, object) {
    return JSON.stringify([connectionId, schemaName, object.type, object.name]);
  }

  let requestCounter = 0;

  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="root">
      <div class="treeControls">
        <div class="searchBox">
          <i class="codicon codicon-search" aria-hidden="true"></i>
          <input id="objectFilter" placeholder="Filter tables and views" aria-label="Filter tables and views" />
        </div>
        <button id="btnNewFolder" class="iconBtn" title="New folder" aria-label="New folder"><i class="codicon codicon-new-folder" aria-hidden="true"></i></button>
      </div>
      <div id="suggestions" class="tree" hidden></div>
      <div id="connectionTree" class="tree"></div>

      <div class="statusLine">
        <div id="statusBar" class="status" role="status"></div>
        <button id="btnDismissStatus" class="iconBtn" title="Dismiss" aria-label="Dismiss message"><i class="codicon codicon-close" aria-hidden="true"></i></button>
      </div>
    </div>

    <div id="menu" class="menu" role="menu" popover></div>

    <dialog id="connectionFormPanel" class="modalDialog" aria-labelledby="connectionFormTitle">
      <form id="connectionForm" class="dialogBody">
        <div class="panelHeader">
          <h1 id="connectionFormTitle"></h1>
          <button type="button" id="btnCancelConnectionForm" class="iconBtn" title="Close" aria-label="Close"><i class="codicon codicon-close" aria-hidden="true"></i></button>
        </div>

        <div class="fieldStack">
          <div class="formGrid">
            <label>Name
              <input id="connectionName" required />
            </label>
            <label>Type
              <select id="connectionType">
                <option value="sqlite">SQLite</option>
                <option value="mysql">MySQL</option>
              </select>
            </label>
            <label>Environment
              <select id="connectionEnvironment">
                <option value="">None</option>
                <option value="local">Local</option>
                <option value="staging">Staging</option>
                <option value="prod">Production</option>
              </select>
            </label>
            <label class="checkboxField" title="The database refuses every change made through this connection.">
              <input id="connectionReadOnly" type="checkbox" /> Read-only
            </label>
          </div>

          <fieldset id="sqliteFields" class="fieldStack">
            <label>SQLite file
              <div class="inlineInput">
                <input id="sqliteFilePath" placeholder="/path/to/database.sqlite" />
                <button type="button" id="btnBrowseSqlite" class="secondary">Browse</button>
              </div>
            </label>
          </fieldset>

          <fieldset id="mysqlFields" class="fieldStack">
            <div class="formGrid">
              <label>Host
                <input id="mysqlHost" placeholder="127.0.0.1" value="127.0.0.1" />
              </label>
              <label>Port
                <input id="mysqlPort" type="number" min="1" max="65535" value="3306" />
              </label>
              <label>User
                <input id="mysqlUser" placeholder="root" />
              </label>
              <div class="fieldStack">
                <label>Password
                  <input id="mysqlPassword" type="password" autocomplete="off" />
                </label>
                <label class="checkboxField" id="clearPasswordWrap">
                  <input id="mysqlClearPassword" type="checkbox" /> Clear stored password
                </label>
              </div>
              <label>Database
                <input id="mysqlDatabase" placeholder="app_db" />
              </label>
            </div>

            <label class="checkboxField" title="Sends the password as clear text over the (ideally TLS-secured) connection — required by LDAP/PAM-backed MySQL servers, and by MySQL 8 logins to a remote server without SSL.">
              <input id="mysqlAllowClearText" type="checkbox" /> Allow cleartext authentication
            </label>
            <div id="clearTextWarning" class="warning">Without SSL or an SSH tunnel, the password travels unencrypted and anyone on the network can read it.</div>

            <details id="sslSection" class="formDetails">
              <summary>SSL (optional)</summary>
              <div class="fieldStack">
                <label class="checkboxField">
                  <input id="mysqlSslEnabled" type="checkbox" /> Enable SSL
                </label>
                <label class="checkboxField">
                  <input id="mysqlSslRejectUnauthorized" type="checkbox" checked /> Verify certificate
                </label>
                <label class="checkboxField" title="Refuses a valid certificate that belongs to another server. The certificates MySQL generates for itself carry no server name, so turn this off for them.">
                  <input id="mysqlSslVerifyServerName" type="checkbox" checked /> Check server name
                </label>
                <div class="formGrid">
                  <label>CA path
                    <input id="mysqlSslCaPath" placeholder="/path/to/ca.pem" />
                  </label>
                  <label>Certificate path
                    <input id="mysqlSslCertPath" placeholder="/path/to/client-cert.pem" />
                  </label>
                  <label>Key path
                    <input id="mysqlSslKeyPath" placeholder="/path/to/client-key.pem" />
                  </label>
                  <label>Server name
                    <input id="mysqlSslServerName" placeholder="db.example.com" />
                  </label>
                </div>
              </div>
            </details>
            <details id="sshSection" class="formDetails">
              <summary>SSH tunnel (optional)</summary>
              <div class="fieldStack">
                <label class="checkboxField">
                  <input id="sshEnabled" type="checkbox" /> Connect through an SSH tunnel
                </label>
                <div class="formGrid">
                  <label>SSH host
                    <input id="sshHost" placeholder="bastion.example.com" />
                  </label>
                  <label>SSH port
                    <input id="sshPort" type="number" min="1" max="65535" value="22" />
                  </label>
                  <label>SSH user
                    <input id="sshUser" placeholder="deploy" />
                  </label>
                  <label>Authentication
                    <select id="sshAuth">
                      <option value="password">Password</option>
                      <option value="key">Private key</option>
                      <option value="agent">SSH agent</option>
                    </select>
                  </label>
                  <div class="fieldStack">
                    <label>Password / key passphrase
                      <input id="sshPassword" type="password" autocomplete="off" />
                    </label>
                    <label class="checkboxField" id="clearSshPasswordWrap">
                      <input id="sshClearPassword" type="checkbox" /> Clear stored SSH secret
                    </label>
                  </div>
                  <label>Private key path
                    <input id="sshKeyPath" placeholder="~/.ssh/id_ed25519" />
                  </label>
                </div>
              </div>
            </details>
          </fieldset>
        </div>

        <div id="testConnectionStatus" class="status" role="status"></div>
        <div class="actions">
          <button type="button" id="btnTestConnection" class="secondary">Test connection</button>
          <button id="btnSaveConnection">Save</button>
        </div>
      </form>
    </dialog>
  `;

  const elements = Object.fromEntries(
    [...app.querySelectorAll('[id]')].map((element) => [element.id, element]),
  );
  const showStatus = createStatusBar(elements.statusBar);

  // Add-connection and Refresh live in the view's title bar (contributed via
  // package.json menus), so the webview does not duplicate them here.
  elements.btnNewFolder.addEventListener('click', () => sendRequest('createFolder'));
  elements.btnDismissStatus.addEventListener('click', () => showStatus(''));
  elements.objectFilter.value = state.filterTerm;
  elements.objectFilter.addEventListener('input', () => {
    state.filterTerm = elements.objectFilter.value;
    persistUiState();
    renderConnectionTree();
  });

  // --- connection form -----------------------------------------------------

  elements.btnCancelConnectionForm.addEventListener('click', () => elements.connectionFormPanel.close());
  elements.connectionFormPanel.addEventListener('cancel', (event) => {
    // Escape is easily pressed by mistake, so what was typed takes a second press.
    if (state.form.changed && !state.form.warned) {
      event.preventDefault();
      state.form.warned = true;
      showFormStatus('Not saved yet. Press Escape again to discard your changes.', 'error');
    }
  });
  elements.connectionFormPanel.addEventListener('close', () => {
    // It may have been opened again before this event came.
    if (!elements.connectionFormPanel.open) {
      resetConnectionForm();
    }
  });
  elements.connectionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.form.saving) {
      return;
    }
    const connection = collectConnectionInput();
    if (needsPasswordAgain(connection) && !state.form.askedForPassword) {
      // Once only, because a server may have none.
      state.form.askedForPassword = true;
      showFormStatus('The password was for another server. Enter it again, or save once more if there is none.', 'error');
      elements.mysqlPassword.focus();
      return;
    }
    // Closed by `connectionSaved`; an error leaves it open to be corrected.
    state.form.saving = sendRequest('saveConnection', {
      mode: state.form.editingId ? 'edit' : 'add',
      connection,
    });
    updateFormButtons();
  });
  elements.connectionForm.addEventListener('input', () => connectionFormChanged());
  elements.connectionForm.addEventListener(
    'invalid',
    // The browser cannot point at a field in a closed section.
    (event) => event.target.closest('details')?.setAttribute('open', ''),
    true,
  );
  elements.connectionType.addEventListener('change', updateConnectionTypeFields);
  elements.btnBrowseSqlite.addEventListener('click', () => sendRequest('pickSqliteFile'));
  elements.btnTestConnection.addEventListener('click', () => {
    if (state.form.testing) {
      return;
    }
    showFormStatus('Testing connection…');
    state.form.testing = sendRequest('testConnection', { connection: collectConnectionInput() });
    updateFormButtons();
  });
  elements.connectionEnvironment.addEventListener('change', () => {
    if (state.form.readOnlyFollows) {
      elements.connectionReadOnly.checked = elements.connectionEnvironment.value === 'prod';
    }
  });
  elements.connectionReadOnly.addEventListener('change', () => {
    state.form.readOnlyFollows = false;
  });
  for (const box of [elements.mysqlAllowClearText, elements.mysqlSslEnabled, elements.sshEnabled]) {
    box.addEventListener('change', updateClearTextWarning);
  }

  // --- menu ----------------------------------------------------------------

  // One menu serves every "…" button. As a popover it closes on Escape and on
  // a click elsewhere, and gives the focus back by itself.
  let menuButton = null;

  elements.menu.addEventListener('beforetoggle', (event) => {
    menuButton.setAttribute('aria-expanded', String(event.newState === 'open'));
  });
  elements.menu.addEventListener('toggle', (event) => {
    if (event.newState === 'open') {
      elements.menu.firstChild.focus();
    }
    renderIfWaiting();
  });
  elements.menu.addEventListener('keydown', (event) => {
    const items = [...elements.menu.children];
    const current = items.indexOf(document.activeElement);
    const next = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: -1 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      items.at(next % items.length).focus();
    } else if (event.key === 'Tab') {
      elements.menu.hidePopover();
    }
  });
  window.addEventListener('blur', () => {
    if (elements.menu.contains(document.activeElement)) {
      // Else closing it would take the focus back from where the user went.
      document.activeElement.blur();
    }
    elements.menu.hidePopover();
  });

  // --- drag and drop -------------------------------------------------------

  let dragging = false;

  // A single monitor handles every drop. The innermost drop target decides
  // what a drop means: another card = reorder (adopting that card's folder),
  // a folder block = move into that folder, the tree background = move to the
  // top level.
  monitorForElements({
    canMonitor: ({ source }) => source.data.type === 'connection' || source.data.type === 'folder',
    onDragStart: () => {
      dragging = true;
    },
    onDrop: ({ source, location }) => {
      dragging = false;
      clearDropIndicators();
      dropped(source, location.current.dropTargets[0]);
      renderIfWaiting();
    },
  });

  function dropped(source, target) {
    if (!target) {
      return;
    }

    if (source.data.type === 'folder') {
      const fromId = source.data.folderId;
      const toId = target.data.type === 'folder' ? target.data.folderId : undefined;
      if (fromId && toId && fromId !== toId) {
        dropFolderOnFolder(fromId, toId, extractClosestEdge(target.data));
      }
      return;
    }

    const fromId = source.data.connectionId;
    if (!fromId) {
      return;
    }
    if (target.data.type === 'connection' && target.data.connectionId !== fromId) {
      dropConnectionOnConnection(fromId, target.data.connectionId, extractClosestEdge(target.data));
    } else if (target.data.type === 'folder-drop') {
      dropConnectionIntoFolder(fromId, target.data.folderId);
    } else if (target.data.type === 'root') {
      dropConnectionOnRoot(fromId);
    }
  }

  // The tree background is the outermost drop target: dropping a foldered
  // connection on empty space moves it back to the top level.
  dropTargetForElements({
    element: elements.connectionTree,
    canDrop: ({ source }) => source.data.type === 'connection',
    getData: () => ({ type: 'root' }),
  });

  // --- messages ------------------------------------------------------------

  window.addEventListener('message', (event) => {
    handleEvent(event.data);
  });

  sendRequest('ready');

  function handleEvent(message) {
    const { form } = state;
    const answersSave = form.saving !== undefined && message.requestId === form.saving;
    const answersTest = form.testing !== undefined && message.requestId === form.testing;
    // Any answer will do, also that the user declined a confirmation.
    if (answersSave || answersTest) {
      form[answersSave ? 'saving' : 'testing'] = undefined;
      updateFormButtons();
    }

    switch (message.kind) {
      case 'state':
        state.tree = message.tree;
        state.folders = message.folders || [];
        state.suggestions = message.suggestions || [];
        renderSuggestions();
        renderConnectionTree();
        break;

      case 'sqliteFilePicked':
        if (message.filePath && elements.connectionFormPanel.open) {
          elements.sqliteFilePath.value = message.filePath;
          connectionFormChanged();
        }
        break;

      case 'connectionSaved':
        if (answersSave) {
          elements.connectionFormPanel.close();
        }
        break;

      case 'triggerAddConnection':
        openConnectionForm();
        break;

      case 'connectionSelectedForEdit':
        openConnectionForm(message.connection);
        break;

      case 'testConnectionResult':
        if (answersTest) {
          showFormStatus(message.message, message.ok ? 'success' : 'error');
        }
        break;

      case 'info':
        showStatus(message.message);
        break;

      case 'error':
        if (answersSave || answersTest) {
          showFormStatus(message.message, 'error');
        } else {
          showStatus(message.message, true);
          // It may be why a suggestion could not be added; let it be tried again.
          elements.suggestions.querySelectorAll(':disabled').forEach((button) => {
            button.disabled = false;
          });
        }
        if (message.details) {
          console.error(message.details);
        }
        break;

      default:
        break;
    }
  }

  function sendRequest(kind, payload = {}) {
    requestCounter += 1;
    const requestId = `r${Date.now()}_${requestCounter}`;
    vscode.postMessage({ kind, requestId, ...payload });
    return requestId;
  }

  /** Opens the form for a new connection, or to edit the given one. */
  function openConnectionForm(connection) {
    const dialog = elements.connectionFormPanel;
    if (dialog.open && state.form.changed) {
      showFormStatus('Save or close this connection first.', 'error');
      return;
    }

    resetConnectionForm();
    if (connection) {
      fillConnectionForm(connection);
    }
    elements.connectionFormTitle.textContent = connection ? 'Edit connection' : 'Add connection';
    // Only a MySQL connection has secrets that could be stored already.
    const hasSecrets = connection?.type === 'mysql';
    elements.clearPasswordWrap.hidden = !hasSecrets;
    elements.clearSshPasswordWrap.hidden = !hasSecrets;
    updateSecretHints();
    elements.sslSection.open = elements.mysqlSslEnabled.checked;
    elements.sshSection.open = elements.sshEnabled.checked;
    updateConnectionTypeFields();

    if (!dialog.open) {
      dialog.showModal();
      // VS Code's webviews do not allow the autofocus attribute.
      elements.connectionName.focus();
    }
  }

  /** Nothing of one connection may turn up in another one's form, least of all a password. */
  function resetConnectionForm() {
    elements.connectionForm.reset();
    showFormStatus('');
    Object.assign(state.form, {
      editingId: undefined,
      saved: undefined,
      askedForPassword: false,
      readOnlyFollows: true,
      changed: false,
      warned: false,
      saving: undefined,
      testing: undefined,
    });
    updateFormButtons();
  }

  function fillConnectionForm(connection) {
    state.form.editingId = connection.id;
    state.form.readOnlyFollows = connection.readOnly === undefined;
    elements.connectionType.value = connection.type;
    elements.connectionName.value = connection.name;
    elements.connectionEnvironment.value = connection.environment || '';
    elements.connectionReadOnly.checked = connection.readOnly ?? connection.environment === 'prod';

    if (connection.type === 'sqlite') {
      elements.sqliteFilePath.value = connection.filePath;
      return;
    }

    state.form.saved = connection;
    elements.mysqlHost.value = connection.host;
    elements.mysqlPort.value = String(connection.port);
    elements.mysqlUser.value = connection.user;
    elements.mysqlDatabase.value = connection.database;
    elements.mysqlAllowClearText.checked = Boolean(connection.allowClearTextAuth);

    const ssl = connection.ssl ?? {};
    elements.mysqlSslEnabled.checked = Boolean(ssl.enabled);
    elements.mysqlSslRejectUnauthorized.checked = ssl.rejectUnauthorized !== false;
    elements.mysqlSslVerifyServerName.checked = ssl.verifyServerName !== false;
    elements.mysqlSslCaPath.value = ssl.caPath ?? '';
    elements.mysqlSslCertPath.value = ssl.certPath ?? '';
    elements.mysqlSslKeyPath.value = ssl.keyPath ?? '';
    elements.mysqlSslServerName.value = ssl.serverName ?? '';

    const ssh = connection.sshTunnel ?? {};
    elements.sshEnabled.checked = Boolean(ssh.enabled);
    elements.sshHost.value = ssh.host ?? '';
    elements.sshPort.value = String(ssh.port || 22);
    elements.sshUser.value = ssh.user ?? '';
    elements.sshAuth.value = ssh.authMethod ?? 'password';
    elements.sshKeyPath.value = ssh.keyPath ?? '';
  }

  /** What was tested is no longer what the form says, so its result goes too. */
  function connectionFormChanged() {
    state.form.changed = true;
    state.form.warned = false;
    state.form.testing = undefined;
    updateFormButtons();
    updateSecretHints();
    showFormStatus('');
  }

  /** Not `disabled`: that would drop the focus of whoever pressed one. */
  function updateFormButtons() {
    elements.btnSaveConnection.setAttribute('aria-disabled', String(state.form.saving !== undefined));
    elements.btnTestConnection.setAttribute('aria-disabled', String(state.form.testing !== undefined));
  }

  /** `kind` is empty, 'success', or 'error'. */
  function showFormStatus(message, kind = '') {
    elements.testConnectionStatus.textContent = message;
    elements.testConnectionStatus.className = `status ${kind}`;
  }

  function updateConnectionTypeFields() {
    const isSqlite = elements.connectionType.value === 'sqlite';
    // Disabled as well, so that a field nobody can see cannot block saving.
    elements.sqliteFields.hidden = elements.sqliteFields.disabled = !isSqlite;
    elements.mysqlFields.hidden = elements.mysqlFields.disabled = isSqlite;
    updateClearTextWarning();
  }

  function updateClearTextWarning() {
    elements.clearTextWarning.hidden =
      !elements.mysqlAllowClearText.checked || elements.mysqlSslEnabled.checked || elements.sshEnabled.checked;
  }

  function updateSecretHints() {
    elements.mysqlPassword.placeholder = passwordHint(state.form.saved, collectServer());
    elements.sshPassword.placeholder = sshSecretHint(state.form.saved?.sshTunnel, collectTunnel());
  }

  function needsPasswordAgain(connection) {
    return (
      connection.type === 'mysql' &&
      !connection.password &&
      !connection.clearPassword &&
      losesPassword(state.form.saved, connection)
    );
  }

  function collectConnectionInput() {
    const common = {
      id: state.form.editingId,
      name: elements.connectionName.value.trim(),
      environment: elements.connectionEnvironment.value || undefined,
      // Left alone, the box stays tied to the environment.
      readOnly: state.form.readOnlyFollows ? undefined : elements.connectionReadOnly.checked,
    };

    if (elements.connectionType.value === 'sqlite') {
      return { ...common, type: 'sqlite', filePath: elements.sqliteFilePath.value.trim() };
    }

    return {
      ...common,
      type: 'mysql',
      // Includes the tunnel, which like SSL keeps its settings while switched off.
      ...collectServer(),
      user: elements.mysqlUser.value.trim(),
      password: elements.mysqlPassword.value,
      clearPassword: elements.mysqlClearPassword.checked,
      database: elements.mysqlDatabase.value.trim(),
      allowClearTextAuth: elements.mysqlAllowClearText.checked,
      sshPassword: elements.sshPassword.value || undefined,
      clearSshPassword: elements.sshClearPassword.checked,
      ssl: {
        enabled: elements.mysqlSslEnabled.checked,
        rejectUnauthorized: elements.mysqlSslRejectUnauthorized.checked,
        verifyServerName: elements.mysqlSslVerifyServerName.checked,
        caPath: normalizeOptional(elements.mysqlSslCaPath.value),
        certPath: normalizeOptional(elements.mysqlSslCertPath.value),
        keyPath: normalizeOptional(elements.mysqlSslKeyPath.value),
        serverName: normalizeOptional(elements.mysqlSslServerName.value),
      },
    };
  }

  function collectServer() {
    return {
      host: elements.mysqlHost.value.trim(),
      port: Number(elements.mysqlPort.value || 3306),
      sshTunnel: collectTunnel(),
    };
  }

  function collectTunnel() {
    return {
      enabled: elements.sshEnabled.checked,
      host: elements.sshHost.value.trim(),
      port: Number(elements.sshPort.value || 22),
      user: elements.sshUser.value.trim(),
      authMethod: elements.sshAuth.value,
      keyPath: normalizeOptional(elements.sshKeyPath.value),
    };
  }

  // --- drawing -------------------------------------------------------------

  // The host sends its state often: once at first and again for each connection
  // that finishes loading. So every card stays in place, and only the parts of
  // it that would look different are filled again.

  /** Card and folder elements by id. */
  const cards = new Map();
  const folderBlocks = new Map();
  /** What an element was last filled with, as JSON. */
  const drawn = new WeakMap();

  function fill(element, content, build) {
    const next = JSON.stringify(content);
    if (drawn.get(element) !== next) {
      drawn.set(element, next);
      element.replaceChildren(...build());
    }
  }

  /** Give `parent` these children in this order, moving as few as possible. */
  function arrange(parent, wanted) {
    const keep = new Set(wanted);
    for (const child of [...parent.children]) {
      if (!keep.has(child)) {
        child.remove();
      }
    }
    wanted.forEach((child, index) => {
      if (parent.children[index] !== child) {
        parent.insertBefore(child, parent.children[index] ?? null);
      }
    });
  }

  function forgetMissing(known, ids) {
    for (const [id, { cleanup }] of known) {
      if (!ids.has(id)) {
        cleanup();
        known.delete(id);
      }
    }
  }

  /** Focus the control with this key, unless the user is working elsewhere. */
  function focusKey(key) {
    if (document.hasFocus()) {
      const control = [...app.querySelectorAll('[data-key]')].find((element) => element.dataset.key === key);
      control?.focus({ preventScroll: true });
    }
  }

  let renderWaiting = false;

  function renderIfWaiting() {
    if (renderWaiting) {
      renderConnectionTree();
    }
  }

  function renderConnectionTree() {
    // The menu belongs to a card, and so does what is being dragged.
    if (dragging || elements.menu.matches(':popover-open')) {
      renderWaiting = true;
      return;
    }
    renderWaiting = false;

    const { key } = document.activeElement.dataset;
    const term = state.filterTerm.trim().toLowerCase();
    // Reordering only makes sense over the full, unfiltered list, and needs
    // somewhere to drop (another card or a folder).
    const movable = term === '' && (state.tree.length > 1 || state.folders.length > 0);

    forgetMissing(cards, new Set(state.tree.map((connection) => connection.connectionId)));
    forgetMissing(folderBlocks, new Set(state.folders.map((folder) => folder.id)));

    const blocks = groupConnections().flatMap(({ folder, connections }) =>
      folder
        ? [drawFolder(folder, connections, term, movable)]
        : connections.map((connection) => drawConnectionCard(connection, term, movable)),
    );
    arrange(elements.connectionTree, blocks.length > 0 ? blocks : emptyTree());

    if (key && document.activeElement === document.body) {
      focusKey(key);
    }
  }

  function emptyTree() {
    const add = create('button', '', 'Add connection');
    add.dataset.key = 'add';
    add.addEventListener('click', () => openConnectionForm());
    return [create('div', 'muted', 'No connections yet.'), add];
  }

  /**
   * The connections as they are shown: folders first (in their saved order),
   * then the top level. A folderId pointing at a folder that no longer exists
   * degrades to the top level rather than hiding the connection.
   */
  function groupConnections() {
    const groups = [...state.folders.map((folder) => ({ folder, connections: [] })), { connections: [] }];
    for (const connection of state.tree) {
      const group = groups.find(({ folder }) => folder && folder.id === connection.folderId) ?? groups.at(-1);
      group.connections.push(connection);
    }
    return groups;
  }

  /** Cards for the databases of Laravel projects in the workspace. */
  function renderSuggestions() {
    elements.suggestions.hidden = state.suggestions.length === 0;
    fill(elements.suggestions, state.suggestions, () => [
      create('div', 'muted', 'Found in .env'),
      ...state.suggestions.map((suggestion) => {
        const text = create('div', 'suggestionText');
        text.append(create('strong', '', suggestion.name), create('span', 'muted', suggestion.detail));

        const add = create('button', '', 'Add');
        add.setAttribute('aria-label', `Add connection ${suggestion.name}`);
        add.addEventListener('click', () => {
          add.disabled = true;
          sendRequest('addSuggestion', { id: suggestion.id });
        });
        const dismiss = iconButton('close', 'Dismiss', `Dismiss ${suggestion.name}`);
        dismiss.addEventListener('click', () => sendRequest('dismissSuggestion', { id: suggestion.id }));
        const actions = create('div', 'inlineButtons');
        actions.append(add, dismiss);

        const card = create('div', 'suggestion');
        card.append(text, actions);
        return card;
      }),
    ]);
  }

  function drawConnectionCard(connection, term, movable) {
    const id = connection.connectionId;
    if (!cards.has(id)) {
      cards.set(id, createConnectionCard(id));
    }
    const card = cards.get(id);
    const { schemas, ...about } = connection;

    applyEnvironment(card.element, card.strip, connection.environment);
    nameHandle(card.handle, connection.name, movable);

    const searchOpen = openSearches.has(id);
    const searchable = schemas.some((schema) => schema.objects.length > 0);
    fill(card.header, { about, searchOpen, searchable }, () => [
      card.handle,
      ...connectionHeader(connection, searchOpen, searchable),
    ]);

    if (searchOpen && !card.search) {
      card.search = buildConnectionSearchRow(id);
      card.header.after(card.search);
    } else if (!searchOpen && card.search) {
      card.search.remove();
      card.search = null;
    }

    const terms = [term, (state.connectionSearch[id] || '').trim().toLowerCase()].filter(Boolean);
    const note = connectionNote(connection);
    fill(card.body, { schemas, terms, note }, () => connectionBody(id, schemas, terms, note));
    return card.element;
  }

  /** The parts of a card that stay for as long as the connection does. */
  function createConnectionCard(connectionId) {
    const element = create('div', 'treeConnection');
    const strip = create('div', 'envStrip');
    const header = create('div', 'treeConnectionHeader');
    const body = create('div');
    const handle = dragHandle(`${connectionId} move`, (step) => stepConnection(connectionId, step));
    header.append(handle);
    element.append(strip, header, body);
    return {
      element,
      strip,
      header,
      body,
      handle,
      search: null,
      cleanup: registerConnectionDrag(element, handle, connectionId),
    };
  }

  const STATUS = {
    connected: ['circle-filled', 'Connected'],
    connecting: ['loading codicon-modifier-spin', 'Connecting…'],
    disconnected: ['circle-outline', 'Not connected'],
    error: ['error', 'Connection failed'],
  };

  function connectionHeader(connection, searchOpen, searchable) {
    const { connectionId, name, status } = connection;

    const label = create('span', 'treeLabel');
    label.append(icon(connection.connectionType === 'mysql' ? 'server' : 'database'), nameOf(name));
    if (connection.readOnly) {
      label.append(meaningfulIcon('lock', 'Read-only'));
    }
    const statusIcon = meaningfulIcon(...STATUS[status]);
    statusIcon.classList.add('treeStatus', status);
    label.append(statusIcon);

    const tags = create('span', 'treeTags');
    tags.append(create('span', 'treeType', connection.connectionType === 'mysql' ? 'MySQL' : 'SQLite'));

    const actions = create('div', 'inlineButtons');
    const connect =
      status === 'connected'
        ? iconButton('refresh', 'Reload connection', `Reload ${name}`)
        : iconButton('plug', 'Connect', `Connect to ${name}`);
    connect.dataset.key = `${connectionId} connect`;
    // Not `disabled`: that would drop the focus of whoever pressed it.
    connect.setAttribute('aria-disabled', String(status === 'connecting'));
    connect.addEventListener('click', () => {
      if (status !== 'connecting') {
        sendRequest('connectConnection', { connectionId });
      }
    });
    actions.append(connect);

    if (searchable) {
      const search = iconButton('search', 'Search tables in this connection', `Search tables in ${name}`);
      search.dataset.key = `${connectionId} search`;
      search.setAttribute('aria-pressed', String(searchOpen));
      search.addEventListener('click', () => toggleConnectionSearch(connectionId));
      actions.append(search);
    }

    actions.append(menuTrigger(`${connectionId} menu`, name, connectionMenu(connection)));
    return [label, tags, actions];
  }

  function connectionMenu({ connectionId, status, readOnly }) {
    const request = (kind) => () => sendRequest(kind, { connectionId });
    const connected = [
      { label: 'New query', icon: 'terminal', onSelect: request('newQuery') },
      !readOnly && { label: 'Import SQL file…', icon: 'cloud-upload', onSelect: request('importSql') },
      { label: 'Export database…', icon: 'desktop-download', onSelect: request('exportDatabase') },
      { label: 'Disconnect', icon: 'debug-disconnect', onSelect: request('disconnectConnection') },
    ].filter(Boolean);
    const cancel = { label: 'Cancel', icon: 'close', onSelect: request('disconnectConnection') };
    return [
      ...(status === 'connected' ? connected : []),
      ...(status === 'connecting' ? [cancel] : []),
      { label: 'Edit connection', icon: 'edit', onSelect: request('selectConnectionForEdit') },
      // Confirmation happens host-side via a native modal — webview confirm()
      // is blocked in the VS Code webview sandbox.
      { label: 'Remove connection', icon: 'trash', onSelect: request('removeConnection') },
    ];
  }

  /** What a card says above its tables, or instead of them. */
  function connectionNote({ status, message, schemas }) {
    if (status === 'error') {
      return { className: 'warning', text: message || 'Connection error' };
    }
    if (status === 'disconnected' || schemas.length > 0) {
      return null;
    }
    return { className: 'treeNote', text: status === 'connecting' ? 'Connecting…' : 'No tables or views.' };
  }

  function connectionBody(connectionId, schemas, terms, note) {
    const parts = note ? [create('div', note.className, note.text)] : [];
    const matches = (object) => terms.every((term) => object.name.toLowerCase().includes(term));
    for (const schema of schemas) {
      const objects = schema.objects.filter(matches);
      if (objects.length > 0) {
        parts.push(buildSchema(connectionId, schema, objects, terms.length > 0));
      }
    }
    if (parts.length === 0 && schemas.length > 0) {
      parts.push(create('div', 'treeNote', 'No tables or views match.'));
    }
    return parts;
  }

  function buildSchema(connectionId, schema, objects, filtered) {
    const details = create('details', 'treeSchema');
    // Schemas default to open; a collapsed set (not an expanded one) means
    // newly discovered schemas start expanded. An active filter forces
    // everything open so matches are visible, without touching saved state.
    const key = schemaKey(connectionId, schema.name);
    details.open = filtered || !state.collapsedSchemas.has(key);
    details.addEventListener('toggle', () => {
      // Also fires once for being built open.
      if (filtered || details.open !== state.collapsedSchemas.has(key)) {
        return;
      }
      if (details.open) {
        state.collapsedSchemas.delete(key);
      } else {
        state.collapsedSchemas.add(key);
      }
      persistUiState();
    });

    const summary = create('summary');
    summary.dataset.key = `${key} toggle`;
    const views = schema.objects.filter((object) => object.type === 'view').length;
    const tables = schema.objects.length - views;
    summary.append(
      chevron(),
      icon('symbol-namespace'),
      nameOf(schema.name),
      countOf(tables && plural(tables, 'table'), views && plural(views, 'view')),
    );

    const list = create('div', 'treeObjects');
    list.append(...objects.map((object) => buildObject(connectionId, schema.name, object)));
    details.append(summary, list);
    return details;
  }

  function buildObject(connectionId, schema, object) {
    const key = objectKey(connectionId, schema, object);
    const button = create('button', key === state.selectedKey ? 'treeObject selected' : 'treeObject');
    button.dataset.key = key;
    button.title = `${object.type === 'view' ? 'View' : 'Table'} ${schema}.${object.name}`;
    button.append(icon(object.type === 'view' ? 'eye' : 'table'), create('span', 'objectName', object.name));
    button.addEventListener('click', () => {
      elements.connectionTree.querySelector('.treeObject.selected')?.classList.remove('selected');
      button.classList.add('selected');
      state.selectedKey = key;
      persistUiState();
      sendRequest('openTable', {
        connectionId,
        schema,
        objectName: object.name,
        objectType: object.type,
        pageSize: 50,
      });
    });
    return button;
  }

  function drawFolder(folder, connections, term, movable) {
    if (!folderBlocks.has(folder.id)) {
      folderBlocks.set(folder.id, createFolderBlock(folder.id));
    }
    const block = folderBlocks.get(folder.id);
    // A match must not stay hidden in a closed folder.
    const open = term !== '' || !state.collapsedFolders.has(folder.id);
    nameHandle(block.handle, folder.name, movable && state.folders.length > 1);

    fill(block.header, { folder, open, filtered: term !== '', count: connections.length }, () => {
      const toggle = create('button', 'folderToggle');
      toggle.dataset.key = `${folder.id} toggle`;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.disabled = term !== '';
      toggle.append(
        chevron(),
        icon(open ? 'folder-opened' : 'folder'),
        nameOf(folder.name),
        countOf(plural(connections.length, 'connection')),
      );
      toggle.addEventListener('click', () => {
        if (open) {
          state.collapsedFolders.add(folder.id);
        } else {
          state.collapsedFolders.delete(folder.id);
        }
        persistUiState();
        renderConnectionTree();
      });
      const menu = menuTrigger(`${folder.id} menu`, folder.name, [
        {
          label: 'Rename folder',
          icon: 'edit',
          onSelect: () => sendRequest('renameFolder', { folderId: folder.id }),
        },
        {
          label: 'Remove folder',
          icon: 'trash',
          // Host-side modal confirms; members return to the top level.
          onSelect: () => sendRequest('removeFolder', { folderId: folder.id }),
        },
      ]);
      return [block.handle, toggle, menu];
    });

    block.body.hidden = !open;
    if (open) {
      const inside = connections.map((connection) => drawConnectionCard(connection, term, movable));
      arrange(block.body, inside.length > 0 ? inside : [block.emptyNote]);
    }
    return block.element;
  }

  function createFolderBlock(folderId) {
    const element = create('div', 'treeFolder');
    const header = create('div', 'treeFolderHeader');
    const body = create('div', 'treeFolderBody');
    const handle = dragHandle(`${folderId} move`, (step) => stepFolder(folderId, step));
    header.append(handle);
    element.append(header, body);
    return {
      element,
      header,
      body,
      handle,
      emptyNote: create('div', 'treeNote', 'Empty folder — drag connections here.'),
      cleanup: registerFolderDrag(element, handle, folderId),
    };
  }

  function toggleConnectionSearch(connectionId) {
    const opening = !openSearches.has(connectionId);
    if (opening) {
      openSearches.add(connectionId);
    } else {
      openSearches.delete(connectionId);
      // Closing the row also drops its filter so the tree returns to normal.
      delete state.connectionSearch[connectionId];
      persistUiState();
    }
    renderConnectionTree();
    if (opening) {
      cards.get(connectionId).search.querySelector('input').focus();
    } else {
      focusKey(`${connectionId} search`);
    }
  }

  function buildConnectionSearchRow(connectionId) {
    const input = create('input');
    input.placeholder = 'Search tables and views';
    input.setAttribute('aria-label', input.placeholder);
    input.value = state.connectionSearch[connectionId] || '';
    input.addEventListener('input', () => {
      state.connectionSearch[connectionId] = input.value;
      persistUiState();
      renderConnectionTree();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        toggleConnectionSearch(connectionId);
      }
    });
    const row = create('div', 'searchBox');
    row.append(icon('search'), input);
    return row;
  }

  // --- pieces --------------------------------------------------------------

  function create(tag, className = '', text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  }

  function icon(name) {
    const element = create('i', `codicon codicon-${name}`);
    element.setAttribute('aria-hidden', 'true');
    return element;
  }

  /** An icon that says something the text beside it does not. */
  function meaningfulIcon(name, meaning) {
    const element = create('i', `codicon codicon-${name}`);
    element.title = meaning;
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', meaning);
    return element;
  }

  function chevron() {
    const element = icon('chevron-right');
    element.classList.add('treeChevron');
    return element;
  }

  function iconButton(name, title, label) {
    const button = create('button', 'iconBtn');
    button.title = title;
    button.setAttribute('aria-label', label);
    button.append(icon(name));
    return button;
  }

  function nameOf(name) {
    const element = create('span', 'treeName', name);
    element.title = name;
    return element;
  }

  function countOf(...counts) {
    const element = create('span', 'treeCount');
    element.append(...counts.filter(Boolean).map((text) => create('span', '', text)));
    return element;
  }

  function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
  }

  /** The grip to drag a card or folder by. `onStep` gets -1 for up and 1 for down. */
  function dragHandle(key, onStep) {
    const handle = create('button', 'dragHandle');
    handle.dataset.key = key;
    handle.title = 'Drag to move, or press Alt+Up or Alt+Down';
    handle.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    handle.append(icon('gripper'));
    handle.addEventListener('keydown', (event) => {
      const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
      if (step && event.altKey) {
        event.preventDefault();
        onStep(step);
      }
    });
    return handle;
  }

  function nameHandle(handle, name, movable) {
    handle.hidden = !movable;
    handle.setAttribute('aria-label', `Move ${name}`);
  }

  function menuTrigger(key, name, items) {
    const trigger = iconButton('ellipsis', 'More actions', `More actions for ${name}`);
    trigger.dataset.key = key;
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    // The browser opens and closes it; this only decides what is in it.
    trigger.popoverTargetElement = elements.menu;
    trigger.addEventListener('click', () => {
      if (elements.menu.matches(':popover-open')) {
        if (menuButton === trigger) {
          return;
        }
        elements.menu.hidePopover();
      }
      menuButton = trigger;
      elements.menu.setAttribute('aria-label', trigger.getAttribute('aria-label'));
      elements.menu.replaceChildren(...items.map(menuItem));
    });
    return trigger;
  }

  function menuItem({ label, icon: iconName, onSelect }) {
    const item = create('button', 'menuItem');
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.append(icon(iconName), create('span', '', label));
    item.addEventListener('click', () => {
      elements.menu.hidePopover();
      onSelect();
    });
    return item;
  }

  // --- moving --------------------------------------------------------------

  // Wires one connection card as both a drag source (via its grip handle) and a
  // drop target. The closest-edge hitbox drives the top/bottom drop indicator;
  // the actual reorder is handled centrally by the monitor.
  function registerConnectionDrag(block, handle, connectionId) {
    return combine(
      draggable({
        element: block,
        dragHandle: handle,
        getInitialData: () => ({ type: 'connection', connectionId }),
        onDragStart: () => block.classList.add('dragging'),
        onDrop: () => block.classList.remove('dragging'),
      }),
      dropTargetForElements({
        element: block,
        canDrop: ({ source }) => source.data.type === 'connection',
        getData: ({ input, element }) =>
          attachClosestEdge(
            { type: 'connection', connectionId },
            { input, element, allowedEdges: ['top', 'bottom'] },
          ),
        getIsSticky: () => true,
        onDrag: ({ self, source }) => {
          const edge = source.element === block ? null : extractClosestEdge(self.data);
          if (edge) {
            block.dataset.dropEdge = edge;
          } else {
            delete block.dataset.dropEdge;
          }
        },
        onDragLeave: () => delete block.dataset.dropEdge,
        onDrop: () => delete block.dataset.dropEdge,
      }),
    );
  }

  // Wires a folder block as a drag source (reorder via its grip handle) and a
  // drop target — for folder drags it reorders with the closest-edge indicator;
  // for connection drags it means "move into this folder".
  function registerFolderDrag(block, handle, folderId) {
    return combine(
      draggable({
        element: block,
        dragHandle: handle,
        getInitialData: () => ({ type: 'folder', folderId }),
        onDragStart: () => block.classList.add('dragging'),
        onDrop: () => block.classList.remove('dragging'),
      }),
      dropTargetForElements({
        element: block,
        canDrop: ({ source }) =>
          source.data.type === 'connection' ||
          (source.data.type === 'folder' && source.data.folderId !== folderId),
        getData: ({ input, element, source }) =>
          source.data.type === 'folder'
            ? attachClosestEdge({ type: 'folder', folderId }, { input, element, allowedEdges: ['top', 'bottom'] })
            : { type: 'folder-drop', folderId },
        getIsSticky: () => true,
        onDrag: ({ self, source, location }) => {
          if (source.data.type === 'folder') {
            const edge = extractClosestEdge(self.data);
            if (edge) {
              block.dataset.dropEdge = edge;
            } else {
              delete block.dataset.dropEdge;
            }
            return;
          }
          // Highlight only while the folder itself (not a card inside it) is
          // the innermost target.
          const inner = location.current.dropTargets[0];
          block.classList.toggle('dropInto', Boolean(inner && inner.element === block));
        },
        onDragLeave: () => {
          delete block.dataset.dropEdge;
          block.classList.remove('dropInto');
        },
        onDrop: () => {
          delete block.dataset.dropEdge;
          block.classList.remove('dropInto');
        },
      }),
    );
  }

  function clearDropIndicators() {
    for (const element of document.querySelectorAll('[data-drop-edge]')) {
      delete element.dataset.dropEdge;
    }
    for (const element of document.querySelectorAll('.dropInto')) {
      element.classList.remove('dropInto');
    }
  }

  /** One place up or down with the keyboard, into and out of folders on the way. */
  function stepConnection(connectionId, step) {
    const groups = groupConnections();
    const isIt = (connection) => connection.connectionId === connectionId;
    const from = groups.findIndex(({ connections }) => connections.some(isIt));
    const { connections } = groups[from];
    const neighbour = connections[connections.findIndex(isIt) + step];
    if (neighbour) {
      dropConnectionOnConnection(connectionId, neighbour.connectionId, step < 0 ? 'top' : 'bottom');
      return;
    }

    const next = groups[from + step];
    if (!next) {
      return;
    }
    const nearest = next.connections.at(step < 0 ? -1 : 0);
    // Else the card would vanish into a closed folder.
    state.collapsedFolders.delete(next.folder?.id);
    persistUiState();
    if (nearest) {
      dropConnectionOnConnection(connectionId, nearest.connectionId, step < 0 ? 'bottom' : 'top');
    } else if (next.folder) {
      dropConnectionIntoFolder(connectionId, next.folder.id);
    } else {
      dropConnectionOnRoot(connectionId);
    }
  }

  function stepFolder(folderId, step) {
    const neighbour = state.folders[state.folders.findIndex((folder) => folder.id === folderId) + step];
    if (neighbour) {
      dropFolderOnFolder(folderId, neighbour.id, step < 0 ? 'top' : 'bottom');
    }
  }

  // The local move/reorder helpers update the webview state immediately for a
  // responsive drop, then ask the host to persist. The host echoes back a fresh
  // `state`, which reconciles anything the optimistic move got wrong.

  function dropConnectionOnConnection(fromId, toId, edge) {
    const order = state.tree.map((connection) => connection.connectionId);
    const fromIndex = order.indexOf(fromId);
    if (fromIndex === -1) {
      return;
    }

    order.splice(fromIndex, 1);
    const toIndex = order.indexOf(toId);
    if (toIndex === -1) {
      return;
    }
    order.splice(edge === 'bottom' ? toIndex + 1 : toIndex, 0, fromId);

    // Dropping next to a card also adopts that card's folder (or lack of one).
    const target = state.tree.find((connection) => connection.connectionId === toId);
    applyConnectionMove(fromId, target && target.folderId ? target.folderId : null, order);
  }

  function dropConnectionIntoFolder(fromId, folderId) {
    const order = state.tree.map((connection) => connection.connectionId).filter((id) => id !== fromId);

    // Append after the folder's last member; an empty folder appends at the
    // end of the global order (position within it is invisible anyway).
    let insertAt = order.length;
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const node = state.tree.find((connection) => connection.connectionId === order[index]);
      if (node && node.folderId === folderId) {
        insertAt = index + 1;
        break;
      }
    }
    order.splice(insertAt, 0, fromId);

    applyConnectionMove(fromId, folderId, order);
  }

  function dropConnectionOnRoot(fromId) {
    const source = state.tree.find((connection) => connection.connectionId === fromId);
    if (!source || !source.folderId) {
      // Already at the top level: dropping on empty space is a no-op rather
      // than a surprise move-to-end.
      return;
    }

    const order = state.tree.map((connection) => connection.connectionId).filter((id) => id !== fromId);
    order.push(fromId);
    applyConnectionMove(fromId, null, order);
  }

  function applyConnectionMove(fromId, folderId, order) {
    const rank = new Map(order.map((id, index) => [id, index]));
    state.tree = [...state.tree].sort((a, b) => rank.get(a.connectionId) - rank.get(b.connectionId));
    for (const node of state.tree) {
      if (node.connectionId === fromId) {
        node.folderId = folderId ?? undefined;
      }
    }

    renderConnectionTree();
    sendRequest('moveConnection', { connectionId: fromId, folderId, orderedIds: order });
  }

  function dropFolderOnFolder(fromId, toId, edge) {
    const order = state.folders.map((folder) => folder.id);
    const fromIndex = order.indexOf(fromId);
    if (fromIndex === -1) {
      return;
    }

    order.splice(fromIndex, 1);
    const toIndex = order.indexOf(toId);
    if (toIndex === -1) {
      return;
    }
    order.splice(edge === 'bottom' ? toIndex + 1 : toIndex, 0, fromId);

    const rank = new Map(order.map((id, index) => [id, index]));
    state.folders = [...state.folders].sort((a, b) => rank.get(a.id) - rank.get(b.id));

    renderConnectionTree();
    sendRequest('reorderFolders', { orderedIds: order });
  }

  function normalizeOptional(value) {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
})();
