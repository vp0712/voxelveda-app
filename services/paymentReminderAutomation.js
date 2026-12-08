'use strict';

const { DateTime } = require('luxon');
const pool = require('../config/db');
const { companyTimezone, sqlUtc } = require('./attendanceTimeService');
const { backgroundJobService } = require('./backgroundJobService');
const { listAutomationRecipients } = require('./automationNoticeAccess');
const { createNotification } = require('./notificationService');
const { paymentSql: invoicePaymentSql } = require('./invoiceSummaryService');
const { paymentSql: expensePaymentSql } = require('./expensePaymentDomain');

const GROUP = 'payment_reminders';
const enabled = (env = process.env) => env.VV_OPERATIONS_AUTOMATION_ENABLED === 'true';
const CUSTOMER_DUE = 'automation_customer_payment_due';
const SUPPLIER_DUE = 'automation_supplier_payment_due';

async function customerDueCount(db, date) {
  const payment = invoicePaymentSql();
  const [[row]] = await db.query(`SELECT COUNT(*) AS due_count
    FROM invoices i ${payment.join}
    WHERE IFNULL(i.deleted,0)=0 AND LOWER(i.status) IN ('approved','sent','issued')
      AND i.due_date BETWEEN '1000-01-01' AND ? AND ${payment.due}>0`, [date]);
  return Number(row.due_count);
}

async function supplierDueCount(db, date) {
  const payment = expensePaymentSql();
  // A historical settled label conflicting with a partial register needs review.
  const excludedStatus = [
    'draft', 'rejected', 'cancelled', 'canceled', 'void', 'voided', 'archived',
    'paid', 'settled', 'complete', 'completed', 'reimbursed', 'closed'
  ];
  const placeholders = excludedStatus.map(() => '?').join(',');
  const [[row]] = await db.query(`SELECT COUNT(*) AS due_count
    FROM expenses e ${payment.join}
    WHERE IFNULL(e.deleted,0)=0 AND LOWER(e.status) NOT IN (${placeholders})
      AND e.due_date BETWEEN '1000-01-01' AND ? AND ${payment.due}>0
      AND NOT EXISTS (SELECT 1 FROM expense_payments ep WHERE ep.expense_id=e.id
        AND ep.voided_at IS NULL AND (ep.amount IS NULL OR ep.amount<=0))`, [...excludedStatus, date]);
  return Number(row.due_count);
}

async function hasCurrentPaymentReminder(db, type, now = new Date(), env = process.env) {
  const date = DateTime.fromJSDate(now, { zone: companyTimezone(env) }).toISODate();
  if (!date) throw new Error('Payment reminder date is unavailable.');
  if (type === CUSTOMER_DUE) return await customerDueCount(db, date) > 0;
  if (type === SUPPLIER_DUE) return await supplierDueCount(db, date) > 0;
  return false;
}

async function processPaymentReminders({ db = pool, now = new Date(), env = process.env,
  recipientsFor = listAutomationRecipients, write = createNotification,
  queueWhatsApp = require('./automationWhatsAppOutbox').queueAutomationWhatsApp } = {}) {
  if (!enabled(env)) return { processed: 0, customer_due: 0, supplier_due: 0 };
  const local = DateTime.fromJSDate(now, { zone: companyTimezone(env) });
  if (!local.isValid) throw new Error('Payment reminder date is unavailable.');
  const date = local.toISODate();
  const expiresAt = sqlUtc(local.plus({ days: 1 }).startOf('day'));

  try {
    const recipients = await recipientsFor(db, GROUP);
    if (!recipients.length) return { processed: 0, customer_due: 0, supplier_due: 0 };
    const [customerDue, supplierDue] = await Promise.all([customerDueCount(db, date), supplierDueCount(db, date)]);
    const sources = [
      { type: CUSTOMER_DUE, module: 'INVOICE', title: 'Customer payments due',
        count: customerDue, singular: 'customer invoice has', plural: 'customer invoices have', action: '/invoices' },
      { type: SUPPLIER_DUE, module: 'EXPENSE', title: 'Supplier payments due',
        count: supplierDue, singular: 'supplier bill has', plural: 'supplier bills have', action: '/expenses' }
    ];
    let processed = 0;
    for (const source of sources.filter(item => item.count > 0)) {
      for (const userId of recipients) {
        const subject = source.count === 1 ? source.singular : source.plural;
        await write(db, { userId, type: source.type, category: 'FINANCE', title: source.title,
          message: `${source.count} ${subject} an unpaid balance and a due date today or earlier.`,
          linkedModule: source.module, actionUrl: source.action, expiresAt,
          dedupeKey: [GROUP, source.type, date] });
        processed++;
      }
      await queueWhatsApp(db, { group: GROUP, type: source.type, eventKey: date, expiresAt }, env);
    }
    return { processed, customer_due: customerDue, supplier_due: supplierDue };
  } catch (error) {
    throw Object.assign(new Error('Payment reminder database run failed.'), {
      code: error?.code || 'PAYMENT_REMINDER_RUN_FAILED'
    });
  }
}

const scheduler = backgroundJobService.createScheduler({ jobKey: GROUP,
  handler: async () => {
    const result = await processPaymentReminders();
    console.log(`Payment reminder check completed: notice_writes=${result.processed}.`);
    return result;
  }, enabled, intervalMs: 900000, initialDelayMs: 0 });

module.exports = {
  processPaymentReminders,
  hasCurrentPaymentReminder,
  startPaymentReminderAutomation: () => scheduler.start(),
  stopPaymentReminderAutomation: () => scheduler.stop(),
  runPaymentReminderAutomation: () => scheduler.run({ trigger: 'MANUAL' })
};
