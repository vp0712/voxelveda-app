'use strict';

// Compare the same authenticated synthetic register against the release and
// candidate assets. No request in this suite reaches production.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const engines = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');

const phase = process.env.VV_INVOICE_ACTION_PHASE || 'after';
assert(['before', 'after'].includes(phase));
const source = path.resolve(process.env.VV_INVOICE_ACTION_SOURCE || path.join(__dirname, '..'));
const fixtures = require(path.join(source, 'scripts/staff-mobile-browser-test.js'));
const engine = process.env.VV_INVOICE_ACTION_ENGINE || 'chromium';
assert(['chromium', 'webkit'].includes(engine));
const evidenceDirectory = process.env.UI_PROOF_DIR || '/tmp/vv-responsive-invoice-actions';
const evidence = { phase, engine, fixtureOnly: true, measurements: [], workflows: [] };
const proofIds = [9, 10, 11, 12, 99, 100, 999];
const statuses = { 9: 'approved', 10: 'draft', 11: 'paid', 12: 'sent', 99: 'approved', 100: 'approved', 999: 'approved' };
const customerName = 'Responsive proof · Harbour Precision Manufacturing and Industrial Components Australia Pty Ltd';
const records = [...Array.from({ length: 110 }, (_, index) => index + 1), 999].map(id => ({
  id, invoice_no: 'INV-DEMO-' + String(id).padStart(4, '0'),
  customer_name: proofIds.includes(id) ? (id === 9 ? customerName : 'Responsive proof · Synthetic Fabrication Pty Ltd') : 'Synthetic account ' + id,
  customer_email: 'fixture-invoice@example.invalid', status: statuses[id] || 'draft', total: id === 9 ? 123456789.25 : 3420 + id,
  paid_amount: id === 11 ? 3431 : id === 9 ? 123000000.25 : 0,
  balance_due: id === 11 ? 0 : id === 9 ? 456789 : 3420 + id,
  rfq_id: id === 9 ? 193352 : null, created_at: '2026-12-02T01:00:00.000Z', deleted: 0,
  document_revision: 2
}));
const accounts = {
  owner: { id: 9956, name: 'Invoice Preview Administrator', role: 'super_admin', mfa_enabled: 1, permissions: [] },
  reader: { id: 9957, name: 'Invoice Preview Reader', role: 'accountant', mfa_enabled: 0, permissions: [] }
};
for (const actor of Object.values(accounts)) fixtures.identities.set(actor.id, {
  ...actor, email: 'fixture-' + actor.id + '@example.invalid', active: 1, account_status: 'ACTIVE', session_version: 1
});

function session(actor) {
  const token = jwt.sign({ id: actor.id }, process.env.JWT_SECRET, { expiresIn: '1h', jwtid: crypto.randomUUID() });
  fixtures.sessions.set(crypto.createHash('sha256').update(token).digest('hex'), {
    id: `invoice-responsive-${actor.id}`, user_id: actor.id, session_version: 1, assurance_level: 2
  });
  return token;
}

function invoiceFixture(state) {
  return fixtures.makeServer(path.join(source, 'public'), fs.readFileSync(path.join(source, 'public/logo.png')), (app, { auth }) => {
    app.get('/api/invoice/folders', auth, (_req, res) => res.json({ folders: [], total: 0, invoice_total: records.length }));
    app.get('/api/invoice', auth, async (req, res) => {
      if (state.delay) await state.delay;
      if (state.failure) return res.status(503).json({ message: 'Synthetic invoice register unavailable.' });
      const term = String(req.query.search || '').trim().toLowerCase();
      const filtered = records.filter(record => !req.query.archived && (!req.query.status || record.status === req.query.status) &&
        (!term || [record.invoice_no, record.customer_name].some(value => value.toLowerCase().includes(term))));
      if (req.query.direction === 'desc') filtered.reverse();
      const pageSize = Number(req.query.limit || 25), offset = (Number(req.query.page || 1) - 1) * pageSize;
      return res.json({ invoices: filtered.slice(offset, offset + pageSize), total: filtered.length,
        summary: { total_value: filtered.reduce((total, row) => total + row.total, 0), paid_value: filtered.reduce((total, row) => total + row.paid_amount, 0), balance_value: filtered.reduce((total, row) => total + row.balance_due, 0) } });
    });
    app.get('/api/invoice/:id', auth, (req, res) => {
      const invoice = records.find(row => row.id === Number(req.params.id));
      if (!invoice) return res.sendStatus(404);
      return res.json({ invoice, summary: { lines: [{ description: 'Synthetic manufacturing service', quantity: 1, unit_price: invoice.total, amount: invoice.total }],
        total: invoice.total, paid_amount: invoice.paid_amount, balance_due: invoice.balance_due, tax_verified: true, payment_label: 'Record verified' },
      payments: [], activity: [], document_version: 'a'.repeat(64) });
    });
    app.post('/api/invoice/:action', auth, (req, res) => { state.writes.push({ method: req.params.action, id: req.body.invoice_id }); res.sendStatus(405); });
  });
}

