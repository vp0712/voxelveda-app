'use strict';

const pool = require('../config/db');
const { randomUUID } = require('node:crypto');
const { configuredOwner, canReceiveInventoryAlerts, stockAlertLevel } = require('./ownerInventoryAlerts');
const { inventoryNoticeScope } = require('./notificationService');
const { configured, sendDeviceNotice } = require('./devicePushTransport');
const { normalizeDestination, noticePayload } = require('./deviceNoticePolicy');

const inventoryPlatforms = ['web', 'android', 'ios'];
const liveUser = "u.active=1 AND u.deleted_at IS NULL AND UPPER(COALESCE(u.account_status,'')) NOT IN ('LOCKED','SUSPENDED','DISABLED','TERMINATED')";
const liveSession = `s.user_id=b.user_id AND s.session_version=b.session_version AND u.session_version=b.session_version
  AND s.revoked_at IS NULL AND s.expires_at>NOW()`;
const sessionJoin = 'JOIN auth_sessions s ON CAST(s.id AS BINARY)=CAST(b.session_id AS BINARY)';
const productionAllowed = `NOT EXISTS (SELECT 1 FROM notification_preferences np WHERE np.user_id=b.user_id
    AND UPPER(np.category)='PRODUCTION' AND np.in_app_enabled=0)`;
const notificationHistory = `${inventoryNoticeScope('n')}
  AND n.deleted_at IS NULL AND n.dismissed_at IS NULL
  AND (n.expires_at IS NULL OR n.expires_at>NOW())
  AND n.id>b.notification_floor_id`;
const freshNotification = 'n.created_at>=NOW()-INTERVAL 10 MINUTE';
const notificationSource = `${notificationHistory} AND ${freshNotification} AND ${productionAllowed}`;
const sourceJoins = 'JOIN notifications n ON n.user_id=b.user_id';
const currentBinding = `d.id=? AND d.secret_hash=? AND d.platform IN ('web','android','ios') AND d.destination_hash IS NOT NULL
    AND b.user_id=? AND CAST(b.session_id AS BINARY)=CAST(? AS BINARY)
    AND ${liveUser} AND ${liveSession} AND ${productionAllowed}`;

function validKey(key) {
  return Boolean(typeof key?.id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key.id) &&
    typeof key.hash === 'string' && /^[a-f0-9]{64}$/.test(key.hash));
}
function signedInIdentity(req) {
  return Boolean(Number.isSafeInteger(Number(req?.user?.id)) && Number(req.user.id)>0 &&
    typeof req.session?.id === 'string' && req.session.id.length>0 && req.session.id.length<=36 &&
    req.authType!=='api_token' && !req.securityContext?.impersonation && !req.securityContext?.breakGlass);
}
async function currentUser(db,req,lock=false,{requirePolicy=true,env=process.env}={}) {
  if (!signedInIdentity(req)) return null;
  const [[user]]=await db.query(`SELECT u.id,u.role,u.permissions,u.session_version,u.active,u.deleted_at,u.account_status FROM users u
    WHERE u.id=? AND ${liveUser}${lock?' FOR UPDATE':''}`,[Number(req.user.id)]);
  if (!user) return null;
  if (requirePolicy && !canReceiveInventoryAlerts({...user,permission_boundary:req.user.permission_boundary},env)) return null;
  const [[session]]=await db.query(`SELECT id FROM auth_sessions WHERE id=? AND user_id=? AND session_version=?
    AND revoked_at IS NULL AND expires_at>NOW()${lock?' FOR UPDATE':''}`,
  [req.session.id,user.id,user.session_version]);
  return session ? user : null;
}
async function inventoryEligible(req,env=process.env) {
  return Boolean(await currentUser(pool,req,false,{env}));
}
async function productionEnabled(db,userId) {
  const [[disabled]]=await db.query(`SELECT user_id FROM notification_preferences
    WHERE user_id=? AND UPPER(category)='PRODUCTION' AND in_app_enabled=0 LIMIT 1`,[userId]);
  return !disabled;
}
async function notificationFloor(db) {
  // A locking PK boundary waits for in-flight inserts at the latest source
  // row and fences new inserts until this consent generation commits.
  const [[floor]]=await db.query('SELECT CAST(id AS CHAR) notification_floor_id FROM notifications ORDER BY id DESC LIMIT 1 FOR UPDATE');
  const floorId=String(floor?.notification_floor_id??'0');
  if (!/^\d+$/.test(floorId)) throw new Error('Inventory notification boundary is unavailable.');
  return floorId;
}
function savedDestination(device) {
  if (!device || !inventoryPlatforms.includes(device.platform) || !device.destination_hash) return null;
  try {
    return normalizeDestination(device.platform,typeof device.destination==='string'?JSON.parse(device.destination):device.destination);
  } catch { return null; }
}
async function clearUnneededDestination(db,installationId) {
  await db.query(`UPDATE notice_installations d SET d.destination_hash=NULL,d.destination=NULL
    WHERE d.id=? AND d.release_opt_in=0 AND d.owner_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM notice_attendance_bindings ab WHERE ab.installation_id=d.id)
    AND NOT EXISTS (SELECT 1 FROM notice_inventory_bindings b WHERE b.installation_id=d.id)`,[installationId]);
}
async function inventoryStatus(key,req,env=process.env) {
  if (!validKey(key)) return false;
  const user=await currentUser(pool,req,false,{env});
  if (!user) return false;
  const [[row]]=await pool.query(`SELECT b.installation_id FROM notice_inventory_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin}
    WHERE ${currentBinding}`,[key.id,key.hash,user.id,req.session.id]);
  return Boolean(row);
}

