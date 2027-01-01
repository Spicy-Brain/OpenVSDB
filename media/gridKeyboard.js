// Tabulator's headers, cells, and menus only answer to the mouse. This has keys
// do the same: Enter clicks, Shift+F10 opens the menu, and Escape leaves.

/**
 * Header titles have the class `dbx-col-title`; those and the cells need a
 * tabindex. `leave` moves the focus out of the grid, which has too many cells
 * to tab through them all.
 */
export function addGridKeys(grid, element, leave) {
  element.addEventListener('keydown', (event) => {
    const { target } = event;
    const isTitle = target.matches('.dbx-col-title');
    const isCell = target.matches('.tabulator-cell');
    if (event.key === 'Escape') {
      leave();
    } else if ((isTitle || isCell) && event.key === 'F10' && event.shiftKey) {
      // Windows and Linux send the event themselves, macOS does not.
      send(target, 'contextmenu');
    } else if ((isTitle && /^(Enter| )$/.test(event.key)) || (isCell && /^(Enter|F2)$/.test(event.key))) {
      send(target, 'click', { shiftKey: event.shiftKey });
    } else {
      return;
    }
    event.preventDefault();
  });

  grid.on('menuOpened', (component) => {
    const opener = component.getElement();
    addMenuKeys(grid, document.querySelector('.tabulator-menu'), opener.querySelector('.dbx-col-title') ?? opener);
  });
}

function send(target, type, options) {
  const { left, bottom } = target.getBoundingClientRect();
  target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, clientX: left, clientY: bottom, ...options }),
  );
}

function addMenuKeys(grid, menu, opener) {
  const focusOpener = () => opener.focus({ preventScroll: true });
  const items = [...menu.querySelectorAll('.tabulator-menu-item')];
  const enabled = items.filter((item) => !item.matches('.tabulator-menu-item-disabled'));
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-disabled', String(!enabled.includes(item)));
    item.tabIndex = -1;
  }

  // Before the item acts: a dialog it opens gives the focus back when it closes.
  menu.addEventListener('click', focusOpener, true);
  menu.addEventListener('keydown', (event) => {
    const current = enabled.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      enabled[(current + 1) % enabled.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      enabled.at(current <= 0 ? -1 : current - 1)?.focus();
    } else if (event.key === 'Enter' || event.key === ' ') {
      document.activeElement.click();
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      closeMenu(grid);
      focusOpener();
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  });
  enabled[0]?.focus();
}

/** Close the menu that is open, if any. Its items are about the rows it was opened on. */
export function closeMenu(grid) {
  grid.modules.menu.rootPopup?.hide();
}
