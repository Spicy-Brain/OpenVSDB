import { keepTabInside } from './shared.js';

const MAX_SHOWN = 200;

/**
 * Shows the statements an edit will run and waits for a decision. Returns a
 * function that resolves to true when they should run, with a `dismiss()` that
 * answers no.
 */
export function createPreviewDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'modalDialog previewDialog';
  dialog.setAttribute('aria-labelledby', 'previewTitle');
  dialog.setAttribute('aria-describedby', 'previewNote');
  dialog.innerHTML = `
    <form method="dialog" class="dialogBody">
      <h1 id="previewTitle"></h1>
      <p id="previewNote"></p>
      <pre class="ddl" tabindex="0"></pre>
      <div class="actions">
        <button value="cancel" class="secondary">Cancel</button>
        <button value="apply"></button>
      </div>
    </form>
  `;
  document.body.appendChild(dialog);
  keepTabInside(dialog);

  const title = dialog.querySelector('h1');
  const note = dialog.querySelector('p');
  const sql = dialog.querySelector('pre');
  const [cancel, apply] = dialog.querySelectorAll('button');

  let resolve = null;
  dialog.addEventListener('close', () => {
    const confirmed = dialog.returnValue === 'apply';
    // Otherwise Escape would repeat the previous answer.
    dialog.returnValue = '';
    // The button that opened it is disabled by now, so the focus stayed in here.
    if (dialog.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    resolve?.(confirmed);
    resolve = null;
  });

  const confirm = ({ statements, environment, inTransaction = false }) => {
    const production = environment === 'prod';
    // Each statement changes one row, but maybe several values in it.
    const rows = `${statements.length} row${statements.length === 1 ? '' : 's'}`;
    title.textContent = production ? `Update ${rows} on PRODUCTION?` : `Update ${rows}?`;
    note.textContent = inTransaction
      ? 'This runs inside the open transaction and is saved when you commit it.'
      : 'Either all of these are saved or none.';
    note.hidden = statements.length === 1 && !inTransaction;
    const shown = statements.slice(0, MAX_SHOWN);
    if (shown.length < statements.length) {
      shown.push(`-- … and ${statements.length - shown.length} more`);
    }
    sql.textContent = shown.join('\n');
    dialog.classList.toggle('production', production);
    apply.textContent = production ? 'Apply to production' : 'Apply';
    apply.classList.toggle('danger', production);
    dialog.showModal();
    // A stray Enter should be harmless where it matters. VS Code's webviews do
    // not allow the autofocus attribute.
    (production ? cancel : apply).focus();
    return new Promise((settle) => {
      resolve = settle;
    });
  };
  confirm.dismiss = () => dialog.close('');
  return confirm;
}
