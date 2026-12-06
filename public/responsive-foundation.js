(() => {
  'use strict';

  const wraps = '.table-wrap,.mini-table-wrap,.procurement-table-wrap';
  const managedRegions = new WeakMap();
  const watched = new WeakSet();

  function measureTables() {
    for (const wrap of document.querySelectorAll(wraps)) {
      if (!watched.has(wrap)) {
        watched.add(wrap);
        resize?.observe(wrap);
      }
      const table = wrap.querySelector('table');
      if (table && !watched.has(table)) {
        watched.add(table);
        resize?.observe(table);
      }
      if (!wrap.getClientRects().length) continue;

      const scrollable = wrap.scrollWidth > wrap.clientWidth + 1;
      let hint = wrap.querySelector(':scope > .table-scroll-hint');
      if (scrollable && !hint) {
        hint = document.createElement('p');
        hint.className = 'table-scroll-hint';
        hint.textContent = 'Scroll this table horizontally to see additional columns.';
        wrap.prepend(hint);
      }
      if (hint) hint.hidden = !scrollable;
      if (scrollable && !managedRegions.has(wrap)) {
        const attributes = ['tabindex', 'role', 'aria-label'].map(name => [name, wrap.getAttribute(name)]);
        managedRegions.set(wrap, attributes);
        wrap.tabIndex = 0;
        wrap.setAttribute('role', 'region');
        if (!wrap.hasAttribute('aria-label')) {
          const label = table?.caption?.textContent.trim() ||
            wrap.closest('.page-section')?.querySelector('h2')?.textContent.trim() ||
            'Records table';
          wrap.setAttribute('aria-label', label);
        }
      } else if (!scrollable && managedRegions.has(wrap)) {
        for (const [name, value] of managedRegions.get(wrap)) {
          if (value === null) wrap.removeAttribute(name);
          else wrap.setAttribute(name, value);
        }
        managedRegions.delete(wrap);
      }
    }
  }

  function labelTables() {
    for (const table of document.querySelectorAll('.table-wrap table,.mini-table-wrap table,.quality-register table')) {
      if (table.closest('[data-procurement-root]')) continue;
      const headings = [...table.querySelectorAll('thead th')];
      if (!headings.length) continue;
      table.classList.add('responsive-table');
      for (const row of table.querySelectorAll('tbody tr')) {
        [...row.cells].forEach((cell, index) => {
          if (cell.colSpan !== 1 || !headings[index]) return;
          cell.dataset.label = headings[index].textContent.trim();
          if (table.classList.contains('invoice-table') || cell.querySelector(':scope > .record-cell-value')) return;
          const value = document.createElement('div');
          value.className = 'record-cell-value';
          value.append(...cell.childNodes);
          cell.append(value);
        });
      }
    }
  }

  function measureViewport() {
    const viewport = window.visualViewport;
    const style = document.documentElement.style;
    style.setProperty('--vv-viewport-top', `${Math.round(viewport?.offsetTop || 0)}px`);
    style.setProperty('--vv-viewport-height', `${Math.floor(Math.min(innerHeight, viewport?.height || innerHeight))}px`);
    const nav = [...document.querySelectorAll('.mobile-bottom-nav')].find(node => node.getClientRects().length);
    style.setProperty('--vv-bottom-nav-height', `${Math.ceil(nav?.getBoundingClientRect().height || 0)}px`);
  }

  let scheduled = false, rowsChanged = true;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (rowsChanged) {
        rowsChanged = false;
        labelTables();
      }
      measureTables();
      measureViewport();
    });
  }

  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;

  function start() {
    schedule();
    new MutationObserver(() => {
      rowsChanged = true;
      schedule();
    }).observe(document.body, { childList: true, subtree: true });
    window.visualViewport?.addEventListener('resize', () => {
      measureViewport();
      const active = document.activeElement;
      if (active?.matches('input,textarea,select') && active.closest('.dialog-panel')) {
        requestAnimationFrame(() => active.scrollIntoView({ block: 'nearest' }));
      }
    });
    window.visualViewport?.addEventListener('scroll', measureViewport);
    window.addEventListener('resize', schedule);
    document.addEventListener('keydown', event => {
      const dialog = document.querySelector('.dialog-backdrop.active .dialog-panel');
      if (dialog?.classList.contains('vv-managed-dialog')) return;
      if (dialog && event.key === 'Tab') {
        const controls = [...dialog.querySelectorAll('button,input,select,textarea,a[href],summary')]
          .filter(node => !node.disabled && node.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first && last) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last && first) {
          event.preventDefault();
          first.focus();
        }
      }
      if (event.key !== 'Escape') return;
      if (dialog) window.hideDialog?.();
      for (const menu of document.querySelectorAll('.record-action-menu[open]')) {
        const returnFocus = menu.contains(document.activeElement);
        menu.open = false;
        if (returnFocus) menu.querySelector(':scope > summary')?.focus({ preventScroll: true });
      }
    });
    document.addEventListener('toggle', event => {
      if (!event.target.matches('.record-action-menu[open]')) return;
      for (const menu of document.querySelectorAll('.record-action-menu[open]')) {
        if (menu !== event.target) menu.open = false;
      }
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
