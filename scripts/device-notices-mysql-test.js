'use strict';

const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createECDH, generateKeyPairSync } = require('node:crypto');
if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' || process.env.DB_NAME !== 'voxelveda_repair_test' ||
    !['127.0.0.1','localhost','::1','mysql'].includes(process.env.DB_HOST)) {
  throw new Error('Run only after retained-mysql-test with its disposable local database.');
}
const configuration = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;
if (configuration.database !== 'voxelveda_repair_test' || !['127.0.0.1','localhost','::1','mysql'].includes(configuration.host)) {
  throw new Error('Refusing a resolved database configuration outside the disposable local MySQL fixture.');
}
const pool = require('../config/db');
const notices = require('../services/deviceNoticeService');
const { sha, releaseRecord } = require('../services/deviceNoticePolicy');
const { eventFromGitHub, recordAiTeamEvent } = require('../services/aiTeamService');
const ids = { personal: 971301, shared: 971302 };
const env = { DEVICE_PUSH_VAPID_PUBLIC_KEY: 'local-transport-fixture', DEVICE_PUSH_VAPID_PRIVATE_KEY: 'local-transport-fixture',
  AI_TEAM_RECIPIENT_USER_IDS: String(ids.personal), AI_TEAM_GITHUB_REPOSITORY_ID: '7101' };

