'use strict';

// Run after retained-mysql-test.js, against that gate's disposable database.
// All accounts, attendance and device destinations below are synthetic. The
// transport is always injected; no real push, email or production URL is used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { DateTime } = require('luxon');
const { dateOnly } = require('../utils/dateOnly');
const configuration = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;
if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' ||
    configuration.database !== 'voxelveda_repair_test' || !['127.0.0.1', 'localhost', '::1', 'mysql'].includes(configuration.host)) {
  throw new Error('Timesheet review proof requires the disposable local voxelveda_repair_test database.');
}
const origin = 'https://app.voxelveda.com';
Object.assign(process.env, { PUBLIC_APP_URL: origin, ALLOWED_ORIGINS: origin,
  JWT_SECRET: crypto.randomBytes(48).toString('hex'), SHIFT_QR_SIGNING_KEY: crypto.randomBytes(48).toString('hex'),
  TIMESHEET_TIMEZONE: 'Australia/Sydney', WEEKLY_TIMESHEET_EMAIL_TIMEZONE: 'Australia/Sydney', ATTENDANCE_LOCATION_REQUIRED: 'false' });
const pool = require('../config/db');
const actions = require('../services/attendanceActionService');
const qr = require('../services/attendanceQrService');
const notices = require('../services/deviceNoticeService');
const push = require('../services/attendanceDeviceNoticeService');
const producer = require('../services/timesheetReviewNoticeService');
const policy = require('../services/timesheetReviewNoticePolicy');
const { sha } = require('../services/deviceNoticePolicy');
const prefix = 'TIMESHEET-REVIEW-' + crypto.randomBytes(5).toString('hex');
const types = { review: 'TIMESHEET_REVIEW_NEEDED', reminder: 'TIMESHEET_REVIEW_REMINDER', weekEnd: 'TIMESHEET_WEEK_ENDING' };
const sql = date => DateTime.fromJSDate(date).toUTC().toFormat('yyyy-MM-dd HH:mm:ss');
const plus = (date, hours) => new Date(date.getTime() + hours * 3600000);
const nativeEnv = { DEVICE_PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'synthetic-timesheet-review',
  client_email: 'synthetic@example.invalid', private_key: 'fixture-never-signed' }) };

function request(port, route, { cookie = '', method = 'GET', input } = {}) {
  const body = input === undefined ? null : JSON.stringify(input);
  const headers = { Host: 'app.voxelveda.com', 'X-Forwarded-Proto': 'https', Cookie: cookie };
  if (method !== 'GET') headers.Origin = origin;
  if (body !== null) headers['Content-Type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ hostname: '127.0.0.1', port, path: route, headers, method }, response => {
      let text = '';
      response.setEncoding('utf8'); response.on('data', value => { text += value; }); response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, data: response.headers['content-type']?.includes('json') ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
    });
    outgoing.on('error', reject); outgoing.end(body);
  });
}
function ok(result) {
  assert.equal(result.status, 200, 'HTTP ' + result.status + ': ' + (result.data?.code || result.data?.message || 'non-JSON'));
  return result.data;
}

