'use strict';

const pool = require('../config/db');
const { randomUUID } = require('node:crypto');
const { hasPermission } = require('./authorizationService');
const { canReviewAttendanceNotices, visibleNotificationWhere } = require('./notificationService');
const { configured, sendDeviceNotice } = require('./devicePushTransport');
const { normalizeDestination, noticePayload } = require('./deviceNoticePolicy');

const nativePlatforms = ['android', 'ios'];
const liveUser = "u.active=1 AND u.deleted_at IS NULL AND UPPER(COALESCE(u.account_status,'')) NOT IN ('LOCKED','SUSPENDED','DISABLED','TERMINATED')";
const liveSession = `s.user_id=b.user_id AND s.session_version=b.session_version AND u.session_version=b.session_version
  AND s.revoked_at IS NULL AND s.expires_at>NOW()`;
const sessionJoin = 'JOIN auth_sessions s ON CAST(s.id AS BINARY)=CAST(b.session_id AS BINARY)';
const timesheetNoticeTypes = new Set(['TIMESHEET_REVIEW_NEEDED','TIMESHEET_REVIEW_REMINDER','TIMESHEET_WEEK_ENDING']);
const sourceLifecycle = `UPPER(n.category)='HR' AND n.event_key IS NOT NULL AND n.deleted_at IS NULL AND n.dismissed_at IS NULL
  AND (n.expires_at IS NULL OR n.expires_at>NOW())
  AND n.created_at>=NOW()-INTERVAL 10 MINUTE
  AND n.linked_record_id REGEXP '^[1-9][0-9]{0,15}$'
  AND n.id>b.notification_floor_id`;
const notificationSource = `UPPER(n.linked_module)='ATTENDANCE_ACTION'
  AND n.type IN ('ATTENDANCE_BREAK_START','ATTENDANCE_BREAK_END','ATTENDANCE_CHECK_OUT') AND ${sourceLifecycle}`;
const timesheetSource = `UPPER(n.linked_module) IN ('TIMESHEET','TIMESHEETS')
  AND n.type IN ('TIMESHEET_REVIEW_NEEDED','TIMESHEET_REVIEW_REMINDER','TIMESHEET_WEEK_ENDING') AND ${sourceLifecycle}`;
const sourceJoins = `JOIN notifications n ON n.user_id=b.user_id
  JOIN staff_attendance a ON a.id=CASE WHEN n.linked_record_id REGEXP '^[1-9][0-9]{0,15}$'
    THEN CAST(n.linked_record_id AS UNSIGNED) ELSE NULL END AND IFNULL(a.deleted,0)=0`;
const timesheetJoins = `JOIN notifications n ON n.user_id=b.user_id
  JOIN weekly_timesheets t ON t.id=CASE WHEN n.linked_record_id REGEXP '^[1-9][0-9]{0,15}$'
    THEN CAST(n.linked_record_id AS UNSIGNED) ELSE NULL END`;

