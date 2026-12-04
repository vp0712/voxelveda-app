'use strict';

const { DateTime } = require('luxon');
const pool = require('../config/db');
const { dateOnly } = require('../utils/dateOnly');
const { sqlUtc, companyTimezone } = require('./attendanceTimeService');
const { instant } = require('./attendanceMobilePolicy');
const { ensureAttendanceMobileSchema } = require('./attendanceMobileSchema');
const { ensureWorkforceSchema } = require('./workforceSchema');
const { ensureWeeklyTimesheetDeliverySchema } = require('./weeklyTimesheetDeliverySchema');
const { ensureNotificationSchema } = require('./notificationSchema');
const { createNotification } = require('./notificationService');
const finalization = require('./timesheetFinalizationService');
const eligibility = require('./weeklyTimesheetEligibility');
const policy = require('./timesheetReviewNoticePolicy');

const titles = {
  [policy.noticeTypes.REVIEW]: 'Timesheet needs review',
  [policy.noticeTypes.REMINDER]: 'Timesheet review still pending',
  [policy.noticeTypes.WEEK_END]: 'Timesheet week ends soon'
};
const accountColumns = 'id, name, role, permissions, manager_id, active, account_status, deleted_at, employee_number';
let timer;
let inflight;

async function queueCheckoutReview(db, { userId, session, requestId, serverNow }) {
  const timezone = companyTimezone();
  const start = session.timestamp_basis === 'UTC' && instant(session.clock_in_utc_text);
  const workDate = start ? start.setZone(timezone).toISODate() : dateOnly(session.work_date);
  const monday = DateTime.fromISO(workDate, { zone: timezone }).startOf('week');
  if (!monday.isValid) return;
  const punchedAt = sqlUtc(serverNow);
  await db.query(`INSERT INTO timesheet_review_notice_events
    (user_id,attendance_id,request_id,week_start,week_end,occurred_at,due_at) VALUES (?,?,?,?,?,?,?)`,
  [userId, session.id, requestId, monday.toISODate(), monday.plus({ days: 6 }).toISODate(), punchedAt, punchedAt]);
}

async function withStaffTransaction(userId, work) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    // Match the attendance and timesheet edit lock order.
    const [[staff]] = await db.query(`SELECT ${accountColumns} FROM users WHERE id=? FOR UPDATE`, [userId]);
    const result = await work(db, staff);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

async function assessedWeek(db, staff, period, now) {
  const records = await require('./weeklyTimesheetScheduler').loadWorkedAttendance(db, staff.id, period, true);
  const assessment = eligibility.assessWorkedAttendance(staff, records, period, eligibility.configuration(), now);
  return { staff, records, assessment, period };
}

async function currentTimesheet(db, staff, period, now) {
  const { timesheet } = await finalization.syncWeek({ db, userId: staff.id, weekStart: period.start, weekEnd: period.end, now });
  if (timesheet.historical_locked || timesheet.account_ineligible || timesheet.delivery_snapshot_preserved) return null;
  return timesheet.id && ['IN_PROGRESS', 'REVIEW_REQUIRED'].includes(timesheet.status) ? timesheet : null;
}

async function writeNotice(db, { type, recipient, timesheet, staff, dedupeKey, attendanceId }) {
  const own = Number(recipient.id) === Number(staff.id);
  const name = own ? 'Your' : `${String(staff.name || 'Staff member').trim()}’s`;
  const message = type === policy.noticeTypes.WEEK_END ? 'Check your recorded shifts before the reporting week closes.' :
    type === policy.noticeTypes.REMINDER ? `${name} timesheet has a shift that still needs review after 48 hours.` :
      `${name} timesheet has a shift that needs review after check-out.`;
  const notificationId = await createNotification(db, { userId: recipient.id, type, category: 'HR', title: titles[type], message,
    linkedModule: 'TIMESHEET', linkedRecordId: timesheet.id, dedupeKey });
  if (attendanceId) await db.query(`INSERT INTO timesheet_review_notice_sources (notification_id,attendance_id)
    VALUES (?,?) ON DUPLICATE KEY UPDATE notification_id=notification_id`, [notificationId, attendanceId]);
}

async function processCheckout(candidate, now, sqlNow) {
  return withStaffTransaction(candidate.user_id, async (db, staff) => {
    const [[event]] = await db.query(`SELECT id,attendance_id,stage,week_start,week_end FROM timesheet_review_notice_events
      WHERE id=? AND due_at<=? FOR UPDATE`, [candidate.id, sqlNow]);
    if (!event) return 0;
    const finish = () => db.query('DELETE FROM timesheet_review_notice_events WHERE id=?', [event.id]);
    if (!eligibility.activeEmployee(staff)) { await finish(); return 0; }

    const period = finalization.periodFor(event.week_start, event.week_end);
    const context = await assessedWeek(db, staff, period, now);
    const timesheet = policy.actionableReview(context, now, event.attendance_id) && await currentTimesheet(db, staff, period, now);
    if (!timesheet) { await finish(); return 0; }

    const type = event.stage === 'REVIEW' ? policy.noticeTypes.REVIEW : policy.noticeTypes.REMINDER;
    const [accounts] = await db.query(`SELECT ${accountColumns} FROM users WHERE active=1 AND deleted_at IS NULL ORDER BY id`);
    for (const recipient of accounts.filter(account => policy.canReceiveReviewNotice(account, staff))) {
      await writeNotice(db, { type, recipient, staff, timesheet, attendanceId: event.attendance_id,
        dedupeKey: ['timesheet-review', event.id, event.stage] });
    }
    if (event.stage === 'REVIEW') {
      await db.query(`UPDATE timesheet_review_notice_events SET stage='REMINDER', due_at=DATE_ADD(occurred_at,INTERVAL 48 HOUR)
        WHERE id=?`, [event.id]);
    } else await finish();
    return 1;
  });
}

