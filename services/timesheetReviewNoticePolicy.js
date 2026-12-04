'use strict';

// One read-only policy is shared by event creation and final device dispatch.
// A notification is a prompt to inspect saved work, never a new approval state.
const { DateTime } = require('luxon');
const attendance = require('./weeklyTimesheetEligibility');
const { hasPermission } = require('./authorizationService');
const { dateOnly } = require('../utils/dateOnly');

const noticeTypes = Object.freeze({
  REVIEW: 'TIMESHEET_REVIEW_NEEDED',
  REMINDER: 'TIMESHEET_REVIEW_REMINDER',
  WEEK_END: 'TIMESHEET_WEEK_ENDING'
});
const types = new Set(Object.values(noticeTypes));
const excluded = new Set(['PLANNED', 'SCHEDULED', 'CANCELLED', 'CANCELED', 'REJECTED', 'DUPLICATE', 'DELETED', 'VOID', 'VOIDED']);
const locked = new Set(['APPROVED', 'PAYROLL_PROCESSED', 'LOCKED', 'ARCHIVED', 'CANCELLED', 'CANCELED', 'DELETED', 'VOID', 'VOIDED']);
const positiveId = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
const validNow = now => now instanceof Date && Number.isFinite(now.getTime());

function canReceiveReviewNotice(recipient, staff) {
  if (!attendance.activeEmployee(recipient) || !attendance.activeEmployee(staff) || !positiveId(recipient.id) || !positiveId(staff.id) || !hasPermission(recipient, 'VIEW_ATTENDANCE')) return false;
  const own = Number(recipient.id) === Number(staff.id);
  const team = !own && Number(staff.manager_id) === Number(recipient.id);
  const canRead = hasPermission(recipient, 'VIEW_ALL_TIMESHEETS') || own && hasPermission(recipient, 'VIEW_OWN_TIMESHEET') || team && hasPermission(recipient, 'VIEW_TEAM_TIMESHEET');
  if (own) return canRead;
  const canEdit = hasPermission(recipient, 'EDIT_ALL_TIMESHEETS') || team && hasPermission(recipient, 'EDIT_TEAM_TIMESHEET');
  return canRead && canEdit;
}

function canReceiveWeekEndNotice(recipient, staff) {
  return Number(recipient?.id) === Number(staff?.id) && canReceiveReviewNotice(recipient, staff);
}

function periodFor(startValue, endValue, timezone) {
  const start = dateOnly(startValue), end = dateOnly(endValue);
  const monday = DateTime.fromISO(start || '', { zone: timezone }).startOf('day');
  if (!monday.isValid || monday.weekday !== 1 || monday.plus({ days: 6 }).toISODate() !== end) return null;
  return { start, end, timezone, startUtc: monday.toUTC().toISO(), endExclusiveUtc: monday.plus({ weeks: 1 }).toUTC().toISO() };
}

function isLocked(timesheet) {
  return locked.has(String(timesheet.status || '').trim().toUpperCase()) ||
    ['PROCESSED', 'LOCKED', 'EXPORTED'].includes(String(timesheet.payroll_ready_status || timesheet.payroll_status || '').trim().toUpperCase()) ||
    Boolean(timesheet.payroll_locked_at || timesheet.payroll_processed_at || timesheet.payroll_exported_at || timesheet.archived_at || timesheet.deleted_at || Number(timesheet.deleted));
}

async function loadNoticeContext(db, timesheetId, now = new Date()) {
  if (!positiveId(timesheetId) || !validNow(now)) return null;
  const [[timesheet]] = await db.query(`SELECT wt.*,pr.status AS payroll_ready_status,
    pr.locked_at AS payroll_locked_at,pr.processed_at AS payroll_processed_at,pr.exported_at AS payroll_exported_at
    FROM weekly_timesheets wt LEFT JOIN payroll_ready pr ON pr.timesheet_id=wt.id WHERE wt.id=? LIMIT 1`, [Number(timesheetId)]);
  if (!timesheet || !positiveId(timesheet.user_id) || isLocked(timesheet)) return null;
  const [[staff]] = await db.query(`SELECT id,name,role,permissions,manager_id,active,account_status,deleted_at,employee_number
    FROM users WHERE id=? LIMIT 1`, [Number(timesheet.user_id)]);
  if (!attendance.activeEmployee(staff) || Number(staff.id) !== Number(timesheet.user_id)) return null;
  const config = attendance.configuration();
  const period = periodFor(timesheet.week_start, timesheet.week_end, config.timezone);
  if (!period || DateTime.fromISO(period.startUtc).toMillis() > now.getTime()) return null;
  const records = await require('./weeklyTimesheetScheduler').loadWorkedAttendance(db, Number(staff.id), period);
  if (!Array.isArray(records) || records.some(record => Number(record.user_id) !== Number(staff.id))) return null;
  const assessment = attendance.assessWorkedAttendance(staff, records, period, config, now);
  return { timesheet, staff, assessment, records, period };
}

function recordStart(record) {
  const config = attendance.configuration();
  if (record.timestamp_basis !== 'UTC' && config.storageTimezone !== 'UTC') return null;
  return attendance.utcInstant(record.clock_in_utc_text ?? record.clock_in, 'UTC');
}

