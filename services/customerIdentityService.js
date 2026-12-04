'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { customerScoped, normaliseEmail } = require('./customerRecordScope');

const emailKey = value => createHash('sha256').update(value).digest();
const normalizedColumn = column => `CAST(LOWER(TRIM(${column})) AS BINARY)`;

function fail(message, code, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function activeCustomer(user) {
  return customerScoped(user) && Number(user.active) === 1 && !user.deleted_at &&
    String(user.account_status).toUpperCase() === 'ACTIVE';
}

async function reserveAccountEmail(db, value, unlessUserId = null) {
  const email = normaliseEmail(value);
  const key = emailKey(email);
  await db.query('INSERT INTO account_email_reservations (email_key) VALUES (?) ON DUPLICATE KEY UPDATE email_key=email_key', [key]);
  const [[reservation]] = await db.query('SELECT user_id FROM account_email_reservations WHERE email_key=? FOR UPDATE', [key]);
  if (reservation?.user_id && Number(reservation.user_id) !== Number(unlessUserId)) {
    throw fail('An account already exists for this email. Please sign in or contact admin.', 'ACCOUNT_EMAIL_EXISTS', 409);
  }
  const [[existing]] = await db.query(`SELECT id FROM users WHERE ${normalizedColumn('email')}=CAST(? AS BINARY)
    AND id<>? LIMIT 1`, [email, unlessUserId || 0]);
  if (existing) throw fail('An account already exists for this email. Please sign in or contact admin.', 'ACCOUNT_EMAIL_EXISTS', 409);
}

async function claimReservedAccountEmail(db, email, userId) {
  await db.query('UPDATE account_email_reservations SET user_id=? WHERE email_key=?', [userId, emailKey(normaliseEmail(email))]);
}

async function releaseReservedAccountEmail(db, email, userId) {
  await db.query('DELETE FROM account_email_reservations WHERE email_key=? AND user_id=?', [emailKey(normaliseEmail(email)), userId]);
}

async function transaction(work, pool = require('../config/db')) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await work(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  } finally { db.release(); }
}

async function lockedCustomer(db, userId) {
  const [[user]] = await db.query(`SELECT id, email, role, active, account_status, session_version, deleted_at
    FROM users WHERE id=? FOR UPDATE`, [userId]);
  if (!activeCustomer(user)) throw fail('A current customer account is required.', 'CUSTOMER_ACCOUNT_UNAVAILABLE', 403);
  return user;
}

async function recordVerifiedMailbox(db, user, method) {
  // The caller proves mailbox control in the same account-locked transaction.
  if (!customerScoped(user)) return;
  const email = normaliseEmail(user.email);
  if (!email || !['CODE', 'INVITE'].includes(method)) return;
  await db.query(`INSERT INTO customer_email_verifications (user_id,email,verified_at,method) VALUES (?,?,UTC_TIMESTAMP(),?)
    ON DUPLICATE KEY UPDATE email=?,verified_at=UTC_TIMESTAMP(),method=?`, [user.id, email, method, email, method]);
}

async function issueMailboxCode(userId, pool) {
  return transaction(async db => {
    const user = await lockedCustomer(db, userId), email = normaliseEmail(user.email);
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw fail('Ask an administrator to correct your account email.', 'CUSTOMER_EMAIL_INVALID');
    }
    const [[previous]] = await db.query(`SELECT email,issued_at>UTC_TIMESTAMP()-INTERVAL 60 SECOND AS cooling_down
      FROM customer_email_challenges WHERE user_id=?`, [userId]);
    if (previous?.email === email && Number(previous.cooling_down)) throw fail('Wait one minute before requesting another code.', 'CUSTOMER_EMAIL_CODE_COOLDOWN', 429);
    const code = randomBytes(18).toString('base64url');
    const hash = emailKey(code);
    await db.query(`INSERT INTO customer_email_challenges (user_id,email,token_hash,session_version,issued_at,expires_at)
      VALUES (?,?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP()+INTERVAL 20 MINUTE)
      ON DUPLICATE KEY UPDATE email=?,token_hash=?,session_version=?,issued_at=UTC_TIMESTAMP(),expires_at=UTC_TIMESTAMP()+INTERVAL 20 MINUTE,used_at=NULL`,
    [user.id, email, hash, user.session_version, email, hash, user.session_version]);
    return { code, email };
  }, pool);
}

async function verifyMailboxCode(userId, code, pool) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(code)) return false;
  return transaction(async db => {
    const user = await lockedCustomer(db, userId), email = normaliseEmail(user.email);
    const [result] = await db.query(`UPDATE customer_email_challenges SET used_at=UTC_TIMESTAMP()
      WHERE user_id=? AND email=? AND session_version=? AND token_hash=? AND used_at IS NULL AND expires_at>UTC_TIMESTAMP()`,
    [user.id, email, user.session_version, emailKey(code)]);
    if (result.affectedRows !== 1) return false;
    await recordVerifiedMailbox(db, user, 'CODE');
    return true;
  }, pool);
}