async function processWeekEnding(now) {
  const period = policy.weekEndingPeriod(now);
  if (!period) return { sent: 0, failed: 0 };
  const startMargin = sqlUtc(DateTime.fromISO(period.startUtc).minus({ hours: 14 }));
  const endMargin = sqlUtc(DateTime.fromISO(period.endExclusiveUtc).plus({ hours: 14 }));
  let sent = 0;
  let failed = 0;
  let afterId = 0;
  const type = policy.noticeTypes.WEEK_END;
  while (true) {
    const [candidates] = await pool.query(`SELECT DISTINCT u.id FROM users u JOIN staff_attendance a ON a.user_id=u.id
      WHERE u.active=1 AND u.deleted_at IS NULL AND u.id>? AND IFNULL(a.deleted,0)=0
      AND ((a.work_date BETWEEN ? AND ?) OR (a.clock_in>=? AND a.clock_in<?))
      AND NOT EXISTS (SELECT 1 FROM weekly_timesheets w JOIN notifications n ON n.user_id=w.user_id
        AND n.linked_module='TIMESHEET' AND CAST(n.linked_record_id AS BINARY)=CAST(w.id AS BINARY) AND n.type=?
        WHERE w.user_id=u.id AND w.week_start=? AND w.week_end=?)
      ORDER BY u.id LIMIT 50`, [afterId, period.start, period.end, startMargin, endMargin, type, period.start, period.end]);
    if (!candidates.length) break;
    for (const candidate of candidates) {
      afterId = candidate.id;
      try {
        sent += await withStaffTransaction(candidate.id, async (db, staff) => {
          if (!policy.canReceiveWeekEndNotice(staff, staff)) return 0;
          if (!policy.hasWeekAttendance(await assessedWeek(db, staff, period, now))) return 0;
          const timesheet = await currentTimesheet(db, staff, period, now);
          if (!timesheet) return 0;
          await writeNotice(db, { type, recipient: staff, staff, timesheet, dedupeKey: ['timesheet-week-end', staff.id, period.start] });
          return 1;
        });
      } catch (error) {
        failed += 1;
        logFailure(error);
      }
    }
  }
  return { sent, failed };
}

function logFailure(error) {
  const code = String(error?.code || 'TIMESHEET_NOTICE_FAILED').replace(/[^a-z0-9_]/gi, '').slice(0, 80);
  console.warn('Timesheet review notices', code);
}

async function processTimesheetReviewNotices({ now = new Date() } = {}) {
  await ensureAttendanceMobileSchema();
  await ensureWorkforceSchema();
  await ensureWeeklyTimesheetDeliverySchema();
  await ensureNotificationSchema();
  const sqlNow = sqlUtc(DateTime.fromJSDate(now));
  const [candidates] = await pool.query(`SELECT id,user_id FROM timesheet_review_notice_events
    WHERE due_at<=? ORDER BY due_at,id LIMIT 50`, [sqlNow]);
  let processed = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try { processed += await processCheckout(candidate, now, sqlNow); }
    catch (error) {
      failed += 1;
      logFailure(error);
      // An invalid historical source must not prevent newer check-outs from being processed.
      await pool.query(`UPDATE timesheet_review_notice_events SET due_at=DATE_ADD(?,INTERVAL 5 MINUTE)
        WHERE id=? AND due_at<=?`, [sqlNow, candidate.id, sqlNow]);
    }
  }
  const weekEnding = await processWeekEnding(now);
  // The association is only used for the current ten-minute push window.
  await pool.query('DELETE FROM timesheet_review_notice_sources WHERE created_at<NOW()-INTERVAL 1 DAY LIMIT 100');
  return { processed, failed: failed + weekEnding.failed, weekEnding: weekEnding.sent };
}

function startTimesheetReviewNoticeWorker(reportHealth = () => {}) {
  if (timer) return false;
  const tick = () => {
    if (inflight) return;
    inflight = processTimesheetReviewNotices().then(result => reportHealth(result.failed === 0))
      .catch(error => { logFailure(error); reportHealth(false); }).finally(() => { inflight = null; });
  };
  timer = setInterval(tick, 30000);
  timer.unref();
  tick();
  return true;
}

async function stopTimesheetReviewNoticeWorker() {
  clearInterval(timer);
  timer = null;
  await inflight;
}

module.exports = { queueCheckoutReview, processTimesheetReviewNotices, startTimesheetReviewNoticeWorker, stopTimesheetReviewNoticeWorker };