async function inventoryDeliveryOverview(key, req, env = process.env) {
  const unavailable = { eligible: false, enabled: false, last_delivery: null, low_stock: null };
  if (!validKey(key)) return unavailable;
  const user = await currentUser(pool, req, false, { env });
  if (!user) return unavailable;

  const [[[latest]], [[counts]]] = await Promise.all([
    pool.query(`SELECT n.id IS NOT NULL AS has_notice, ${freshNotification} AS fresh, q.status,
      q.claim_at>=UTC_TIMESTAMP()-INTERVAL 5 MINUTE AS claim_current
      FROM notice_inventory_bindings b
      JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin}
      LEFT JOIN notifications n ON n.user_id=b.user_id AND ${notificationHistory}
      LEFT JOIN notice_inventory_deliveries q ON q.installation_id=b.installation_id AND q.binding_id=b.binding_id AND q.notification_id=n.id
      WHERE ${currentBinding} ORDER BY n.id DESC LIMIT 1`, [key.id, key.hash, user.id, req.session.id]),
    pool.query(`SELECT
      (SELECT COUNT(*) FROM stock_batches WHERE IFNULL(deleted,0)=0 AND current_unit_qty<=?) AS batches,
      (SELECT COUNT(*) FROM material_inventory WHERE IFNULL(deleted,0)=0 AND inventory_type='raw_material' AND current_qty<=reorder_level) AS raw_materials,
      (SELECT COUNT(*) FROM material_inventory WHERE IFNULL(deleted,0)=0 AND inventory_type='packaging' AND current_qty<=reorder_level) AS packaging`,
    [stockAlertLevel(env)])
  ]);
  let status = latest?.status;
  if (Number(latest?.has_notice)) {
    if (!status || status === 'queued') status = Number(latest.fresh) ? 'queued' : 'missed';
    if (status === 'sending' && !Number(latest.claim_current)) status = 'uncertain';
  }
  return { eligible: true, enabled: Boolean(latest), last_delivery: status ? { status } : null,
    low_stock: { batches: Number(counts.batches), raw_materials: Number(counts.raw_materials), packaging: Number(counts.packaging) } };
}
async function bindInventory(key,req,env=process.env) {
  if (!validKey(key) || !signedInIdentity(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true,{env});
    if (!user || !await productionEnabled(db,user.id)) { await db.rollback(); return false; }
    const [[device]]=await db.query('SELECT id,platform,destination_hash,destination FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!savedDestination(device)) { await db.rollback(); return false; }
    await db.query('UPDATE notice_installations SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?',[device.id]);
    const [[before]]=await db.query('SELECT * FROM notice_inventory_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (before && Number(before.user_id)===Number(user.id) && before.session_id===req.session.id && Number(before.session_version)===Number(user.session_version)) {
      await db.commit(); return true;
    }
    const floorId=await notificationFloor(db);
    await db.query(`INSERT INTO notice_inventory_bindings
      (installation_id,binding_id,user_id,session_id,session_version,notification_floor_id,opted_in_at)
      VALUES(?,?,?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE binding_id=VALUES(binding_id),user_id=VALUES(user_id),
      session_id=VALUES(session_id),session_version=VALUES(session_version),notification_floor_id=VALUES(notification_floor_id),opted_in_at=VALUES(opted_in_at)`,
    [device.id,randomUUID(),user.id,req.session.id,user.session_version,floorId]);
    await db.commit(); return true;
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
// Internal sign-in hook only: the caller supplies the just-created session ID,
// never a session identifier taken from a request body or installation state.
async function reattachInventory(key,req,env=process.env) {
  if (!validKey(key) || !signedInIdentity(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true,{env});
    if (!user || !await productionEnabled(db,user.id)) { await db.rollback(); return false; }
    // Lock the actual prior auth session before locking the installation. A
    // normal expiry may retain consent; revocation or account/version changes
    // must never revive it. The binding is re-read under lock before writing.
    const [[prior]]=await db.query('SELECT * FROM notice_inventory_bindings WHERE installation_id=?',[key.id]);
    if (!prior || Number(prior.user_id)!==Number(user.id) || Number(prior.session_version)!==Number(user.session_version)) {
      await db.rollback(); return false;
    }
    if (prior.session_id!==req.session.id) {
      const [[session]]=await db.query(`SELECT id FROM auth_sessions WHERE id=? AND user_id=? AND session_version=?
        AND revoked_at IS NULL FOR UPDATE`,[prior.session_id,user.id,user.session_version]);
      if (!session) { await db.rollback(); return false; }
    }
    const [[device]]=await db.query('SELECT id,platform,destination_hash,destination FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!savedDestination(device)) { await db.rollback(); return false; }
    const [[before]]=await db.query('SELECT * FROM notice_inventory_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (!before || before.binding_id!==prior.binding_id || before.session_id!==prior.session_id ||
      Number(before.user_id)!==Number(user.id) || Number(before.session_version)!==Number(user.session_version)) {
      await db.rollback(); return false;
    }
    if (before.session_id===req.session.id) { await db.commit(); return true; }
    const floorId=await notificationFloor(db);
    await db.query(`UPDATE notice_inventory_bindings SET binding_id=?,session_id=?,notification_floor_id=?
      WHERE installation_id=? AND binding_id=? AND user_id=? AND session_version=?`,
    [randomUUID(),req.session.id,floorId,device.id,before.binding_id,user.id,user.session_version]);
    // opted_in_at deliberately remains the original explicit consent time.
    await db.query('UPDATE notice_installations SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?',[device.id]);
    await db.commit(); return true;
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function unlinkInventory(key,req) {
  if (!validKey(key) || !signedInIdentity(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true,{requirePolicy:false});
    if (!user) { await db.rollback(); return false; }
    const [[device]]=await db.query('SELECT id,platform FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!device || !inventoryPlatforms.includes(device.platform)) { await db.rollback(); return false; }
    // A new account cannot use opt-out to claim or alter another owner's consent.
    const [result]=await db.query('DELETE FROM notice_inventory_bindings WHERE installation_id=? AND user_id=?',[device.id,user.id]);
    const [[foreign]]=await db.query('SELECT user_id FROM notice_inventory_bindings WHERE installation_id=?',[device.id]);
    if (foreign) { await db.rollback(); return false; }
    await clearUnneededDestination(db,device.id);
    await db.commit(); return Boolean(result.affectedRows || !foreign);
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function clearInstallationBinding(key,actorId=null) {
  if (!validKey(key)) return;
  await pool.query(`DELETE b FROM notice_inventory_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.id=? AND d.secret_hash=?${actorId==null?'':' AND b.user_id<>?'}`,[key.id,key.hash,...(actorId==null?[]:[Number(actorId)])]);
}
async function clearUserBindings(req,{all=false}={}) {
  if (!req?.user?.id || !all && !req.session?.id) return;
  const [rows]=await pool.query(`SELECT installation_id FROM notice_inventory_bindings WHERE user_id=?${all?'':' AND session_id=?'}`,
    [Number(req.user.id),...(all?[]:[req.session.id])]);
  await pool.query(`DELETE FROM notice_inventory_bindings WHERE user_id=?${all?'':' AND session_id=?'}`,
    [Number(req.user.id),...(all?[]:[req.session.id])]);
  for (const row of rows) await clearUnneededDestination(pool,row.installation_id);
}
// Explicit logout can race a successful same-account re-login. The caller has
// verified the logout credential and revoked its actual session; installation
// proof permits clearing only this actor's consent on this physical client.
async function clearInventoryForLogout(key,req) {
  if (!validKey(key) || !signedInIdentity(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const [[user]]=await db.query('SELECT id FROM users WHERE id=? FOR UPDATE',[Number(req.user.id)]);
    if (!user) { await db.rollback(); return false; }
    const [[session]]=await db.query(`SELECT id FROM auth_sessions WHERE id=? AND user_id=?
      AND revoked_at IS NOT NULL FOR UPDATE`,[req.session.id,user.id]);
    if (!session) { await db.rollback(); return false; }
    const [[device]]=await db.query('SELECT id,platform FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!device || !inventoryPlatforms.includes(device.platform)) { await db.rollback(); return false; }
    const [[binding]]=await db.query('SELECT user_id FROM notice_inventory_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (binding && Number(binding.user_id)!==Number(user.id)) { await db.rollback(); return false; }
    await db.query('DELETE FROM notice_inventory_bindings WHERE installation_id=? AND user_id=?',[device.id,user.id]);
    await clearUnneededDestination(db,device.id);
    await db.commit(); return true;
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function clearDeadBinding(installationId) {
  await pool.query(`DELETE b FROM notice_inventory_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.id=? AND d.destination_hash IS NULL`,[installationId]);
}
async function clearDisabledBindings() {
  await pool.query(`DELETE b FROM notice_inventory_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.destination_hash IS NULL`);
}
async function materialize(platforms,owner) {
  // Read candidates without taking locks on the queue we are about to insert
  // into. Concurrent workers can select the same row; its PK is the insert
  // fence, and dispatch still rechecks the current source and binding.
  const [candidates]=await pool.query(`SELECT d.id AS installation_id,CAST(n.id AS CHAR) AS notification_id,b.binding_id
    FROM notice_inventory_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${sourceJoins}
    LEFT JOIN notice_inventory_deliveries q ON q.installation_id=d.id AND q.notification_id=n.id
    WHERE b.user_id=? AND d.platform IN (${platforms.map(()=>'?').join(',')}) AND d.destination_hash IS NOT NULL
      AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY AND ${liveUser} AND ${liveSession}
      AND ${notificationSource} AND q.installation_id IS NULL
    ORDER BY n.id,d.id LIMIT 100`,[owner,...platforms]);
  if (candidates.length) {
    candidates.sort((a,b)=>a.installation_id.localeCompare(b.installation_id));
    await pool.query(`INSERT IGNORE INTO notice_inventory_deliveries (installation_id,notification_id,binding_id) VALUES ?`,
      [candidates.map(row=>[row.installation_id,row.notification_id,row.binding_id])]);
  }
}
async function verifyCandidate(row,env) {
  const [[candidate]]=await pool.query(`SELECT d.id,d.platform,d.destination,d.destination_hash,u.id AS user_id,u.role,u.permissions,u.active,u.deleted_at,u.account_status,n.title AS notification_title FROM notice_inventory_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${sourceJoins}
    WHERE d.id=? AND n.id=? AND b.binding_id=? AND b.user_id=? AND d.platform IN ('web','android','ios')
      AND d.destination_hash IS NOT NULL AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY
      AND ${liveUser} AND ${liveSession} AND ${notificationSource}`,[row.installation_id,row.notification_id,row.binding_id,configuredOwner(env)]);
  if (!candidate) return null;
  if (!canReceiveInventoryAlerts({...candidate,id:candidate.user_id},env)) return null;
  return candidate;
}
async function disableDeadDestination(device) {
  const [result]=await pool.query(`UPDATE notice_installations SET destination_hash=NULL,destination=NULL,release_opt_in=0,opted_in_at=NULL,
    owner_id=NULL,owner_session_version=NULL,owner_session_id=NULL,retain_after_logout=0,bound_at=NULL
    WHERE id=? AND destination_hash=?`,[device.id,device.destination_hash]);
  if (result.affectedRows) {
    await clearDeadBinding(device.id);
    await require('./attendanceDeviceNoticeService').clearDeadBinding(device.id);
  }
}
async function dispatchInventoryNotices(env=process.env,send=sendDeviceNotice) {
  const enabled=inventoryPlatforms.filter(platform=>configured(platform,env));
  const owner=configuredOwner(env);
  if (!enabled.length || !owner) return;
  await pool.query(`UPDATE notice_inventory_deliveries SET status='uncertain',provider_code='CLAIM_EXPIRED'
    WHERE status='sending' AND claim_at<UTC_TIMESTAMP()-INTERVAL 5 MINUTE LIMIT 100`);
  await materialize(enabled,owner);
  const [rows]=await pool.query(`SELECT installation_id,CAST(notification_id AS CHAR) AS notification_id,binding_id,attempts FROM notice_inventory_deliveries
    WHERE status='queued' AND next_attempt_at<=UTC_TIMESTAMP(3) ORDER BY next_attempt_at,notification_id LIMIT 12`);
  for (const row of rows) {
    const key=[row.installation_id,row.notification_id],claim=randomUUID();
    const [claimed]=await pool.query(`UPDATE notice_inventory_deliveries SET status='sending',claim_id=?,claim_at=UTC_TIMESTAMP(3),attempts=attempts+1
      WHERE installation_id=? AND notification_id=? AND status='queued' AND next_attempt_at<=UTC_TIMESTAMP(3)`,[claim,...key]);
    if (!claimed.affectedRows) continue;
    const device=await verifyCandidate(row,env);
    if (device && !enabled.includes(device.platform)) {
      await pool.query(`UPDATE notice_inventory_deliveries SET status='queued',attempts=attempts-1,next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 10 MINUTE)
        WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending'`,[...key,claim]);
      continue;
    }
    let destination;
    try { destination=device&&normalizeDestination(device.platform,typeof device.destination==='string'?JSON.parse(device.destination):device.destination); } catch {}
    const result=!device?{status:'skipped',code:'NO_LONGER_ELIGIBLE'}:!destination?{status:'failed',code:'DESTINATION_INVALID',dead:true}:
      await send(device.platform,destination,noticePayload('inventory',row.notification_id,device.notification_title),env);
    const status=result.status==='retry'?(Number(row.attempts)<3?'queued':'failed'):result.status;
    await pool.query(`UPDATE notice_inventory_deliveries SET status=?,provider_code=?,next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
      WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending'`,
    [status,result.code,60*(2**Number(row.attempts)),...key,claim]);
    if (result.dead && device) await disableDeadDestination(device);
  }
}

module.exports={inventoryEligible,inventoryStatus,inventoryDeliveryOverview,bindInventory,reattachInventory,unlinkInventory,clearInstallationBinding,clearUserBindings,clearInventoryForLogout,clearDeadBinding,clearDisabledBindings,dispatchInventoryNotices};