function device() {
  const key = createECDH('prime256v1');
  key.generateKeys();
  const id = randomUUID();
  return { credential: { id, hash: sha(randomBytes(32)) }, destination: { endpoint:'https://fcm.googleapis.com/fcm/send/' + id,
    keys:{ p256dh:key.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url') } } };
}

async function testAttendanceDeviceNotices() {
  const { createNotification } = require('../services/notificationService');
  const staff = { id: 971303, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] };
  const admin = { id: 971304, role: 'admin', permissions: ['VIEW_ATTENDANCE', 'EDIT_ATTENDANCE', 'VIEW_ALL_TIMESHEETS'] };
  const other = { id: 971305, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] };
  const manager = { id: 971306, role: 'manager', permissions: ['VIEW_ATTENDANCE', 'EDIT_ATTENDANCE', 'VIEW_ALL_TIMESHEETS'] };
  for (const actor of [staff, admin, other, manager]) {
    await pool.query(`INSERT INTO users(id,name,username,email,password,role,permissions,active,account_status,session_version)
      VALUES(?,?,?,?,?,?,?,1,'ACTIVE',1)`, [actor.id, `Private attendance employee ${actor.id}`, `native-attendance-${actor.id}`,
      `native-attendance-${actor.id}@example.invalid`, 'not-a-login-hash', actor.role, JSON.stringify(actor.permissions)]);
  }
  // Do not reuse the deliberately expired legacy team sessions above. Clock
  // attendance push requires a currently valid, owned application session.
  async function session(actor) {
    const id = randomUUID();
    await pool.query(`INSERT INTO auth_sessions(id,user_id,token_hash,assurance_level,session_version,expires_at)
      VALUES(?,?,?,2,1,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))`, [id, actor.id, sha(id)]);
    return { user: actor, session: { id } };
  }
  async function native(actor, platform = 'android') {
    const secret = randomBytes(32).toString('base64url'), credential = { id: randomUUID(), hash: sha(secret) };
    const destination = { token: platform === 'ios' ? randomBytes(32).toString('hex') : randomBytes(48).toString('base64url') };
    await notices.saveDevice(credential, { platform, destination, releaseOptIn: false, installedVersion: '1' });
    return { credential, destination, secret, req: await session(actor) };
  }
  const android = await native(staff), ios = await native(staff, 'ios'), adminDevice = await native(admin), unrelated = await native(other);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve:'prime256v1' });
  const nativeEnv = { ...env,
    DEVICE_PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'fixture-attendance', client_email: 'fixture@example.invalid', private_key: 'not-a-real-signing-key' }),
    DEVICE_PUSH_APNS_KEY_ID: 'FIXTURE', DEVICE_PUSH_APNS_TEAM_ID: 'FIXTURE',
    DEVICE_PUSH_APNS_PRIVATE_KEY: privateKey.export({ format:'pem', type:'pkcs8' }) };
  const [attendance] = await pool.query(`INSERT INTO staff_attendance(user_id,clock_in,clock_out,work_date,total_minutes,total_hours,
    break_minutes,entry_source,timestamp_basis,clock_out_timestamp_basis,recorded_timezone,attendance_status,notes)
    VALUES(?,DATE_SUB(UTC_TIMESTAMP(),INTERVAL 2 HOUR),UTC_TIMESTAMP(),UTC_DATE(),120,2,0,'CLOCK','UTC','UTC','Australia/Sydney','WORKED',?)`,
  [staff.id, 'Private source notes must never appear on a lock screen']);
  async function emit(actor = staff, type = 'ATTENDANCE_CHECK_OUT', sourceId = attendance.insertId) {
    return Number(await createNotification(pool, { userId: actor.id, type, category: 'HR', title: 'Private attendance status',
      message: `Private attendance employee ${staff.id} completed a private action`, linkedModule: 'ATTENDANCE_ACTION', linkedRecordId: sourceId, dedupeKey: randomUUID() }));
  }
  async function queue(entry, id) {
    return (await pool.query('SELECT * FROM notice_attendance_deliveries WHERE installation_id=? AND notification_id=?', [entry.credential.id, id]))[0][0];
  }
  const sent = [];
  const accept = async (platform, destination, payload) => { sent.push({ platform, destination, payload }); return { status: 'accepted', code: 'FIXTURE_ACCEPTED' }; };
  const oldStaff = await emit(), oldAdmin = await emit(admin);
  assert.equal(await notices.attendanceStatus(android.credential, android.req), false);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 0, 'Saving a native token does not silently opt a user into attendance push.');
  for (const entry of [android, ios, adminDevice, unrelated]) {
    assert.equal(await notices.bindAttendance(entry.credential, entry.req), true);
    assert.equal(await notices.attendanceStatus(entry.credential, entry.req), true);
  }
  const [[initialBinding]] = await pool.query('SELECT * FROM notice_attendance_bindings WHERE installation_id=?', [android.credential.id]);
  assert.ok(Number(initialBinding.notification_floor_id) >= oldAdmin);
  assert.equal(await notices.bindAttendance(android.credential, android.req), true);
  assert.deepEqual((await pool.query('SELECT * FROM notice_attendance_bindings WHERE installation_id=?', [android.credential.id]))[0][0], initialBinding, 'Repeated opt-in preserves its original notification floor and authority.');
  const web = device();
  await notices.saveDevice(web.credential, { platform: 'web', destination: web.destination, releaseOptIn: false, installedVersion: null });
  assert.equal(await notices.bindAttendance(web.credential, android.req), false, 'Browser push enrollment is separate from native attendance opt-in.');
  assert.equal(await notices.bindAttendance({ ...android.credential, hash: '0'.repeat(64) }, android.req), false);
  const probe = await native(staff);
  for (const denied of [
    { ...probe.req, session: null }, { ...probe.req, authType: 'api_token' },
    { ...probe.req, securityContext: { impersonation: true } }, { ...probe.req, securityContext: { breakGlass: true } },
    { ...probe.req, user: other }
  ]) assert.equal(await notices.bindAttendance(probe.credential, denied), false, 'Enrollment requires the actual non-delegated session owner.');
  await pool.query('UPDATE auth_sessions SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE id=?', [probe.req.session.id]);
  assert.equal(await notices.bindAttendance(probe.credential, probe.req), false, 'An expired session cannot enroll attendance push.');

  // Create the event immediately after opt-in: legacy notification timestamps
  // have second precision and must not suppress a same-second genuine event.
  const agedNotice = await emit(staff, 'ATTENDANCE_BREAK_END');
  await pool.query('UPDATE notifications SET created_at=NOW()-INTERVAL 11 MINUTE WHERE id=?', [agedNotice]);
  const staffNotice = await emit(staff, 'ATTENDANCE_BREAK_START'), adminNotice = await emit(admin, 'ATTENDANCE_BREAK_START');
  await pool.query('UPDATE notifications SET is_read=1 WHERE id=?', [staffNotice]);
  await Promise.all([notices.dispatchDeviceNotices(nativeEnv, accept), notices.dispatchDeviceNotices(nativeEnv, accept)]);
  const activity = sent.filter(item => item.payload.kind === 'attendance');
  assert.deepEqual(activity.map(item => item.destination.token).sort(), [android.destination.token, ios.destination.token, adminDevice.destination.token].sort(), 'Enabled staff/admin devices get one push even if the employee already opened the in-app alert.');
  assert.deepEqual(activity.map(item => item.platform).sort(), ['android', 'android', 'ios']);
  for (const item of activity) {
    assert.equal(item.payload.title, 'Voxel Veda');
    const body = JSON.stringify(item.payload);
    assert.ok(!/Private attendance employee|native-attendance-|example\.invalid|Private source notes|Australia\/Sydney/.test(body) &&
      !/"(?:staff_id|user_id|session_id|clock_in|clock_out|notes|total_minutes|total_hours)"/.test(body), 'Lock-screen payloads contain no staff identity, email, hours, notes or workplace details.');
  }
  for (const [entry, id] of [[android, staffNotice], [ios, staffNotice], [adminDevice, adminNotice]]) {
    const row = await queue(entry, id); assert.equal(row.status, 'accepted'); assert.equal(row.attempts, 1);
  }
  assert.deepEqual(await notices.latestAttendanceDelivery(ios.credential, ios.req), { status:'accepted', reason:null });
  assert.equal(await notices.latestAttendanceDelivery(ios.credential, unrelated.req), null, 'A shared phone never exposes a previous account\'s delivery.');
  assert.equal(await notices.latestAttendanceDelivery({ ...ios.credential, hash:'0'.repeat(64) }, ios.req), null, 'Delivery status requires the original installation secret.');
  await pool.query("UPDATE notice_attendance_deliveries SET status='failed',provider_code='APNS_INVALID_PROVIDER_TOKEN' WHERE installation_id=? AND notification_id=?", [ios.credential.id, staffNotice]);
  assert.deepEqual(await notices.latestAttendanceDelivery(ios.credential, ios.req), { status:'failed', reason:'credentials' });
  await pool.query("UPDATE notice_attendance_deliveries SET status='accepted',provider_code='FIXTURE_ACCEPTED' WHERE installation_id=? AND notification_id=?", [ios.credential.id, staffNotice]);
  assert.equal(await queue(android, oldStaff), undefined); assert.equal(await queue(adminDevice, oldAdmin), undefined, 'Opt-in never backfills old attendance notifications.');
  assert.equal(await queue(ios, agedNotice), undefined, 'Worker recovery does not recreate a push for old in-app activity.');
  assert.equal(await queue(unrelated, staffNotice), undefined);
  await pool.query('INSERT INTO notice_attendance_deliveries(installation_id,notification_id,binding_id) VALUES(?,?,?)',
    [android.credential.id, agedNotice, initialBinding.binding_id]);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal((await queue(android, agedNotice)).status,'skipped','A previously queued alert outside the freshness window is never pushed.');
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3, 'Restarts or repeated dispatch do not resend accepted attendance notices.');
  assert.equal((await notices.findDevice(android.credential)).release_opt_in, 0);
  assert.equal((await notices.findDevice(android.credential)).owner_id, null, 'Staff attendance opt-in does not impersonate an AI-team binding.');
  await notices.saveDevice(android.credential, { platform: 'android', destination: android.destination, releaseOptIn: true, installedVersion: '1' });
  await notices.optOutOfReleases(android.credential);
  assert.equal((await notices.findDevice(android.credential)).release_opt_in, 0);
  assert.ok((await notices.findDevice(android.credential)).destination_hash);
  assert.equal(await notices.attendanceStatus(android.credential, android.req), true, 'Turning off release notices does not revoke independent attendance consent or its destination.');
  assert(await notices.recordRelease(releaseRecord('android', '999998')));
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.ok(!sent.some(item => item.payload.kind === 'release' && [android.destination.token, ios.destination.token, adminDevice.destination.token].includes(item.destination.token)), 'Attendance opt-in does not enable app-release notices.');

  const deniedSource = await emit(other);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3, 'A notification recipient cannot grant themselves access to another employee\'s attendance.');
  assert.notEqual((await queue(unrelated, deniedSource))?.status, 'accepted');
  const beforeSwitch = await emit();
  await notices.onSignIn({ headers: { 'x-vv-installation': android.credential.id, 'x-vv-installation-key': android.secret } }, other.id);
  assert.equal(await notices.attendanceStatus(android.credential, android.req), false);
  assert.equal(await notices.bindAttendance(android.credential, unrelated.req), true);
  assert.equal(await notices.attendanceStatus(android.credential, android.req), false, 'An account-switched device never exposes the previous staff binding.');
  assert.equal(await notices.unlinkAttendance(android.credential, android.req), false, 'The previous account cannot alter the new owner\'s binding.');
  await notices.unlinkAttendance(ios.credential, ios.req);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3, 'Switching account and explicit opt-out cancel pending previous-account attendance notices.');
  assert.notEqual((await queue(android, beforeSwitch))?.status, 'accepted');
  const reenrolled = await native(staff);
  assert.equal(await notices.bindAttendance(reenrolled.credential, reenrolled.req), true);
  const [[beforeReenrollment]] = await pool.query('SELECT binding_id FROM notice_attendance_bindings WHERE installation_id=?', [reenrolled.credential.id]);
  const staleQueuedNotice = await emit();
  await pool.query('INSERT INTO notice_attendance_deliveries(installation_id,notification_id,binding_id) VALUES(?,?,?)', [reenrolled.credential.id, staleQueuedNotice, beforeReenrollment.binding_id]);
  assert.equal(await notices.unlinkAttendance(reenrolled.credential, reenrolled.req), true);
  await notices.saveDevice(reenrolled.credential, { platform: 'android', destination: reenrolled.destination, releaseOptIn: false, installedVersion: '1' });
  assert.equal(await notices.bindAttendance(reenrolled.credential, reenrolled.req), true);
  const [[afterReenrollment]] = await pool.query('SELECT binding_id FROM notice_attendance_bindings WHERE installation_id=?', [reenrolled.credential.id]);
  assert.notEqual(afterReenrollment.binding_id, beforeReenrollment.binding_id, 'Explicit re-enrollment creates a new consent generation.');
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal((await queue(reenrolled, staleQueuedNotice)).status, 'skipped');
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3, 'A pending delivery from revoked consent does not revive after re-enrollment.');
  await notices.unlinkAttendance(reenrolled.credential, reenrolled.req);

  // Attendance always ends at logout even when the independent AI-team
  // binding was explicitly retained. Release preferences remain unchanged.
  assert(await notices.bindDevice(adminDevice.credential, adminDevice.req, true));
  const beforeLogout = await emit(admin);
  await pool.query("UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(),revoke_reason='LOGOUT' WHERE id=?", [adminDevice.req.session.id]);
  await notices.onLogout(adminDevice.req);
  assert.equal(await notices.attendanceStatus(adminDevice.credential, adminDevice.req), false);
  const retained = await notices.findDevice(adminDevice.credential);
  assert.equal(retained.owner_id, admin.id); assert.equal(retained.retain_after_logout, 1); assert.equal(retained.release_opt_in, 0);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.notEqual((await queue(adminDevice, beforeLogout))?.status, 'accepted');
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3);

  adminDevice.req = await session(admin);
  assert.equal(await notices.bindAttendance(adminDevice.credential, adminDevice.req), true);
  const beforeRoleLoss = await emit(admin);
  await pool.query("UPDATE users SET role='staff',permissions=JSON_ARRAY('VIEW_ATTENDANCE','VIEW_OWN_TIMESHEET') WHERE id=?", [admin.id]);
  try {
    await notices.dispatchDeviceNotices(nativeEnv, accept);
    assert.notEqual((await queue(adminDevice, beforeRoleLoss))?.status, 'accepted', 'Transport rechecks actual role/source authority after enrollment.');
    assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3);
  } finally { await pool.query('UPDATE users SET role=?,permissions=? WHERE id=?', [admin.role, JSON.stringify(admin.permissions), admin.id]); }
  await notices.unlinkAttendance(adminDevice.credential, adminDevice.req);
  const revoked = await native(staff);
  assert.equal(await notices.bindAttendance(revoked.credential, revoked.req), true);
  const beforeRevoke = await emit();
  await pool.query("UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(),revoke_reason='FIXTURE_REVOKED' WHERE id=?", [revoked.req.session.id]);
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal(await notices.attendanceStatus(revoked.credential, revoked.req), false);
  assert.notEqual((await queue(revoked, beforeRevoke))?.status, 'accepted');
  assert.equal(sent.filter(item => item.payload.kind === 'attendance').length, 3);

  const retry = await native(staff); assert.equal(await notices.bindAttendance(retry.credential, retry.req), true);
  const retryNotice = await emit(staff, 'ATTENDANCE_BREAK_END');
  let retryCalls = 0;
  const retrySender = async () => { retryCalls++; return retryCalls === 1 ? { status: 'retry', code: 'FIXTURE_RATE_LIMIT' } : { status: 'accepted', code: 'FIXTURE_RECOVERED' }; };
  await notices.dispatchDeviceNotices(nativeEnv, retrySender);
  assert.equal((await queue(retry, retryNotice)).status, 'queued'); assert.equal((await queue(retry, retryNotice)).attempts, 1);
  await notices.dispatchDeviceNotices(nativeEnv, retrySender); assert.equal(retryCalls, 1, 'A retry is not attempted before its durable due time.');
  await pool.query("UPDATE notice_attendance_deliveries SET next_attempt_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE installation_id=? AND notification_id=? AND status='queued'", [retry.credential.id, retryNotice]);
  await notices.dispatchDeviceNotices(nativeEnv, retrySender);
  assert.equal(retryCalls, 2); assert.equal((await queue(retry, retryNotice)).status, 'accepted'); assert.equal((await queue(retry, retryNotice)).attempts, 2);
  const uncertainNotice = await emit(); let uncertainCalls = 0;
  const unknownSender = async () => { uncertainCalls++; return { status: 'uncertain', code: 'FIXTURE_PROVIDER_OUTCOME_UNKNOWN' }; };
  await notices.dispatchDeviceNotices(nativeEnv, unknownSender);
  assert.equal((await queue(retry, uncertainNotice)).status, 'uncertain');
  await notices.dispatchDeviceNotices(nativeEnv, unknownSender); assert.equal(uncertainCalls, 1, 'Uncertain provider acceptance is held and never automatically resent.');
  const expiredClaim = await emit();
  const [[retryBinding]] = await pool.query('SELECT binding_id FROM notice_attendance_bindings WHERE installation_id=?', [retry.credential.id]);
  await pool.query(`INSERT INTO notice_attendance_deliveries(installation_id,notification_id,binding_id,status,attempts,claim_id,claim_at)
    VALUES(?,?,?,'sending',1,?,DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 6 MINUTE))`, [retry.credential.id, expiredClaim, retryBinding.binding_id, randomUUID()]);
  await notices.dispatchDeviceNotices(nativeEnv, unknownSender);
  assert.equal((await queue(retry, expiredClaim)).status, 'uncertain'); assert.equal(uncertainCalls, 1, 'A crashed in-flight send is reviewed instead of duplicated.');
  const deadNotice = await emit(); let deadCalls = 0;
  await notices.dispatchDeviceNotices(nativeEnv, async () => { deadCalls++; return { status: 'failed', code: 'FIXTURE_TOKEN_UNREGISTERED', dead: true }; });
  assert.equal(deadCalls, 1); assert.equal((await queue(retry, deadNotice)).status, 'failed');
  assert.equal((await notices.findDevice(retry.credential)).destination_hash, null, 'A proven dead token is disabled without claiming delivery.');
  assert.equal(await notices.attendanceStatus(retry.credential, retry.req), false);

  const resumed = await native(staff, 'ios');
  const installed = { headers: { 'x-vv-installation': resumed.credential.id, 'x-vv-installation-key': resumed.secret } };
  assert.equal(await notices.bindAttendance(resumed.credential, resumed.req), true);
  const [[consent]] = await pool.query('SELECT binding_id,opted_in_at FROM notice_attendance_bindings WHERE installation_id=?', [resumed.credential.id]);
  await pool.query('UPDATE auth_sessions SET expires_at=NOW()-INTERVAL 1 SECOND WHERE id=?', [resumed.req.session.id]);
  const duringExpiry = await emit();
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal(await queue(resumed, duringExpiry), undefined, 'An expired session receives no attendance push.');
  const current = await session(staff);
  await notices.onSignIn({ headers: { ...installed.headers, 'x-vv-installation-key': 'A'.repeat(43) } }, staff.id, current.session.id);
  assert.equal(await notices.attendanceStatus(resumed.credential, current), false, 'A different installation secret cannot follow a prior opt-in.');
  await notices.onSignIn(installed, staff.id, current.session.id);
  assert.equal(await notices.attendanceStatus(resumed.credential, current), true, 'Full sign-in restores the same person’s explicit consent on the original phone.');
  const [[restored]] = await pool.query('SELECT binding_id,opted_in_at,notification_floor_id FROM notice_attendance_bindings WHERE installation_id=?', [resumed.credential.id]);
  assert.notEqual(restored.binding_id, consent.binding_id);
  assert.deepEqual(restored.opted_in_at, consent.opted_in_at);
  assert.ok(Number(restored.notification_floor_id)>=duringExpiry);
  const afterSignIn = await emit();
  await notices.dispatchDeviceNotices(nativeEnv, accept);
  assert.equal((await queue(resumed, afterSignIn)).status, 'accepted');
  assert.equal(await queue(resumed, duringExpiry), undefined, 'Sign-in does not replay activity from the expired-session gap.');
  await pool.query("UPDATE auth_sessions SET revoked_at=NOW(),revoke_reason='LOGOUT' WHERE id=?", [resumed.req.session.id]);
  await notices.onLogout({ ...resumed.req, ...installed });
  assert.equal(await notices.attendanceStatus(resumed.credential, current), false, 'An explicit logout on the phone clears consent even if another sign-in refreshed the binding first.');

  const invalidated = await native(staff, 'ios');
  const invalidatedHeaders = { headers: { 'x-vv-installation': invalidated.credential.id, 'x-vv-installation-key': invalidated.secret } };
  assert.equal(await notices.bindAttendance(invalidated.credential, invalidated.req), true);
  await pool.query("UPDATE auth_sessions SET revoked_at=NOW(),revoke_reason='REVOKED' WHERE id=?", [invalidated.req.session.id]);
  const afterRevocation = await session(staff);
  await notices.onSignIn(invalidatedHeaders, staff.id, afterRevocation.session.id);
  assert.equal(await notices.attendanceStatus(invalidated.credential, afterRevocation), false, 'A revoked session cannot carry its consent to a new authentication.');
}

