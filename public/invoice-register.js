(() => {
  'use strict';

  const register = document.getElementById('invoiceSection');
  const records = document.getElementById('invoiceTableBody');
  if (!register || !records) return;

  // Keep the menu outside the scrollable table and reuse the actual row buttons.
  const menu = document.createElement('div');
  menu.id = 'invoice-action-menu';
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  menu.hidden = true;
  document.body.append(menu);

  let active;

  function close(restoreFocus = false) {
    if (!active) return false;
    const { trigger, source, actions } = active;
    active = null;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    for (const { button, icon, labelled } of actions) {
      button.removeAttribute('role');
      button.removeAttribute('tabindex');
      if (!labelled) button.removeAttribute('data-vv-action-text');
      if (icon) button.classList.add('vv-icon-action');
      source.append(button);
    }
    if (restoreFocus) {
      const view = trigger.closest('tr')?.querySelector('.invoice-view-action');
      const destination = [trigger, view, register.querySelector('[data-register-search="invoices"]')]
        .find(control => control?.getClientRects().length);
      destination?.focus({ preventScroll: true });
    }
    return true;
  }

  function position() {
    if (!active) return;
    const trigger = active.trigger;
    const anchor = trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const right = left + (viewport?.width || document.documentElement.clientWidth);
    const bottom = top + (viewport?.height || innerHeight);
    if (!trigger.getClientRects().length || anchor.bottom < top || anchor.top > bottom) {
      close(menu.contains(document.activeElement));
      return;
    }

    const margin = 8;
    const below = bottom - anchor.bottom - 2 * margin;
    const above = anchor.top - top - 2 * margin;
    menu.style.maxWidth = `${Math.max(0, right - left - 2 * margin)}px`;
    menu.style.maxHeight = `${Math.max(0, below, above)}px`;
    const { width, height } = menu.getBoundingClientRect();
    const x = Math.max(left + margin, Math.min(anchor.right - width, right - width - margin));
    const preferredY = height <= below || below >= above ? anchor.bottom + margin : anchor.top - margin - height;
    const y = Math.max(top + margin, Math.min(preferredY, bottom - height - margin));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    const focused = document.activeElement;
    if (focused !== menu && menu.contains(focused)) revealAction(focused);
  }

  function revealAction(button) {
    const menuTop = menu.getBoundingClientRect().top + menu.clientTop;
    const menuBottom = menuTop + menu.clientHeight;
    const item = button.getBoundingClientRect();
    if (item.top < menuTop) menu.scrollTop -= menuTop - item.top;
    else if (item.bottom > menuBottom) menu.scrollTop += item.bottom - menuBottom;
  }

  function focusAction(button) {
    (button || menu).focus({ preventScroll: true });
    if (button) revealAction(button);
  }

  function open(trigger, focusLast = false) {
    close();
    const source = trigger.previousElementSibling;
    const actions = [...source.querySelectorAll(':scope > button')].map(button => ({
      button,
      icon: button.classList.contains('vv-icon-action'),
      labelled: button.hasAttribute('data-vv-action-text')
    }));
    if (!actions.length) return;
    active = { trigger, source, actions };
    const reference = trigger.closest('tr').querySelector('.invoice-reference').textContent.trim();
    menu.setAttribute('aria-label', `Actions for ${reference}`);
    for (const { button } of actions) {
      button.setAttribute('data-vv-action-text', '');
      button.classList.remove('vv-icon-action');
      button.setAttribute('role', 'menuitem');
      button.tabIndex = -1;
      menu.append(button);
    }
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    position();
    if (!active) return;
    menu.scrollTop = 0;
    const enabled = menu.querySelectorAll('button:not(:disabled)');
    focusAction(enabled[focusLast ? enabled.length - 1 : 0]);
  }

  register.addEventListener('click', event => {
    const trigger = event.target.closest('[data-invoice-more]');
    if (!trigger) return;
    if (trigger === active?.trigger) close(true);
    else open(trigger);
  });
  register.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || !event.target.matches('[data-invoice-more]')) return;
    event.preventDefault();
    open(event.target, event.key === 'ArrowUp');
  });

  // Close before the original button handler captures its return-focus target.
  menu.addEventListener('click', event => {
    if (event.target.closest('button:not(:disabled)')) close(true);
  }, true);
  menu.addEventListener('keydown', event => {
    if (event.key === 'Tab') {
      close(true);
      return;
    }
    const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement);
    const next = {
      ArrowDown: (current + 1) % buttons.length,
      ArrowUp: current <= 0 ? buttons.length - 1 : current - 1,
      Home: 0,
      End: buttons.length - 1
    }[event.key];
    let target = buttons[next];
    if (!target && event.key.length === 1 && event.key !== ' ' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const start = current + 1;
      const initial = event.key.toLowerCase();
      target = [...buttons.slice(start), ...buttons.slice(0, start)].find(button =>
        (button.getAttribute('aria-label') || button.textContent).trim().toLowerCase().startsWith(initial)
      );
    }
    if (!target) return;
    event.preventDefault();
    focusAction(target);
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !close(true)) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  for (const name of ['focusin', 'pointerdown']) {
    document.addEventListener(name, event => {
      if (active && !menu.contains(event.target) && !active.trigger.contains(event.target)) close();
    });
  }
  document.addEventListener('scroll', event => { if (!menu.contains(event.target)) position(); }, true);
  window.addEventListener('resize', position);
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  window.addEventListener('vv:auth-changed', () => close());
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(position);
    observer.observe(register);
    observer.observe(menu);
  }
  new MutationObserver(() => {
    if (active && !active.trigger.isConnected) close(menu.contains(document.activeElement));
  }).observe(records, { childList: true });

  window.VoxelInvoiceRegister = Object.freeze({ closeActionMenu: () => close(true) });
})();