function validKey(key) {
  return Boolean(typeof key?.id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key.id) &&
    typeof key.hash === 'string' && /^[a-f0-9]{64}$/.test(key.hash));
}
function signedInIdentity(req) {
  return Boolean(Number.isSafeInteger(Number(req?.user?.id)) && Number(req.user.id)>0 &&
    typeof req.session?.id === 'string' && req.session.id.length>0 && req.session.id.length<=36 &&
    req.authType!=='api_token' && !req.securityContext?.impersonation && !req.securityContext?.breakGlass);
}
function interactive(req) {
  return signedInIdentity(req) && hasPermission(req.user,'VIEW_ATTENDANCE');
}
async function currentUser(db,req,lock=false,{trustedIdentity=false}={}) {
  if (!(trustedIdentity?signedInIdentity(req):interactive(req))) return null;
  const [[user]]=await db.query(`SELECT u.id,u.role,u.permissions,u.session_version FROM users u
    WHERE u.id=? AND ${liveUser}${lock?' FOR UPDATE':''}`,[Number(req.user.id)]);
  if (!user || !hasPermission(user,'VIEW_ATTENDANCE')) return null;
  const [[session]]=await db.query(`SELECT id FROM auth_sessions WHERE id=? AND user_id=? AND session_version=?
    AND revoked_at IS NULL AND expires_at>NOW()${lock?' FOR UPDATE':''}`,
  [req.session.id,user.id,user.session_version]);
  return session ? user : null;
}
async function notificationFloor(db) {
  // A locking PK boundary waits for in-flight inserts at the latest source
  // row and fences new inserts until this consent generation commits.
  const [[floor]]=await db.query('SELECT CAST(id AS CHAR) notification_floor_id FROM notifications ORDER BY id DESC LIMIT 1 FOR UPDATE');
  const floorId=String(floor?.notification_floor_id??'0');
  if (!/^\d+$/.test(floorId)) throw new Error('Attendance notification boundary is unavailable.');
  return floorId;
}
function savedNativeDestination(device) {
  if (!device || !nativePlatforms.includes(device.platform) || !device.destination_hash) return null;
  try {
    return normalizeDestination(device.platform,typeof device.destination==='string'?JSON.parse(device.destination):device.destination);
  } catch { return null; }
}
async function clearUnneededDestination(db,installationId) {
  await db.query(`UPDATE notice_installations d SET d.destination_hash=NULL,d.destination=NULL
    WHERE d.id=? AND d.release_opt_in=0 AND d.owner_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM notice_attendance_bindings b WHERE b.installation_id=d.id)
    AND NOT EXISTS (SELECT 1 FROM notice_inventory_bindings ib WHERE ib.installation_id=d.id)`,[installationId]);
}
async function attendanceStatus(key,req) {
  if (!validKey(key) || !interactive(req)) return false;
  const user=await currentUser(pool,req);
  if (!user) return false;
  const [[row]]=await pool.query(`SELECT b.installation_id FROM notice_attendance_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin}
    WHERE d.id=? AND d.secret_hash=? AND d.platform IN ('android','ios') AND d.destination_hash IS NOT NULL
    AND b.user_id=? AND CAST(b.session_id AS BINARY)=CAST(? AS BINARY)
    AND ${liveUser} AND ${liveSession}`,[key.id,key.hash,user.id,req.session.id]);
  return Boolean(row);
}
async function latestAttendanceDelivery(key,req) {
  if (!validKey(key) || !await currentUser(pool,req)) return null;
  const [[delivery]]=await pool.query(`SELECT q.status,q.provider_code,d.platform
    FROM notice_attendance_deliveries q
    JOIN notice_installations d ON d.id=q.installation_id
    JOIN notifications n ON n.id=q.notification_id AND n.user_id=?
    WHERE d.id=? AND d.secret_hash=? AND d.platform IN ('android','ios')
    ORDER BY q.notification_id DESC LIMIT 1`,[req.user.id,key.id,key.hash]);
  if (!delivery) return null;
  const code=delivery.provider_code || '';
  const credentials=['APNS_KEY_INVALID','APNS_INVALID_IDS','APNS_NOT_CONFIGURED','APNS_INVALID_PROVIDER_TOKEN',
    'APNS_EXPIRED_PROVIDER_TOKEN','APNS_MISSING_PROVIDER_TOKEN','APNS_FORBIDDEN','APNS_TOPIC_DISALLOWED','APNS_BAD_TOPIC',
    'APNS_BAD_CERTIFICATE','APNS_BAD_CERTIFICATE_ENVIRONMENT','FCM_AUTH_UNAVAILABLE'];
  const registration=['APNS_UNREGISTERED','APNS_BAD_DEVICE_TOKEN','APNS_DEVICE_TOKEN_NOT_FOR_TOPIC','DESTINATION_INVALID'];
  const authFailed=credentials.includes(code) || delivery.platform==='ios' && ['HTTP_403','APNS_HTTP_403'].includes(code);
  const reason=authFailed?'credentials':registration.includes(code)?'registration':
    delivery.status==='failed'?'provider':null;
  return {status:delivery.status,reason};
}
async function bindAttendance(key,req) {
  if (!validKey(key) || !interactive(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true);
    if (!user) { await db.rollback(); return false; }
    const [[device]]=await db.query('SELECT id,platform,destination_hash,destination FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!savedNativeDestination(device)) { await db.rollback(); return false; }
    await db.query('UPDATE notice_installations SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?',[device.id]);
    const [[before]]=await db.query('SELECT * FROM notice_attendance_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (before && Number(before.user_id)===Number(user.id) && before.session_id===req.session.id && Number(before.session_version)===Number(user.session_version)) {
      await db.commit(); return true;
    }
    const floorId=await notificationFloor(db);
    await db.query(`INSERT INTO notice_attendance_bindings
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
async function reattachAttendance(key,req) {
  if (!validKey(key) || !signedInIdentity(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true,{trustedIdentity:true});
    if (!user) { await db.rollback(); return false; }
    // Lock the actual prior auth session before locking the installation. A
    // normal expiry may retain consent; revocation or account/version changes
    // must never revive it. The binding is re-read under lock before writing.
    const [[prior]]=await db.query('SELECT * FROM notice_attendance_bindings WHERE installation_id=?',[key.id]);
    if (!prior || Number(prior.user_id)!==Number(user.id) || Number(prior.session_version)!==Number(user.session_version)) {
      await db.rollback(); return false;
    }
    if (prior.session_id!==req.session.id) {
      const [[session]]=await db.query(`SELECT id FROM auth_sessions WHERE id=? AND user_id=? AND session_version=?
        AND revoked_at IS NULL FOR UPDATE`,[prior.session_id,user.id,user.session_version]);
      if (!session) { await db.rollback(); return false; }
    }
    const [[device]]=await db.query('SELECT id,platform,destination_hash,destination FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!savedNativeDestination(device)) { await db.rollback(); return false; }
    const [[before]]=await db.query('SELECT * FROM notice_attendance_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (!before || before.binding_id!==prior.binding_id || before.session_id!==prior.session_id ||
      Number(before.user_id)!==Number(user.id) || Number(before.session_version)!==Number(user.session_version)) {
      await db.rollback(); return false;
    }
    if (before.session_id===req.session.id) { await db.commit(); return true; }
    const floorId=await notificationFloor(db);
    await db.query(`UPDATE notice_attendance_bindings SET binding_id=?,session_id=?,notification_floor_id=?
      WHERE installation_id=? AND binding_id=? AND user_id=? AND session_version=?`,
    [randomUUID(),req.session.id,floorId,device.id,before.binding_id,user.id,user.session_version]);
    // opted_in_at deliberately remains the original explicit consent time.
    await db.query('UPDATE notice_installations SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?',[device.id]);
    await db.commit(); return true;
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function unlinkAttendance(key,req) {
  if (!validKey(key) || !interactive(req)) return false;
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    const user=await currentUser(db,req,true);
    if (!user) { await db.rollback(); return false; }
    const [[device]]=await db.query('SELECT id,platform FROM notice_installations WHERE id=? AND secret_hash=? FOR UPDATE',[key.id,key.hash]);
    if (!device || !nativePlatforms.includes(device.platform)) { await db.rollback(); return false; }
    // A new account cannot use opt-out to claim or alter another owner's consent.
    const [result]=await db.query('DELETE FROM notice_attendance_bindings WHERE installation_id=? AND user_id=?',[device.id,user.id]);
    const [[foreign]]=await db.query('SELECT user_id FROM notice_attendance_bindings WHERE installation_id=?',[device.id]);
    if (foreign) { await db.rollback(); return false; }
    await clearUnneededDestination(db,device.id);
    await db.commit(); return Boolean(result.affectedRows || !foreign);
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function clearInstallationBinding(key,actorId=null) {
  if (!validKey(key)) return;
  await pool.query(`DELETE b FROM notice_attendance_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.id=? AND d.secret_hash=?${actorId==null?'':' AND b.user_id<>?'}`,[key.id,key.hash,...(actorId==null?[]:[Number(actorId)])]);
}
async function clearUserBindings(req,{all=false}={}) {
  if (!req?.user?.id || !all && !req.session?.id) return;
  const [rows]=await pool.query(`SELECT installation_id FROM notice_attendance_bindings WHERE user_id=?${all?'':' AND session_id=?'}`,
    [Number(req.user.id),...(all?[]:[req.session.id])]);
  await pool.query(`DELETE FROM notice_attendance_bindings WHERE user_id=?${all?'':' AND session_id=?'}`,
    [Number(req.user.id),...(all?[]:[req.session.id])]);
  for (const row of rows) await clearUnneededDestination(pool,row.installation_id);
}
// Explicit logout can race a successful same-account re-login. The caller has
// verified the logout credential and revoked its actual session; installation
// proof permits clearing only this actor's consent on this physical client.
async function clearAttendanceForLogout(key,req) {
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
    if (!device || !nativePlatforms.includes(device.platform)) { await db.rollback(); return false; }
    const [[binding]]=await db.query('SELECT user_id FROM notice_attendance_bindings WHERE installation_id=? FOR UPDATE',[device.id]);
    if (binding && Number(binding.user_id)!==Number(user.id)) { await db.rollback(); return false; }
    await db.query('DELETE FROM notice_attendance_bindings WHERE installation_id=? AND user_id=?',[device.id,user.id]);
    await clearUnneededDestination(db,device.id);
    await db.commit(); return true;
  } catch(error) { await db.rollback(); throw error; }
  finally { db.release(); }
}
async function clearDeadBinding(installationId) {
  await pool.query(`DELETE b FROM notice_attendance_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.id=? AND d.destination_hash IS NULL`,[installationId]);
}
async function clearDisabledBindings() {
  await pool.query(`DELETE b FROM notice_attendance_bindings b JOIN notice_installations d ON d.id=b.installation_id
    WHERE d.destination_hash IS NULL`);
}
async function timesheetSourceAllowed(candidate,now=new Date()) {
  const recipient={id:candidate.user_id,role:candidate.role,permissions:candidate.permissions};
  // New reminders respect the same current record visibility and category
  // preference as their in-app source. This does not enrol another channel.
  const visible=visibleNotificationWhere(recipient,{alias:'n'});
  const [[notice]]=await pool.query(`SELECT n.id,review_source.attendance_id AS source_attendance_id FROM notifications n
    LEFT JOIN timesheet_review_notice_sources review_source ON review_source.notification_id=n.id
    WHERE n.id=? AND ${visible.sql} LIMIT 1`,
    [candidate.notification_id,...visible.params]);
  if (!notice) return false;
  const attendanceId=notice.source_attendance_id==null?null:Number(notice.source_attendance_id);
  if (candidate.notification_type!=='TIMESHEET_WEEK_ENDING' && (!Number.isSafeInteger(attendanceId) || attendanceId<=0)) return false;
  return require('./timesheetReviewNoticePolicy').canDispatchTimesheetNotice(pool,{
    type:candidate.notification_type,recipient,timesheetId:Number(candidate.timesheet_id),attendanceId
  },now);
}
async function materialize(platforms) {
  // Read candidates without taking locks on the queue we are about to insert
  // into. Concurrent workers can select the same row; its PK is the insert
  // fence, and dispatch still rechecks the current source and binding.
  const [candidates]=await pool.query(`SELECT d.id AS installation_id,CAST(n.id AS CHAR) AS notification_id,b.binding_id
    FROM notice_attendance_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${sourceJoins}
    LEFT JOIN notice_attendance_deliveries q ON q.installation_id=d.id AND q.notification_id=n.id
    WHERE d.platform IN (${platforms.map(()=>'?').join(',')}) AND d.destination_hash IS NOT NULL
      AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY AND ${liveUser} AND ${liveSession}
      AND ${notificationSource} AND q.installation_id IS NULL
    ORDER BY n.id,d.id LIMIT 100`,platforms);
  if (candidates.length) {
    candidates.sort((a,b)=>a.installation_id.localeCompare(b.installation_id));
    await pool.query(`INSERT IGNORE INTO notice_attendance_deliveries (installation_id,notification_id,binding_id) VALUES ?`,
      [candidates.map(row=>[row.installation_id,row.notification_id,row.binding_id])]);
  }
}
async function materializeTimesheets(platforms,now) {
  const [candidates]=await pool.query(`SELECT d.id AS installation_id,CAST(n.id AS CHAR) AS notification_id,b.binding_id,
      UPPER(n.type) AS notification_type,t.id AS timesheet_id,u.id AS user_id,u.role,u.permissions
    FROM notice_attendance_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${timesheetJoins}
    LEFT JOIN notice_attendance_deliveries q ON q.installation_id=d.id AND q.notification_id=n.id
    WHERE d.platform IN (${platforms.map(()=>'?').join(',')}) AND d.destination_hash IS NOT NULL
      AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY AND ${liveUser} AND ${liveSession}
      AND ${timesheetSource} AND q.installation_id IS NULL
    ORDER BY n.id,d.id LIMIT 100`,platforms);
  const evaluated=[];
  let deferred=0;
  for (const candidate of candidates) {
    let allowed=false,checkFailed=false;
    try { allowed=await timesheetSourceAllowed(candidate,now); }
    catch { checkFailed=true;deferred++; }
    // Persist rejected sources too: an early group of resolved or disabled
    // reminders must not repeatedly occupy this bounded candidate window.
    evaluated.push([candidate.installation_id,candidate.notification_id,candidate.binding_id,
      allowed || checkFailed?'queued':'skipped',checkFailed?'SOURCE_CHECK_PENDING':allowed?null:'NO_LONGER_ELIGIBLE',checkFailed?60:0]);
  }
  evaluated.sort((a,b)=>a[0].localeCompare(b[0]));
  for (const row of evaluated) await pool.query(`INSERT IGNORE INTO notice_attendance_deliveries
    (installation_id,notification_id,binding_id,status,provider_code,next_attempt_at)
    VALUES(?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,row);
  if (deferred) console.warn('Timesheet push source checks deferred',deferred);
}
function safeProviderCode(code) {
  return /^(?:APNS_[A-Z0-9_]{1,48}|HTTP_[0-9]{3}|DESTINATION_INVALID)$/.test(code || '') ? code : 'UNKNOWN';
}
async function recentIosOutcomes() {
  const [rows]=await pool.query(`SELECT q.status,q.provider_code,COUNT(*) AS deliveries
    FROM notice_attendance_deliveries q JOIN notice_installations d ON d.id=q.installation_id AND d.platform='ios'
    WHERE q.status IN ('sending','accepted','failed','uncertain','queued','skipped')
      AND q.claim_at>=UTC_TIMESTAMP(3)-INTERVAL 4 HOUR GROUP BY q.status,q.provider_code`);
  return rows.map(row=>({ status:row.status,code:safeProviderCode(row.provider_code),deliveries:Number(row.deliveries) }));
}
async function verifyCandidate(row) {
  const [[candidate]]=await pool.query(`SELECT d.id,d.platform,d.destination,d.destination_hash,u.id AS user_id,u.role,u.permissions,
      a.user_id AS attendance_user_id FROM notice_attendance_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${sourceJoins}
    WHERE d.id=? AND n.id=? AND b.binding_id=? AND d.platform IN ('android','ios')
      AND d.destination_hash IS NOT NULL AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY
      AND ${liveUser} AND ${liveSession} AND ${notificationSource}`,[row.installation_id,row.notification_id,row.binding_id]);
  if (!candidate) return null;
  const user={id:candidate.user_id,role:candidate.role,permissions:candidate.permissions};
  if (!hasPermission(user,'VIEW_ATTENDANCE')) return null;
  if (Number(candidate.attendance_user_id)!==Number(user.id) && !canReviewAttendanceNotices(user)) return null;
  return candidate;
}
async function verifyTimesheetCandidate(row,now) {
  const [[candidate]]=await pool.query(`SELECT d.id,d.platform,d.destination,d.destination_hash,u.id AS user_id,u.role,u.permissions,
      UPPER(n.type) AS notification_type,CAST(n.id AS CHAR) AS notification_id,t.id AS timesheet_id
    FROM notice_attendance_bindings b
    JOIN notice_installations d ON d.id=b.installation_id JOIN users u ON u.id=b.user_id ${sessionJoin} ${timesheetJoins}
    WHERE d.id=? AND n.id=? AND b.binding_id=? AND d.platform IN ('android','ios')
      AND d.destination_hash IS NOT NULL AND d.last_seen_at>=UTC_TIMESTAMP()-INTERVAL 120 DAY
      AND ${liveUser} AND ${liveSession} AND ${timesheetSource}`,[row.installation_id,row.notification_id,row.binding_id]);
  if (!candidate || !hasPermission({id:candidate.user_id,role:candidate.role,permissions:candidate.permissions},'VIEW_ATTENDANCE')) return null;
  return await timesheetSourceAllowed(candidate,now) ? candidate : null;
}
async function disableDeadDestination(device) {
  const [result]=await pool.query(`UPDATE notice_installations SET destination_hash=NULL,destination=NULL,release_opt_in=0,opted_in_at=NULL,
    owner_id=NULL,owner_session_version=NULL,owner_session_id=NULL,retain_after_logout=0,bound_at=NULL
    WHERE id=? AND destination_hash=?`,[device.id,device.destination_hash]);
  if (result.affectedRows) {
    await clearDeadBinding(device.id);
    await require('./inventoryDeviceNoticeService').clearDeadBinding(device.id);
  }
}
async function dispatchAttendanceNotices(env=process.env,send=sendDeviceNotice,now) {
  const enabled=nativePlatforms.filter(platform=>configured(platform,env));
  if (!enabled.length) return;
  await pool.query(`UPDATE notice_attendance_deliveries SET status=IF(attempts<4,'queued','failed'),
      provider_code='SOURCE_CHECK_RETRY',next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 60 SECOND)
    WHERE status='sending' AND provider_code='SOURCE_CHECK_PENDING' AND claim_at<UTC_TIMESTAMP()-INTERVAL 5 MINUTE LIMIT 100`);
  await pool.query(`UPDATE notice_attendance_deliveries SET status='uncertain',provider_code='CLAIM_EXPIRED'
    WHERE status='sending' AND (provider_code IS NULL OR provider_code<>'SOURCE_CHECK_PENDING')
      AND claim_at<UTC_TIMESTAMP()-INTERVAL 5 MINUTE LIMIT 100`);
  await materialize(enabled);
  try { await materializeTimesheets(enabled,now); }
  catch(error) { console.warn('Timesheet push source check unavailable',error?.code || 'SOURCE_CHECK_FAILED'); }
  const [rows]=await pool.query(`SELECT q.installation_id,CAST(q.notification_id AS CHAR) AS notification_id,q.binding_id,q.attempts,
      UPPER(n.type) AS notification_type FROM notice_attendance_deliveries q LEFT JOIN notifications n ON n.id=q.notification_id
    WHERE q.status='queued' AND q.next_attempt_at<=UTC_TIMESTAMP(3) ORDER BY q.next_attempt_at,q.notification_id LIMIT 12`);
  for (const row of rows) {
    const key=[row.installation_id,row.notification_id],claim=randomUUID();
    const timesheet=timesheetNoticeTypes.has(row.notification_type);
    const [claimed]=await pool.query(`UPDATE notice_attendance_deliveries SET status='sending',claim_id=?,claim_at=UTC_TIMESTAMP(3),attempts=attempts+1${timesheet?",provider_code='SOURCE_CHECK_PENDING'":''}
      WHERE installation_id=? AND notification_id=? AND status='queued' AND next_attempt_at<=UTC_TIMESTAMP(3)`,[claim,...key]);
    if (!claimed.affectedRows) continue;
    let device;
    try { device=timesheet?await verifyTimesheetCandidate(row,now):await verifyCandidate(row); }
    catch(error) {
      if (!timesheet) throw error;
      await pool.query(`UPDATE notice_attendance_deliveries SET status=?,provider_code='SOURCE_CHECK_RETRY',
        next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
        WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending'`,
      [Number(row.attempts)<3?'queued':'failed',60*(2**Number(row.attempts)),...key,claim]);
      continue;
    }
    if (device && !enabled.includes(device.platform)) {
      await pool.query(`UPDATE notice_attendance_deliveries SET status='queued',attempts=attempts-1,next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 10 MINUTE)
        WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending'`,[...key,claim]);
      continue;
    }
    let destination;
    try { destination=device&&normalizeDestination(device.platform,typeof device.destination==='string'?JSON.parse(device.destination):device.destination); } catch {}
    if (timesheet && device && destination) {
      const [marked]=await pool.query(`UPDATE notice_attendance_deliveries SET provider_code='TRANSPORT_PENDING'
        WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending' AND provider_code='SOURCE_CHECK_PENDING'`,[...key,claim]);
      if (marked.affectedRows!==1) continue;
    }
    const result=!device?{status:'skipped',code:'NO_LONGER_ELIGIBLE'}:!destination?{status:'failed',code:'DESTINATION_INVALID',dead:true}:
      await send(device.platform,destination,noticePayload('attendance',row.notification_id,device.notification_type),env);
    const status=result.status==='retry'?(Number(row.attempts)<3?'queued':'failed'):result.status;
    await pool.query(`UPDATE notice_attendance_deliveries SET status=?,provider_code=?,next_attempt_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
      WHERE installation_id=? AND notification_id=? AND claim_id=? AND status='sending'`,
    [status,result.code,60*(2**Number(row.attempts)),...key,claim]);
    if (device?.platform==='ios' && status!=='skipped') {
      // Operational outcome only. Device tokens, employee information and
      // attendance record identifiers never appear in the worker log.
      console.info('Attendance push iOS outcome',status,safeProviderCode(result.code));
    }
    if (result.dead && device) await disableDeadDestination(device);
  }
}

module.exports={attendanceStatus,latestAttendanceDelivery,bindAttendance,reattachAttendance,unlinkAttendance,clearInstallationBinding,clearUserBindings,clearAttendanceForLogout,clearDeadBinding,clearDisabledBindings,dispatchAttendanceNotices,recentIosOutcomes};