async function resolveCustomerIdentity(db, userId, { lock = false } = {}) {
  const [[row]] = await db.query(`SELECT c.id AS customer_id, l.verified_email, u.email AS user_email, c.email AS customer_email
    FROM customer_account_links l
    JOIN users u ON u.id=l.user_id
    JOIN customers c ON c.id=l.customer_id
    JOIN customer_email_verifications v ON v.user_id=l.user_id AND v.email=l.verified_email
    WHERE l.user_id=? AND u.active=1 AND u.deleted_at IS NULL AND UPPER(u.account_status)='ACTIVE'
      AND LOWER(TRIM(u.role)) IN ('client','customer','viewer','view_only') AND COALESCE(c.deleted,0)=0
    LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [userId]);
  if (!row || !row.verified_email || row.verified_email !== normaliseEmail(row.user_email) || row.verified_email !== normaliseEmail(row.customer_email)) return null;
  return await ambiguousMailbox(db, row.customer_id, row.verified_email) ? null : { customerId: Number(row.customer_id), email: row.verified_email };
}

async function ambiguousMailbox(db, customerId, email) {
  // SQL provides a bounded candidate set across legacy character sets. The
  // established exact JavaScript ownership comparison decides ambiguity.
  const [candidates] = await db.query(`SELECT email FROM customers WHERE id<>? AND COALESCE(deleted,0)=0
    AND CONVERT(TRIM(email) USING utf8mb4) COLLATE utf8mb4_unicode_ci=CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
    LIMIT 101`, [customerId, email]);
  return candidates.length > 100 || candidates.some(row => normaliseEmail(row.email) === email);
}

async function customerLinkCandidates(db, email) {
  const [candidates] = await db.query(`SELECT id, company_name, email FROM customers WHERE COALESCE(deleted,0)=0
    AND CONVERT(TRIM(email) USING utf8mb4) COLLATE utf8mb4_unicode_ci=CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
    ORDER BY id LIMIT 101`, [email]);
  const exact = candidates.filter(row => normaliseEmail(row.email) === email);
  if (candidates.length > 100 || exact.length > 1) return { ambiguous: true, candidates: [] };
  return { ambiguous: false, candidates: exact.map(row => ({ id: row.id, name: row.company_name })) };
}

async function mailboxStatus(db, user) {
  if (!customerScoped(user)) return { customer_account: false };
  const [[verified]] = await db.query('SELECT email FROM customer_email_verifications WHERE user_id=?', [user.id]);
  const association = verified?.email === normaliseEmail(user.email) ? await resolveCustomerIdentity(db, user.id) : null;
  return { customer_account: true, email_verified: Boolean(verified?.email && verified.email === normaliseEmail(user.email)),
    customer_id: association?.customerId || null };
}

async function linkCustomerAccount(db, userId, customerId, actorId) {
  const user = await lockedCustomer(db, userId), email = normaliseEmail(user.email);
  const [[proof]] = await db.query('SELECT email FROM customer_email_verifications WHERE user_id=? FOR UPDATE', [userId]);
  if (!email || proof?.email !== email) throw fail('The customer must first verify their account email.', 'CUSTOMER_EMAIL_VERIFICATION_REQUIRED', 409);
  const [[customer]] = await db.query('SELECT id,email,deleted FROM customers WHERE id=? FOR UPDATE', [customerId]);
  if (!customer || Number(customer.deleted) || normaliseEmail(customer.email) !== email) {
    throw fail('Choose an active customer record with the verified account email.', 'CUSTOMER_LINK_EMAIL_MISMATCH', 409);
  }
  if (await ambiguousMailbox(db, customerId, email)) throw fail('More than one customer record has this address. Review the customer records first.', 'CUSTOMER_EMAIL_AMBIGUOUS', 409);
  const [[existing]] = await db.query('SELECT customer_id,verified_email FROM customer_account_links WHERE user_id=? FOR UPDATE', [userId]);
  if (Number(existing?.customer_id) === customerId && existing?.verified_email === email) return false;
  if (existing) throw fail('Remove the existing customer link before creating another.', 'CUSTOMER_LINK_CONFLICT', 409);
  try {
    await db.query(`INSERT INTO customer_account_links (user_id,customer_id,verified_email,linked_at,linked_by)
      VALUES (?,?,?,UTC_TIMESTAMP(),?)`, [userId, customerId, email, actorId]);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') throw fail('This customer record is already linked to another account.', 'CUSTOMER_LINK_CONFLICT', 409);
    throw error;
  }
  return true;
}

async function invalidateCustomerMailbox(db, userId) {
  await db.query('DELETE FROM customer_account_links WHERE user_id=?', [userId]);
  await db.query('DELETE FROM customer_email_verifications WHERE user_id=?', [userId]);
  await db.query('DELETE FROM customer_email_challenges WHERE user_id=?', [userId]);
}

module.exports = { reserveAccountEmail, claimReservedAccountEmail, releaseReservedAccountEmail, transaction, recordVerifiedMailbox, issueMailboxCode, verifyMailboxCode,
  resolveCustomerIdentity, mailboxStatus, customerLinkCandidates, linkCustomerAccount, invalidateCustomerMailbox };