function relevantRecord(context, record) {
  if (!record || !positiveId(record.id) || Number(record.user_id) !== Number(context.staff.id) || Number(record.deleted) || record.deleted_at || excluded.has(String(record.attendance_status || record.status || '').trim().toUpperCase())) return false;
  const start = recordStart(record);
  const workDate = start?.setZone(context.period.timezone).toISODate() || dateOnly(record.work_date);
  if (!workDate || workDate < context.period.start || workDate > context.period.end) return false;
  return Boolean(record.clock_in_utc_text ?? record.clock_in) || Boolean(record.clock_out_utc_text ?? record.clock_out) || Number(record.total_minutes) > 0 || Number(record.total_hours) > 0;
}

function hasWeekAttendance(context) {
  return Boolean(context?.staff && attendance.activeEmployee(context.staff) && context.period && context.assessment?.status !== 'NO_WORK' &&
    Array.isArray(context.records) && context.records.some(record => relevantRecord(context, record)));
}

function ordinaryOpenShift(context, record, now) {
  if (!record || record.clock_out_utc_text || record.clock_out || Number(record.review_required) || String(record.entry_source || '').toUpperCase() !== 'CLOCK') return false;
  if (now.getTime() >= DateTime.fromISO(context.period.endExclusiveUtc).toMillis()) return false;
  const start = recordStart(record), elapsed = start ? now.getTime() - start.toMillis() : NaN;
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 12 * 60 * 60 * 1000;
}

function overlaps(left, right) {
  const leftStart = recordStart(left), rightStart = recordStart(right);
  const leftEnd = attendance.utcInstant(left.clock_out_utc_text ?? left.clock_out, 'UTC');
  const rightEnd = attendance.utcInstant(right.clock_out_utc_text ?? right.clock_out, 'UTC');
  return Boolean(leftStart && rightStart && leftEnd && rightEnd && leftStart.toMillis() < rightEnd.toMillis() && rightStart.toMillis() < leftEnd.toMillis());
}

function actionableReview(context, now = new Date(), attendanceId) {
  if (!context?.staff || !context.period || !validNow(now) || !attendance.activeEmployee(context.staff) || context.timesheet && isLocked(context.timesheet) || context.assessment?.status !== 'REVIEW_REQUIRED' || !Array.isArray(context.assessment.issues) || !hasWeekAttendance(context)) return false;
  const selected = attendanceId !== undefined && attendanceId !== null;
  if (selected && !positiveId(attendanceId)) return false;
  const records = context.records.filter(record => relevantRecord(context, record));
  const target = selected ? records.find(record => Number(record.id) === Number(attendanceId)) : null;
  // Checkout-driven notices stay attached to that completed source session.
  // Another unresolved shift cannot keep a corrected session's notice alive.
  if (selected && (!target || !attendance.utcInstant(target.clock_out_utc_text ?? target.clock_out, 'UTC'))) return false;
  return context.assessment.issues.some(issue => {
    const source = records.find(record => Number(record.id) === Number(issue.attendance_id));
    if (!source) return false;
    if (selected && Number(source.id) !== Number(target.id) && !(issue.code === 'OVERLAPPING_WORKED_ENTRIES' && overlaps(target, source))) return false;
    return !(issue.code === 'INCOMPLETE_SHIFT' && ordinaryOpenShift(context, source, now));
  });
}

function weekEndingPeriod(now = new Date()) {
  if (!validNow(now)) return null;
  const timezone = attendance.configuration().timezone;
  const local = DateTime.fromJSDate(now, { zone: timezone });
  if (!local.isValid || local.weekday !== 7 || local.hour < 18) return null;
  const monday = local.startOf('week');
  return periodFor(monday.toISODate(), monday.plus({ days: 6 }).toISODate(), timezone);
}

async function canDispatchTimesheetNotice(db, { type, recipient, timesheetId, attendanceId } = {}, now = new Date()) {
  if (!types.has(type) || !positiveId(recipient?.id) || !validNow(now)) return false;
  if (type !== noticeTypes.WEEK_END && !positiveId(attendanceId)) return false;
  const [[current]] = await db.query(`SELECT id,name,role,permissions,manager_id,active,account_status,deleted_at,employee_number
    FROM users WHERE id=? LIMIT 1`, [Number(recipient.id)]);
  if (!attendance.activeEmployee(current)) return false;
  const context = await loadNoticeContext(db, timesheetId, now);
  if (!context) return false;
  if (type === noticeTypes.WEEK_END) {
    const window = weekEndingPeriod(now);
    return Boolean(window && window.start === context.period.start && window.end === context.period.end && window.timezone === context.period.timezone && canReceiveWeekEndNotice(current, context.staff) && hasWeekAttendance(context));
  }
  return canReceiveReviewNotice(current, context.staff) && actionableReview(context, now, attendanceId);
}

module.exports = { noticeTypes, canReceiveReviewNotice, canReceiveWeekEndNotice, loadNoticeContext, actionableReview,
  hasWeekAttendance, canDispatchTimesheetNotice, weekEndingPeriod };