const viewports = [
  ['desktop', 1920, 1080], ['desktop-1440', 1440, 900], ['laptop', 1280, 800], ['tablet-portrait', 768, 1024],
  ['tablet', 820, 1180], ['tablet-landscape', 1024, 768], ['narrow-phone', 320, 568], ['phone-360', 360, 800],
  ['phone', 390, 844], ['phone-430', 430, 932], ['phone-landscape', 844, 390], ['card-boundary-below', 700, 900],
  ['card-boundary-above', 701, 900], ['more-boundary-below', 1370, 900], ['more-boundary-above', 1410, 900]
];
const pictureNames = new Set(['desktop', 'tablet', 'phone']);

async function settle(page) {
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
}

function observeRegister() {
  const table = document.querySelector('#invoiceSection .invoice-table');
  const wrapper = table.closest('.table-wrap');
  const header = table.tHead.rows[0].lastElementChild;
  const bounds = node => node.getBoundingClientRect().toJSON();
  const rows = [...table.tBodies[0].querySelectorAll('[data-invoice-id]')].map(row => {
    const group = row.querySelector('.invoice-actions'), number = row.querySelector('.invoice-number');
    const buttons = [...group.querySelectorAll('button,a,summary')].filter(node => node.getClientRects().length);
    const actionBounds = buttons.map(node => ({ ...bounds(node), label: node.getAttribute('aria-label') || node.innerText.trim() }));
    const idRange = document.createRange();
    idRange.selectNodeContents(number);
    const digitBounds = [...idRange.getClientRects()].map(rect => rect.toJSON()).filter(rect => rect.width && rect.height);
    const style = getComputedStyle(group), numberStyle = getComputedStyle(number);
    const lines = rects => new Set(rects.map(rect => Math.round((rect.top + rect.height / 2) / 2) * 2)).size;
    return { id: Number(row.dataset.invoiceId), status: row.querySelector('.invoice-status').innerText.trim(),
      height: bounds(row).height, actionGroup: bounds(group), actionCell: bounds(group.parentElement), actionBounds, actionLines: lines(actionBounds),
      allActionNames: [...group.querySelectorAll('[data-vv-action-icon]')].map(node => node.getAttribute('aria-label') || node.textContent.trim()),
      groupMaxWidth: style.maxWidth, groupFlexWrap: style.flexWrap, groupDisplay: style.display,
      number: number.textContent.trim(), digitBounds, numberLines: lines(digitBounds), numberCell: bounds(number),
      numberWhiteSpace: numberStyle.whiteSpace, numberOverflowWrap: numberStyle.overflowWrap, numberWordBreak: numberStyle.wordBreak, numberDisplay: numberStyle.display };
  });
  return { width: innerWidth, height: innerHeight, pageScrollWidth: document.documentElement.scrollWidth,
    controlsHeight: bounds(table.parentElement.querySelector('.register-control-panel')).height,
    wrapper: { ...bounds(wrapper), clientWidth: wrapper.clientWidth, scrollWidth: wrapper.scrollWidth, overflowX: getComputedStyle(wrapper).overflowX },
    table: bounds(table), header: bounds(header), rows };
}

async function openPage(browser, fixture, actor) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => route.request().url().startsWith(fixture.origin + '/') ? route.continue() : route.abort());
  await context.addCookies([{ url: fixture.origin, name: 'vv_session', value: session(actor), httpOnly: true }]);
  const page = await context.newPage();
  let initialInvoiceRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/invoice') initialInvoiceRequests += 1;
  });
  await page.goto(fixture.origin + '/admin?view=invoices', { waitUntil: 'domcontentloaded' });
  await page.locator('#invoiceSection').waitFor();
  await page.locator('[data-invoice-id="9"]').waitFor();
  await page.waitForFunction(name => document.getElementById('adminInfo')?.innerText.includes(name), actor.name);
  await page.locator('#vvGlobalBrandLoader.is-visible').waitFor({ state: 'hidden' });
  if (phase === 'after') {
    await settle(page);
    assert.equal(initialInvoiceRequests, 1, 'invoice deep link loads the register once during startup');
  }
  return { context, page };
}

