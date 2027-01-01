import { Renderer } from 'tabulator-tables';

/** A cell and the line below it, as in `.tabulator-row`. */
const ROW_HEIGHT = 29;
/** Drawn above and below the rows in view, for scrolling to run ahead into. */
const EXTRA_ROWS = 10;

/**
 * Draws the rows in view, which all have the same height. Tabulator allows for
 * rows of any height: it guesses where they are, draws more when it was wrong,
 * and takes every row out of the page to redraw it. Here a row that stays in
 * view stays in the page, and so do its focus and a click that is going on.
 */
export class EqualRows extends Renderer {
  constructor(table) {
    super(table);
    this.verticalFillMode = 'fill';
    /** The rows in the page. */
    this.drawn = [];
    /** Where to scroll to when all rows are drawn anew. */
    this.startAt = 0;
  }

  initialize() {
    // It asks for this name before it scrolls to a cell that Tab opens.
    this.table.rowManager.renderMode = 'virtual';
  }

  clearRows() {
    this.drawn.forEach((row) => row.detachElement());
    this.drawn = [];
    this.tableElement.style.height = '';
    this.tableElement.style.paddingTop = '';
  }

  renderRows() {
    this.drawAt(this.startAt);
  }

  rerenderRows(changeRows) {
    const { rowManager } = this.table;
    // Measuring the columns makes them narrow for a moment, which moves the element itself to the left.
    const { scrollLeft } = rowManager;
    const { scrollTop } = this.elementVertical;
    if (changeRows) {
      changeRows();
      this.clearRows();
    }
    if (this.rows().length > 0) {
      this.drawAt(scrollTop);
    } else {
      this.clearRows();
      rowManager.tableEmpty();
    }
    rowManager.scrollHorizontal(scrollLeft);
  }

  scrollRows(top) {
    this.draw(top);
  }

  visibleRows() {
    return this.drawn;
  }

  /** The End key asks for the last row, which has no place in the page until it is drawn. */
  scrollToRow(row) {
    this.drawAt(this.rows().indexOf(row) * ROW_HEIGHT);
  }

  drawAt(top) {
    this.draw(top);
    this.elementVertical.scrollTop = top;
  }

  draw(scrollTop) {
    const rows = this.rows();
    const height = rows.length * ROW_HEIGHT;
    const { clientHeight } = this.elementVertical;
    const top = Math.max(0, Math.min(scrollTop, height - clientHeight));
    const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - EXTRA_ROWS);
    const wanted = rows.slice(first, Math.ceil((top + clientHeight) / ROW_HEIGHT) + EXTRA_ROWS);

    const added = wanted.filter((row) => !row.initialized);
    const kept = new Set(this.drawn.filter((row) => wanted.includes(row)));
    this.drawn.filter((row) => !kept.has(row)).forEach((row) => row.detachElement());
    const above = document.createDocumentFragment();
    const below = document.createDocumentFragment();
    let side = above;
    wanted.forEach((row, index) => {
      if (kept.has(row)) {
        side = below;
        return;
      }
      this.styleRow(row, first + index);
      row.initialize(false, true);
      side.append(row.getElement());
    });

    this.tableElement.prepend(above);
    this.tableElement.append(below);
    this.tableElement.style.height = `${height}px`;
    this.tableElement.style.paddingTop = `${first * ROW_HEIGHT}px`;
    this.drawn = wanted;
    added.forEach((row) => row.rendered());
  }
}

/**
 * Put other rows in the grid, and leave the view and the focus where they are.
 * `filter` is for setting a filter on them before they are drawn.
 */
export function replaceRows(grid, data, filter) {
  const { element: holder, renderer } = grid.rowManager;
  const { scrollLeft, scrollTop } = holder;
  const cell = document.activeElement.closest('.tabulator-cell[tabulator-field]');
  const focused = cell && grid.getRows().findIndex((row) => row.getElement().contains(cell));

  grid.blockRedraw();
  grid.replaceData(data);
  filter?.();
  renderer.startAt = scrollTop;
  grid.restoreRedraw();
  renderer.startAt = 0;
  grid.rowManager.scrollHorizontal(scrollLeft);

  if (cell && document.activeElement === document.body) {
    const row = grid.getRows()[focused];
    row?.getCell(cell.getAttribute('tabulator-field')).getElement().focus({ preventScroll: true });
  }
}
