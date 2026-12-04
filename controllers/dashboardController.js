const pool = require('../config/db');
const money=require('../utils/money');
const {receivableSelect}=require('../services/invoiceSummaryService');
const {paymentSql}=require('../services/expensePaymentDomain');
const {hasPermission}=require('../services/authorizationService');
const {customerScoped}=require('../services/customerRecordScope');

// Server startup runs the original RFQ, invoice and expense schema owners
// before this assertion. Dashboard requests only read those registers.
async function ensureDashboardTables(db = pool) {
  const { paid, due, join } = paymentSql();
  await db.query('SELECT archived,status FROM rfqs LIMIT 0');
  await db.query(`SELECT invoices_summary.* FROM (${receivableSelect()}) invoices_summary LIMIT 0`);
  await db.query('SELECT i.gst_rate,i.created_at,ip.payment_date,ip.voided_at FROM invoices i JOIN invoice_payments ip ON ip.invoice_id=i.id LIMIT 0');
  await db.query(`SELECT e.expense_date,e.due_date,e.supplier_name,e.category,e.invoice_no,e.gst_amount,e.deleted,
    ${paid} AS paid,${due} AS due FROM expenses e ${join} LIMIT 0`);
}

exports.getDashboardStats = async (req, res) => {
  try {
    // Client home uses its email-scoped registers. A stored commercial grant
    // must never make a customer account a reader of company-wide summaries.
    if (customerScoped(req.user)) return res.status(403).json({
      code: 'COMPANY_DASHBOARD_RESTRICTED',
      message: 'Company-wide dashboard totals are restricted. Open Client home to view your authorised records.'
    });
    const now = new Date();
    const fyStartYear = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
    const fyStart = `${fyStartYear}-07-01`;
    const fyEnd = `${fyStartYear + 1}-06-30`;

    const [[rfqStats]] = await pool.query(`
      SELECT
        COUNT(*) AS total_rfqs,
        SUM(LOWER(status) = 'pending') AS pending_rfqs,
        SUM(LOWER(status) = 'approved') AS approved_rfqs,
        SUM(LOWER(status) = 'quoted') AS quoted_rfqs
      FROM rfqs WHERE IFNULL(archived, 0) = 0
    `);

    const [[invoiceStats]] = await pool.query(`
      SELECT
        COUNT(*) AS total_invoices,
        SUM(LOWER(status) = 'draft') AS draft_invoices,
        SUM(LOWER(status) = 'approved') AS approved_invoices,
        SUM(LOWER(status) = 'sent') AS sent_invoices,
        SUM(payment_state = 'paid') AS paid_invoices,
        SUM(payment_state='review_required') AS payment_review_count,
        CASE WHEN SUM(paid_amount IS NULL)>0 THEN NULL ELSE COALESCE(SUM(paid_amount),0) END AS paid_revenue,
        COALESCE(SUM(total), 0) AS total_invoice_value
      FROM (${receivableSelect()}) verified_invoices
    `);

    const [rfqStatuses]=await pool.query("SELECT LOWER(COALESCE(status,'unknown')) AS status,COUNT(*) AS count FROM rfqs WHERE IFNULL(archived, 0) = 0 GROUP BY 1 ORDER BY 1");
    const [invoiceStatuses]=await pool.query("SELECT LOWER(COALESCE(status,'unknown')) AS status,COUNT(*) AS count FROM invoices WHERE deleted=0 OR deleted IS NULL GROUP BY 1 ORDER BY 1");
    const [[issuedStats]]=await pool.query("SELECT COALESCE(SUM(total),0) AS revenue FROM invoices WHERE (deleted=0 OR deleted IS NULL) AND LOWER(status) IN ('approved','sent','paid','partially_paid','overdue') AND created_at>=? AND created_at<DATE_ADD(?,INTERVAL 1 DAY)",[fyStart,fyEnd]);

    const [[paymentStats]] = await pool.query(`
      SELECT CASE WHEN SUM(ip.amount IS NULL OR ip.amount<=0)>0 THEN NULL ELSE COALESCE(SUM(ip.amount), 0) END AS collected_revenue
      FROM invoice_payments ip JOIN invoices i ON i.id=ip.invoice_id
      WHERE ip.voided_at IS NULL AND (i.deleted=0 OR i.deleted IS NULL) AND ip.payment_date BETWEEN ? AND ?
    `, [fyStart, fyEnd]);

    const [[expenseStats]] = await pool.query(`
      SELECT
        COUNT(*) AS total_expenses,
        COALESCE(SUM(total_amount), 0) AS total_expense_value,
        COALESCE(SUM(gst_amount), 0) AS gst_paid
      FROM expenses
      WHERE deleted = 0
      AND expense_date BETWEEN ? AND ?
    `, [fyStart, fyEnd]);

    const [[gstCollectedRow]] = await pool.query(`
      SELECT COALESCE(SUM(total - (total / (1 + (gst_rate / 100)))), 0) AS gst_collected
      FROM invoices
      WHERE (deleted = 0 OR deleted IS NULL)
      AND created_at BETWEEN ? AND DATE_ADD(?, INTERVAL 1 DAY)
    `, [fyStart, fyEnd]);

    const [financeMonths] = await pool.query(`
      SELECT month_key, SUM(revenue) AS revenue, SUM(expenses) AS expenses
      FROM (
        SELECT DATE_FORMAT(created_at, '%Y-%m') AS month_key, SUM(total) AS revenue, 0 AS expenses
        FROM invoices
        WHERE (deleted=0 OR deleted IS NULL) AND LOWER(status) IN ('approved','sent','paid','partially_paid','overdue')
        AND created_at>=? AND created_at<DATE_ADD(?,INTERVAL 1 DAY)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
        UNION ALL
        SELECT DATE_FORMAT(expense_date, '%Y-%m') AS month_key, 0 AS revenue, SUM(total_amount) AS expenses
        FROM expenses
        WHERE deleted = 0
        AND expense_date BETWEEN ? AND ?
        GROUP BY DATE_FORMAT(expense_date, '%Y-%m')
      ) x
      GROUP BY month_key
      ORDER BY month_key ASC
    `, [fyStart, fyEnd, fyStart, fyEnd]);

    const {paid:paidAmountSql,due:balanceDueSql,join:paymentJoinSql}=paymentSql();
    const [[supplierPayableSummary]] = await pool.query(`
      SELECT
        COUNT(*) AS bill_count,
        COUNT(DISTINCT NULLIF(TRIM(e.supplier_name), '')) AS supplier_count,
        COALESCE(SUM(${paidAmountSql}), 0) AS paid_value,
        COALESCE(SUM(${balanceDueSql}), 0) AS pending_value,
        COALESCE(SUM(CASE WHEN ${balanceDueSql} > 0 AND e.due_date < CURDATE() THEN ${balanceDueSql} ELSE 0 END), 0) AS overdue_value,
        COALESCE(SUM(CASE WHEN ${balanceDueSql} > 0 AND e.due_date >= CURDATE() THEN ${balanceDueSql} ELSE 0 END), 0) AS upcoming_value,
        SUM(CASE WHEN ${balanceDueSql} > 0 THEN 1 ELSE 0 END) AS pending_count,
        MIN(CASE WHEN ${balanceDueSql} > 0 THEN e.due_date ELSE NULL END) AS next_due_date
      FROM expenses e
      ${paymentJoinSql}
      WHERE e.deleted = 0
      AND e.expense_date BETWEEN ? AND ?
    `, [fyStart, fyEnd]);

    const [[nextSupplierPayment]] = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(e.supplier_name), ''), 'Unassigned supplier') AS supplier_name,
        e.id, e.category, e.invoice_no, e.total_amount, ${balanceDueSql} AS balance_due, e.expense_date,
        e.due_date AS due_date
      FROM expenses e
      ${paymentJoinSql}
      WHERE e.deleted = 0
      AND e.expense_date BETWEEN ? AND ?
      AND ${balanceDueSql} > 0
      ORDER BY e.due_date IS NULL ASC, e.due_date ASC, e.id ASC
      LIMIT 1
    `, [fyStart, fyEnd]);

    const [supplierCategories] = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(e.category),''),'Uncategorised') AS category,
        COUNT(*) AS bill_count,
        COALESCE(SUM(${paidAmountSql}), 0) AS paid_value,
        COALESCE(SUM(${balanceDueSql}), 0) AS pending_value
      FROM expenses e
      ${paymentJoinSql}
      WHERE e.deleted = 0
      AND e.expense_date BETWEEN ? AND ?
      GROUP BY 1
      ORDER BY pending_value DESC, paid_value DESC

    `, [fyStart, fyEnd]);

    const [supplierExposure] = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(e.supplier_name), ''), 'Unassigned supplier') AS supplier_name,
        COUNT(*) AS bill_count,
        COALESCE(SUM(${paidAmountSql}), 0) AS paid_value,
        COALESCE(SUM(${balanceDueSql}), 0) AS pending_value,
        MIN(CASE WHEN ${balanceDueSql} > 0 THEN e.due_date ELSE NULL END) AS next_due_date
      FROM expenses e
      ${paymentJoinSql}
      WHERE e.deleted = 0
      AND e.expense_date BETWEEN ? AND ?
      GROUP BY 1
      ORDER BY pending_value DESC, paid_value DESC

    `, [fyStart, fyEnd]);

    const [upcomingSupplierPayments] = await pool.query(`
      SELECT
        e.id,
        COALESCE(NULLIF(TRIM(e.supplier_name), ''), 'Unassigned supplier') AS supplier_name,
        COALESCE(NULLIF(TRIM(e.category), ''), 'Other') AS category,
        e.invoice_no, e.total_amount, ${balanceDueSql} AS balance_due, e.expense_date,
        e.due_date AS due_date
      FROM expenses e
      ${paymentJoinSql}
      WHERE e.deleted = 0
      AND e.expense_date BETWEEN ? AND ?
      AND ${balanceDueSql} > 0
      ORDER BY e.due_date IS NULL ASC, e.due_date ASC, ${balanceDueSql} DESC

    `, [fyStart, fyEnd]);

    const collectedRevenue=paymentStats.collected_revenue===null?null:(paymentStats.collected_revenue??'0.00');
    const revenue=issuedStats.revenue||'0.00';
    const expenses=expenseStats.total_expense_value||'0.00';
    rfqStats.statuses=rfqStatuses; invoiceStats.statuses=invoiceStatuses;
    const financeAllowed=hasPermission(req.user,'VIEW_FINANCE');
    const rfqAllowed=hasPermission(req.user,'VIEW_RFQS');

    res.json({
      rfqs: rfqAllowed?rfqStats:{},
      invoices: financeAllowed?invoiceStats:{},
      finance: financeAllowed?{
        financial_year: `${fyStartYear}-${fyStartYear + 1}`,
        fy_start: fyStart,
        fy_end: fyEnd,
        revenue,
        collected_revenue:collectedRevenue, currency:'AUD', basis:'Issued invoices and recorded supplier bills (gross)',
        expenses,
        net_worth: money.subtract(revenue,expenses),
        net_result:money.subtract(revenue,expenses),
        gst_paid: Number(expenseStats.gst_paid || 0),
        gst_collected: Number(gstCollectedRow.gst_collected || 0),
        gst_position: money.subtract(gstCollectedRow.gst_collected||0,expenseStats.gst_paid||0),
        total_expenses: Number(expenseStats.total_expenses || 0),
        months: financeMonths
      }:{},
      supplier_payables: financeAllowed?{
        financial_year: `${fyStartYear}-${fyStartYear + 1}`,
        bill_count: Number(supplierPayableSummary.bill_count || 0),
        supplier_count: Number(supplierPayableSummary.supplier_count || 0),
        paid_value: Number(supplierPayableSummary.paid_value || 0),
        pending_value: Number(supplierPayableSummary.pending_value || 0),
        overdue_value: Number(supplierPayableSummary.overdue_value || 0),
        upcoming_value: Number(supplierPayableSummary.upcoming_value || 0),
        pending_count: Number(supplierPayableSummary.pending_count || 0),
        next_due_date: supplierPayableSummary.next_due_date,
        next_payment: nextSupplierPayment || null,
        categories: supplierCategories,
        suppliers: supplierExposure,
        upcoming: upcomingSupplierPayments
      }:{}
    });
  } catch (error) {
    console.error('getDashboardStats error:', error.code || 'DASHBOARD_READ_FAILED');
    res.status(500).json({
      message: 'Failed to load dashboard stats',
    });
  }
};

exports.ensureDashboardTables = ensureDashboardTables;
