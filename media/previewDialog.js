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

  const title = dialog.querySelector('h1');
  const note = dialog.querySelector('p');
  const sql = dialog.querySelector('pre');
  const [cancel, apply] = dialog.querySelectorAll('button');

  let resolve = null;
  dialog.addEventListener('close', () => {
    const confirmed = dialog.returnValue === 'apply';
    // Otherwise Escape would repeat the previous answer.
    dialog.returnValue = '';
    resolve?.(confirmed);
    resolve = null;
  });

  const confirm = ({ statements, environment, inTransaction = false }) => {
    const production = environment === 'prod';
    const count = `${statements.length} change${statements.length === 1 ? '' : 's'}`;
    title.textContent = production ? `Apply ${count} to PRODUCTION?` : `Apply ${count}?`;
    note.textContent = inTransaction
      ? 'These run inside the open transaction and are saved when you commit it.'
      : 'Either all of these are saved or none.';
    const shown = statements.slice(0, MAX_SHOWN);
    if (shown.length < statements.length) {
      shown.push(`-- … and ${statements.length - shown.length} more`);
    }
    sql.textContent = shown.join('\n');
    dialog.classList.toggle('production', production);
    apply.textContent = production ? 'Apply to production' : 'Apply';
    apply.classList.toggle('danger', production);
    // A stray Enter should be harmless where it matters.
    cancel.autofocus = production;
    apply.autofocus = !production;
    dialog.showModal();
    return new Promise((settle) => {
      resolve = settle;
    });
  };
  confirm.dismiss = () => dialog.close('');
  return confirm;
}
