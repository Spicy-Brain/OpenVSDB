// Pieces shared by the table grid and the query results.
import { indentJson, restoreLineBreaks } from './text';
import { getVsCodeApi } from './vscodeApi.js';
import { isTextColumn, parseInputToScalar, scalarEquals } from './valueParsing';

/** Wire up messaging. `sendRequest` returns the id that the answer will carry. */
export function connectToHost(handleEvent) {
  const vscode = getVsCodeApi();
  let counter = 0;
  window.addEventListener('message', (event) => handleEvent(event.data));
  const sendRequest = (kind, payload = {}) => {
    counter += 1;
    const requestId = `r${Date.now()}_${counter}`;
    vscode.postMessage({ kind, requestId, ...payload });
    return requestId;
  };
  return { vscode, sendRequest };
}

export function createStatusBar(element) {
  let timeout;
  // An error stays until something else happens: it may need reading twice.
  return (message, isError = false, stays = isError) => {
    element.textContent = message;
    element.classList.toggle('error', isError);
    window.clearTimeout(timeout);
    if (!stays) {
      timeout = window.setTimeout(() => {
        element.textContent = '';
      }, 5000);
    }
  };
}

/** Colours a card or tab for its environment, and names that in the strip along its top. */
export function applyEnvironment(root, strip, environment) {
  strip.hidden = !environment;
  strip.textContent = environment === 'prod' ? 'production' : environment;
  if (environment) {
    root.dataset.env = environment;
  } else {
    delete root.dataset.env;
  }
}

export async function copyText(text, showStatus) {
  try {
    await navigator.clipboard.writeText(text);
    showStatus('Copied.');
  } catch (error) {
    showStatus('Copy failed.', true);
    console.error(error);
  }
}

/** For the few places where Tabulator takes HTML: menu labels and tooltips. */
export function escapeHtml(text) {
  const element = document.createElement('span');
  element.textContent = text;
  return element.innerHTML;
}

export function displayText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Fill a cell with a value; NULL must look different from the text "NULL". */
export function renderValue(value) {
  const element = document.createElement('span');
  element.className = 'dbx-value';
  if (value === null || value === undefined) {
    element.classList.add('dbx-null');
    element.textContent = 'NULL';
  } else {
    // A cell shows one line; a megabyte of it only slows scrolling down.
    const text = String(value);
    element.textContent = text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }
  return element;
}

/**
 * Make a change to the layout once the mouse button is up. A press ends the edit
 * in progress, and if the cell under the mouse then moves, it is not clicked.
 */
export function whenReleased(change) {
  if (document.documentElement.matches(':active')) {
    window.addEventListener('mouseup', () => window.setTimeout(change), { once: true });
  } else {
    change();
  }
}

/**
 * A button can be disabled, hidden, or gone once it did its work. The focus then
 * falls to the page, and Tab starts at the top. Returns a function that hands the
 * focus back to the button, or else to a field or grid near it: on another button,
 * Enter pressed twice would press that one too.
 */
