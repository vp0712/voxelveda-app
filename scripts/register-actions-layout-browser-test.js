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
const rfqs = [{ id: 802, customer_name: 'Synthetic customer', email: 'fixture.customer@example.invalid', material: 'PLA', quantity: 8, status: 'pending' }];
const invoice = { id: 803, invoice_no: 'INV-FIXTURE', customer_name: 'Synthetic customer', status: 'draft', total: 30, paid_amount: 0, balance_due: 30 };
const material = { id: 804, item_name: 'Synthetic material', current_qty: 1, input_qty: 3, reorder_level: 2, current_value: 20 };
const staff = { ...reader, id: 805, name: 'Synthetic staff member', role: 'staff', employee_number: 'VV-FIXTURE' };
const pages = [
  ['', 'dashboardSection', '#rfqChart', ['.admin-home-heading', '.operations-priority-grid', '.operations-register-links']],
  ['rfqs', 'rfqSection', '#rfqTableBody .register-action-cell', ['.section-head', '.register-control-panel', '#rfqTableBody .vv-action-toolbar', '#rfqCustomerName', '.register-list-heading']],
  ['invoices', 'invoiceSection', '[data-invoice-id="803"]', ['.invoice-register-header', '.invoice-register-actions', '.vv-invoice-folder-actions', '.register-control-panel', '.invoice-actions']],
  ['staff', 'staffSection', '#staffTableBody .staff-account-actions', ['.section-head', '.admin-workhub-grid', '.admin-workhub-control', '.register-control-panel', '.staff-account-actions']],
  ['stock', 'stockSection', '#stockTableBody button', ['.section-head', '.stock-toolbar', '.register-control-panel', '#stockTableBody .vv-action-toolbar']],
  ['raw-material', 'rawMaterialSection', '#rawMaterialTableBody button', ['.section-head', '.register-control-panel', '#rawMaterialTableBody .vv-action-toolbar']],
  ['packaging', 'packagingSection', '#packagingTableBody button', ['.section-head', '.register-control-panel', '#packagingTableBody .vv-action-toolbar']]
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
    return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, sidebarCount: document.querySelectorAll('.sidebar').length, areas, timing };
  }, views);
}

async function main() {
  let writes = 0;
  const instance = await fixtures.makeServer(assets, fs.readFileSync(path.join(assets, 'logo.png')), (app, { auth }) => {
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
    app.get('/api/stock', auth, (_req, res) => res.json({ stock: [stock], total: 1 }));
    app.get('/api/materials', auth, (_req, res) => res.json({ materials: [material], total: 1 }));
    app.get('/api/dashboard/stats', auth, (_req, res) => res.json({ rfqs: { total_rfqs: 1, pending_rfqs: 1 },
      invoices: { total_invoices: 1, paid_revenue: 0 }, finance: { revenue: 30, expenses: 10, net_result: 20 } }));
  });

  let browser;
  const evidence = {};
  try {
    fs.mkdirSync(reportDirectory, { recursive: true });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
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
      if (!before && width === 390) {
        await page.goto(instance.origin + '/admin?view=rfqs');
        const create = page.getByRole('button', { name: 'New RFQ', exact: true });
        await create.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'New RFQ' });
        await dialog.waitFor();
        const createLayout = await recordLayout(page, '#dialogBackdrop', ['.dialog-panel', '#dialogBody', '.dialog-actions']);
        const footer = createLayout.areas['.dialog-actions'];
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
    fs.writeFileSync(path.join(reportDirectory, (before ? 'before' : 'after') + '-layout.json'), JSON.stringify(evidence, null, 2));
    await browser?.close();
    await new Promise(resolve => { instance.server.close(resolve); instance.server.closeAllConnections?.(); });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