async function main() {
  const [[identity]] = await pool.query('SELECT DATABASE() AS name');
  assert.equal(identity.name,'voxelveda_repair_test');
  const anonymous = device(), personal = device(), switched = device(), denied = device();
  for (const entry of [anonymous, personal, switched, denied]) {
    await notices.saveDevice(entry.credential,{ platform:'web',destination:entry.destination,
      releaseOptIn:entry !== denied,installedVersion:null });
  }
  await pool.query(`INSERT INTO users (id,username,email,password,role,active,account_status,session_version)
    VALUES (?,?,?,?, 'admin',1,'ACTIVE',1)`,[ids.personal,'notice-fixture','notice-fixture@example.invalid','disposable-fixture']);
  const sessionId = randomUUID();
  async function session(id) {
    await pool.query(`INSERT INTO auth_sessions (id,user_id,token_hash,assurance_level,session_version,expires_at)
      VALUES (?,?,?,2,1,DATE_SUB(NOW(), INTERVAL 1 MINUTE))`,[id,ids.personal,sha(id)]);
    return { user:{id:ids.personal},session:{id} };
  }
  const req = await session(sessionId);
  assert(await notices.bindDevice(personal.credential,req,true));
  assert(await notices.bindDevice(switched.credential,req,false));
  await notices.reconcileBinding(switched.credential,ids.shared);
  assert.equal((await notices.findDevice(switched.credential)).owner_id,null);
  await pool.query(`INSERT INTO ai_team_preferences (user_id,in_app_enabled,push_enabled,push_enabled_at)
    VALUES (?,1,1,UTC_TIMESTAMP(3))`,[ids.personal]);
  const record = releaseRecord('web','c'.repeat(40));
  assert(await notices.recordRelease(record));
  assert.equal(await notices.recordRelease(record),false);
  function event(run) {
    return eventFromGitHub('workflow_run',{ repository:{id:7101,full_name:'vp0712/voxelveda-app'},action:'completed',
      workflow_run:{id:run,run_attempt:1,name:'Test security review',status:'completed',conclusion:'success'} },env);
  }
  assert((await recordAiTeamEvent(pool,event(55001),env)).recorded);
  assert.equal((await recordAiTeamEvent(pool,event(55001),env)).recorded,false);
  const deliveries = [];
  const send = async (platform,destination,payload) => {
    deliveries.push({platform,endpoint:destination.endpoint,payload});
    return {status:'accepted',code:'TEST_ACCEPTED'};
  };
  await Promise.all([notices.dispatchDeviceNotices(env,send),notices.dispatchDeviceNotices(env,send)]);
  assert.equal(deliveries.filter(x => x.payload.kind === 'release').length,3);
  const [firstTeam] = deliveries.filter(x => x.payload.kind === 'team');
  assert.equal(deliveries.filter(x => x.payload.kind === 'team').length,1);
  assert.equal(firstTeam.endpoint,personal.destination.endpoint);
  assert.equal(firstTeam.payload.body,'Voxel Veda activity is ready');
  assert(!JSON.stringify(firstTeam.payload).includes('Test security review'));
  assert(deliveries.some(x => x.endpoint === anonymous.destination.endpoint && x.payload.kind === 'release'));
  assert(!deliveries.some(x => x.endpoint === denied.destination.endpoint));

  await pool.query("UPDATE auth_sessions SET revoked_at=NOW(),revoke_reason='LOGOUT' WHERE id=?",[sessionId]);
  await notices.onLogout(req);
  assert(await notices.recordRelease(releaseRecord('web','d'.repeat(40))));
  assert((await recordAiTeamEvent(pool,event(55002),env)).recorded);
  await notices.dispatchDeviceNotices(env,send);
  assert.equal(deliveries.filter(x => x.payload.kind === 'release').length,6);
  assert.equal(deliveries.filter(x => x.payload.kind === 'team').length,2);
  const newSession = randomUUID();
  await session(newSession);
  await notices.reattachBinding(personal.credential,ids.personal,newSession);
  await pool.query("UPDATE auth_sessions SET revoked_at=NOW(),revoke_reason='TEST_REVOKED' WHERE id=?",[newSession]);
  assert((await recordAiTeamEvent(pool,event(55003),env)).recorded);
  await notices.dispatchDeviceNotices(env,send);
  assert.equal(deliveries.filter(x => x.payload.kind === 'team').length,2);
  await notices.unlinkDevice(personal.credential);
  assert.equal((await notices.findDevice(personal.credential)).owner_id,null);
  assert.equal((await notices.findDevice(personal.credential)).release_opt_in,1);

  const previous = await notices.findDevice(personal.credential);
  await notices.optOutOfReleases(personal.credential);
  const replacement = device().destination;
  assert.equal(await notices.rotateDestination(personal.credential, previous.destination_hash,
    {platform:'web',destination:replacement,installedVersion:null}),false,
  'A second tab cannot rotate or restore an opted-out destination from an earlier read');
  let stopped = await notices.findDevice(personal.credential);
  assert.equal(stopped.release_opt_in,0);
  assert.equal(stopped.destination_hash,null);

  const linked = device();
  await notices.saveDevice(linked.credential,{platform:'web',destination:linked.destination,releaseOptIn:true,installedVersion:null});
  assert(await notices.bindDevice(linked.credential,await session(randomUUID()),false));
  await notices.optOutOfReleases(linked.credential);
  const teamOnly = await notices.findDevice(linked.credential);
  assert.equal(teamOnly.owner_id,ids.personal);
  assert.equal(teamOnly.release_opt_in,0);
  assert(teamOnly.destination_hash);
  await notices.saveDevice(linked.credential,{platform:'web',destination:linked.destination,installedVersion:null});
  assert.equal((await notices.findDevice(linked.credential)).release_opt_in,0,'Updating only team enrollment preserves the public choice');
  assert(await notices.rotateDestination(linked.credential,teamOnly.destination_hash,
    {platform:'web',destination:replacement,installedVersion:null}));
  assert.equal(await notices.disableDestination(linked.credential,teamOnly.destination_hash,'web'),false,
    'A stale browser permission response cannot clear a newer destination');
  await notices.unlinkDevice(linked.credential);
  stopped = await notices.findDevice(linked.credential);
  assert.equal(stopped.owner_id,null);
  assert.equal(stopped.destination_hash,null);
  await testAttendanceDeviceNotices();
  console.log('Real MySQL verified separate native attendance opt-in, exact source ownership, no backfill, generic payloads, atomic claims, retries/uncertainty, logout/account-switch/revocation guards, and preserved release/team preferences. Providers simulated.');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