export function createFocusKeeper(root) {
  const usable = (element) => !element.disabled && element.checkVisibility();
  let candidates = [];
  root.addEventListener('focusin', ({ target }) => {
    const near = [...root.querySelectorAll('input, select, .tabulator-tableholder')];
    const before = near.filter((element) => element.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
    candidates = target.matches('button') ? [target, ...before.reverse(), ...near] : [];
  });
  root.addEventListener('focusout', ({ target }) => {
    // It was left, unless it is gone by the time this is over or VS Code took the focus, as its dialogs do.
    setTimeout(() => {
      if (candidates[0] === target && usable(target) && document.hasFocus()) {
        candidates = [];
      }
    });
  });
  const keepFocus = () => {
    const lost = [document.body, candidates[0]].includes(document.activeElement);
    if (lost && document.hasFocus()) {
      candidates.find(usable)?.focus({ preventScroll: true });
    }
  };
  window.addEventListener('focus', keepFocus);
  return keepFocus;
}

/** Tab would go on from the last button of a dialog to VS Code itself, where Escape does not close it. */
export function keepTabInside(dialog) {
  dialog.addEventListener('keydown', (event) => {
    const controls = [...dialog.querySelectorAll('button, input, textarea, [tabindex="0"]')].filter(
      (control) => !control.disabled,
    );
    const [from, to] = event.shiftKey ? [controls[0], controls.at(-1)] : [controls.at(-1), controls[0]];
    if (event.key === 'Tab' && event.target === from) {
      event.preventDefault();
      to.focus();
    }
  });
}

/** End an edit in progress as a click elsewhere would, keeping what was typed. */
export function finishEditing() {
  document.querySelector('.dbx-editor')?.blur();
}

/** An input turns pasted line breaks into spaces, so let a text area take its place. */
export function keepPastedLines(input, onReplace) {
  input.addEventListener('paste', (event) => {
    const text = event.clipboardData.getData('text/plain');
    if (!/[\r\n]/.test(text)) {
      return;
    }
    event.preventDefault();
    const area = document.createElement('textarea');
    for (const { name, value } of input.attributes) {
      area.setAttribute(name, value);
    }
    area.value = input.value;
    const { selectionStart, selectionEnd } = input;
    onReplace?.(area);
    input.replaceWith(area);
    area.setRangeText(text, selectionStart, selectionEnd, 'end');
    area.focus();
  });
}

/**
 * Tabulator editor for one column. Unlike the built-in one it leaves a cell
 * alone when nothing was typed, so passing through NULL does not turn it into
 * an empty string, and it keeps line breaks.
 */
export function cellEditor(column, showStatus) {
  return (cell, onRendered, success, cancel) => {
    const value = cell.getValue();
    const text = displayText(value);
    const { title } = cell.getColumn().getDefinition();

    let input = document.createElement(/[\r\n]/.test(text) ? 'textarea' : 'input');
    input.className = 'dbx-editor';
    input.setAttribute('aria-label', `Edit ${title}`);
    input.setAttribute('spellcheck', 'false');
    input.value = text;
    if (value === null || value === undefined) {
      input.placeholder = 'NULL';
    }
    const untouched = input.value;

    let finished = false;
    const finish = (save) => {
      if (finished) {
        return;
      }
      finished = true;
      if (save && input.value !== untouched) {
        const typed = parseInputToScalar(restoreLineBreaks(text, input.value), column, value);
        if (typed === null && !column.nullable && !input.value.trim()) {
          showStatus(`${title} cannot be empty.`, true);
        } else if (!scalarEquals(typed, value)) {
          success(typed);
          return;
        }
      }
      // Tabulator would not report the end of an edit that changes nothing.
      cancel();
    };

    const onBlur = (event) => {
      if (event.target === input) {
        finish(true);
      }
    };

    const onKeyDown = (event) => {
      const command = event.ctrlKey || event.metaKey;
      const focusCell = () => cell.getElement().focus({ preventScroll: true });
      if (event.key === 'Escape') {
        finish(false);
        focusCell();
      } else if (event.key === 'Enter' && (input.tagName === 'INPUT' || command)) {
        event.preventDefault();
        finish(true);
        focusCell();
      } else if (event.key === 'Tab') {
        if (event.shiftKey ? cell.navigatePrev() : cell.navigateNext()) {
          event.preventDefault();
        } else {
          // The last one: from its cell, the browser goes on to what follows.
          finish(true);
          focusCell();
        }
      } else if (command && /^(w|F4)$/i.test(event.key)) {
        // VS Code closes the tab, and asks about what is staged by then.
        finish(true);
      }
      if (!isAppShortcut(event)) {
        event.stopPropagation();
      }
    };

    const listen = () => {
      input.addEventListener('blur', onBlur);
      input.addEventListener('keydown', onKeyDown);
    };
    listen();
    if (isTextColumn(column)) {
      keepPastedLines(input, (area) => {
        input = area;
        listen();
        // Once it has taken the place of the input.
        queueMicrotask(() => showTextArea(area));
      });
    }
    onRendered(() => {
      input.focus({ preventScroll: true });
      if (input.tagName === 'INPUT') {
        input.select();
      } else if (input.tagName === 'TEXTAREA') {
        showTextArea(input);
      }
    });
    return input;
  };
}

/**
 * It is higher and wider than its cell. Past the end of the row it would have the
 * rows scroll further than the headers can, so there it opens to the left.
 */
function showTextArea(area) {
  const cell = area.parentElement;
  const row = cell.parentElement;
  const room = Math.max(row.offsetWidth, row.closest('.tabulator-tableholder').clientWidth);
  const start = cell.offsetLeft + cell.clientLeft;
  const over = start + area.offsetWidth - room;
  area.style.left = `${-Math.min(Math.max(over, 0), start)}px`;
  area.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Keys VS Code may have a command for, as opposed to those that edit text or move in a grid. */
function isAppShortcut({ key, ctrlKey, metaKey, altKey }) {
  return /^F\d+$/.test(key) || ((ctrlKey || metaKey) && !altKey && /^[^acvxyz]$/i.test(key));
}

/** Pretty-printed JSON, or the value as it is. */
export function formatForViewer(value) {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  const text = String(value);
  if (/^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return indentJson(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** A read-only dialog with a cell's whole value. */
export function createValueViewer(showStatus) {
  const dialog = document.createElement('dialog');
  dialog.className = 'modalDialog';
  dialog.setAttribute('aria-labelledby', 'valueViewerTitle');
  dialog.innerHTML = `
    <form method="dialog" class="dialogBody">
      <h1 id="valueViewerTitle"></h1>
      <pre class="ddl" tabindex="0"></pre>
      <div class="actions">
        <button type="button" class="secondary" data-copy>Copy</button>
        <button>Close</button>
      </div>
    </form>
  `;
  document.body.appendChild(dialog);
  keepTabInside(dialog);
  let current = null;
  dialog.querySelector('[data-copy]').addEventListener('click', () => copyText(displayText(current), showStatus));
  return (title, value) => {
    current = value;
    dialog.querySelector('h1').textContent = title;
    dialog.querySelector('pre').textContent = formatForViewer(value);
    dialog.showModal();
    // VS Code's webviews do not allow the autofocus attribute.
    dialog.querySelector('button:not([data-copy])').focus();
  };
}