async function main() {
  fs.mkdirSync(evidenceDirectory, { recursive: true });
  const state = { writes: [], failure: false, delay: null }, fixture = await invoiceFixture(state);
  let browser;
  try {
    browser = await engines[engine].launch({ executablePath: engine === 'chromium' ? process.env.CHROMIUM_PATH : undefined,
      args: engine === 'chromium' ? ['--no-sandbox'] : [] });
    const { context, page } = await openPage(browser, fixture, accounts.owner);
    const search = page.locator('[data-register-search="invoices"]');
    const rows = page.locator('#invoiceTableBody tr[data-invoice-id]');
    await search.fill('Responsive proof');
    await page.waitForFunction(() => document.querySelectorAll('#invoiceTableBody tr[data-invoice-id]').length === 7);
    const approved = page.locator('[data-invoice-id="9"]');
    await approved.getByRole('button', { name: 'View invoice', exact: true }).waitFor();
    if (phase === 'after') {
      const view = approved.getByRole('button', { name: 'View invoice', exact: true });
      const mask = await view.evaluate(node => getComputedStyle(node, '::before').maskImage);
      assert.match(mask, /data:image\/svg\+xml,/);
      assert.match(decodeURIComponent(mask), /<circle cx="12" cy="12" r="3"/,
        'The Lucide eye retains its circle in the rendered action mask');
      if (await page.evaluate(() => matchMedia('(hover: hover)').matches)) {
        await view.hover();
        assert.equal(await view.evaluate(node => getComputedStyle(node).filter), 'brightness(0.93)');
        await page.mouse.down();
        assert.equal(await view.evaluate(node => getComputedStyle(node).filter), 'brightness(0.85)');
        await page.mouse.move(0, 0);
        await page.mouse.up();
        await page.evaluate(() => window.VoxelTheme.set('dark'));
        await view.hover();
        assert.equal(await view.evaluate(node => getComputedStyle(node).filter), 'brightness(1.08)');
        await page.mouse.move(0, 0);
        await page.evaluate(() => window.VoxelTheme.set('light'));
      }
      evidence.workflows.push('A labelled invoice action renders the local Lucide SVG, with stable hover and pressed feedback on pointer devices.');
    }
    for (const [name, width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await settle(page);
      const metrics = { name, ...await page.evaluate(observeRegister) };
      evidence.measurements.push(metrics);
      if (phase === 'after') {
        assert(metrics.pageScrollWidth <= width + 1, `${name}: no page horizontal overflow`);
        assert.deepEqual(metrics.rows.map(row => row.id), proofIds);
        for (const row of metrics.rows) {
          assert.equal(row.number, String(row.id));
          assert.equal(row.numberLines, 1, `${name}: record #${row.id} appears on a single line`);
          assert(row.digitBounds.every(digit => digit.left >= row.numberCell.left - 1 && digit.right <= row.numberCell.right + 1),
            `${name}: record #${row.id} is completely inside its cell`);
          assert(row.actionBounds.every(action => action.label && action.width >= 43 && action.height >= 43), `${name}: action targets are labelled and touch sized`);
          assert.equal(row.actionLines, 1, `${name}: the available actions share one line`);
          const usableRight = Math.min(metrics.wrapper.left + metrics.wrapper.clientWidth + 1, width + 1);
          assert(row.actionBounds.every(action => action.right <= usableRight && action.left >= metrics.wrapper.left - 1),
            `${name}: every visible action is completely within the register for #${row.id}`);
          if (row.actionBounds.some(action => action.label === 'More actions')) {
            assert.deepEqual(row.actionBounds.map(action => action.label), ['View invoice', 'More actions'], `${name}: compact actions`);
          }
        }
        if (width >= 1440) {
          assert.deepEqual(metrics.rows.slice(0, 4).map(row => row.actionBounds.length), [7, 6, 5, 6]);
          assert(metrics.rows.every(row => row.actionLines === 1), `${name}: all permitted actions fit one row`);
        }
      }
      if (pictureNames.has(name)) {
        await approved.scrollIntoViewIfNeeded();
        await page.evaluate(() => document.querySelector('.invoice-table').tHead.scrollIntoView({ block: 'start' }));
        await page.screenshot({ path: path.join(evidenceDirectory, `${phase}-${engine}-${name}.png`), animations: 'disabled' });
      }
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await search.fill('');
    await page.waitForFunction(() => document.querySelectorAll('#invoiceTableBody tr[data-invoice-id]').length === 25);
    const next = page.locator('[data-register-next="invoices"]');
    for (const first of [26, 51, 76]) { await next.click(); await page.locator(`[data-invoice-id="${first}"]`).waitFor(); }
    assert.deepEqual(await rows.locator('.invoice-number').allTextContents().then(ids => ids.slice(-2)), ['99', '100']);
    await next.click();
    await page.locator('[data-invoice-id="999"]').waitFor();
    assert.equal(await rows.locator('.invoice-number').allTextContents().then(ids => ids.at(-1)), '999');
    evidence.workflows.push('Normal register pagination preserves 9→10, 99→100 and 999 record identifiers.');

    await search.fill('no synthetic result');
    await page.getByText('No invoices match these filters.', { exact: true }).waitFor();
    state.failure = true;
    await search.fill('Responsive proof');
    await page.getByText('Synthetic invoice register unavailable.', { exact: true }).waitFor();
    state.failure = false;
    let release;
    state.delay = new Promise(resolve => { release = resolve; });
    const retry = page.getByRole('button', { name: 'Retry invoices', exact: true });
    try {
      await retry.click();
      await page.getByText('Loading invoices…', { exact: true }).waitFor();
      if (phase === 'after') assert.equal(await page.locator('#invoiceTableBody').getAttribute('aria-busy'), 'true');
    } finally { state.delay = null; release(); }
    await approved.waitFor();
    if (phase === 'after') assert.equal(await page.locator('#invoiceTableBody').getAttribute('aria-busy'), null);
    await page.setViewportSize({ width: 390, height: 844 });
    await approved.getByRole('button', { name: 'View invoice', exact: true }).click();
    await page.getByText('Synthetic manufacturing service', { exact: true }).waitFor();
    await page.locator('#dialogPrimaryBtn').click();
    await page.locator('#dialogBackdrop.active').waitFor({ state: 'hidden' });
    evidence.workflows.push('Search resets pagination; empty, delayed, failed and retry responses render; View opens the matching invoice.');

    if (phase === 'after') {
      const filters = page.getByRole('button', { name: 'Filters', exact: true });
      const status = page.locator('#invoice-filter-fields').getByRole('combobox', { name: 'Status', exact: true });
      await filters.waitFor();
      assert.equal(await filters.getAttribute('aria-expanded'), 'false');
      assert.equal(await status.count(), 0);
      await filters.focus();
      await page.keyboard.press('Enter');
      assert.equal(await filters.getAttribute('aria-expanded'), 'true');
      await status.selectOption('paid');
      await page.locator('[data-invoice-id="11"]').waitFor();
      assert.equal(await rows.count(), 1);
      await page.getByRole('button', { name: 'Filters (1)', exact: true }).waitFor();
      await status.selectOption('');
      await approved.waitFor();
      await page.evaluate(() => openRecordRegister('invoices', { status: 'paid', search: 'INV-DEMO-0011' }));
      await page.locator('[data-invoice-id="11"]').waitFor();
      assert.equal(await status.inputValue(), 'paid');
      assert.equal(await search.inputValue(), 'INV-DEMO-0011');
      await status.selectOption('');
      await search.fill('');
      await approved.waitFor();
      await page.evaluate(() => openRecordRegister('invoices', { archived: true }));
      await page.getByText('No invoices match these filters.', { exact: true }).waitFor();
      const archiveFilter = page.locator('[data-invoice-archive]');
      assert.equal(await archiveFilter.inputValue(), 'archived');
      await archiveFilter.selectOption('');
      await approved.waitFor();
      await search.fill('Responsive proof');
      await page.locator('[data-invoice-id="99"]').waitFor();
      await filters.click();
      assert.equal(await filters.getAttribute('aria-expanded'), 'false');
      evidence.workflows.push('Narrow invoice filters expand by keyboard, apply the existing status query, expose active selections and collapse without losing the register.');

      const more = approved.getByRole('button', { name: /More actions/ });
      await more.evaluate(node => node.scrollIntoView({ block: 'end' }));
      await more.focus();
      await page.keyboard.press('Enter');
      const menu = page.getByRole('menu', { name: 'Actions for INV-DEMO-0009' });
      const archive = menu.getByRole('menuitem', { name: 'Archive', exact: true });
      await archive.waitFor();
      assert.equal(await more.getAttribute('aria-expanded'), 'true');
      const position = await menu.boundingBox();
      assert(position && position.x >= -1 && position.x + position.width <= 391 && position.y >= -1 && position.y + position.height <= 845,
        'More actions are visible without clipping at the window edge');
      await page.keyboard.press('End');
      assert(await archive.evaluate(node => node === document.activeElement), 'End reaches the final enabled action');
      await page.screenshot({ path: path.join(evidenceDirectory, `${phase}-${engine}-phone-more.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      assert(await more.evaluate(node => node === document.activeElement), 'Escape returns focus to the More trigger');
      await page.keyboard.press('ArrowUp');
      await archive.waitFor();
      assert(await archive.evaluate(node => node === document.activeElement), 'ArrowUp opens the menu on its last enabled item');
      await page.setViewportSize({ width: 1920, height: 1080 });
      await menu.waitFor({ state: 'hidden' });
      assert(await approved.getByRole('button', { name: 'View invoice', exact: true }).evaluate(node => node === document.activeElement),
        'Reflow to a full action row returns focus to its visible View button');
      await page.setViewportSize({ width: 390, height: 844 });
      await more.evaluate(node => node.scrollIntoView({ block: 'end' }));
      await more.focus();
      await page.keyboard.press('ArrowDown');
      await archive.waitFor();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      const confirmation = page.getByRole('dialog', { name: 'Archive invoice' });
      await confirmation.getByText('Archive this invoice? Its original records and payment history will be preserved.', { exact: true }).waitFor();
      await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
      await confirmation.waitFor({ state: 'hidden' });
      await settle(page);
      assert(await more.evaluate(node => node === document.activeElement), 'Cancel returns focus to the row control');
      await page.locator('[data-invoice-id="99"]').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: path.join(evidenceDirectory, `${phase}-${engine}-phone-record-ids.png`), animations: 'disabled' });
      evidence.workflows.push('Keyboard opens an unclipped phone menu, End reaches Archive and Escape returns focus. Archive activates the existing confirmation without a write when cancelled.');

      await page.setViewportSize({ width: 844, height: 390 });
      await settle(page);
      await more.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await more.focus();
      await page.keyboard.press('ArrowUp');
      await archive.waitFor();
      await settle(page);
      const activeItemVisibility = () => menu.evaluate(node => {
        const top = node.getBoundingClientRect().top + node.clientTop;
        const focus = document.activeElement.getBoundingClientRect();
        const bottom = top + node.clientHeight;
        const visible = node.contains(document.activeElement) && focus.top >= top - 1 && focus.bottom <= bottom + 1;
        return { visible, top, bottom, focusTop: focus.top, focusBottom: focus.bottom, scrollTop: node.scrollTop, scrollHeight: node.scrollHeight,
          focused: document.activeElement.textContent.trim() };
      });
      const lastItem = await activeItemVisibility();
      assert(lastItem.visible, 'The last item focused by ArrowUp scrolls into view within a short menu: ' + JSON.stringify(lastItem));
      await page.keyboard.press('p');
      assert(await menu.getByRole('menuitem', { name: 'PDF', exact: true }).evaluate(node => node === document.activeElement));
      assert((await activeItemVisibility()).visible, 'Typing the first letter keeps the matched action visible');
      assert.equal(await menu.evaluate(node => getComputedStyle(node).animationName), 'none');
      await page.keyboard.press('Escape');
      evidence.workflows.push('In a short landscape viewport, keyboard focus stays visible while opening and searching the action menu, with reduced motion respected.');
    }
    await context.close();
    const reader = await openPage(browser, fixture, accounts.reader);
    const readerRow = reader.page.locator('[data-invoice-id="9"]');
    assert.equal(await readerRow.locator('[data-vv-action-icon="archive"]').count(), 0);
    assert.equal(await readerRow.getByRole('button', { name: 'View invoice', exact: true }).count(), 1);
    assert.deepEqual(state.writes, []);
    await reader.context.close();
    evidence.workflows.push('The accountant sees the invoice without admin archive controls. No fixture writes were attempted.');
    console.log(`RESPONSIVE_INVOICE_ACTIONS_OK ${phase} ${engine}: ${evidence.measurements.length} layouts, ${evidence.workflows.length} workflows`);
  } finally {
    fs.writeFileSync(path.join(evidenceDirectory, `${phase}-${engine}-measurements.json`), JSON.stringify(evidence, null, 2));
    await browser?.close();
    await new Promise(resolve => fixture.server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
