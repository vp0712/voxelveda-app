'use strict';

const { DateTime } = require('luxon');
const { fail, instant } = require('./attendanceMobilePolicy');

const MAX_CAPTURE_AGE_MS = 120_000;
const MAX_CAPTURE_CLOCK_SKEW_MS = 15_000;

function locationRequired(env = process.env) {
  return String(env.ATTENDANCE_LOCATION_REQUIRED || '').trim().toLowerCase() === 'true';
}

function validateCapture(location, now) {
  if (location == null) {
    throw fail('Allow location access before recording attendance.', 'ATTENDANCE_LOCATION_REQUIRED', 422);
  }
  const { latitude, longitude, accuracy, captured_at: capturedAt } = location;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !Number.isFinite(accuracy) || accuracy < 0 || typeof capturedAt !== 'string' ||
      capturedAt.length > 40 || !/(?:Z|[+-]\d{2}:\d{2})$/.test(capturedAt)) {
    throw fail('The phone did not return a valid location. Try again.', 'ATTENDANCE_LOCATION_INVALID', 422);
  }
  const captured = DateTime.fromISO(capturedAt, { setZone: true });
  if (!captured.isValid) {
    throw fail('The phone did not return a valid location. Try again.', 'ATTENDANCE_LOCATION_INVALID', 422);
  }
  const age = now.getTime() - captured.toMillis();
  if (!Number.isFinite(age) || age > MAX_CAPTURE_AGE_MS || age < -MAX_CAPTURE_CLOCK_SKEW_MS) {
    throw fail('Your location is too old or the phone clock differs. Get your location again.', 'ATTENDANCE_LOCATION_STALE', 422);
  }
  return { latitude, longitude };
}

async function recordPunchLocation(db, { attendanceId, userId, action, punchedAt, point }) {
  if (!point) {
    // A reopened shift can be checked out again after capture is switched off.
    await db.query('DELETE FROM attendance_punch_gps WHERE attendance_id=? AND user_id=? AND action=?',
      [attendanceId, userId, action]);
    return;
  }
  await db.query(`INSERT INTO attendance_punch_gps (attendance_id,user_id,action,punched_at,latitude,longitude)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE punched_at=?,latitude=?,longitude=?`,
    [attendanceId, userId, action, punchedAt, point.latitude, point.longitude, punchedAt, point.latitude, point.longitude]);
}

// Rows must already be scoped to the viewer and formatted by publicAttendance.
async function withPunchLocations(db, rows) {
  if (!rows.length) return rows;
  const scoped = new Map(rows.map(row => [Number(row.id), row]));
  const locations = new Map();
  const [records] = await db.query(`SELECT g.attendance_id,g.user_id,g.action,g.latitude,g.longitude,
    DATE_FORMAT(g.punched_at,'%Y-%m-%d %H:%i:%s') AS punched_at
    FROM attendance_punch_gps g JOIN staff_attendance a ON a.id=g.attendance_id AND a.user_id=g.user_id
    WHERE g.attendance_id IN (?) AND IFNULL(a.deleted,0)=0
      AND g.punched_at=CASE g.action WHEN 'CHECK_IN' THEN a.clock_in ELSE a.clock_out END`,
    [[...scoped.keys()]]);
  for (const record of records) {
    const id = Number(record.attendance_id);
    const row = scoped.get(id);
    const checkIn = record.action === 'CHECK_IN';
    const clock = checkIn ? row?.clock_in : row?.clock_out;
    if (!clock || Number(row.user_id) !== Number(record.user_id) ||
        instant(clock)?.toMillis() !== instant(record.punched_at)?.toMillis()) continue;
    const entry = locations.get(id) || {};
    entry[checkIn ? 'check_in_location' : 'check_out_location'] = {
      latitude: Number(record.latitude), longitude: Number(record.longitude)
    };
    locations.set(id, entry);
  }
  return rows.map(row => ({ ...row, ...locations.get(Number(row.id)) }));
}

module.exports = { locationRequired, validateCapture, recordPunchLocation, withPunchLocations };