async function main() {
  assert.equal((await pool.query('SELECT DATABASE() AS name'))[0][0].name, configuration.database);
  await require('../services/attendanceMobileSchema').ensureAttendanceMobileSchema();
  await require('../services/workforceSchema').ensureWorkforceSchema();
  const base = crypto.randomInt(100000000, 900000000);
  const actors = {
    staff: { id: base, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    clean: { id: base + 1, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    owner: { id: base + 2, role: 'integration_fixture', permissions: ['VIEW_ATTENDANCE', 'VIEW_ALL_TIMESHEETS', 'EDIT_ALL_TIMESHEETS'] },
    manager: { id: base + 3, role: 'integration_fixture', permissions: ['VIEW_ATTENDANCE', 'VIEW_TEAM_TIMESHEET', 'EDIT_TEAM_TIMESHEET'] },
    readonly: { id: base + 4, role: 'integration_fixture', permissions: ['VIEW_ATTENDANCE', 'VIEW_ALL_TIMESHEETS'] },
    other: { id: base + 5, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    foreignManager: { id: base + 6, role: 'integration_fixture', permissions: ['VIEW_ATTENDANCE', 'VIEW_TEAM_TIMESHEET', 'EDIT_TEAM_TIMESHEET'] },
    resolved: { id: base + 7, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    noWork: { id: base + 8, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    planned: { id: base + 9, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    zero: { id: base + 10, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    ending: { id: base + 11, role: 'staff', permissions: ['VIEW_ATTENDANCE', 'VIEW_OWN_TIMESHEET'] },
    blocked: { id: base + 12, role: 'integration_fixture', permissions: ['VIEW_ATTENDANCE', 'VIEW_ALL_TIMESHEETS', 'EDIT_ALL_TIMESHEETS'] }
  };
  const { createAuthenticatedSession } = require('../services/authSessionService');
  for (const [label, actor] of Object.entries(actors)) {
    Object.assign(actor, { name: prefix + ' ' + label, username: prefix + '-' + label,
      email: prefix + '-' + label + '@example.invalid', employee_number: 'TR-' + actor.id, active: 1,
      account_status: 'ACTIVE', session_version: 1 });
    await pool.query(`INSERT INTO users(id,name,username,email,password,role,permissions,employee_number,active,account_status,session_version)
      VALUES(?,?,?,?,?,?,?,?,1,'ACTIVE',1)`, [actor.id, actor.name, actor.username, actor.email, 'not-a-login-hash', actor.role,
      JSON.stringify(actor.permissions), actor.employee_number]);
    const cookies = [];
    const session = await createAuthenticatedSession({ user: actor, assuranceLevel: 2,
      req: { secure: true, ip: '127.0.0.1', headers: {}, get: () => 'Synthetic timesheet review proof' },
      res: { cookie: (name, value) => cookies.push(name + '=' + value) } });
    actor.cookie = cookies.join('; '); actor.req = { user: actor, session: { id: session.sessionId } };
  }
  await pool.query('UPDATE users SET manager_id=? WHERE id IN (?,?)', [actors.manager.id, actors.staff.id, actors.resolved.id]);
  await pool.query("UPDATE users SET account_status='LOCKED' WHERE id=?", [actors.blocked.id]);
  const server = require('../app').listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  const api = (actor, route, input, method = input === undefined ? 'GET' : 'POST') => request(port, route, { cookie: actor.cookie, input, method });
  const emitted = async (sheetId, type) => (await pool.query(`SELECT id,user_id,type,category,title,message,linked_module,linked_record_id,event_key
    FROM notifications WHERE linked_module='TIMESHEET' AND linked_record_id=?${type ? ' AND type=?' : ''} ORDER BY user_id,id`,
  [String(sheetId), ...(type ? [type] : [])]))[0];
  const events = async id => (await pool.query('SELECT * FROM timesheet_review_notice_events WHERE attendance_id=? ORDER BY id', [id]))[0];
  const savedAttendance = async id => (await pool.query(`SELECT *,DATE_FORMAT(clock_in,'%Y-%m-%dT%H:%i:%sZ') AS started,
    DATE_FORMAT(clock_out,'%Y-%m-%dT%H:%i:%sZ') AS ended FROM staff_attendance WHERE id=?`, [id]))[0][0];
  const sheetFor = async id => (await pool.query('SELECT * FROM weekly_timesheets WHERE user_id=? ORDER BY id DESC LIMIT 1', [id]))[0][0];
  async function expectedRecipients(staffId) {
    const [[staff]] = await pool.query('SELECT * FROM users WHERE id=?', [staffId]);
    const [accounts] = await pool.query('SELECT * FROM users WHERE active=1 AND deleted_at IS NULL');
    return accounts.filter(account => policy.canReceiveReviewNotice(account, staff)).map(account => Number(account.id)).sort((a,b) => a-b);
  }
  async function seedOpen(actor, elapsedHours) {
    const [[clock]] = await pool.query("SELECT DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m-%dT%H:%i:%sZ') AS now");
    const now = new Date(clock.now), start = plus(now, -elapsedHours);
    const [row] = await pool.query(`INSERT INTO staff_attendance(user_id,clock_in,work_date,total_minutes,total_hours,break_minutes,
      entry_source,timestamp_basis,recorded_timezone,attendance_status,revision)
      VALUES(?,?,?,0,0,0,'CLOCK','UTC','Australia/Sydney','INCOMPLETE',1)`,
    [actor.id, sql(start), DateTime.fromJSDate(start, { zone: 'Australia/Sydney' }).toISODate()]);
    return Number(row.insertId);
  }
  async function checkout(actor, attendanceId, requestId = crypto.randomUUID(), route = '/api/attendance/actions') {
    const resolved = ok(await api(actor, '/api/attendance/qr/validate', {
      token: qr.createSiteToken().token, action: 'CHECK_OUT', attendance_id: attendanceId
    }));
    const input = { action: 'CHECK_OUT', attendance_id: attendanceId, request_id: requestId, qr_proof: resolved.qr_proof };
    return { result: await api(actor, route, input), input };
  }
  async function native(actor) {
    const credential = { id: crypto.randomUUID(), hash: sha(crypto.randomBytes(32)) };
    const destination = { token: crypto.randomBytes(48).toString('base64url') };
    await notices.saveDevice(credential, { platform: 'android', destination, releaseOptIn: false, installedVersion: '1' });
    assert.equal(await notices.bindAttendance(credential, actor.req), true);
    return { credential, destination, actor };
  }
  const sent = [];
  const accept = async (platform, destination, payload) => { sent.push({ platform, destination, payload }); return { status: 'accepted', code: 'SYNTHETIC_ACCEPTED' }; };
  const report = { fixture_only: true, real_authenticated_checkout: true, real_mysql: true, providers_simulated: true, no_real_push: true };
  try {
    // Consent is recorded before the first source, rather than inferred from
    // having a saved native token. Read-only and unrelated reviewers enroll too
    // so final source permission checks, not missing devices, prove isolation.
    const devices = {};
    for (const label of ['staff', 'owner', 'manager', 'readonly', 'other', 'foreignManager']) devices[label] = await native(actors[label]);
    const attendanceId = await seedOpen(actors.staff, 13);
    assert.equal((await api(actors.other, '/api/attendance/actions', { action: 'CHECK_OUT', attendance_id: attendanceId, request_id: crypto.randomUUID() })).status, 403);
    assert.equal((await events(attendanceId)).length, 0);
    const first = await checkout(actors.staff, attendanceId);
    ok(first.result);
    const saved = await savedAttendance(attendanceId), checkoutAt = new Date(saved.ended);
    assert.equal(saved.attendance_status, 'REVIEW_REQUIRED'); assert.equal(saved.review_reason, 'LONG_SHIFT_REQUIRES_REVIEW');
    assert.equal((await events(attendanceId)).length, 1, 'A persisted canonical checkout has one durable deferred assessment.');
    const captured = (await events(attendanceId))[0];
    assert.equal(captured.request_id, first.input.request_id); assert.equal(Number(captured.user_id), actors.staff.id);
    assert.equal(dateOnly(captured.week_start), DateTime.fromISO(saved.started).setZone('Australia/Sydney').startOf('week').toISODate(), 'Cross-midnight and cross-week sessions belong to their company-local check-in week.');
    ok(await api(actors.staff, '/api/attendance/actions', first.input));
    assert.equal((await events(attendanceId)).length, 1, 'A replayed durable checkout cannot enqueue another assessment.');
    const repeated = await actions.performAction({ user: actors.staff, input: { ...first.input, request_id: crypto.randomUUID() }, req: actors.staff.req });
    assert.equal(repeated.unchanged, true); assert.equal((await events(attendanceId)).length, 1, 'An unchanged checkout with a new UUID cannot generate another event.');

    await producer.processTimesheetReviewNotices({ now: plus(checkoutAt, 1 / 3600) });
    const sheet = await sheetFor(actors.staff.id); assert.ok(sheet?.id);
    assert.notEqual(sheet.status, 'APPROVED', 'Review notices never fabricate approval or revive routine approval.');
    const initial = await emitted(sheet.id, types.review);
    assert.deepEqual(initial.map(row => Number(row.user_id)).sort((a,b) => a-b), await expectedRecipients(actors.staff.id), 'Recipients agree with current own/team/global editing scope, including any legitimately authorized retained-fixture reviewers.');
    for (const label of ['staff', 'owner', 'manager']) assert(initial.some(row => Number(row.user_id) === actors[label].id));
    for (const label of ['readonly', 'other', 'foreignManager', 'blocked']) assert(!initial.some(row => Number(row.user_id) === actors[label].id), label + ' is not an authorized recipient for this employee.');
    for (const row of initial) {
      assert.equal(row.title, 'Timesheet needs review'); assert.equal(row.category, 'HR');
      assert.equal(row.linked_record_id, String(sheet.id)); assert.match(row.event_key, /^[a-f0-9]{64}$/);
    }
    assert.equal((await events(attendanceId))[0].stage, 'REMINDER');
    await Promise.all([0,1].map(() => producer.processTimesheetReviewNotices({ now: plus(checkoutAt, 1 / 3600) })));
    assert.deepEqual(await emitted(sheet.id, types.review), initial, 'Concurrent workers and restarts preserve one notice per source stage/recipient.');
    const [[beforeApproved]] = await pool.query('SELECT COUNT(*) n FROM timesheet_approvals WHERE timesheet_id=? AND action=\'APPROVED\'', [sheet.id]);
    assert.equal(Number(beforeApproved.n), 0);

    // Actual device dispatch uses real binding/session/source queries and an
    // injected sender. The older checkout action remains a separate event.
    await push.dispatchAttendanceNotices(nativeEnv, accept, plus(checkoutAt, 1 / 3600));
    const initialTags = new Set(initial.map(row => 'vv-attendance-' + row.id));
    const currentDeviceTokens = new Set(Object.values(devices).map(device => device.destination.token));
    const reviewPushes = sent.filter(row => initialTags.has(row.payload.tag) && currentDeviceTokens.has(row.destination.token));
    assert.equal(reviewPushes.length, 3);
    for (const push of reviewPushes) {
      assert.equal(push.platform, 'android'); assert.equal(push.payload.kind, 'attendance'); assert.equal(push.payload.title, 'Voxel Veda');
      assert.deepEqual(Object.keys(push.payload).sort(), ['body', 'kind', 'tag', 'title'].sort());
      assert.equal(push.payload.body, 'Timesheet needs review');
      assert.ok(!JSON.stringify(push.payload).includes(prefix) && !JSON.stringify(push.payload).includes('13.00') && !JSON.stringify(push.payload).includes('LONG_SHIFT'), 'Lock-screen prompts exclude names, hours, reasons and source data.');
    }
    await push.dispatchAttendanceNotices(nativeEnv, accept, plus(checkoutAt, 1 / 3600));
    assert.equal(sent.filter(row => initialTags.has(row.payload.tag) && currentDeviceTokens.has(row.destination.token)).length, 3, 'Provider-accepted review notices are never sent again by another run.');
    assert.equal(sent.filter(row => row.destination.token === devices.readonly.destination.token || row.destination.token === devices.other.destination.token || row.destination.token === devices.foreignManager.destination.token).length, 0);

    await producer.processTimesheetReviewNotices({ now: plus(checkoutAt, 47.99) });
    assert.equal((await emitted(sheet.id, types.reminder)).length, 0, 'Forty-eight elapsed hours must pass before the pending reminder.');
    // Current permission is re-read; a former manager loses both review and
    // reminder access even if their browser/device retains old grants.
    await pool.query('UPDATE users SET permissions=? WHERE id=?', [JSON.stringify(['VIEW_ATTENDANCE','VIEW_TEAM_TIMESHEET']), actors.manager.id]);
    await producer.processTimesheetReviewNotices({ now: plus(checkoutAt, 48) });
    const reminders = await emitted(sheet.id, types.reminder);
    assert.deepEqual(reminders.map(row => Number(row.user_id)).sort((a,b) => a-b), await expectedRecipients(actors.staff.id));
    assert(!reminders.some(row => Number(row.user_id) === actors.manager.id));
    assert.equal((await events(attendanceId)).length, 0, 'The two-day stage is consumed once rather than creating unbounded reminders.');
    await producer.processTimesheetReviewNotices({ now: plus(checkoutAt, 72) });
    assert.deepEqual(await emitted(sheet.id, types.reminder), reminders);

    // Resolve a different affected session through the existing authorized
    // source correction API. Neither reading a notice nor marking it read is
    // treated as resolving the underlying attendance issue.
    const resolvedId = await seedOpen(actors.resolved, 13), resolvePunch = await checkout(actors.resolved, resolvedId, crypto.randomUUID(), '/api/attendance/clock-out');
    ok(resolvePunch.result);
    const resolveSource = await savedAttendance(resolvedId), resolveAt = new Date(resolveSource.ended);
    await producer.processTimesheetReviewNotices({ now: plus(resolveAt, 1 / 3600) });
    const resolveSheet = await sheetFor(actors.resolved.id), detail = ok(await api(actors.owner, '/api/attendance/timesheets/' + resolveSheet.id));
    assert.equal(detail.timesheet.can_edit, true);
    const correction = { attendance_id: resolvedId, expected_version: detail.timesheet.version_no,
      expected_revision: resolveSource.revision, expected_source_minutes: Number(detail.summary.verified_total_minutes ?? 0),
      request_id: crypto.randomUUID(), clock_in: resolveSource.started, clock_out: plus(new Date(resolveSource.started), 8).toISOString(),
      break_minutes: 0, reason: 'Synthetic verified clock-entry correction for review-notice regression' };
    ok(await api(actors.owner, '/api/attendance/timesheets/' + resolveSheet.id + '/edit', correction));
    assert.equal(Number((await savedAttendance(resolvedId)).review_required), 0);
    await producer.processTimesheetReviewNotices({ now: plus(resolveAt, 48) });
    assert.equal((await emitted(resolveSheet.id, types.reminder)).length, 0, 'A real authorized correction suppresses a pending reminder.');
    assert.equal((await events(resolvedId)).length, 0);
    // A separate issue in the same week must not keep an older, corrected
    // session's prompt alive. It is the exact associated source that matters.
    const originalLocalStart = DateTime.fromISO(resolveSource.started).setZone('Australia/Sydney');
    const weekStart = originalLocalStart.startOf('week');
    const secondStart = weekStart.plus({ hours: 1 }).toUTC();
    const [secondSource] = await pool.query(`INSERT INTO staff_attendance(user_id,clock_in,clock_out,work_date,total_minutes,total_hours,break_minutes,
      entry_source,timestamp_basis,clock_out_timestamp_basis,recorded_timezone,attendance_status,review_required,review_reason,revision)
      VALUES(?,?,?,?,780,13,0,'CLOCK','UTC','UTC','Australia/Sydney','REVIEW_REQUIRED',1,'LONG_SHIFT_REQUIRES_REVIEW',1)`,
    [actors.resolved.id, secondStart.toFormat('yyyy-MM-dd HH:mm:ss'), secondStart.plus({ hours: 13 }).toFormat('yyyy-MM-dd HH:mm:ss'), secondStart.setZone('Australia/Sydney').toISODate()]);
    assert.equal(await policy.canDispatchTimesheetNotice(pool, { type: types.review, recipient: actors.owner, timesheetId: resolveSheet.id, attendanceId: resolvedId }, plus(resolveAt, 48)), false, 'Another unresolved shift must not revive the corrected session\'s prompt.');
    assert.equal(await policy.canDispatchTimesheetNotice(pool, { type: types.review, recipient: actors.owner, timesheetId: resolveSheet.id, attendanceId: secondSource.insertId }, plus(resolveAt, 48)), true, 'The separate unresolved source remains independently reviewable.');
    assert.equal(await policy.canDispatchTimesheetNotice(pool, { type: types.review, recipient: actors.owner, timesheetId: resolveSheet.id }, plus(resolveAt, 48)), false, 'A weekly record without its associated checkout source cannot dispatch a review prompt.');

    const cleanId = await seedOpen(actors.clean, 1.5), cleanPunch = await checkout(actors.clean, cleanId);
    ok(cleanPunch.result);
    await producer.processTimesheetReviewNotices({ now: new Date(Date.now() + 2000) });
    const cleanSheet = await sheetFor(actors.clean.id);
    assert.equal((await emitted(cleanSheet.id, types.review)).length, 0, 'Normal valid checkouts need no review or approval prompt.');
    assert.equal((await events(cleanId)).length, 0);

    // A failed durable capture is part of the same transaction as checkout.
    // Throw only after the real SQL INSERT, without changing DB privileges.
    const failedId = await seedOpen(actors.other, 13), failedRequest = crypto.randomUUID();
    const failedProof = ok(await api(actors.other, '/api/attendance/qr/validate', { token: qr.createSiteToken().token, action: 'CHECK_OUT', attendance_id: failedId }));
    const originalConnection = pool.getConnection;
    let inserted = false;
    pool.getConnection = async function () {
      const connection = await originalConnection.call(pool), query = connection.query, release = connection.release;
      connection.release = function () { connection.query = query; connection.release = release; return release.call(connection); };
      connection.query = async function (queryText, values) {
        const result = await query.call(connection, queryText, values);
        if (!inserted && /^\s*INSERT INTO timesheet_review_notice_events\b/i.test(String(queryText))) {
          inserted = true; throw Object.assign(new Error('Synthetic capture failure after SQL INSERT'), { code: 'FIXTURE_REVIEW_CAPTURE_FAILED' });
        }
        return result;
      };
      return connection;
    };
    try {
      const failed = await api(actors.other, '/api/attendance/actions', { action: 'CHECK_OUT', attendance_id: failedId, request_id: failedRequest, qr_proof: failedProof.qr_proof });
      assert.equal(failed.status, 500); assert.equal(inserted, true);
    } finally { pool.getConnection = originalConnection; }
    assert.equal((await savedAttendance(failedId)).clock_out, null);
    assert.equal((await events(failedId)).length, 0);
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM attendance_action_receipts WHERE user_id=? AND request_id=?', [actors.other.id, failedRequest]))[0][0].n), 0);

    // Sunday uses the company's local reporting window, not the UTC weekday.
    const sunday = DateTime.fromJSDate(checkoutAt, { zone: 'Australia/Sydney' }).startOf('week').minus({ days: 1 }).set({ hour: 18 });
    const plannedStart = sunday.minus({ days: 1, hours: 4 }).toUTC();
    for (const actor of [actors.planned, actors.zero, actors.ending]) {
      const worked = actor === actors.ending;
      await pool.query(`INSERT INTO staff_attendance(user_id,clock_in,clock_out,work_date,total_minutes,total_hours,break_minutes,
        entry_source,timestamp_basis,clock_out_timestamp_basis,recorded_timezone,attendance_status,revision)
        VALUES(?,?,?,?,?,?,0,'CLOCK','UTC','UTC','Australia/Sydney',?,1)`,
      [actor.id, plannedStart.toFormat('yyyy-MM-dd HH:mm:ss'), plannedStart.plus({ hours: worked ? 4 : 0 }).toFormat('yyyy-MM-dd HH:mm:ss'),
        plannedStart.setZone('Australia/Sydney').toISODate(), worked ? 240 : 0, worked ? 4 : 0, actor === actors.planned ? 'PLANNED' : 'WORKED']);
    }
    const endingDevice = await native(actors.ending);
    const zeroWeek = sunday.startOf('week');
    await pool.query(`INSERT INTO weekly_timesheets(user_id,week_start,week_end,total_hours,status)
      VALUES(?,?,?,0,'IN_PROGRESS')`, [actors.zero.id, zeroWeek.toISODate(), zeroWeek.plus({ days: 6 }).toISODate()]);
    assert.equal(policy.weekEndingPeriod(sunday.minus({ seconds: 1 }).toJSDate()), null);
    await producer.processTimesheetReviewNotices({ now: sunday.minus({ seconds: 1 }).toJSDate() });
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND type=?', [actors.ending.id, types.weekEnd]))[0][0].n), 0);
    await Promise.all([0,1].map(() => producer.processTimesheetReviewNotices({ now: sunday.toJSDate() })));
    const endingSheet = await sheetFor(actors.ending.id), ending = await emitted(endingSheet.id, types.weekEnd);
    assert.deepEqual(ending.map(row => Number(row.user_id)), [actors.ending.id], 'The week-ending prompt goes only to the employee whose work is recorded.');
    assert.equal(ending[0].title, 'Timesheet week ends soon');
    for (const actor of [actors.noWork, actors.planned, actors.zero]) {
      assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND type=?', [actor.id, types.weekEnd]))[0][0].n), 0,
        'No worked shift, a planned-only entry or a zero-duration closed entry cannot create a week-ending work reminder.');
    }
    await producer.processTimesheetReviewNotices({ now: sunday.plus({ hours: 1 }).toJSDate() });
    assert.deepEqual(await emitted(endingSheet.id, types.weekEnd), ending, 'Concurrent/repeated Sunday runs retain one staff/week reminder.');
    assert.equal(await policy.canDispatchTimesheetNotice(pool, { type: types.weekEnd, recipient: actors.owner, timesheetId: endingSheet.id }, sunday.toJSDate()), false, 'Reviewers do not receive copies of staff week-ending reminders.');
    assert.equal(await policy.canDispatchTimesheetNotice(pool, { type: types.weekEnd, recipient: actors.ending, timesheetId: endingSheet.id }, sunday.plus({ hours: 6 }).toJSDate()), false, 'A week-ending reminder cannot dispatch after the local reporting week closes.');
    await push.dispatchAttendanceNotices(nativeEnv, accept, sunday.toJSDate());
    assert.equal(sent.filter(row => row.destination.token === endingDevice.destination.token && row.payload.tag === 'vv-attendance-' + ending[0].id && row.payload.body === 'Timesheet week ends soon').length, 1, 'The real source-bound Sunday notice reaches only its explicitly enrolled staff device.');
    assert.equal((await api(actors.staff, '/api/attendance/timesheets/' + sheet.id + '/approve', {})).status, 410, 'The retired routine approval endpoint remains retired.');
    Object.assign(report, { canonical_checkout_capture: true, replay_and_concurrency: true, real_source_correction: true,
      exact_48_hour_reminder: true, sunday_company_timezone: true, recipient_scope: true, rollback: true, generic_native_push: true });
    console.log('TIMESHEET_REVIEW_NOTICES_MYSQL_OK ' + JSON.stringify(report));
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
