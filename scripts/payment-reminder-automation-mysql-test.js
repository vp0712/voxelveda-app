'use strict';

const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');

async function main() {
  const socketPath = process.argv[2];
  assert.match(socketPath || '', /^\/tmp\/vv-payment-reminders-proof\.[a-zA-Z0-9]+\/mysql\.sock$/);
  const connection = { socketPath, user: 'root', dateStrings: ['DATE'] };
  const database = 'vv_payment_reminders_synthetic';
  const admin = await mysql.createConnection(connection);
  try {
    const [[server]] = await admin.query('SELECT @@skip_networking AS local_only');
    assert.equal(Number(server.local_only), 1);
    await admin.query('CREATE DATABASE vv_payment_reminders_synthetic');
  } finally { await admin.end(); }

  const db = mysql.createPool({ ...connection, database });
  const dbPath = require.resolve('../config/db');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  const { ensureInvoiceColumns } = require('../controllers/invoiceController');
  const { ensureExpenseTables } = require('../controllers/expenseController');
  const { hasCurrentPaymentReminder, processPaymentReminders } = require('../services/paymentReminderAutomation');
  const { createNotification } = require('../services/notificationService');

  try {
    await ensureInvoiceColumns();
    await ensureExpenseTables();
    await db.query(`CREATE TABLE users (id INT PRIMARY KEY, role VARCHAR(30), permissions TEXT,
      active TINYINT, account_status VARCHAR(30), deleted_at DATETIME)`);
    await db.query('CREATE TABLE app_settings (setting_key VARCHAR(90) PRIMARY KEY, setting_value TEXT)');
    await db.query(`INSERT INTO users (id,role,permissions,active,account_status) VALUES
      (1,'admin','[]',1,'ACTIVE'),(2,'admin','[]',1,'ACTIVE'),(3,'admin','[]',1,'ACTIVE'),
      (4,'customer','["VIEW_FINANCE"]',1,'ACTIVE'),(5,'admin','[]',0,'SUSPENDED')`);

    const now = new Date('2026-12-08T13:05:00Z');
    const today = '2026-12-09', past = '2026-12-08', future = '2026-12-10';
    const env = { VV_OPERATIONS_AUTOMATION_ENABLED: 'true', TIMESHEET_TIMEZONE: 'Australia/Sydney' };
    assert.deepEqual(await processPaymentReminders({ db, now, env: {} }), { processed: 0, customer_due: 0, supplier_due: 0 });
    assert.deepEqual(await processPaymentReminders({ db, now, env }), { processed: 0, customer_due: 0, supplier_due: 0 });
    await db.query('INSERT INTO app_settings VALUES (?,?)', ['automation_payment_reminders_members', '[1,2,4,5]']);

    await db.query('INSERT INTO invoices (id,status,due_date,deleted,total) VALUES ?', [[
      [1,'approved',today,0,100], [2,'sent',past,0,100], [3,'paid',past,0,100], [4,'draft',past,0,100],
      [5,'sent',future,0,100], [6,'approved',null,0,100], [7,'sent',past,1,100], [8,'sent',past,0,100],
      [9,'sent',past,0,100], [10,'sent',past,0,0], [11,'issued',today,0,100], [12,'sent',past,0,100],
      [13,'sent',past,0,100], [14,'sent',past,0,100]
    ]]);
    const voided = '2026-12-02 00:00:00';
    await db.query('INSERT INTO invoice_payments (invoice_id,amount,voided_at) VALUES ?', [[
      [2,30,null],[3,100,null],[8,-30,null],[9,100,voided],[12,0,null],[13,110,null],[14,100,null]
    ]]);
    await db.query('INSERT INTO expenses (id,expense_date,status,due_date,deleted,total_amount) VALUES ?', [[
      [1,past,'unpaid',today,0,100], [2,past,'partially_paid',past,0,100], [3,past,'paid',past,0,100],
      [4,past,'unpaid',future,0,100], [5,past,'unpaid',null,0,100], [6,past,'unpaid',past,1,100],
      [7,past,'unpaid',past,0,100], [8,past,'unpaid',past,0,100], [9,past,'cancelled',past,0,100],
      [10,past,'paid',past,0,100], [11,past,'unpaid',past,0,100], [12,past,'draft',past,0,100]
    ]]);
    await db.query('INSERT INTO expense_payments (expense_id,amount,payment_date,payment_method,voided_at) VALUES ?', [[
      [2,30,past,'fixture',null], [7,-30,past,'fixture',null], [8,100,past,'fixture',voided],
      [10,30,past,'fixture',null], [11,100,past,'fixture',null]
    ]]);

    let writes = 0;
    await assert.rejects(processPaymentReminders({ db, now, env, write(connection, notice) {
      if (++writes === 2) throw Object.assign(new Error('Sensitive test error'), { code: 'ER_LOCK_DEADLOCK' });
      return createNotification(connection, notice);
    } }), { message: 'Payment reminder database run failed.', code: 'ER_LOCK_DEADLOCK' });
    const groupAlerts = [];
    const queueWhatsApp = async (connection, alert, config) => {
      assert.equal(connection, db);
      assert.equal(config, env);
      groupAlerts.push(alert);
    };
    const calls = await Promise.all(Array.from({ length: 2 }, () => processPaymentReminders({ db, now, env, queueWhatsApp })));
    assert.deepEqual(calls, Array(2).fill({ processed: 4, customer_due: 4, supplier_due: 3 }));
    const [notices] = await db.query(`SELECT user_id,type,category,message,linked_record_id,is_read,
       DATE_FORMAT(expires_at,'%Y-%m-%d %H:%i:%s') AS expires_at FROM notifications ORDER BY user_id,type`);
    assert.deepEqual(notices.map(notice => notice.user_id), [1, 1, 2, 2]);
    for (const notice of notices) {
      assert.match(notice.message, notice.type === 'automation_customer_payment_due' ? /^4 customer invoices / : /^3 supplier bills /);
      assert.equal(notice.category, 'FINANCE');
      assert.equal(notice.linked_record_id, null);
      assert.equal(notice.is_read, 0);
      assert.equal(notice.expires_at, '2026-12-09 13:00:00');
    }
    assert.equal(groupAlerts.length, 4);
    for (const type of ['automation_customer_payment_due', 'automation_supplier_payment_due']) {
      assert.deepEqual(groupAlerts.filter(alert => alert.type === type), Array(2).fill({
        group: 'payment_reminders', type, eventKey: today, expiresAt: '2026-12-09 13:00:00'
      }));
      assert.equal(await hasCurrentPaymentReminder(db, type, now, env), true);
    }
    await db.query("UPDATE invoices SET status='paid'");
    assert.equal(await hasCurrentPaymentReminder(db, 'automation_customer_payment_due', now, env), false);
    assert.equal(await hasCurrentPaymentReminder(db, 'automation_supplier_payment_due', now, env), true);
    console.log('Payment reminders passed: Sydney date, verified open balances, archived/invalid/paid exclusion, group authority, partial retry and concurrent deduplication.');
  } finally { await db.end(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
