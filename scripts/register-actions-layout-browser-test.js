'use strict';

// Compare real workspace assets with the same synthetic authenticated records.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { chromium } = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');
const fixtures = require('./staff-mobile-browser-test');

const project = path.resolve(__dirname, '..');
const assets = path.join(process.env.VV_ACTION_SOURCE_ROOT || project, 'public');
const before = process.env.VV_ACTION_PHASE === 'before';
const reportDirectory = process.env.UI_PROOF_DIR || '/tmp/voxelveda-action-layout';
const admin = { id: 9953, name: 'Synthetic workspace operator', username: 'fixture.layout', role: 'admin',
  email: 'fixture.layout@example.invalid', active: 1, account_status: 'ACTIVE', session_version: 1, mfa_enabled: 1 };
const reader = { ...admin, id: 9954, role: 'accountant', permissions: ['VIEW_RFQS'] };
for (const actor of [admin, reader]) fixtures.identities.set(actor.id, actor);

function session(actor) {
  const token = jwt.sign({ id: actor.id }, process.env.JWT_SECRET, { expiresIn: '1h', jwtid: crypto.randomUUID() });
  fixtures.sessions.set(crypto.createHash('sha256').update(token).digest('hex'), { id: `fixture-${actor.id}`, user_id: actor.id,
    session_version: 1, assurance_level: 2 });
  return token;
}

const stock = { id: 801, product_name: 'Synthetic gear blank', batch_code: 'BATCH-FIXTURE', current_unit_qty: 4, input_unit_qty: 8, current_value: 50 };
const movement = { id: 809, stock_id: 801, product_name: stock.product_name, quantity: 4, unit_price: 12.5, total_price: 50, issued_to: 'Fixture assembly' };
const rfqs = [{ id: 802, customer_name: 'Synthetic customer', email: 'fixture.customer@example.invalid', material: 'PLA', quantity: 8, status: 'pending' }];
const invoice = { id: 803, invoice_no: 'INV-FIXTURE', customer_name: 'Synthetic customer', status: 'draft', total: 30, paid_amount: 0, balance_due: 30 };
const material = { id: 804, item_name: 'Synthetic material', current_qty: 1, input_qty: 3, reorder_level: 2, current_value: 20 };
const staff = { ...reader, id: 805, name: 'Synthetic staff member', role: 'staff', employee_number: 'VV-FIXTURE' };
const customer = { id: 810, company_name: 'Synthetic customer with an extended company name', email: 'accounts.long.fixture@example.invalid', total_spend: 3456789.99, order_count: 102 };
const supplier = { id: 811, supplier_name: 'Synthetic supplier with extended business name', category: 'Materials', payment_terms: '30 days' };
const expense = { id: 812, supplier_name: supplier.supplier_name, expense_date: '2026-11-15', status: 'overdue', total_amount: 14327, total_paid: 1000, balance_due: 13327, invoice_no: 'SYNTHETIC-BILL-812', category: 'Materials' };
const delayedExpenseSearch = 'Older expense filter';
const latestExpenseSearch = 'Current expense filter';
const pages = [
  ['', 'dashboardSection', '#rfqChart', ['.operations-priority-grid', '.command-status-grid', '.dashboard-kpis', '.chart-grid']],
  ['rfqs', 'rfqSection', '#rfqTableBody .register-action-cell', ['.section-head', '.register-control-panel', '#rfqTableBody .vv-action-toolbar', '#rfqCustomerName', '.register-list-heading']],
  ['invoices', 'invoiceSection', '[data-invoice-id="803"]', ['.invoice-register-header', '.invoice-register-actions', '.vv-invoice-folder-actions', '.register-control-panel', '.invoice-actions']],
  ['staff', 'staffSection', '#staffTableBody .staff-account-actions', ['.section-head', '.admin-workhub-grid', '.admin-workhub-control', '.register-control-panel', '.staff-account-actions']],
  ['customers', 'customerSection', '#customerTableBody button', ['.section-head', '.register-control-panel', '#customerTableBody .vv-action-toolbar']],
  ['suppliers', 'supplierSection', '#supplierTableBody button', ['.section-head', '.register-control-panel', '#supplierSearch', '#supplierTableBody .vv-action-toolbar']],
  ['expenses', 'expenseSection', '#expenseTableBody button', ['.section-head', '.metric-grid', '.expense-register-controls', '#expenseSearch', '.expense-table-wrap', '#expenseTableBody .vv-action-toolbar']],
  ['stock-out', 'stockUsageSection', '#stockUsageTableBody button', ['.section-head', '.register-control-panel', '#stockUsageTableBody .vv-action-toolbar']],
  ['stock', 'stockSection', '#stockTableBody button', ['.section-head', '.stock-toolbar', '.register-control-panel', '#stockTableBody .vv-action-toolbar']],
  ['raw-material', 'rawMaterialSection', '#rawMaterialTableBody button', ['.section-head', '.metric-grid', '.register-control-panel', '#rawMaterialTableBody .vv-action-toolbar']],
  ['packaging', 'packagingSection', '#packagingTableBody button', ['.section-head', '.metric-grid', '.register-control-panel', '#packagingTableBody .vv-action-toolbar']]
];

