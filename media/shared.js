// Pieces shared by the table grid and the query results.
import { getVsCodeApi } from './vscodeApi.js';
import { parseInputToScalar } from './valueParsing';

/** Wire up messaging; returns the function that sends requests to the host. */
export function connectToHost(handleEvent) {
  const vscode = getVsCodeApi();
  let counter = 0;
  window.addEventListener('message', (event) => handleEvent(event.data));
  return (kind, payload = {}) => {
    counter += 1;
    vscode.postMessage({ kind, requestId: `r${Date.now()}_${counter}`, ...payload });
  };
}

export function createStatusBar(element) {
  let timeout;
  return (message, isError = false) => {
    element.textContent = message;
    element.classList.toggle('error', isError);
    window.clearTimeout(timeout);
    // An error stays until something else happens: it may need reading twice.
    if (!isError) {
      timeout = window.setTimeout(() => {
        element.textContent = '';
      }, 5000);
    }
  };
}

export function applyEnvironment(root, badge, environment) {
  badge.hidden = !environment;
  if (environment) {
    root.dataset.env = environment;
    badge.className = `envBadge env-${environment}`;
    badge.textContent = environment === 'prod' ? 'production' : environment;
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
 * Tabulator editor for one column. Unlike the built-in one it leaves a cell
 * alone when nothing was typed, so passing through NULL does not turn it into
 * an empty string, and it keeps line breaks.
 */
export function cellEditor(column) {
  return (cell, onRendered, success, cancel) => {
    const value = cell.getValue();
    const text = displayText(value);
    const multiline = /[\r\n]/.test(text);

    const input = document.createElement(multiline ? 'textarea' : 'input');
    input.className = 'dbx-editor';
    input.setAttribute('aria-label', `Edit ${cell.getColumn().getDefinition().title}`);
    input.spellcheck = false;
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
      if (!save || input.value === untouched) {
        cancel();
        return;
      }
      // Text areas report every line break as \n; put the original kind back.
      const typed = /\r\n/.test(text) ? input.value.replaceAll('\n', '\r\n') : input.value;
      success(parseInputToScalar(typed, column));
    };

    input.addEventListener('blur', () => finish(true));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        finish(false);
      } else if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) {
        finish(true);
      }
      event.stopPropagation();
    });
    onRendered(() => {
      input.focus({ preventScroll: true });
      if (!multiline) {
        input.select();
      }
    });
    return input;
  };
}

/** Pretty-printed JSON, or the value as it is. */
export function formatForViewer(value) {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  const text = String(value);
  if (/^\s*[[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      // Parsing rounds big numbers; showing a wrong one is worse than one line.
      return /\d{16,}/.test(text) ? text : JSON.stringify(parsed, null, 2);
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
        <button autofocus>Close</button>
      </div>
    </form>
  `;
  document.body.appendChild(dialog);
  let current = null;
  dialog.querySelector('[data-copy]').addEventListener('click', () => copyText(displayText(current), showStatus));
  return (title, value) => {
    current = value;
    dialog.querySelector('h1').textContent = title;
    dialog.querySelector('pre').textContent = formatForViewer(value);
    dialog.showModal();
  };
}
