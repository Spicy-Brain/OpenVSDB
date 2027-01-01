import { TabulatorFull as Tabulator } from 'tabulator-tables';
import { EqualRows } from './gridRows.js';

// Tabulator's `fitDataStretch` clears, measures, and sets one column after the
// other, which has the browser lay out the whole grid twice per column. This
// comes to the same widths, but measures all columns at once, and never makes
// the last one narrower than what is in it.
Tabulator.extendModule('layout', 'modes', {
  fitDataStretchOnce(columns) {
    const shown = columns.filter((column) => column.visible);
    const fitting = shown.filter((column) => !column.widthFixed);
    for (const column of fitting) {
      column.element.style.width = '';
      column.cells.forEach((cell) => cell.clearWidth());
    }

    const available = this.table.rowManager.element.clientWidth;
    const widths = fitting.map((column) => {
      const widest = column.cells.reduce(
        (width, cell) => Math.max(width, cell.getWidth()),
        column.element.offsetWidth,
      );
      return Math.min(widest + 1, column.maxInitialWidth || Infinity);
    });
    fitting.forEach((column, index) => column.setWidthActual(widths[index]));

    const last = shown.at(-1);
    // Numbers would end up far from the column they stand beside.
    if (last && !last.widthFixed && last.definition.hozAlign !== 'right') {
      const total = shown.reduce((sum, column) => sum + column.getWidth(), 0);
      last.setWidthActual(last.getWidth() + Math.max(0, available - total));
    }
  },
});

/** What both grids have in common. */
export const GRID_OPTIONS = {
  index: '_i',
  // Fields are positional, never paths; column names may contain dots.
  nestedFieldSeparator: false,
  layout: 'fitDataStretchOnce',
  height: '100%',
  reactiveData: false,
  renderVertical: EqualRows,
  // `redrawOnResize` does this.
  autoResize: false,
  // Opening an editor on focus would make Tab open one in every cell it passes.
  editTriggerEvent: 'click',
};

/** A long text must not push the other columns off the screen. It can be dragged wider. */
export const COLUMN_DEFAULTS = { resizable: true, minWidth: 80, maxInitialWidth: 400 };

/**
 * Redraw a grid when its size changes, as staging the first edit does. Tabulator
 * would do so under an open editor too, and take away what is being typed.
 */
export function redrawOnResize(grid, element) {
  let width;
  let height;
  let editing = false;
  let waiting = false;

  const holder = grid.rowManager.element;
  const measure = () => {
    // Without the scrollbar, which a lower grid may be the first to need.
    width = holder.clientWidth;
    height = element.clientHeight;
  };
  /** The bar that the first edit brings up must not cover the cell it is about. */
  const uncover = (lowered) => {
    const { activeElement } = document;
    const bottom = holder.getBoundingClientRect().top + holder.clientHeight;
    const covered = activeElement.getBoundingClientRect().bottom - bottom;
    if (activeElement !== holder && holder.contains(activeElement) && covered > 0 && covered <= lowered) {
      holder.scrollTop += covered;
    }
  };

  const redraw = () => {
    waiting = editing;
    if (editing) {
      grid.rowManager.renderer.scrollRows(holder.scrollTop);
    } else {
      grid.redraw();
    }
  };
  const observer = new ResizeObserver(() => {
    const before = { width, height };
    measure();
    // A lower grid has all its rows already.
    if (width !== before.width || height > before.height) {
      redraw();
    }
    uncover(before.height - height);
  });

  grid.on('tableBuilt', () => {
    measure();
    observer.observe(element);
  });
  grid.on('tableDestroyed', () => {
    observer.disconnect();
    waiting = false;
  });
  grid.on('cellEditing', () => {
    editing = true;
  });
  for (const event of ['cellEdited', 'cellEditCancelled']) {
    grid.on(event, () => {
      editing = false;
      // Not from inside the grid's own event: it is still using the row.
      window.setTimeout(() => waiting && redraw());
    });
  }
}

export { Tabulator };
