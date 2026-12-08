'use strict';

const { DateTime } = require('luxon');
const { companyTimezone } = require('./attendanceTimeService');

const notices = Object.freeze({
  shortage: {
    type: 'automation_quotation_stock_shortage', priority: 'HIGH', title: 'Quotation stock shortage',
    message: 'Available finished stock is below the requested quantity. Review the quotation before confirming availability.'
  },
  review: {
    type: 'automation_quotation_stock_review', priority: 'NORMAL', title: 'Quotation stock check needed',
    message: 'The requested item or quantity needs a manual stock check. Open the quotation to review it.'
  }
});

async function checkFinishedStock(db, material, quantity) {
  const productName = typeof material === 'string' ? material.trim() : '';
  // RFQs accept free text and decimal quantities. Finished stock counts whole units.
  if (!productName || productName.length > 180 || !Number.isSafeInteger(quantity) || quantity < 1) return 'review';

  const today = DateTime.now().setZone(companyTimezone()).toISODate();
  const [[stock]] = await db.query(`SELECT COUNT(*) AS matched_batches,
    COUNT(DISTINCT CAST(LOWER(TRIM(COALESCE(category, ''))) AS BINARY)) AS matched_categories,
    COALESCE(SUM(CASE WHEN current_unit_qty IS NULL OR current_unit_qty < 0 THEN 1 ELSE 0 END), 0) AS invalid_balances,
    COALESCE(SUM(CASE WHEN expiry_date IS NULL OR expiry_date >= ? THEN current_unit_qty ELSE 0 END), 0) AS available_units
    FROM stock_batches
    WHERE IFNULL(deleted, 0) = 0
      AND CAST(LOWER(TRIM(product_name)) AS BINARY) = CAST(LOWER(?) AS BINARY)`, [today, productName]);

  const available = Number(stock.available_units);
  if (Number(stock.matched_batches) < 1 || Number(stock.matched_categories) !== 1 ||
      Number(stock.invalid_balances) !== 0 || !Number.isSafeInteger(available) || available < 0) return 'review';

  // An exact known product with only expired batches has zero usable stock.
  return available < quantity ? 'shortage' : 'covered';
}

async function recordQuotationStockAutomation(db, { rfqId, material, quantity }) {
  if (process.env.VV_OPERATIONS_AUTOMATION_ENABLED !== 'true') return;

  const { listAutomationRecipients } = require('./automationNoticeAccess');
  const recipients = await listAutomationRecipients(db, 'quotation_stock');
  if (!recipients.length) return;

  const outcome = await checkFinishedStock(db, material, quantity);
  if (outcome === 'covered') return;

  const { createNotification } = require('./notificationService');
  for (const userId of recipients) {
    await createNotification(db, {
      ...notices[outcome], userId, category: 'PRODUCTION', linkedModule: 'RFQ',
      linkedRecordId: String(rfqId), actionUrl: '/rfqs',
      dedupeKey: ['vv-operations-automation', 'quotation_stock', String(rfqId)]
    });
  }
  const { queueAutomationWhatsApp } = require('./automationWhatsAppOutbox');
  await queueAutomationWhatsApp(db, {
    group: 'quotation_stock', type: notices[outcome].type, eventKey: String(rfqId)
  });
}

module.exports = { recordQuotationStockAutomation };
