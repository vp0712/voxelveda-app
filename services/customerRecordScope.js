'use strict';
const CLIENT_ROLES = new Set(['client', 'customer', 'viewer', 'view_only']);
function customerScoped(user) { return CLIENT_ROLES.has(String(user?.role || '').trim().toLowerCase()); }
function normaliseEmail(value) { return String(value || '').trim().toLowerCase(); }
function customerEmail(user) {
  const email = normaliseEmail(user?.email);
  if (!customerScoped(user)) return email;
  const identity = user?.customerIdentity;
  return Number.isSafeInteger(identity?.customerId) && identity.customerId > 0 && identity.email === email ? email : '';
}
function ownsCustomerRecord(user, email) { return !customerScoped(user) || Boolean(customerEmail(user) && customerEmail(user) === normaliseEmail(email)); }
function assertCustomerRecord(user, email) { if (!ownsCustomerRecord(user, email)) throw Object.assign(new Error('Record not found.'), { status: 404, code: 'CUSTOMER_RECORD_NOT_FOUND' }); }

function customerScope(user, column) {
  if (!customerScoped(user)) return { sql: '', predicate: '', params: [] };
  const email = customerEmail(user);
  const predicate = email ? `CAST(LOWER(TRIM(${column})) AS BINARY)=CAST(? AS BINARY)` : '1=0';
  return { sql: ` AND ${predicate}`, predicate, params: email ? [email] : [] };
}

async function findRfqRecord(db, user, recordId, { activeOnly = true, lock = false } = {}) {
  const id = Number(recordId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  if (lock && customerScoped(user)) {
    const { resolveCustomerIdentity } = require('./customerIdentityService');
    user = { ...user, customerIdentity: await resolveCustomerIdentity(db, user.id, { lock: true }) };
  }
  const scope = customerScope(user, 'email');
  if (customerScoped(user) && !scope.params.length) return null;
  const [[record]] = await db.query(`SELECT * FROM rfqs WHERE id=?${activeOnly ? ' AND IFNULL(archived,0)=0' : ''}${scope.sql}${lock ? ' FOR UPDATE' : ''}`,
    [id, ...scope.params]);
  return record && (!activeOnly || !Number(record.deleted)) && ownsCustomerRecord(user, record.email) ? record : null;
}

module.exports = { customerScoped, normaliseEmail, customerEmail, customerScope, ownsCustomerRecord, assertCustomerRecord, findRfqRecord };
