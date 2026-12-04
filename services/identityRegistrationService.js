'use strict';
const crypto = require('node:crypto');
const pool = require('../config/db');

// Serialise public email/password and Google registration on the same database
// connection. Legacy installations do not all have a unique users.email index.
async function withIdentityEmailLock(email, task) {
  const connection = await pool.getConnection();
  const key = 'vv-signup:' + crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 54);
  let acquired = false;
  try {
    const [[lock]] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', [key]);
    acquired = Number(lock?.acquired) === 1;
    if (!acquired) throw Object.assign(new Error('Account creation is busy. Please retry.'), { code: 'IDENTITY_BUSY', statusCode: 503 });
    return await task(connection);
  } finally {
    // A named lock survives transaction commit/rollback. Never return a locked
    // connection to the pool if releasing it fails.
    let reusable = true;
    if (acquired) {
      try { await connection.query('SELECT RELEASE_LOCK(?) AS released', [key]); }
      catch { reusable = false; connection.destroy(); }
    }
    if (reusable) connection.release();
  }
}

function publicUsernameFromEmail(email) {
  const base = String(email || '').split('@')[0].trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 42) || 'customer';
  return base + '_' + crypto.randomBytes(8).toString('hex');
}

module.exports = { withIdentityEmailLock, publicUsernameFromEmail };
