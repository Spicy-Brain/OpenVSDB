import '@vscode/codicons/dist/codicon.css';
import 'tabulator-tables/dist/css/tabulator.min.css';
import './tabulator-vscode.css';
import { addGridKeys, closeMenu } from './gridKeyboard.js';
import { COLUMN_DEFAULTS, GRID_OPTIONS, redrawOnResize, Tabulator } from './gridLayout.js';
import { replaceRows } from './gridRows.js';
import { totalsOf } from './numbers';
import { createPreviewDialog } from './previewDialog.js';
import {
  applyEnvironment,
  cellEditor,
  connectToHost,
  copyText,
  createFocusKeeper,
  createStatusBar,
  createValueViewer,
  displayText,
  escapeHtml,
  finishEditing,
  keepPastedLines,
  keepTabInside,
  renderValue,
  whenReleased,
} from './shared.js';
import { isNumericColumn, isTextColumn, parseInputToScalar, scalarEquals } from './valueParsing';

(() => {
  const state = {
    /** What the grid shows, as the host last sent it. */
    active: null,
    /** View settings last asked for; ahead of `active` while loading. */
    requested: null,
    /** Request id of the view being loaded. Rows for an older request are out of date. */
    loading: null,
    /**
     * Staged edits by row id. They belong to rows, not to grid positions, so
     * they survive paging, sorting, and refreshing.
     */
    edits: new Map(),
    undo: [],
    redo: [],
    /** An edit is being typed; new rows wait until it is done. */
    editingCell: false,
    deferred: null,
    /** Request id of the edits being reviewed or saved. Until then no others can be made. */
    submitting: null,
    /** The deletion the host is busy with: its request id and the ids of the rows. */
    deleting: null,
    /** Request id of the new row being inserted. */
    inserting: null,
    /** Id of the row that kept the edits from being saved. */
    refused: null,
    ddl: { title: '', text: '' },
    grid: null,
    /** Tabulator builds asynchronously and cannot be talked to before that. */
    gridReady: false,
    gridSignature: null,
    /** Header elements by column name, updated in place when the sort changes. */
    titles: new Map(),
  };

  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="root" id="panelRoot">
      <div id="envStrip" class="envStrip" hidden></div>
      <div class="toolbar">
        <div class="toolbarTitle">
          <h1 id="tableTitle"></h1>
          <div id="tableMeta" class="muted">Loading…</div>
        </div>
        <div class="inlineButtons">
          <button id="btnRefreshTable" class="iconBtn" title="Refresh" aria-label="Refresh"><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
          <button id="btnExportTable" class="secondary" disabled><i class="codicon codicon-desktop-download" aria-hidden="true"></i>Export</button>
          <button id="btnViewDdl" class="secondary" disabled><i class="codicon codicon-code" aria-hidden="true"></i>DDL</button>
        </div>
      </div>

      <div id="tableWarning" class="warning" hidden></div>

      <div class="gridSection">
        <div id="tableControls" hidden>
          <div class="gridToolbar">
            <button id="btnAddRow"><i class="codicon codicon-add" aria-hidden="true"></i>Row</button>
            <button id="btnDuplicateRow" class="iconBtn" title="Duplicate selected row" aria-label="Duplicate selected row" disabled><i class="codicon codicon-copy" aria-hidden="true"></i></button>
            <button id="btnDeleteRows" class="iconBtn danger" title="Delete selected rows" aria-label="Delete selected rows" disabled><i class="codicon codicon-trash" aria-hidden="true"></i></button>

            <span class="toolbarDivider" aria-hidden="true"></span>

            <button id="btnToggleFilter" class="secondary" aria-pressed="false"><i class="codicon codicon-filter" aria-hidden="true"></i>Filter</button>
            <span id="filterChips" class="filterChips"></span>

            <div class="findBox">
              <i class="codicon codicon-search" aria-hidden="true"></i>
              <input id="findInPage" placeholder="Find in page" aria-label="Find in page" />
            </div>

            <div class="pager">
              <span id="pageInfo" class="muted" aria-live="polite"></span>
              <button id="btnShowAllCols" class="iconBtn" title="Show all columns" aria-label="Show all columns" disabled><i class="codicon codicon-eye" aria-hidden="true"></i></button>
              <select id="pageSize" class="compactSelect" title="Page size" aria-label="Page size">
                <option value="25">25</option>
                <option value="50" selected>50</option>
                <option value="100">100</option>
                <option value="250">250</option>
              </select>
              <button id="btnPrevPage" class="iconBtn" title="Previous page" aria-label="Previous page"><i class="codicon codicon-chevron-left" aria-hidden="true"></i></button>
              <button id="btnNextPage" class="iconBtn" title="Next page" aria-label="Next page"><i class="codicon codicon-chevron-right" aria-hidden="true"></i></button>
            </div>
          </div>

          <div id="filterBar" class="filterBar" hidden>
            <label>Column
              <select id="filterColumn"></select>
            </label>
            <label>Operator
              <select id="filterOperator">
                <option value="eq">=</option>
                <option value="neq">!=</option>
                <option value="gt">&gt;</option>
                <option value="gte">&gt;=</option>
                <option value="lt">&lt;</option>
                <option value="lte">&lt;=</option>
                <option value="contains">contains</option>
                <option value="startsWith">starts with</option>
                <option value="endsWith">ends with</option>
                <option value="isNull">is null</option>
                <option value="isNotNull">is not null</option>
              </select>
            </label>
            <label class="filterValueField">Value
              <input id="filterValue" placeholder="filter value" />
            </label>
            <button id="btnAddFilter" class="secondary">Add filter</button>
            <label class="whereField">Raw WHERE
              <input id="whereInput" placeholder="e.g. total > 100" />
            </label>
            <button id="btnApplyFilter" class="secondary">Apply WHERE</button>
            <button id="btnClearFilter" class="secondary">Clear all</button>
            <span class="filterHint muted">All filters must match.</span>
          </div>
        </div>

        <div id="tableGridWrap" class="gridWrap"></div>
        <div id="editBar" class="editBar" hidden>
          <i class="codicon codicon-edit" aria-hidden="true"></i>
          <span id="editInfo"></span>
          <span class="spacer"></span>
          <button id="btnDropRefused" class="secondary" hidden></button>
          <button id="btnCancelEdits" class="secondary">Revert</button>
          <button id="btnApplyEdits">Review and submit</button>
        </div>
        <div id="aggregateStrip" class="aggregate muted"></div>
      </div>

      <section id="ddlSection" class="panel" hidden>
        <div class="panelHeader">
          <h2 id="ddlTitle">DDL</h2>
          <div class="inlineButtons">
            <button id="btnCopyDdl" class="secondary" disabled>Copy</button>
            <button id="btnOpenDdl" class="secondary" disabled>Open in editor</button>
            <button id="btnCloseDdl" class="iconBtn" title="Hide DDL" aria-label="Hide DDL"><i class="codicon codicon-close" aria-hidden="true"></i></button>
          </div>
        </div>
        <pre id="ddlOutput" class="ddl"></pre>
      </section>

      <div id="statusBar" class="status" role="status"></div>
    </div>

    <dialog id="rowDialog" class="modalDialog" aria-labelledby="rowDialogTitle">
      <form id="rowForm" class="dialogBody">
        <h1 id="rowDialogTitle">Add row</h1>
        <p>Leave a field blank to use its default. Type NULL for no value, or '' for empty text.</p>
        <div id="rowFields" class="fieldStack"></div>
        <div id="rowError" class="status error" role="alert"></div>
        <div class="actions">
          <button type="button" id="btnCloseRowDialog" class="secondary">Cancel</button>
          <button id="btnSubmitRow">Insert row</button>
        </div>
      </form>
    </dialog>
  `;

  const elements = Object.fromEntries(
    [...app.querySelectorAll('[id]')].map((element) => [element.id, element]),
  );
  const showStatus = createStatusBar(elements.statusBar);
  const confirmPreview = createPreviewDialog();
  const viewValue = createValueViewer(showStatus);
  const keepFocus = createFocusKeeper(app);
  keepTabInside(elements.rowDialog);
  const { sendRequest } = connectToHost(handleEvent);
  let loadingTimeout;

  // The page is named after the table, which is all that is known before it loads.
  elements.tableTitle.textContent = document.title;

  elements.btnRefreshTable.addEventListener('click', () => load('refreshTable'));
  elements.btnPrevPage.addEventListener('click', () => query({ page: Math.max(0, state.requested.page - 1) }));
  elements.btnNextPage.addEventListener('click', () => query({ page: state.requested.page + 1 }));
  elements.pageSize.addEventListener('change', () => query({ pageSize: Number(elements.pageSize.value), page: 0 }));
  elements.btnShowAllCols.addEventListener('click', () => {
    state.grid.getColumns().forEach((column) => column.show());
    state.grid.redraw(true);
    keepFocus();
  });
  elements.btnToggleFilter.addEventListener('click', () => {
    const show = elements.filterBar.hidden;
    elements.filterBar.hidden = !show;
    elements.btnToggleFilter.setAttribute('aria-pressed', String(show));
  });
  elements.btnExportTable.addEventListener('click', () => sendRequest('exportTable', { selection: selectedRows() }));

  elements.filterOperator.addEventListener('change', () => {
    elements.filterValue.disabled = NULL_OPERATORS.includes(elements.filterOperator.value);
  });
  elements.btnAddFilter.addEventListener('click', () => addFilterFromInputs());
  onEnter(elements.filterValue, () => addFilterFromInputs());
  elements.btnApplyFilter.addEventListener('click', () => applyRawWhere());
  onEnter(elements.whereInput, () => applyRawWhere());
  elements.btnClearFilter.addEventListener('click', () => {
    elements.filterValue.value = '';
    elements.whereInput.value = '';
    query({ filters: undefined, where: undefined, page: 0 });
  });

  elements.btnApplyEdits.addEventListener('click', () => {
    // The press may have ended an edit that took back the last change.
    if (state.edits.size > 0) {
      setSubmitting(sendRequest('previewUpdates', { payload: updatePayload() }));
    }
  });
  elements.btnDropRefused.addEventListener('click', () => {
    forgetRows([state.refused]);
    redraw();
    showStatus('');
    keepFocus();
  });
  elements.btnCancelEdits.addEventListener('click', () => {
    const step = { reverted: new Map() };
    swapEdits(step);
    state.undo.push(step);
    state.redo = [];
    redraw();
    showStatus('Changes reverted. Undo brings them back.');
    keepFocus();
  });

  elements.btnAddRow.addEventListener('click', () => openRowDialog());
  elements.btnCloseRowDialog.addEventListener('click', () => elements.rowDialog.close());
  elements.rowForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submitRow();
  });
  elements.btnDuplicateRow.addEventListener('click', () => sendRequest('duplicateRow', { row: selectedRows()[0] }));
  elements.btnDeleteRows.addEventListener('click', () => deleteSelectedRows());
  elements.findInPage.addEventListener('input', () => applyFind());

  elements.btnViewDdl.addEventListener('click', () => {
    elements.ddlSection.hidden = false;
    sendRequest('viewDdl');
  });
  elements.btnCloseDdl.addEventListener('click', () => {
    elements.ddlSection.hidden = true;
    elements.btnViewDdl.focus();
  });
  elements.btnCopyDdl.addEventListener('click', () => copyText(state.ddl.text, showStatus));
  elements.btnOpenDdl.addEventListener('click', () =>
    sendRequest('openDdlInEditor', { title: state.ddl.title, ddl: state.ddl.text }),
  );

  // Undo/redo over staged (not yet submitted) cell edits. Text inputs keep
  // their native undo — the shortcut only acts when focus is on the grid/page.
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') {
      return;
    }
    if (event.target.closest?.('input:not([type="checkbox"]), textarea, dialog')) {
      return;
    }
    event.preventDefault();
    // VS Code would undo in a text field as well.
    event.stopPropagation();
    if (event.shiftKey) {
      replay(state.redo, state.undo, 'after');
    } else {
      replay(state.undo, state.redo, 'before');
    }
  });

  load('ready');

  // --- messages ------------------------------------------------------------

  function handleEvent(message) {
    switch (message.kind) {
      case 'tableData':
        if (!message.background && message.requestId && state.loading && message.requestId !== state.loading) {
          break;
        }
        rowsArrived(message);
        if (state.editingCell) {
          // They would take the editor away, and what is being typed with it.
          state.deferred = message;
        } else {
          showTable(message);
        }
        break;

      case 'stagedEdits':
        restoreEdits(message.edits);
        break;

      case 'tableCount':
        if (state.deferred) {
          state.deferred.totalCount = message.totalCount ?? null;
        } else if (state.active) {
          state.active.totalCount = message.totalCount ?? null;
          renderPaging();
        }
        break;

      case 'updatePreview':
        if (message.requestId === state.submitting) {
          void confirmUpdates(message.statements);
        }
        break;

      case 'mutationApplied':
        mutationApplied(message);
        break;

      case 'operationCancelled':
        requestEnded(message.requestId);
        break;

      case 'ddl':
        state.ddl = { title: `${message.schema}.${message.objectName}`, text: message.ddl };
        renderDdl();
        break;

      case 'info':
        showStatus(message.message);
        break;

      case 'error':
        failed(message);
        break;

      default:
        break;
    }
    keepFocus();
  }

  function viewOf({ page, pageSize, sort, filters, where }) {
    return { page, pageSize, sort, filters, where };
  }

  function rowsArrived(message) {
    if (!message.background) {
      stopLoading();
      if (elements.statusBar.classList.contains('error')) {
        showStatus('');
      }
    }
    if (!state.loading) {
      state.requested = viewOf(message);
    }
  }

  function showTable(message) {
    const { where } = state.active ?? {};
    state.deferred = null;
    state.active = {
      info: message.info,
      relations: message.relations,
      rows: message.rows,
      environment: message.environment,
      page: message.page,
      pageSize: message.pageSize,
      totalCount: message.totalCount,
      sort: message.sort,
      filters: message.filters,
      where: message.where,
    };
    // Otherwise the field may hold a condition that is not applied yet.
    if (message.where !== where) {
      elements.whereInput.value = message.where || '';
    }
    elements.pageSize.value = String(state.requested.pageSize);
    applyEnvironment(elements.panelRoot, elements.envStrip, message.environment);
    dropSettledEdits();
    renderMeta();
    renderGrid();
    populateFilterColumns();
    renderFilterChips();
  }

  function mutationApplied({ mutation, message, requestId }) {
    if (requestId === state.submitting) {
      showAsSaved();
      clearEdits();
      redraw();
    } else if (requestId === state.deleting?.requestId) {
      forgetRows(state.deleting.ids);
    } else if (requestId === state.inserting) {
      elements.rowDialog.close();
    }
    requestEnded(requestId);
    showStatus(message);
  }

  /** The host is done with a request, whatever came of it. */
  function requestEnded(requestId) {
    if (requestId === state.submitting) {
      setSubmitting(null);
    } else if (requestId === state.deleting?.requestId) {
      state.deleting = null;
    } else if (requestId === state.inserting) {
      state.inserting = null;
      elements.btnSubmitRow.disabled = false;
    }
  }

  function failed({ message, details, refused, requestId }) {
    const inserting = requestId === state.inserting;
    // Without an id it is about a view that was asked for elsewhere.
    if (!requestId || requestId === state.loading) {
      loadingFailed(message);
    }
    if (requestId === state.submitting && refused) {
      state.refused = rowId(refused);
      renderEditBar();
    }
    requestEnded(requestId);
    if (inserting) {
      elements.rowError.textContent = message;
    } else if (state.active) {
      showStatus(message, true);
    }
    if (details) {
      console.error(details);
    }
  }

  function loadingFailed(message) {
    stopLoading();
    if (!state.active) {
      elements.tableTitle.textContent = `Could not open ${document.title}`;
      elements.tableMeta.textContent = '';
      elements.tableWarning.hidden = false;
      elements.tableWarning.textContent = message;
      return;
    }
    // The view stays where it was, so the next click must start from there.
    state.requested = viewOf(state.deferred ?? state.active);
    elements.pageSize.value = String(state.requested.pageSize);
  }

  function query(changes) {
    if (state.active) {
      state.requested = { ...state.requested, ...changes };
      load('queryTableRows', state.requested);
    }
  }

  function load(kind, payload) {
    window.clearTimeout(loadingTimeout);
    // Most pages arrive at once; only a wait worth mentioning is mentioned.
    loadingTimeout = window.setTimeout(() => showStatus('Loading…', false, true), 400);
    elements.tableGridWrap.setAttribute('aria-busy', 'true');
    state.loading = sendRequest(kind, payload);
  }

  function stopLoading() {
    window.clearTimeout(loadingTimeout);
    elements.tableGridWrap.removeAttribute('aria-busy');
    state.loading = null;
    if (elements.statusBar.textContent === 'Loading…') {
      showStatus('');
    }
  }

  // --- filters -------------------------------------------------------------

  const OP_LABELS = {
    eq: '=',
    neq: '!=',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
    contains: 'contains',
    startsWith: 'starts with',
    endsWith: 'ends with',
    isNull: 'is null',
    isNotNull: 'is not null',
  };
  const TEXT_OPERATORS = ['contains', 'startsWith', 'endsWith'];
  const NULL_OPERATORS = ['isNull', 'isNotNull'];

  function populateFilterColumns() {
    const previous = elements.filterColumn.value;
    const names = state.active.info.columns.map((column) => column.name);
    elements.filterColumn.replaceChildren(...names.map((name) => new Option(name, name)));
    elements.filterColumn.value = names.includes(previous) ? previous : names[0] || '';
  }

  function addFilterFromInputs() {
    const column = state.active?.info.columns.find(({ name }) => name === elements.filterColumn.value);
    if (!column) {
      return;
    }
    const operator = elements.filterOperator.value;
    const filter = { column: column.name, operator };
    if (!NULL_OPERATORS.includes(operator)) {
      const text = elements.filterValue.value;
      if (!text.trim()) {
        showStatus('Enter a value for the filter.', true);
        return;
      }
      filter.value = TEXT_OPERATORS.includes(operator)
        ? text
        : parseInputToScalar(text, column, exampleOf(column));
      filter.binary = column.isBinary && !TEXT_OPERATORS.includes(operator);
      if (filter.value === null) {
        showStatus('Use "is null" to find rows without a value.', true);
        return;
      }
    }
    elements.filterValue.value = '';
    addFilter(filter);
  }

  /** A value the column holds. SQLite columns without a type do not say what to expect. */
  function exampleOf(column) {
    return state.active.rows.map((row) => row.values[column.name]).find((value) => value !== null);
  }

  function isSameFilter(a, b) {
    return a.column === b.column && a.operator === b.operator && scalarEquals(a.value, b.value);
  }

  function addFilter(filter) {
    const filters = state.requested.filters ?? [];
    const known = filters.some((existing) => isSameFilter(existing, filter));
    query({ filters: known ? filters : [...filters, filter], page: 0 });
  }

  function removeFilter(filter) {
    // Not from the chips on screen: another one may be on its way out already.
    const rest = (state.requested.filters ?? []).filter((existing) => !isSameFilter(existing, filter));
    query({ filters: rest.length ? rest : undefined, page: 0 });
  }

  function applyRawWhere() {
    query({ where: elements.whereInput.value.trim() || undefined, page: 0 });
  }

  function renderFilterChips() {
    const { filters = [], where } = state.active;
    const chips = filters.map((filter) => {
      const value = NULL_OPERATORS.includes(filter.operator) ? '' : ` ${displayText(filter.value)}`;
      return filterChip(`${filter.column} ${OP_LABELS[filter.operator] ?? filter.operator}${value}`, () =>
        removeFilter(filter),
      );
    });
    if (where) {
      chips.push(filterChip(`WHERE ${where}`, () => query({ where: undefined, page: 0 })));
    }
    elements.filterChips.replaceChildren(...chips);
  }

  function filterChip(text, onRemove) {
    const chip = document.createElement('button');
    chip.className = 'filterChip';
    chip.title = 'Remove this filter';
    chip.textContent = `${text}  ✕`;
    chip.addEventListener('click', onRemove);
    return chip;
  }

  // --- header, paging, buttons ---------------------------------------------

  function renderMeta() {
    const { info } = state.active;
    elements.tableTitle.textContent = `${info.schema}.${info.name}`;
    const columns = info.columns.length;
    elements.tableMeta.textContent =
      `${info.objectType === 'view' ? 'View' : 'Table'} · ${columns} column${columns === 1 ? '' : 's'}`;
    if (info.readOnly) {
      const note = document.createElement('span');
      note.textContent = 'read-only';
      note.title = info.readOnlyReason || 'Read-only object.';
      elements.tableMeta.append(' · ', note);
    }
    elements.tableControls.hidden = false;
    elements.btnViewDdl.disabled = false;
    elements.btnExportTable.disabled = false;
    elements.btnAddRow.disabled = info.readOnly;
    elements.tableWarning.hidden = true;
    renderPaging();
    renderEditBar();
    updateSelection();
  }

  function renderPaging() {
    const { page, pageSize, rows, totalCount } = state.active;
    const known = typeof totalCount === 'number';
    // Undefined while the host is still counting, null when it gave up.
    const total = known ? totalCount.toLocaleString() : totalCount === null ? 'many' : '…';
    const first = page * pageSize + 1;
    elements.pageInfo.textContent = rows.length
      ? `Rows ${first.toLocaleString()}–${(first + rows.length - 1).toLocaleString()} of ${total}`
      : 'No rows';
    elements.btnPrevPage.disabled = page <= 0;
    elements.btnNextPage.disabled = known ? (page + 1) * pageSize >= totalCount : rows.length < pageSize;
  }

  function updateSelection() {
    const selected = selectedRows();
    const { readOnly } = state.active.info;
    elements.btnDeleteRows.disabled = readOnly || !selected.some((row) => row.key);
    elements.btnDuplicateRow.disabled = readOnly || selected.length !== 1;
    renderAggregates(selected);
  }

  function renderAggregates(selected) {
    const { info, relations, rows } = state.active;
    const parts = selected.length ? [`${selected.length} selected`] : [];
    for (const column of info.columns) {
      // Adding up ids says nothing.
      const isId = column.isPrimaryKey || column.isAutoIncrement || referencesOf(column.name, relations).length > 0;
      if (isId || !isNumericColumn(column)) {
        continue;
      }
      const totals = totalsOf((selected.length ? selected : rows).map((row) => currentValue(row, column.name)));
      if (totals) {
        const { sum, average, min, max } = totals;
        parts.push(`${column.name}: sum ${sum} · avg ${average} · min ${min} · max ${max}`);
      }
    }
    elements.aggregateStrip.replaceChildren(
      ...parts.map((text) => Object.assign(document.createElement('span'), { textContent: text })),
    );
  }

  // --- grid ----------------------------------------------------------------

  function renderGrid() {
    const { info, relations } = state.active;
    const signature = JSON.stringify([info, relations]);
    if (state.grid && state.gridSignature === signature) {
      // Same table: swap the rows in place, so column widths, order,
      // visibility, and scroll position survive paging and refreshing.
      redraw();
      return;
    }

    state.gridSignature = signature;
    state.gridReady = false;
    elements.btnShowAllCols.disabled = true;
    state.titles.clear();
    state.grid?.destroy();
    const { rows } = state.active;
    const grid = new Tabulator(elements.tableGridWrap, {
      data: gridData(),
      columns: gridColumns(),
      ...GRID_OPTIONS,
      movableColumns: true,
      // Only by their checkbox: a click in a row is mostly the start of an edit.
      selectableRows: 'highlight',
      placeholder: () => (elements.findInPage.value.trim() ? 'No matches on this page.' : 'No rows.'),
      rowFormatter: (row) => {
        const number = state.active.page * state.active.pageSize + row.getIndex() + 1;
        row.getElement().querySelector('.dbx-select-col input')?.setAttribute('aria-label', `Select row ${number}`);
      },
      columnDefaults: { ...COLUMN_DEFAULTS, headerSort: false },
    });
    elements.tableGridWrap.setAttribute('aria-label', `${info.schema}.${info.name}`);
    redrawOnResize(grid, elements.tableGridWrap);
    addGridKeys(grid, elements.tableGridWrap, () =>
      (elements.editBar.hidden ? elements.findInPage : elements.btnApplyEdits).focus(),
    );
    grid.on('tableBuilt', () => {
      state.gridReady = true;
      elements.tableGridWrap
        .querySelector('.tabulator-header input')
        .setAttribute('aria-label', 'Select all rows');
      if (state.active.rows !== rows) {
        redraw();
      }
      applyFind();
      updateSelection();
    });
    // The host sorts, so Tabulator has just marked every column as unsorted.
    grid.on('dataSorted', () => renderTitles());
    grid.on('rowSelectionChanged', () => {
      if (state.grid === grid) {
        updateSelection();
      }
    });
    grid.on('columnVisibilityChanged', () => {
      elements.btnShowAllCols.disabled = grid.getColumns().every((column) => column.isVisible());
    });
    grid.on('cellEditing', () => {
      state.editingCell = true;
    });
    for (const event of ['cellEdited', 'cellEditCancelled']) {
      grid.on(event, () => editingEnded());
    }
    state.grid = grid;
  }

  /** Put the current rows and staged edits into the grid as it is. */
  function redraw() {
    const { grid } = state;
    if (!state.gridReady) {
      return;
    }
    closeMenu(grid);
    const selected = new Set(grid.getSelectedData().map((item) => item._id));
    replaceRows(grid, gridData(), findRows);
    // The same rows stay selected, wherever they are now.
    const again = grid.getRows().filter((row) => row.getData()._id && selected.has(row.getData()._id));
    if (again.length > 0) {
      grid.selectRow(again);
    }
    deselectHidden();
    updateSelection();
  }

  function editingEnded() {
    state.editingCell = false;
    if (state.deferred) {
      const message = state.deferred;
      // Not from inside the grid's own event: it is still using the row.
      window.setTimeout(() => {
        if (state.deferred === message && !state.editingCell) {
          showTable(message);
        }
      });
    }
  }

  function gridData() {
    const { rows, info } = state.active;
    return rows.map((row, index) => {
      const item = { _i: index, _id: rowId(row.key) };
      info.columns.forEach((column, position) => {
        item[`c${position}`] = currentValue(row, column.name);
      });
      return item;
    });
  }

  function gridColumns() {
    const { info, relations } = state.active;
    const selection = {
      formatter: 'rowSelection',
      titleFormatter: 'rowSelection',
      titleFormatterParams: { rowRange: 'active' },
      hozAlign: 'center',
      headerHozAlign: 'center',
      headerSort: false,
      width: 34,
      minWidth: 34,
      frozen: true,
      resizable: false,
      cssClass: 'dbx-select-col',
    };
    return [
      selection,
      ...info.columns.map((column, position) => {
        const editable = !info.readOnly && isEditable(column);
        const alignment = isNumericColumn(column) ? 'right' : 'left';
        return {
          title: column.name,
          field: `c${position}`,
          hozAlign: alignment,
          headerHozAlign: alignment,
          titleFormatter: () => {
            const title = document.createElement('span');
            title.className = 'dbx-col-title';
            title.tabIndex = 0;
            title.title = describeColumn(column, relations);
            title.setAttribute('role', 'button');
            state.titles.set(column.name, title);
            renderTitle(title, column);
            return title;
          },
          formatter: (cell) => renderCell(cell, column),
          editor: editable ? cellEditor(column, showStatus) : undefined,
          editable: (cell) => editable && !state.submitting && Boolean(rowOf(cell)?.key),
          cellEdited: (cell) => cellEdited(cell, column),
          headerClick: (event) => toggleSort(column.name, event.shiftKey),
          headerMenu: (event, component) => headerMenu(component),
          headerContextMenu: (event, component) => headerMenu(component),
          contextMenu: (event, cell) => cellMenu(cell, column),
        };
      }),
    ];
  }

  function isEditable(column) {
    // Key columns address the row, so changing one is a delete and an insert.
    return (
      column.isEditable &&
      !column.isGenerated &&
      !column.isAutoIncrement &&
      !state.active.info.writableKey.columns.includes(column.name)
    );
  }

  function renderTitles() {
    for (const column of state.active.info.columns) {
      const title = state.titles.get(column.name);
      if (title) {
        renderTitle(title, column);
      }
    }
    makeRoomForArrows();
  }

  /** The arrow of a sort was not there when its column was measured. */
  function makeRoomForArrows() {
    for (const column of state.gridReady ? state.grid.columnManager.getRealColumns() : []) {
      const name = column.element.querySelector('.dbx-sort') && column.element.querySelector('.dbx-col-name');
      const missing = name && !column.widthFixed ? name.scrollWidth - name.clientWidth : 0;
      const width = Math.min(column.getWidth() + missing, COLUMN_DEFAULTS.maxInitialWidth);
      if (missing > 0 && width > column.getWidth()) {
        column.setWidthActual(width);
      }
    }
  }

  function renderTitle(title, column) {
    const { sort = [], relations } = state.active;
    const name = document.createElement('span');
    name.className = 'dbx-col-name';
    name.textContent = column.name;
    title.replaceChildren(name);

    const flags = [];
    if (column.isPrimaryKey) {
      flags.push('PK');
    } else if (column.isUniqueKey) {
      flags.push('UQ');
    }
    if (referencesOf(column.name, relations).length > 0) {
      flags.push('FK');
    }
    for (const text of flags) {
      const flag = document.createElement('span');
      flag.className = 'dbx-col-flag';
      flag.textContent = text;
      title.append(' ', flag);
    }

    const index = sort.findIndex((spec) => spec.column === column.name);
    const order = { asc: 'ascending', desc: 'descending' }[sort[index]?.direction] ?? 'none';
    title.closest('.tabulator-col')?.setAttribute('aria-sort', order);
    if (index !== -1) {
      const arrow = document.createElement('span');
      arrow.className = 'dbx-sort';
      arrow.textContent = sort[index].direction === 'asc' ? '▲' : '▼';
      if (sort.length > 1) {
        const rank = document.createElement('span');
        rank.className = 'dbx-sort-order';
        rank.textContent = String(index + 1);
        arrow.append(rank);
      }
      title.append(' ', arrow);
    }
  }

  function describeColumn(column, relations) {
    const parts = [column.dataType || 'any type', column.nullable ? 'NULL' : 'NOT NULL'];
    if (column.isPrimaryKey) {
      parts.push('primary key');
    } else if (column.isUniqueKey) {
      parts.push('unique');
    }
    if (column.isAutoIncrement) {
      parts.push('auto-increment');
    }
    if (column.isGenerated) {
      parts.push('generated');
    }
    if (column.defaultValue !== undefined) {
      parts.push(`default ${column.defaultValue}`);
    }
    for (const link of referencesOf(column.name, relations)) {
      parts.push(`references ${link.table}`);
    }
    return `${column.name} — ${parts.join(' · ')}. Shift-click to sort by several columns.`;
  }

  /** Show whether a cell is edited, and whether someone else edited it too. */
  function markCell(cell, row, column) {
    const element = cell.getElement();
    const conflict = hasConflict(row, column.name);
    element.classList.toggle('dbx-cell-edited', isEdited(row, column.name));
    element.classList.toggle('dbx-cell-conflict', conflict);
    element.title = conflict
      ? `This row changed in the database since you edited it. The value is now: ${displayText(row.values[column.name]) || 'NULL'}`
      : '';
  }

  function renderCell(cell, column) {
    const row = rowOf(cell);
    cell.getElement().tabIndex = 0;
    if (row) {
      markCell(cell, row, column);
    }

    const value = renderValue(cell.getValue());
    const [link] = row ? referencesOf(column.name, state.active.relations) : [];
    if (!link || cell.getValue() === null) {
      return value;
    }
    const wrap = document.createElement('span');
    wrap.className = 'dbx-fk';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dbx-fk-link';
    button.tabIndex = -1;
    button.title = `Open in ${link.table}`;
    button.setAttribute('aria-label', button.title);
    button.innerHTML = '<i class="codicon codicon-link-external" aria-hidden="true"></i>';
    // The cell would take these as the start of an edit or a selection.
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      openReference(row, link);
    });
    wrap.append(value, button);
    return wrap;
  }

  function toggleSort(column, additive) {
    const current = state.requested.sort ?? [];
    const index = current.findIndex((spec) => spec.column === column);
    // Ascending, then descending, then not at all.
    const next =
      index === -1
        ? { column, direction: 'asc' }
        : current[index].direction === 'asc'
          ? { column, direction: 'desc' }
          : undefined;
    let sort;
    if (!additive) {
      sort = current.length > 1 ? [{ column, direction: 'asc' }] : [next];
    } else if (index === -1) {
      sort = [...current, next];
    } else {
      sort = current.map((spec, position) => (position === index ? next : spec));
    }
    sort = sort.filter(Boolean);
    query({ sort: sort.length ? sort : undefined, page: 0 });
  }

  function applyFind() {
    if (state.gridReady) {
      findRows();
      deselectHidden();
    }
  }

  function findRows() {
    const { grid } = state;
    const term = elements.findInPage.value.trim().toLowerCase();
    if (!term) {
      // Clearing no filter would draw every row a second time.
      if (grid.getFilters().length > 0) {
        grid.clearFilter(true);
      }
      return;
    }
    grid.setFilter((item) =>
      Object.entries(item).some(
        ([field, value]) => field.startsWith('c') && displayText(value).toLowerCase().includes(term),
      ),
    );
  }

  /** A row nobody can see must not be deleted along with the visible ones. */
  function deselectHidden() {
    const { grid } = state;
    const visible = new Set(grid.getRows('active').map((row) => row.getIndex()));
    const hidden = grid.getSelectedRows().filter((row) => !visible.has(row.getIndex()));
    if (hidden.length > 0) {
      grid.deselectRow(hidden);
    }
  }

  // --- menus and relations -------------------------------------------------

  function headerMenu(column) {
    const { frozen } = column.getDefinition();
    return [
      { label: 'Hide column', action: () => column.hide() },
      { label: frozen ? 'Unfreeze column' : 'Freeze column', action: () => setFrozen(column, !frozen) },
    ];
  }

  function setFrozen(column, frozen) {
    // Tabulator freezes a column to the left only if all before it are frozen.
    const others = state.grid.getColumns().filter((other) => other !== column && other.getDefinition().frozen);
    column.move(others.at(-1), true);
    // It is replaced by a new one, but laid out once more, and must not count as frozen by then.
    column.getDefinition().frozen = false;
    column
      .updateDefinition({ frozen })
      .then(() => {
        renderTitles();
        // Rows out of view lack a cell for the new column, which moving another one trips over.
        redraw();
      })
      .catch(() => showStatus('This column cannot be frozen.', true));
  }

  function cellMenu(cell, column) {
    finishEditing();
    const row = rowOf(cell);
    const value = cell.getValue();
    const menu = [
      { label: 'View value', action: () => viewValue(column.name, value) },
      { label: 'Copy value', action: () => copyText(displayText(value), showStatus) },
      {
        label: 'Filter by this value',
        // Spatial values are only shown as text, so there is nothing to compare.
        disabled: !column.isEditable && value !== null,
        // Adds to the active filters, so repeating it drills down.
        action: () =>
          addFilter(
            value === null
              ? { column: column.name, operator: 'isNull' }
              : { column: column.name, operator: 'eq', value, binary: isBytes(row, column) },
          ),
      },
    ];
    if (!row) {
      return menu;
    }

    if (row.key && !state.active.info.readOnly && isEditable(column) && !state.submitting) {
      menu.push({ separator: true });
      if (column.nullable) {
        menu.push({ label: 'Set NULL', disabled: value === null, action: () => cell.setValue(null) });
      }
      if (isTextColumn(column)) {
        menu.push({ label: 'Set empty text', disabled: value === '', action: () => cell.setValue('') });
      }
      if (isEdited(row, column.name)) {
        menu.push({ label: 'Revert this cell', action: () => revertCell(row, column.name) });
      }
      if (hasConflict(row, column.name)) {
        menu.push({
          label: 'Overwrite the new value with mine',
          action: () => {
            const edit = editOf(row);
            edit.original[column.name] = row.values[column.name];
            edit.shown = row;
            editsChanged();
            redraw();
          },
        });
      }
    }

    const { references, referencedBy } = state.active.relations;
    const links = [
      ...references.map((link) => ({
        label: escapeHtml(`Open ${link.table} (${link.columns.map(({ local }) => local).join(', ')})`),
        disabled: !canFollow(row, link),
        action: () => openReference(row, link),
      })),
      ...referencedBy.map((link) => ({
        label: escapeHtml(`Find in ${link.table} (${link.columns.map(({ foreign }) => foreign).join(', ')})`),
        disabled: !canFollow(row, link),
        action: () => openReference(row, link),
      })),
    ];
    if (links.length > 0) {
      menu.push({ separator: true }, ...links);
    }
    return menu;
  }

  function referencesOf(column, relations) {
    return relations.references.filter((link) => link.columns.some(({ local }) => local === column));
  }

  function canFollow(row, link) {
    return link.columns.every(({ local }) => (currentValue(row, local) ?? null) !== null);
  }

  /** Open the other side of a foreign key, showing just the matching rows. */
  function openReference(row, link) {
    sendRequest('openRelated', {
      schema: link.schema,
      table: link.table,
      filters: link.columns.map(({ local, foreign }) => ({
        column: foreign,
        operator: 'eq',
        value: currentValue(row, local),
        binary: row.binary?.includes(local) ?? false,
      })),
    });
  }

  // --- staged edits --------------------------------------------------------

  function rowOf(cell) {
    return state.active?.rows[cell.getData()._i];
  }

  /** Identifies a row for as long as its key stays the same; '' without one. */
  function rowId(key) {
    return key ? JSON.stringify([key.kind, ...Object.entries(key.values)]) : '';
  }

  function editOf(row) {
    return row.key ? state.edits.get(rowId(row.key)) : undefined;
  }

  function currentValue(row, column) {
    const edit = editOf(row);
    return edit && Object.hasOwn(edit.changes, column) ? edit.changes[column] : row.values[column];
  }

  /** What was on screen when the first of the staged edits was made. */
  function originalValue(row, column) {
    const edit = editOf(row);
    return edit && Object.hasOwn(edit.original, column) ? edit.original[column] : row.values[column];
  }

  function isEdited(row, column) {
    const edit = editOf(row);
    return edit !== undefined && Object.hasOwn(edit.changes, column);
  }

  /**
   * The database changed a cell that has an edit staged against its old value.
   * A row addressed by its rowid is another one if anything about it changed.
   */
  function hasConflict(row, column) {
    if (!isEdited(row, column)) {
      return false;
    }
    const { shown } = editOf(row);
    return (
      !scalarEquals(originalValue(row, column), row.values[column]) ||
      (row.key.kind === 'rowid' &&
        Object.keys(row.values).some((name) => !scalarEquals(shown.values[name], row.values[name])))
    );
  }

  function revertCell(row, column) {
    const id = rowId(row.key);
    const original = originalValue(row, column);
    stage({ id, row, column, original }, original);
    forgetSteps((step) => step.id === id && step.column === column);
    editsChanged();
    redraw();
  }

  function forgetSteps(matches) {
    state.undo = state.undo.filter((step) => !matches(step));
    state.redo = state.redo.filter((step) => !matches(step));
  }

  function forgetRows(ids) {
    const reverted = [...state.undo, ...state.redo].map((step) => step.reverted).filter(Boolean);
    ids.forEach((id) => [state.edits, ...reverted].forEach((edits) => edits.delete(id)));
    forgetSteps((step) => ids.includes(step.id));
    editsChanged();
  }

  function isBytes(row, column) {
    return column.isBinary || (row?.binary?.includes(column.name) ?? false);
  }

  function cellEdited(cell, column) {
    const row = rowOf(cell);
    if (!row?.key) {
      return;
    }
    const step = {
      id: rowId(row.key),
      row,
      column: column.name,
      original: originalValue(row, column.name),
      binary: row.binary?.includes(column.name) ?? false,
      before: currentValue(row, column.name),
      after: cell.getValue(),
    };
    stage(step, step.after);
    state.undo.push(step);
    state.redo = [];
    markCell(cell, row, column);
    editsChanged();
  }

  function stage({ id, row, column, original, binary }, value) {
    const edit = state.edits.get(id) ?? {
      key: row.key,
      shown: row,
      // Filled by column name, and a column can be called `__proto__`.
      changes: Object.create(null),
      original: Object.create(null),
      binary: [],
    };
    delete edit.changes[column];
    delete edit.original[column];
    edit.binary = edit.binary.filter((name) => name !== column);
    if (!scalarEquals(value, original)) {
      edit.changes[column] = value;
      edit.original[column] = original;
      if (binary) {
        edit.binary.push(column);
      }
    }
    if (Object.keys(edit.changes).length > 0) {
      state.edits.set(id, edit);
    } else {
      state.edits.delete(id);
    }
  }

  function replay(from, to, value) {
    const step = state.submitting ? undefined : from.pop();
    if (step?.reverted) {
      swapEdits(step);
    } else if (step) {
      stage(step, step[value]);
      editsChanged();
    }
    if (step) {
      to.push(step);
      redraw();
    }
  }

  /** Revert all edits at once, or bring them back. */
  function swapEdits(step) {
    [state.edits, step.reverted] = [step.reverted, state.edits];
    editsChanged();
  }

  function clearEdits() {
    state.edits.clear();
    forgetSteps(() => true);
    editsChanged();
  }

  /** The host keeps a copy of the edits, for when this page is closed or loaded anew. */
  function editsChanged() {
    state.refused = null;
    whenReleased(renderEditBar);
    sendRequest('stagedEdits', { edits: [...state.edits.values()] });
  }

  function restoreEdits(edits) {
    const record = (values) => Object.assign(Object.create(null), values);
    for (const edit of edits) {
      state.edits.set(rowId(edit.key), {
        ...edit,
        changes: record(edit.changes),
        original: record(edit.original),
      });
    }
    editsChanged();
    redraw();
  }

  /** What was saved is what the grid shows, so edits made before the new rows arrive replace that. */
  function showAsSaved() {
    state.active.rows = state.active.rows.map((row) => {
      const edit = editOf(row);
      return edit ? { ...row, values: { ...row.values, ...edit.changes } } : row;
    });
  }

  /** Forget edits the database already agrees with. */
  function dropSettledEdits() {
    let dropped = false;
    for (const row of state.active.rows) {
      const edit = editOf(row);
      for (const [column, value] of Object.entries(edit?.changes ?? {})) {
        if (scalarEquals(value, row.values[column])) {
          stage({ id: rowId(row.key), row, column, original: value }, value);
          dropped = true;
        }
      }
    }
    if (dropped) {
      editsChanged();
    }
  }

  function renderEditBar() {
    const cells = [...state.edits.values()].reduce((total, edit) => total + Object.keys(edit.changes).length, 0);
    const here = new Set(state.active?.rows.map((row) => rowId(row.key)));
    const elsewhere = [...state.edits.keys()].filter((id) => !here.has(id)).length;
    const rows = state.edits.size;
    elements.editBar.hidden = rows === 0;
    const refused = state.edits.get(state.refused);
    elements.btnDropRefused.hidden = !refused;
    if (refused) {
      const row = Object.entries(refused.key.values).map(([name, value]) => `${name} = ${displayText(value)}`).join(', ');
      elements.btnDropRefused.textContent = `Discard changes to ${row.length > 40 ? `${row.slice(0, 40)}…` : row}`;
    }
    elements.editInfo.textContent =
      `${cells} change${cells === 1 ? '' : 's'} in ${rows} row${rows === 1 ? '' : 's'}` +
      (elsewhere > 0 ? ` (${elsewhere} not shown on this page)` : '');
    if (state.active) {
      renderAggregates(selectedRows());
    }
  }

  function setSubmitting(requestId) {
    state.submitting = requestId;
    for (const button of [elements.btnApplyEdits, elements.btnCancelEdits, elements.btnDropRefused]) {
      button.disabled = requestId !== null;
    }
  }

  function updatePayload() {
    const { info } = state.active;
    return { schema: info.schema, table: info.name, updates: [...state.edits.values()] };
  }

  async function confirmUpdates(statements) {
    const apply = await confirmPreview({ statements, environment: state.active.environment });
    if (apply) {
      setSubmitting(sendRequest('updateRows', { payload: updatePayload() }));
    } else {
      setSubmitting(null);
      keepFocus();
    }
  }

  // --- rows ----------------------------------------------------------------

  function selectedRows() {
    const selected = state.gridReady ? state.grid.getSelectedData() : [];
    return selected.map((item) => state.active.rows[item._i]).filter(Boolean);
  }

  function deleteSelectedRows() {
    const shown = selectedRows().filter((row) => row.key);
    const keys = shown.map((row) => row.key);
    const { info } = state.active;
    // The host asks for confirmation; a webview cannot open a native dialog.
    const requestId = sendRequest('deleteRows', { payload: { schema: info.schema, table: info.name, keys, shown } });
    state.deleting = { requestId, ids: keys.map(rowId) };
  }

  function openRowDialog() {
    const fields = state.active.info.columns
      .filter((column) => column.isEditable && !column.isGenerated)
      .map((column) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.dataset.column = column.name;
        if (isTextColumn(column)) {
          keepPastedLines(input);
        }
        if (column.isAutoIncrement) {
          input.placeholder = 'assigned automatically';
          input.disabled = true;
        } else if (column.isRowId) {
          input.placeholder = 'assigned automatically';
        } else if (column.defaultValue !== undefined) {
          input.placeholder = `default: ${column.defaultValue}`;
        } else {
          input.placeholder = column.nullable ? 'NULL' : 'required';
        }
        const type = document.createElement('span');
        type.className = 'muted';
        type.textContent = column.dataType;
        const caption = document.createElement('span');
        caption.append(column.name, ' ', type);
        label.append(caption, input);
        return label;
      });
    elements.rowFields.replaceChildren(...fields);
    elements.rowError.textContent = '';
    elements.btnSubmitRow.disabled = false;
    elements.rowDialog.showModal();
    elements.rowFields.querySelector('input:enabled')?.focus();
  }

  function submitRow() {
    const { info } = state.active;
    const filled = [...elements.rowFields.querySelectorAll('[data-column]:enabled')].filter(({ value }) => value !== '');
    const values = Object.fromEntries(
      filled.map(({ value, dataset }) => {
        const column = info.columns.find(({ name }) => name === dataset.column);
        return [column.name, value === "''" ? '' : parseInputToScalar(value, column, exampleOf(column))];
      }),
    );
    elements.rowError.textContent = '';
    elements.btnSubmitRow.disabled = true;
    state.inserting = sendRequest('insertRow', { payload: { schema: info.schema, table: info.name, values } });
  }

  function renderDdl() {
    elements.ddlTitle.textContent = `DDL · ${state.ddl.title}`;
    elements.ddlOutput.textContent = state.ddl.text;
    elements.btnCopyDdl.disabled = !state.ddl.text;
    elements.btnOpenDdl.disabled = !state.ddl.text;
  }

  function onEnter(input, action) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        action();
      }
    });
  }
})();
