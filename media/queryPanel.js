import { TabulatorFull as Tabulator } from 'tabulator-tables';
import '@vscode/codicons/dist/codicon.css';
import 'tabulator-tables/dist/css/tabulator.min.css';
import './tabulator-vscode.css';
import { createPreviewDialog } from './previewDialog.js';
import {
  applyEnvironment,
  cellEditor,
  connectToHost,
  copyText,
  createStatusBar,
  createValueViewer,
  displayText,
  renderValue,
} from './shared.js';
import { isTextColumn, scalarEquals } from './valueParsing';

(() => {
  const ROW_LIMITS = [100, 500, 1000, 5000, 10000];

  const state = {
    /** The latest `consoleState`. */
    console: null,
    /** One per result set shown: its grid and staged edits. */
    sections: [],
    /** The run the sections belong to; requests about them repeat it. */
    runId: 0,
    startedAt: 0,
  };

  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="root queryRoot" id="queryRoot">
      <div class="toolbar">
        <div class="toolbarTitle">
          <h1><span id="queryTitle">Results</span> <span id="envBadge" class="envBadge" hidden></span></h1>
          <div id="queryMeta" class="muted"></div>
        </div>
        <div class="inlineButtons">
          <label class="rowLimit">Row limit <select id="rowLimit" class="compactSelect"></select></label>
          <button id="btnShowSource" class="secondary hasIcon"><i class="codicon codicon-go-to-file" aria-hidden="true"></i>SQL</button>
          <button id="btnRunAgain" class="secondary hasIcon" disabled><i class="codicon codicon-refresh" aria-hidden="true"></i>Run again</button>
          <button id="btnCancel" class="danger hasIcon" hidden><i class="codicon codicon-debug-stop" aria-hidden="true"></i>Cancel</button>
        </div>
      </div>

      <div id="transactionBar" class="editBar transactionBar" hidden>
        <i class="codicon codicon-warning" aria-hidden="true"></i>
        <span>A transaction is open. Its changes are not saved until you commit.</span>
        <span class="spacer"></span>
        <button id="btnRollback" class="secondary">Roll back</button>
        <button id="btnCommit">Commit</button>
      </div>

      <div id="queryResults" class="queryResults"></div>
      <div id="statusBar" class="status" role="status"></div>
    </div>
  `;

  const elements = Object.fromEntries(
    [...app.querySelectorAll('[id]')].map((element) => [element.id, element]),
  );
  const showStatus = createStatusBar(elements.statusBar);
  const confirmPreview = createPreviewDialog();
  const viewValue = createValueViewer(showStatus);
  const sendRequest = connectToHost(handleEvent);

  elements.btnRunAgain.addEventListener('click', () => sendRequest('runAgain'));
  elements.btnCancel.addEventListener('click', () => {
    elements.btnCancel.disabled = true;
    sendRequest('cancelQuery');
  });
  elements.btnShowSource.addEventListener('click', () => sendRequest('showSource'));
  elements.btnCommit.addEventListener('click', () => sendRequest('commit'));
  elements.btnRollback.addEventListener('click', () => sendRequest('rollback'));
  elements.rowLimit.addEventListener('change', () =>
    sendRequest('setRowLimit', { rowLimit: Number(elements.rowLimit.value) }),
  );

  sendRequest('ready');

  function handleEvent(message) {
    switch (message.kind) {
      case 'consoleState':
        renderConsole(message);
        break;

      case 'queryResults':
        state.runId = message.runId;
        renderResults(message.results, message.error);
        break;

      case 'updatePreview':
        if (message.runId === state.runId) {
          void state.sections[message.resultIndex]?.confirm(message.statements);
        }
        break;

      case 'editsApplied':
        if (message.runId !== state.runId) {
          break;
        }
        state.sections[message.resultIndex]?.applied(message.rows);
        showStatus(
          state.console?.transactionOpen ? 'Changes applied. Commit the transaction to save them.' : 'Changes applied.',
        );
        break;

      case 'operationCancelled':
        state.sections.forEach((section) => section?.release());
        break;

      case 'info':
        showStatus(message.message);
        break;

      case 'error':
        // Staged edits stay, so the problem can be fixed and submitted again.
        state.sections.forEach((section) => section?.release());
        showStatus(message.message, true);
        if (message.details) {
          console.error(message.details);
        }
        break;

      default:
        break;
    }
  }

  // --- console -------------------------------------------------------------

  let ticking;

  function renderConsole(next) {
    const wasRunning = state.console?.running ?? false;
    state.console = next;
    elements.queryTitle.textContent = next.source;
    elements.queryMeta.textContent = [
      next.connectionName,
      next.dialect === 'mysql' ? 'MySQL' : 'SQLite',
      next.readOnly && 'read-only',
    ]
      .filter(Boolean)
      .join(' · ');
    applyEnvironment(elements.queryRoot, elements.envBadge, next.environment);

    const limits = [...new Set([...ROW_LIMITS, next.rowLimit])].sort((a, b) => a - b);
    elements.rowLimit.replaceChildren(...limits.map((limit) => new Option(limit.toLocaleString(), String(limit))));
    elements.rowLimit.value = String(next.rowLimit);

    elements.transactionBar.hidden = !next.transactionOpen;
    elements.btnCommit.disabled = next.running;
    elements.btnRollback.disabled = next.running;
    elements.btnRunAgain.disabled = next.running;
    elements.btnCancel.hidden = !next.running;
    elements.queryResults.setAttribute('aria-busy', String(next.running));

    if (next.running && !wasRunning) {
      elements.btnCancel.disabled = false;
      state.startedAt = Date.now();
      window.clearInterval(ticking);
      ticking = window.setInterval(showElapsed, 500);
    } else if (!next.running) {
      window.clearInterval(ticking);
      if (elements.statusBar.textContent.startsWith('Running')) {
        showStatus('');
      }
    }
  }

  function showElapsed() {
    showStatus(`Running… ${Math.floor((Date.now() - state.startedAt) / 1000)}s`);
  }

  // --- results -------------------------------------------------------------

  function renderResults(results, error) {
    // Its question was about the results that go away now.
    confirmPreview.dismiss();
    const { runId } = state;
    state.sections.forEach((section) => section?.destroy());
    // First, because it is what the user has to act on.
    elements.queryResults.replaceChildren(...(error ? [errorSection(error)] : []));
    state.sections = results.map((result, index) => {
      const section = result.columns.length > 0 ? rowsSection(result, index, runId) : summarySection(result);
      elements.queryResults.append(section.element);
      section.mount?.();
      return section.confirm ? section : undefined;
    });
    // One result gets the whole panel; several share it.
    elements.queryResults.classList.toggle('single', results.length === 1 && !error);
    elements.queryResults.scrollTop = 0;
    if (!error) {
      const total = results.reduce((sum, result) => sum + result.durationMs, 0);
      showStatus(`Done in ${formatDuration(total)}.`);
    }
  }

  function errorSection({ message, sql, line, cancelled }) {
    const box = create('div', cancelled ? 'resultSummary' : 'resultError');
    box.setAttribute('role', 'alert');
    box.append(create('strong', '', cancelled ? message : `Line ${line}: ${message}`));
    if (!cancelled) {
      box.append(create('pre', 'resultSql', sql));
    }
    return box;
  }

  function summarySection(result) {
    const parts = [];
    if (result.affectedRows !== undefined) {
      parts.push(`${plural(result.affectedRows, 'row')} affected`);
    }
    if (result.lastInsertId) {
      parts.push(`last insert id ${result.lastInsertId}`);
    }
    parts.push(formatDuration(result.durationMs));
    const element = create('section', 'resultSummary');
    element.append(create('span', 'resultSql', oneLine(result.sql)), create('span', 'resultMeta', parts.join(' · ')));
    return { element };
  }

  /** A result set: a grid, and the staged edits if its rows can be edited. */
  function rowsSection(result, resultIndex, runId) {
    const { editable } = result;
    const locked = new Set(editable?.lockedRows);
    /** Row index → column index → new value. */
    const edits = new Map();
    let submitting = false;
    let grid;
    let ready = false;

    const element = create('section', 'resultSection');
    const header = create('div', 'resultHeader');
    const caption = create('div', 'resultCaption');
    const meta = [
      result.truncated
        ? `first ${plural(result.rowCount, 'row')}, there are more`
        : plural(result.rowCount, 'row'),
      formatDuration(result.durationMs),
    ];
    if (editable) {
      meta.push(`editable (${editable.table})`);
    }
    caption.append(create('span', 'resultSql', oneLine(result.sql)), create('span', 'resultMeta', meta.join(' · ')));
    const exportButton = create('button', 'iconBtn');
    exportButton.title = 'Export this result';
    exportButton.setAttribute('aria-label', exportButton.title);
    exportButton.append(create('i', 'codicon codicon-desktop-download'));
    exportButton.addEventListener('click', () => sendRequest('exportResult', { runId, resultIndex }));
    header.append(caption, exportButton);

    const gridWrap = create('div', 'resultGrid');
    const bar = create('div', 'editBar');
    const info = create('span');
    const revert = create('button', 'secondary', 'Revert');
    const submit = create('button', '', 'Review and submit');
    bar.hidden = true;
    bar.append(create('i', 'codicon codicon-edit'), info, create('span', 'spacer'), revert, submit);
    element.append(header, gridWrap, bar);

    revert.addEventListener('click', () => {
      edits.clear();
      refresh();
    });
    submit.addEventListener('click', () => {
      hold(true);
      sendRequest('previewEdits', { runId, resultIndex, edits: payload() });
    });

    function mount() {
      // Tabulator sizes its own element, so the limit goes on the one around it.
      gridWrap.style.setProperty('--rows', String(Math.min(result.rows.length, 10)));
      const inner = create('div');
      gridWrap.append(inner);
      grid = new Tabulator(inner, {
        data: gridData(),
        // Fields are positional: names may repeat, contain dots, or be `count(*)`.
        columns: result.columns.map((name, index) => gridColumn(name, index)),
        index: '_i',
        nestedFieldSeparator: false,
        layout: 'fitDataStretch',
        height: '100%',
        placeholder: 'No rows.',
        reactiveData: false,
        rowHeight: 28,
        selectableRows: false,
        columnDefaults: { resizable: true },
      });
      grid.on('tableBuilt', () => {
        ready = true;
      });
    }

    function gridColumn(name, index) {
      const column = editable?.columns[index];
      return {
        title: name,
        titleFormatter: () => create('span', '', name),
        field: `c${index}`,
        minWidth: 80,
        sorter: compareValues,
        formatter: (cell) => {
          mark(cell, index);
          return renderValue(cell.getValue());
        },
        editor: column ? cellEditor(column) : undefined,
        editable: (cell) => Boolean(column) && !submitting && !locked.has(cell.getData()._i),
        cellEdited: (cell) => {
          stage(cell.getData()._i, index, cell.getValue());
          mark(cell, index);
        },
        contextMenu: (event, cell) => cellMenu(cell, name, column),
      };
    }

    function cellMenu(cell, name, column) {
      const value = cell.getValue();
      const menu = [
        { label: 'View value', action: () => viewValue(name, value) },
        { label: 'Copy value', action: () => copyText(displayText(value), showStatus) },
        { label: 'Copy row as JSON', action: () => copyText(rowAsJson(cell.getData()._i), showStatus) },
      ];
      if (column && !submitting && !locked.has(cell.getData()._i)) {
        menu.push({ separator: true });
        if (column.nullable) {
          menu.push({ label: 'Set NULL', disabled: value === null, action: () => cell.setValue(null) });
        }
        if (isTextColumn(column)) {
          menu.push({ label: 'Set empty text', disabled: value === '', action: () => cell.setValue('') });
        }
      }
      return menu;
    }

    function rowAsJson(rowIndex) {
      const row = result.rows[rowIndex];
      return JSON.stringify(Object.fromEntries(result.columns.map((name, index) => [name, row[index]])), null, 2);
    }

    function gridData() {
      return result.rows.map((row, rowIndex) => {
        const item = { _i: rowIndex };
        const changes = edits.get(rowIndex);
        row.forEach((value, index) => {
          item[`c${index}`] = changes && index in changes ? changes[index] : value;
        });
        return item;
      });
    }

    function stage(rowIndex, index, value) {
      const changes = edits.get(rowIndex) ?? {};
      if (scalarEquals(value, result.rows[rowIndex][index])) {
        delete changes[index];
      } else {
        changes[index] = value;
      }
      if (Object.keys(changes).length > 0) {
        edits.set(rowIndex, changes);
      } else {
        edits.delete(rowIndex);
      }
      renderBar();
    }

    function mark(cell, index) {
      const changes = edits.get(cell.getData()._i);
      cell.getElement().classList.toggle('dbx-cell-edited', Boolean(changes && index in changes));
    }

    function payload() {
      return [...edits].map(([rowIndex, changes]) => ({ rowIndex, changes }));
    }

    function renderBar() {
      const count = [...edits.values()].reduce((total, changes) => total + Object.keys(changes).length, 0);
      info.textContent = `${plural(count, 'change')} in ${plural(edits.size, 'row')}`;
      bar.hidden = count === 0;
    }

    function hold(value) {
      submitting = value;
      submit.disabled = value;
      revert.disabled = value;
    }

    function refresh() {
      renderBar();
      if (ready) {
        grid.replaceData(gridData()).catch((error) => console.error(error));
      }
    }

    return {
      element,
      mount,
      destroy: () => grid.destroy(),
      release: () => hold(false),

      async confirm(statements) {
        const apply = await confirmPreview({
          statements,
          environment: state.console?.environment,
          inTransaction: state.console?.transactionOpen,
        });
        if (apply) {
          sendRequest('applyEdits', { runId, resultIndex, edits: payload() });
        } else {
          hold(false);
        }
      },

      /** The host reports each cell as the database stored it. */
      applied(rows) {
        for (const { rowIndex, changes } of rows) {
          for (const [index, value] of Object.entries(changes)) {
            result.rows[rowIndex][index] = value;
          }
        }
        edits.clear();
        hold(false);
        refresh();
      },
    };
  }

  // --- helpers -------------------------------------------------------------

  /** Numbers by size, even those too long for a JavaScript number; else text. */
  function compareValues(a, b) {
    if (a === null || b === null) {
      return a === b ? 0 : a === null ? -1 : 1;
    }
    const numeric = /^-?\d+(\.\d+)?$/;
    if (numeric.test(a) && numeric.test(b)) {
      return Number(a) - Number(b) || String(a).localeCompare(String(b));
    }
    return String(a).localeCompare(String(b));
  }

  function create(tag, className = '', text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  }

  function oneLine(sql) {
    return sql.replace(/\s+/g, ' ');
  }

  function plural(count, noun) {
    return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
  }

  function formatDuration(ms) {
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
  }
})();
