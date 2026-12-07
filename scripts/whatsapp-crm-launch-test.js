'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { crmLaunchStatus } = require('../services/whatsappCrmLaunch');

const enabled = { VV_WHATSAPP_CRM_ENABLED: 'true' };
const user = (role, permissions = []) => ({ id: 1, role, permissions });
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('requires explicit activation even for an admin', () => {
  for (const value of [undefined, '', 'false', '1', 'TRUE']) {
    assert.equal(crmLaunchStatus(user('admin'), { VV_WHATSAPP_CRM_ENABLED: value }), 404);
  }
});

test('keeps the sibling CRM closed when Hub cookies could reach it', () => {
  for (const domain of ['voxelveda.com', '.VoxelVeda.COM', 'wa.voxelveda.com', 'unrecognised.local']) {
    assert.equal(crmLaunchStatus(user('admin'), { ...enabled, COOKIE_DOMAIN: domain }), 404);
  }
  for (const domain of ['', 'app.voxelveda.com', '.APP.VOXELVEDA.COM']) {
    assert.equal(crmLaunchStatus(user('admin'), { ...enabled, COOKIE_DOMAIN: domain }), 200);
  }
});

test('respects the customer editor permission for employees and denies customer-scoped roles', () => {
  for (const role of ['sales', 'manager', 'super_admin', 'admin']) {
    assert.equal(crmLaunchStatus(user(role), enabled), 200);
  }
  assert.equal(crmLaunchStatus(user('staff', ['EDIT_CUSTOMERS']), enabled), 200);
  assert.equal(crmLaunchStatus(user('staff', ['VIEW_CUSTOMERS']), enabled), 403);
  assert.equal(crmLaunchStatus(user('staff'), enabled), 403);
  assert.equal(crmLaunchStatus(undefined, enabled), 403);
  for (const role of ['client', 'customer', 'viewer', 'view_only']) {
    assert.equal(crmLaunchStatus(user(role, ['EDIT_CUSTOMERS']), enabled), 403);
  }
});

test('uses protected, uncached Hub navigation and a user-tapped HTTPS destination', () => {
  const app = read('app.js');
  assert.match(app, /app\.get\('\/whatsapp-crm', noIndex, pageAuth\(\),/);
  assert.match(app, /html = html\.replace\('<!-- whatsapp-crm-navigation -->', link\)/);
  for (const page of ['admin-dashboard', 'staff-dashboard']) {
    const html = read('public/' + page + '.html');
    assert.equal(html.split('<!-- whatsapp-crm-navigation -->').length, 2);
    assert.doesNotMatch(html, /https:\/\/wa\.voxelveda\.com/);
  }
  const privatePage = read('views/whatsapp-crm.html');
  assert.deepEqual([...privatePage.matchAll(/href="(https?:[^"]+)"/g)].map(match => match[1]),
    ['https://wa.voxelveda.com/inbox']);
  assert.match(privatePage, /rel="noreferrer noopener"/);
  assert.equal(fs.existsSync(path.join(root, 'public/whatsapp-crm.html')), false);
  for (const file of ['public/login.js', 'public/mfa.js', 'utils/session.js']) {
    assert.ok(read(file).includes("'/whatsapp-crm'"), file + ' retains a signed-in return to the internal launcher');
  }
});
