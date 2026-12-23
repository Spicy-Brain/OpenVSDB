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
  escapeHtml,
  renderValue,
} from './shared.js';
import { isNumericColumn, isTextColumn, parseInputToScalar, scalarEquals } from './valueParsing';

(() => {
  const state = {
    /** What the grid shows, as the host last sent it. */
    active: null,
    /** View settings last asked for; ahead of `active` while loading. */
    requested: null,
    /**
     * Staged edits by row id. They belong to rows, not to grid positions, so
     * they survive paging, sorting, and refreshing.
     */
    edits: new Map(),
    undo: [],
    redo: [],
    /** An edit is being typed; background updates wait until it is done. */
    editingCell: false,
    deferred: null,
    /** Updates sent to the host and not answered yet. */
    submitting: false,
    /** Row ids sent for deletion. */
    deleting: new Set(),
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
      <div class="toolbar">
        <div class="toolbarTitle">
          <h1><span id="tableTitle">Loading table…</span> <span id="envBadge" class="envBadge" hidden></span></h1>
          <div id="tableMeta" class="muted">Waiting for database rows.</div>
        </div>
        <div class="inlineButtons">
          <button id="btnRefreshTable" class="iconBtn" title="Refresh" aria-label="Refresh"><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
          <button id="btnExportTable" class="secondary hasIcon" disabled><i class="codicon codicon-desktop-download" aria-hidden="true"></i>Export</button>
          <button id="btnViewDdl" class="secondary hasIcon" disabled><i class="codicon codicon-code" aria-hidden="true"></i>DDL</button>
        </div>
      </div>

      <div id="tableWarning" class="warning" hidden></div>

      <div class="gridSection">
        <div id="tableControls" hidden>
          <div class="gridToolbar">
            <button id="btnAddRow" class="hasIcon"><i class="codicon codicon-add" aria-hidden="true"></i>Row</button>
            <button id="btnDuplicateRow" class="iconBtn" title="Duplicate selected row" aria-label="Duplicate selected row" disabled><i class="codicon codicon-copy" aria-hidden="true"></i></button>
            <button id="btnDeleteRows" class="iconBtn danger" title="Delete selected rows" aria-label="Delete selected rows" disabled><i class="codicon codicon-trash" aria-hidden="true"></i></button>

            <span class="toolbarDivider" aria-hidden="true"></span>

            <button id="btnToggleFilter" class="secondary hasIcon" aria-pressed="false"><i class="codicon codicon-filter" aria-hidden="true"></i>Filter</button>
            <span id="filterChips" class="filterChips"></span>

            <div class="findBox">
              <i class="codicon codicon-search" aria-hidden="true"></i>
              <input id="findInPage" placeholder="Find in page" aria-label="Find in page" />
            </div>

            <span class="spacer"></span>

            <button id="btnShowAllCols" class="iconBtn" title="Show all columns" aria-label="Show all columns"><i class="codicon codicon-eye" aria-hidden="true"></i></button>
            <select id="pageSize" class="compactSelect" title="Page size" aria-label="Page size">
              <option value="25">25</option>
              <option value="50" selected>50</option>
              <option value="100">100</option>
              <option value="250">250</option>
            </select>
            <button id="btnPrevPage" class="iconBtn" title="Previous page" aria-label="Previous page"><i class="codicon codicon-chevron-left" aria-hidden="true"></i></button>
            <button id="btnNextPage" class="iconBtn" title="Next page" aria-label="Next page"><i class="codicon codicon-chevron-right" aria-hidden="true"></i></button>
            <span id="pageInfo" class="muted" aria-live="polite"></span>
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
              <input id="whereInput" placeholder="e.g. account_role = 'Owner' and events_count = 1" />
            </label>
            <button id="btnApplyFilter" class="secondary">Apply WHERE</button>
            <button id="btnClearFilter" class="secondary">Clear all</button>
            <span class="filterHint muted">Filters combine with AND (including the raw WHERE) — click a chip to remove it. Shift-click a header to sort by multiple columns.</span>
          </div>

          <div id="editBar" class="editBar" hidden>
            <i class="codicon codicon-edit" aria-hidden="true"></i>
            <span id="editInfo"></span>
            <span class="spacer"></span>
            <button id="btnCancelEdits" class="secondary">Revert</button>
            <button id="btnApplyEdits">Review and submit</button>
          </div>
        </div>

        <div id="tableGridWrap" class="gridWrap"></div>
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
  const sendRequest = connectToHost(handleEvent);

  elements.btnRefreshTable.addEventListener('click', () => {
    startLoading();
    sendRequest('refreshTable');
  });
  elements.btnPrevPage.addEventListener('click', () => query({ page: Math.max(0, state.requested.page - 1) }));
  elements.btnNextPage.addEventListener('click', () => query({ page: state.requested.page + 1 }));
  elements.pageSize.addEventListener('change', () => query({ pageSize: Number(elements.pageSize.value), page: 0 }));
  elements.btnShowAllCols.addEventListener('click', () => {
    state.grid?.getColumns().forEach((column) => column.show());
  });
  elements.btnToggleFilter.addEventListener('click', () => {
    const show = elements.filterBar.hidden;
    elements.filterBar.hidden = !show;
    elements.btnToggleFilter.setAttribute('aria-pressed', String(show));
  });
  elements.btnExportTable.addEventListener('click', () => sendRequest('exportTable', { selection: selectedRows() }));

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
    setSubmitting(true);
    sendRequest('previewUpdates', { payload: updatePayload() });
  });
  elements.btnCancelEdits.addEventListener('click', () => {
    clearEdits();
    redraw();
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
    if (event.target.closest?.('input, textarea, dialog')) {
      return;
    }
    event.preventDefault();
    if (event.shiftKey) {
      replay(state.redo, state.undo, 'after');
    } else {
      replay(state.undo, state.redo, 'before');
    }
  });

  sendRequest('ready');

  // --- messages ------------------------------------------------------------

  function handleEvent(message) {
    switch (message.kind) {
      case 'tableData':
        if (message.background && state.editingCell) {
          state.deferred = message;
        } else {
          showTable(message);
        }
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
        void confirmUpdates(message.statements);
        break;

      case 'mutationApplied':
        mutationApplied(message);
        break;

      case 'operationCancelled':
        state.deleting.clear();
        elements.btnSubmitRow.disabled = false;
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
  }

  function showTable(message) {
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
    if (!message.background) {
      const { page, pageSize, sort, filters, where } = state.active;
      state.requested = { page, pageSize, sort, filters, where };
      elements.whereInput.value = where || '';
      stopLoading();
    }
    elements.pageSize.value = String(message.pageSize);
    applyEnvironment(elements.panelRoot, elements.envBadge, message.environment);
    dropSettledEdits();
    renderMeta();
    renderGrid();
    populateFilterColumns();
    renderFilterChips();
  }

  function mutationApplied({ mutation, message }) {
    if (mutation === 'update') {
      setSubmitting(false);
      clearEdits();
    } else if (mutation === 'delete') {
      state.deleting.forEach((id) => state.edits.delete(id));
      const gone = ({ id }) => !state.deleting.has(id);
      state.undo = state.undo.filter(gone);
      state.redo = state.redo.filter(gone);
      state.deleting.clear();
    } else if (mutation === 'insert') {
      elements.rowDialog.close();
    }
    renderEditBar();
    showStatus(message);
  }

  function failed(message) {
    stopLoading();
    setSubmitting(false);
    state.deleting.clear();
    elements.btnSubmitRow.disabled = false;
    if (state.active) {
      // The view stays where it was, so the next click must start from there.
      const { page, pageSize, sort, filters, where } = state.active;
      state.requested = { page, pageSize, sort, filters, where };
      elements.pageSize.value = String(pageSize);
    }
    if (elements.rowDialog.open) {
      elements.rowError.textContent = message.message;
    } else {
      showStatus(message.message, true);
    }
    if (message.details) {
      console.error(message.details);
    }
  }

  function query(changes) {
    if (!state.active) {
      return;
    }
    state.requested = { ...state.requested, ...changes };
    startLoading();
    sendRequest('queryTableRows', state.requested);
  }

  let loadingTimeout;

  function startLoading() {
    window.clearTimeout(loadingTimeout);
    // Most pages arrive at once; only a wait worth mentioning is mentioned.
    loadingTimeout = window.setTimeout(() => showStatus('Loading…'), 400);
    elements.tableGridWrap.setAttribute('aria-busy', 'true');
  }

  function stopLoading() {
    window.clearTimeout(loadingTimeout);
    elements.tableGridWrap.removeAttribute('aria-busy');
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
      filter.value = TEXT_OPERATORS.includes(operator) ? text : parseInputToScalar(text, column);
      filter.binary = column.isBinary && !TEXT_OPERATORS.includes(operator);
      if (filter.value === null) {
        showStatus('Use "is null" to find rows without a value.', true);
        return;
      }
    }
    elements.filterValue.value = '';
    addFilter(filter);
  }

  function addFilter(filter) {
    const filters = state.requested.filters ?? [];
    const known = filters.some(
      (existing) =>
        existing.column === filter.column &&
        existing.operator === filter.operator &&
        scalarEquals(existing.value, filter.value),
    );
    query({ filters: known ? filters : [...filters, filter], page: 0 });
  }

  function applyRawWhere() {
    query({ where: elements.whereInput.value.trim() || undefined, page: 0 });
  }

  function renderFilterChips() {
    const { filters = [], where } = state.active;
    const chips = filters.map((filter, index) => {
      const value = NULL_OPERATORS.includes(filter.operator) ? '' : ` ${displayText(filter.value)}`;
      return filterChip(`${filter.column} ${OP_LABELS[filter.operator] ?? filter.operator}${value}`, () => {
        const rest = filters.filter((_, position) => position !== index);
        query({ filters: rest.length ? rest : undefined, page: 0 });
      });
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
    elements.tableMeta.textContent = `${info.objectType.toUpperCase()} • ${info.columns.length} columns`;
    elements.tableControls.hidden = false;
    elements.btnViewDdl.disabled = false;
    elements.btnExportTable.disabled = false;
    elements.btnAddRow.disabled = info.readOnly;
    elements.tableWarning.hidden = !info.readOnly;
    elements.tableWarning.textContent = info.readOnly ? info.readOnlyReason || 'Read-only object.' : '';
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
    const scope = selected.length ? `${selected.length} selected` : `${rows.length} loaded`;
    const parts = [`Rows: ${scope}`];
    for (const column of info.columns) {
      // Adding up ids says nothing.
      const isId = column.isPrimaryKey || column.isAutoIncrement || referencesOf(column.name, relations).length > 0;
      if (isId || !isNumericColumn(column)) {
        continue;
      }
      const numbers = (selected.length ? selected : rows)
        .map((row) => currentValue(row, column.name))
        .filter((value) => value !== null && value !== '' && Number.isFinite(Number(value)))
        .map(Number);
      if (numbers.length === 0) {
        continue;
      }
      const sum = numbers.reduce((total, value) => total + value, 0);
      const format = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(2));
      parts.push(
        `${column.name}: sum ${format(sum)} · avg ${format(sum / numbers.length)} · min ${format(
          Math.min(...numbers),
        )} · max ${format(Math.max(...numbers))}`,
      );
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
      renderTitles();
      redraw();
      return;
    }

    state.gridSignature = signature;
    state.gridReady = false;
    state.titles.clear();
    state.grid?.destroy();
    const { rows } = state.active;
    const grid = new Tabulator(elements.tableGridWrap, {
      data: gridData(),
      columns: gridColumns(),
      index: '_i',
      // Fields are positional, never paths; column names may contain dots.
      nestedFieldSeparator: false,
      layout: 'fitDataStretch',
      height: '100%',
      movableColumns: true,
      selectableRows: true,
      placeholder: 'No rows.',
      reactiveData: false,
      rowHeight: 28,
      columnDefaults: { resizable: true, headerSort: false },
    });
    grid.on('tableBuilt', () => {
      state.gridReady = true;
      if (state.active.rows !== rows) {
        redraw();
      }
      applyFind();
      updateSelection();
    });
    grid.on('rowSelectionChanged', () => {
      if (state.grid === grid) {
        updateSelection();
      }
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
    const selected = new Set(grid.getSelectedData().map((item) => item._id));
    grid
      .replaceData(gridData())
      .then(() => {
        // The same rows stay selected, wherever they are now.
        const again = grid.getRows().filter((row) => row.getData()._id && selected.has(row.getData()._id));
        if (again.length > 0) {
          grid.selectRow(again);
        }
        applyFind();
        updateSelection();
      })
      .catch((error) => console.error(error));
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
        return {
          title: column.name,
          field: `c${position}`,
          minWidth: 80,
          hozAlign: isNumericColumn(column) ? 'right' : 'left',
          headerTooltip: escapeHtml(describeColumn(column, relations)),
          titleFormatter: () => {
            const title = document.createElement('span');
            state.titles.set(column.name, title);
            renderTitle(title, column);
            return title;
          },
          formatter: (cell) => renderCell(cell, column),
          editor: editable ? cellEditor(column) : undefined,
          editable: (cell) => editable && !state.submitting && Boolean(rowOf(cell)?.key),
          cellEdited: (cell) => cellEdited(cell, column),
          headerClick: (event) => toggleSort(column.name, event.shiftKey),
          headerMenu: () => headerMenu(),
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
    if (index !== -1) {
      const arrow = document.createElement('span');
      arrow.className = 'dbx-sort';
      arrow.textContent = sort[index].direction === 'asc' ? '▲' : '▼';
      if (sort.length > 1) {
        const order = document.createElement('span');
        order.className = 'dbx-sort-order';
        order.textContent = String(index + 1);
        arrow.append(order);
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
    return `${column.name} — ${parts.join(' · ')}`;
  }

  /** Show whether a cell is edited, and whether someone else edited it too. */
  function markCell(cell, row, column) {
    const element = cell.getElement();
    const conflict = hasConflict(row, column.name);
    element.classList.toggle('dbx-cell-edited', isEdited(row, column.name));
    element.classList.toggle('dbx-cell-conflict', conflict);
    element.title = conflict
      ? `Changed in the database since you edited it. It is now: ${displayText(row.values[column.name]) || 'NULL'}`
      : '';
  }

  function renderCell(cell, column) {
    const row = rowOf(cell);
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
    const { grid } = state;
    if (!state.gridReady) {
      return;
    }
    const term = elements.findInPage.value.trim().toLowerCase();
    if (!term) {
      grid.clearFilter(true);
      return;
    }
    grid.setFilter((item) =>
      Object.entries(item).some(
        ([field, value]) => field.startsWith('c') && displayText(value).toLowerCase().includes(term),
      ),
    );
    // A row nobody can see must not be deleted along with the visible ones.
    const visible = new Set(grid.getRows('active').map((row) => row.getIndex()));
    const hidden = grid.getSelectedRows().filter((row) => !visible.has(row.getIndex()));
    if (hidden.length > 0) {
      grid.deselectRow(hidden);
    }
  }

  // --- menus and relations -------------------------------------------------

  function headerMenu() {
    return [
      { label: 'Hide column', action: (event, column) => column.hide() },
      {
        label: 'Freeze / unfreeze column',
        action: (event, column) => {
          const definition = column.getDefinition();
          column
            .updateDefinition({ ...definition, frozen: !definition.frozen })
            .catch(() => showStatus('This column cannot be frozen.', true));
        },
      },
    ];
  }

  function cellMenu(cell, column) {
    const row = rowOf(cell);
    const value = cell.getValue();
    const menu = [
      { label: 'View value', action: () => viewValue(column.name, value) },
      { label: 'Copy value', action: () => copyText(displayText(value), showStatus) },
      {
        label: 'Filter by this value',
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
            editOf(row).original[column.name] = row.values[column.name];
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
    return edit && column in edit.changes ? edit.changes[column] : row.values[column];
  }

  /** What was on screen when the first of the staged edits was made. */
  function originalValue(row, column) {
    const edit = editOf(row);
    return edit && column in edit.original ? edit.original[column] : row.values[column];
  }

  function isEdited(row, column) {
    const edit = editOf(row);
    return edit !== undefined && column in edit.changes;
  }

  /** The database changed a cell that has an edit staged against its old value. */
  function hasConflict(row, column) {
    return isEdited(row, column) && !scalarEquals(originalValue(row, column), row.values[column]);
  }

  function revertCell(row, column) {
    const id = rowId(row.key);
    const original = originalValue(row, column);
    stage({ id, key: row.key, column, original }, original);
    const other = (step) => step.id !== id || step.column !== column;
    state.undo = state.undo.filter(other);
    state.redo = state.redo.filter(other);
    redraw();
    renderEditBar();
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
      key: row.key,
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
    renderEditBar();
  }

  function stage({ id, key, column, original, binary }, value) {
    const edit = state.edits.get(id) ?? { key, changes: {}, original: {}, binary: [] };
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
    if (step) {
      stage(step, step[value]);
      to.push(step);
      redraw();
      renderEditBar();
    }
  }

  function clearEdits() {
    state.edits.clear();
    state.undo = [];
    state.redo = [];
    renderEditBar();
  }

  /** Forget edits the database already agrees with. */
  function dropSettledEdits() {
    for (const row of state.active.rows) {
      const edit = editOf(row);
      for (const [column, value] of Object.entries(edit?.changes ?? {})) {
        if (scalarEquals(value, row.values[column])) {
          stage({ id: rowId(row.key), key: row.key, column, original: value }, value);
        }
      }
    }
  }

  function renderEditBar() {
    const cells = [...state.edits.values()].reduce((total, edit) => total + Object.keys(edit.changes).length, 0);
    const here = new Set(state.active?.rows.map((row) => rowId(row.key)));
    const elsewhere = [...state.edits.keys()].filter((id) => !here.has(id)).length;
    const rows = state.edits.size;
    elements.editBar.hidden = rows === 0;
    elements.editInfo.textContent =
      `${cells} change${cells === 1 ? '' : 's'} in ${rows} row${rows === 1 ? '' : 's'}` +
      (elsewhere > 0 ? ` (${elsewhere} not shown on this page)` : '');
    if (state.active) {
      renderAggregates(selectedRows());
    }
  }

  function setSubmitting(submitting) {
    state.submitting = submitting;
    elements.btnApplyEdits.disabled = submitting;
    elements.btnCancelEdits.disabled = submitting;
  }

  function updatePayload() {
    const { info } = state.active;
    return { schema: info.schema, table: info.name, updates: [...state.edits.values()] };
  }

  async function confirmUpdates(statements) {
    const apply = await confirmPreview({ statements, environment: state.active.environment });
    if (apply) {
      sendRequest('updateRows', { payload: updatePayload() });
    } else {
      setSubmitting(false);
    }
  }

  // --- rows ----------------------------------------------------------------

  function selectedRows() {
    const selected = state.gridReady ? state.grid.getSelectedData() : [];
    return selected.map((item) => state.active.rows[item._i]).filter(Boolean);
  }

  function deleteSelectedRows() {
    const keys = selectedRows()
      .map((row) => row.key)
      .filter(Boolean);
    const { info } = state.active;
    state.deleting = new Set(keys.map(rowId));
    // The host asks for confirmation; a webview cannot open a native dialog.
    sendRequest('deleteRows', { payload: { schema: info.schema, table: info.name, keys } });
  }

  function openRowDialog() {
    const fields = state.active.info.columns
      .filter((column) => column.isEditable && !column.isGenerated)
      .map((column) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.dataset.column = column.name;
        if (column.isAutoIncrement) {
          input.placeholder = 'assigned automatically';
          input.disabled = true;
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
    const values = {};
    for (const input of elements.rowFields.querySelectorAll('input:enabled')) {
      const column = info.columns.find(({ name }) => name === input.dataset.column);
      if (input.value !== '') {
        values[column.name] = input.value === "''" ? '' : parseInputToScalar(input.value, column);
      }
    }
    elements.rowError.textContent = '';
    elements.btnSubmitRow.disabled = true;
    sendRequest('insertRow', { payload: { schema: info.schema, table: info.name, values } });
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