async function recordLayout(page, selector, views) {
  return page.locator(selector).evaluate((section, views) => {
    const rect = node => {
      const { x, y, width, height, bottom } = node.getBoundingClientRect();
      return { x, y, width, height, bottom };
    };
    const areas = {};
    for (const selector of views) {
      const node = section.querySelector(selector);
      if (!node || !node.getClientRects().length) continue;
      const actions = [...node.querySelectorAll('button,a,summary')].filter(button => button.getClientRects().length &&
        (button.tagName === 'SUMMARY' || !button.closest('details:not([open])'))).map(button => ({ ...rect(button),
        label: button.getAttribute('aria-label') || button.textContent.trim(), iconOnly: button.classList.contains('vv-icon-action') }));
      areas[selector] = { ...rect(node), gap: getComputedStyle(node).gap, actions };
    }
    const navigation = performance.getEntriesByType('navigation')[0];
    const timing = { domContentLoadedMs: navigation.domContentLoadedEventEnd, recordsReadyMs: performance.now(),
      transferBytes: navigation.transferSize + performance.getEntriesByType('resource').reduce((total, item) => total + item.transferSize, 0) };
    return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, sidebarCount: document.querySelectorAll('.sidebar').length,
      searchInputs: Array.from(section.querySelectorAll('input[type="search"],input[id$="Search"]')).filter(el => el.getClientRects().length).length,
      areas, timing };
  }, views);
}

async function checkHeaderInsets(browser, origin, actor, pathname) {
  const portrait = { width: 393, height: 852 };
  const context = await browser.newContext({ viewport: portrait, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await context.addCookies([{ url: origin, name: 'vv_session', value: session(actor), httpOnly: true }]);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const header = page.locator('.main > .topbar');
    const menu = header.locator('.topbar-menu-btn');
    await page.goto(origin + pathname);
    await page.locator('#dashboardSection').waitFor();
    for (const [viewport, insets] of [
      [portrait, { top: 59, left: 0, right: 0, bottom: 34 }],
      [{ width: 852, height: 393 }, { top: 0, left: 59, right: 59, bottom: 21 }],
      [portrait, { top: 0, left: 0, right: 0, bottom: 0 }]
    ]) {
      await page.setViewportSize(viewport);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const box = await header.boundingBox();
      assert(box.y >= insets.top && box.y <= insets.top + 16, pathname + ': header clears the status bar without double spacing');
      assert(box.x >= insets.left && box.x + box.width <= viewport.width - insets.right, pathname + ': header clears side cutouts');
      assert((await page.locator('#dashboardSection').boundingBox()).y >= box.y + box.height, pathname + ': header clears the first section');
      if (insets.top && actor.role === 'staff') {
        await page.evaluate(() => window.scrollTo({ top: 270, behavior: 'instant' }));
        assert(await page.evaluate(() => window.scrollY > 0));
        assert((await header.boundingBox()).y >= insets.top, 'Sticky staff header stays clear while scrolling');
      }
      await menu.tap();
      await page.locator('.sidebar .sidebar-close').tap();
      await page.locator('.sidebar').waitFor({ state: 'hidden' });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    }
  } finally {
    await context.close();
  }
}

async function main() {
  let writes = 0;
  let releaseDelayedExpense;
  const delayedExpense = new Promise(resolve => { releaseDelayedExpense = resolve; });
  const instance = await fixtures.makeServer(assets, fs.readFileSync(path.join(assets, 'logo.png')), (app, { auth }) => {
    app.get('/vendor/chart.umd.js', (_req, res) => res.sendFile(path.join(project, 'node_modules/chart.js/dist/chart.umd.js')));
    app.get('/api/tasks', auth, (_req, res) => res.json({ tasks: [] }));
    app.get('/api/attendance/all', auth, (_req, res) => res.json({ attendance: [] }));
    app.get('/api/rfq', auth, (_req, res) => res.json({ rfqs, total: rfqs.length }));
    app.post('/api/rfq', auth, async (req, res) => {
      writes++;
      assert.ok(req.get('Idempotency-Key'));
      await new Promise(resolve => setTimeout(resolve, 250));
      rfqs.push({ ...req.body, id: 806, status: 'pending' });
      res.status(201).json({ message: 'Saved fixture RFQ.' });
    });
    app.get('/api/invoice', auth, (_req, res) => res.json({ invoices: [invoice], total: 1, summary: { total_value: 30 } }));
    app.get('/api/invoice/folders', auth, (_req, res) => res.json({ folders: [{ key: 'a'.repeat(64), name: invoice.customer_name,
      email: 'fixture.customer@example.invalid', invoice_count: 1 }], total: 1, invoice_total: 1 }));
    app.get('/api/users', auth, (_req, res) => res.json({ users: [staff] }));
    app.get('/api/customers', auth, (_req, res) => res.json({ customers: [customer], total: 1 }));
    app.get('/api/suppliers', auth, (_req, res) => res.json({ suppliers: [supplier], total: 1 }));
    app.get('/api/stock/movements', auth, (_req, res) => res.json({ movements: [movement], total: 1 }));
    app.get('/api/stock', auth, (_req, res) => res.json({ stock: [stock], total: 1 }));
    app.get('/api/materials', auth, (_req, res) => res.json({ materials: [material], total: 1 }));
    app.get('/api/expenses', auth, async (req, res) => {
      const search = String(req.query.search || '');
      if (search === delayedExpenseSearch) {
        await delayedExpense;
        return res.json({ expenses: [{ ...expense, supplier_name: search }], total: 1, page: 1, limit: 25 });
      }
      if (search === latestExpenseSearch) {
        const expenses = Array.from({ length: 25 }, (_, index) => ({
          ...expense, id: 900 + index, supplier_name: index ? search + ' ' + index : search
        }));
        return res.json({ expenses, total: 26, page: 1, limit: 25 });
      }
      const matches = !search || expense.supplier_name.toLowerCase().includes(search.toLowerCase());
      res.json({ expenses: matches ? [expense] : [], total: matches ? 1 : 0, page: 1, limit: 25,
        summary: { total_expense: expense.total_amount, outstanding_debt: expense.balance_due } });
    });
    app.get('/api/dashboard/stats', auth, (_req, res) => res.json({
      rfqs: { total_rfqs: 1, pending_rfqs: 1, statuses: [{ status: 'pending', count: 1 }] },
      invoices: { total_invoices: 1, paid_revenue: 0, statuses: [{ status: 'draft', count: 1 }] },
      finance: { revenue: 30, expenses: 10, net_result: 20, collected_revenue: 0, months: [{ month_key: '2026-11', revenue: 30, expenses: 10 }] },
      supplier_payables: { pending_count: 1, pending_value: 10, categories: [{ category: 'Materials', pending_value: 10, bill_count: 1 }],
        upcoming: [expense], suppliers: [supplier] }
    }));
  });

  let browser;
  const evidence = {};
  try {
    fs.mkdirSync(reportDirectory, { recursive: true });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    if (!before) {
      await checkHeaderInsets(browser, instance.origin, admin, '/admin');
      await checkHeaderInsets(browser, instance.origin, fixtures.identities.get(9401), '/portal/staff');
    }
    for (const width of [320, 390, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      await context.route('**/*', route => route.request().url().startsWith(instance.origin + '/') ? route.continue() : route.abort());
      await context.addCookies([{ url: instance.origin, name: 'vv_session', value: session(admin), httpOnly: true }]);
      const page = await context.newPage();
      for (const [view, section, ready, selectors] of pages) {
        await page.goto(instance.origin + '/admin' + (view ? `?view=${view}` : ''), { waitUntil: 'domcontentloaded' });
        await page.locator('#' + section).waitFor({ state: 'visible' });
        await page.locator(ready).first().waitFor({ state: 'visible' });
        if (view === 'invoices') await page.locator('[data-invoice-folder]').first().waitFor({ state: 'visible' });
        await page.waitForFunction(() => Boolean(window.VoxelActionIcons));
        await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
        const measurements = await recordLayout(page, '#' + section, selectors);
        evidence[`${view || 'dashboard'}-${width}`] = measurements;
        assert.equal(measurements.sidebarCount, 1);
        assert(measurements.scrollWidth <= width + 1, `${view} has horizontal page overflow at ${width}`);
        if (!before) {
          if (view === 'invoices') {
            const alignment = await page.locator('#invoiceSection').evaluate(section => {
              const box = selector => section.querySelector(selector).getBoundingClientRect();
              const middle = selector => {
                const { y, height } = box(selector);
                return y + height / 2;
              };
              return {
                folder: Math.abs(middle('[data-invoice-folder]') - middle('.vv-invoice-folder-glyph svg')),
                search: Math.abs(middle('[data-invoice-folder-search]') - middle('.vv-invoice-folder-search button'))
              };
            });
            assert(alignment.folder <= 1, 'Folder glyph stays centred at ' + width);
            assert(alignment.search <= 1, 'Search action aligns with the field at ' + width);
          }
          if (section === 'dashboardSection') {
            const home = page.locator('#dashboardSection');
            await page.waitForFunction(() => !document.querySelector('#dashboardSection .dashboard-kpis').textContent.includes('Loading'));
            assert.match(await home.locator('#dashboardInvoiceValue').innerText(), /30\.00/);
            assert.match(await home.locator('#dashboardStockWorth').innerText(), /50\.00/);
            assert.match(await home.locator('#dashboardMaterialWorth').innerText(), /40\.00/);
            assert.equal(await home.locator('a, button, nav, [role="button"], [onclick]').count(), 0, 'Home only shows report data');
            assert.equal(await page.locator('.topbar-quick-action').count(), 0, 'No header invoice shortcut');
            assert.equal(await home.locator('.dashboard-kpis .card:visible').count(), 8);
            const aligned = await home.locator('.dashboard-kpis .card:visible').evaluateAll(cards => {
              const rows = new Map();
              for (const card of cards) {
                const top = card.getBoundingClientRect().top;
                const positions = ['h3', 'p', 'span'].map(tag => card.querySelector(tag).getBoundingClientRect().top);
                if (rows.has(top) && positions.some((value, i) => Math.abs(value - rows.get(top)[i]) > 1)) return false;
                rows.set(top, positions);
              }
              return rows.size === (innerWidth < 480 ? 4 : 2);
            });
            assert(aligned, 'KPI titles, totals and descriptions align at ' + width);
            assert.equal(await home.locator('canvas:visible').count(), 4);
            assert.equal(await home.locator('.vv-chart-data').count(), 4, 'All four Home charts rendered their values');
            assert.match(await home.locator('#dashboardNetWorthValue').innerText(), /20\.00/);
            assert.match(await home.locator('#supplierPendingValue').innerText(), /10\.00/);
            assert.equal(await page.locator('.sidebar [data-section="invoiceSection"]').count(), 1);
            if (width === 320) {
              await page.route('**/api/invoice', route => route.abort(), { times: 1 });
              await page.evaluate(() => loadDashboardWidgets());
              assert.equal(await home.locator('#dashboardInvoiceValue').innerText(), 'Not available');
              assert.match(await home.locator('#dashboardStockWorth').innerText(), /50\.00/);
              assert.match(await home.locator('#dashboardMaterialWorth').innerText(), /40\.00/);
            }
            if (width < 1024) {
              const bottomBar = page.locator('.admin-mobile-bottom-nav');
              const panel = await bottomBar.evaluate(nav => {
                const style = getComputedStyle(nav);
                return [style.backgroundColor, style.backgroundImage, style.boxShadow,
                  style.backdropFilter || style.webkitBackdropFilter || 'none',
                  style.borderWidth, style.borderStyle, style.borderRadius, style.borderColor];
              });
              assert.deepEqual(panel.slice(0, 7), ['rgba(0, 0, 0, 0)', 'none', 'none', 'none', '1px', 'solid', '26px'],
                'Bottom navigation retains its rounded frame with a transparent, unblurred background');
              assert.notEqual(panel[7], 'rgba(0, 0, 0, 0)', 'The shared border remains visible');
              const homeButton = bottomBar.locator('[data-section="dashboardSection"]');
              assert.equal(await homeButton.getAttribute('aria-current'), 'page');
              await bottomBar.locator('[data-section="taskSection"]').click();
              assert.equal(await homeButton.getAttribute('aria-current'), null);
              await homeButton.click();
              assert.equal(await homeButton.getAttribute('aria-current'), 'page');
              assert.equal(await page.locator('#activePageTitle').innerText(), 'Dashboard');
              assert.equal(await page.locator('.sidebar .nav-btn.active').getAttribute('data-section'), 'dashboardSection');
            }
          }
          const heading = measurements.areas['.section-head'] || measurements.areas['.invoice-register-header'];
          for (const action of heading?.actions || []) {
            assert(action.label && action.width >= 43 && action.height >= 43, `${view}/${width}: named heading target`);
            assert(action.x + action.width <= width + 1, `${view}/${width}: heading action is within the viewport`);
          }
        }
        if (width !== 320) {
          await page.waitForFunction(() => {
            const loader = document.getElementById('vvGlobalBrandLoader');
            return !loader || getComputedStyle(loader).visibility === 'hidden' && Number(getComputedStyle(loader).opacity) === 0;
          });
          await page.screenshot({ path: path.join(reportDirectory, `${before ? 'before' : 'after'}-${view || 'dashboard'}-${width}.png`), animations: 'disabled' });
        }
      }
      if (width === 390) {
        for (const [view, action, dialogTitle, field] of [
          ['customers', 'Add Customer', 'Add Customer', '#customerCompanyName'],
          ['suppliers', 'Add Supplier', 'Add Supplier Profile', '#supplierName'],
          ['expenses', 'Add Expense', 'Add Expense', '#expenseSupplier']
        ]) {
          await page.goto(instance.origin + '/admin?view=' + view);
          await page.getByRole('button', { name: action, exact: true }).click();
          const dialog = page.getByRole('dialog', { name: dialogTitle, exact: true });
          await dialog.waitFor();
          const labels = await dialog.locator(field).evaluate(el => Array.from(el.labels || [], label => label.textContent.trim()));
          evidence[view + '-dialog-' + width] = { labels, layout: await recordLayout(page, '#dialogBackdrop', ['.dialog-panel', '.dialog-actions']) };
          if (!before) assert(labels.length, view + ' dialog field has a persistent label');
          await page.screenshot({ path: path.join(reportDirectory, (before ? 'before' : 'after') + '-' + view + '-dialog-' + width + '.png'), animations: 'disabled' });
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
          await dialog.waitFor({ state: 'hidden' });
        }
      }
      if (!before && width === 390) {
        await page.goto(instance.origin + '/admin?view=expenses');
        const expenseRows = page.locator('#expenseTableBody');
        await expenseRows.getByText(expense.supplier_name, { exact: true }).waitFor();
        await page.evaluate(() => {
          const load = window.loadExpenses;
          window.fixtureExpenseLoads = new Map();
          window.loadExpenses = (...args) => {
            const search = document.getElementById('expenseSearch').value;
            const pending = load(...args);
            window.fixtureExpenseLoads.set(search, pending);
            return pending;
          };
        });
        const expenseSearch = page.getByRole('searchbox', { name: 'Search expenses' });
        const requestStarted = page.waitForRequest(request => {
          const url = new URL(request.url());
          return url.pathname === '/api/expenses' && url.searchParams.get('search') === delayedExpenseSearch;
        });
        await expenseSearch.fill(delayedExpenseSearch);
        await requestStarted;
        await expenseSearch.fill(latestExpenseSearch);
        await expenseRows.getByText(latestExpenseSearch, { exact: true }).waitFor();
        releaseDelayedExpense();
        await page.evaluate(search => window.fixtureExpenseLoads.get(search), delayedExpenseSearch);
        assert.equal(await expenseRows.getByText(latestExpenseSearch, { exact: true }).count(), 1);
        assert.equal(await expenseRows.getByText(delayedExpenseSearch, { exact: true }).count(), 0);
        assert.match(await page.locator('#expensePageInfo').innerText(), /Showing 1-25 of 26 entries/);
        assert(await page.getByRole('button', { name: 'Previous page' }).isDisabled());
        assert(!(await page.getByRole('button', { name: 'Next page' }).isDisabled()));

        await page.goto(instance.origin + '/admin?view=rfqs');
        const create = page.getByRole('button', { name: 'New RFQ', exact: true });
        await create.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'New RFQ' });
        await dialog.waitFor();
        const createLayout = await recordLayout(page, '#dialogBackdrop', ['.dialog-panel', '#dialogBody', '.dialog-actions']);
        const footer = createLayout.areas['.dialog-actions'];
        const panel = createLayout.areas['.dialog-panel'];
        const leftInset = footer.actions[0].x - panel.x;
        const rightInset = panel.x + panel.width - footer.actions[1].x - footer.actions[1].width;
        assert(leftInset >= 8 && Math.abs(leftInset - rightInset) <= 1, 'Dialog actions have equal, unclipped side insets');
        assert.deepEqual(footer.actions.map(button => button.label), ['Cancel', 'Save RFQ']);
        assert(footer.actions.every(button => button.height >= 43 && button.bottom <= 900), 'Both form actions remain reachable');
        assert.equal(Math.round(footer.actions[0].y), Math.round(footer.actions[1].y), 'Form decisions stay in one row');
        evidence['rfq-create-390'] = createLayout;
        await dialog.getByLabel('Customer name').fill('Synthetic new RFQ');
        await dialog.getByLabel('Customer email').fill('synthetic-new@example.invalid');
        const save = dialog.getByRole('button', { name: 'Save RFQ' });
        await save.evaluate(button => { button.click(); button.click(); });
        assert(await save.isDisabled());
        await dialog.waitFor({ state: 'hidden' });
        assert.equal(writes, 1);
        await page.locator('#rfqTableBody').getByText('Synthetic new RFQ', { exact: true }).waitFor();
        await page.getByRole('dialog', { name: 'Completed' }).getByRole('button', { name: 'OK', exact: true }).click();
        const more = page.locator('#rfqTableBody tr').first().locator('summary');
        await more.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('button', { name: 'Close RFQ', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        assert.equal(await page.getByRole('button', { name: 'Close RFQ', exact: true }).count(), 0);
        await context.clearCookies();
        await context.addCookies([{ url: instance.origin, name: 'vv_session', value: session(reader), httpOnly: true }]);
        await page.goto(instance.origin + '/admin?view=rfqs');
        await page.locator('#rfqSection').waitFor({ state: 'visible' });
        await page.locator('#rfqTableBody tr').first().waitFor({ state: 'visible' });
        assert.equal(await page.getByRole('button', { name: 'New RFQ', exact: true }).count(), 0);
        assert.equal(await page.locator('#rfqTableBody summary').count(), 0);
        await page.goto(instance.origin + '/admin?view=invoices');
        await page.locator('#invoiceSection').waitFor({ state: 'visible' });
        assert.equal(await page.getByRole('button', { name: 'New Invoice', exact: true }).count(), 0);
      }
      await context.close();
    }
    console.log(`Register actions ${before ? 'baseline' : 'candidate'} passed at 320px, 390px and 1440px.`);
  } finally {
    releaseDelayedExpense();
    fs.writeFileSync(path.join(reportDirectory, (before ? 'before' : 'after') + '-layout.json'), JSON.stringify(evidence, null, 2));
    await browser?.close();
    await new Promise(resolve => { instance.server.close(resolve); instance.server.closeAllConnections?.(); });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
