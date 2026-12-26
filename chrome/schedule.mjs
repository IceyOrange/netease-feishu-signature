// SPDX-License-Identifier: GPL-3.0-only

export const defaultSyncTime = '09:30';

export function normalizeSyncTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value ?? '');
  if (typeof value !== 'string' || !match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new Error('请选择有效的每日同步时间。');
  }
  return match[1] + ':' + match[2];
}

export function scheduledTimeToday(value, now = Date.now()) {
  const [hour, minute] = normalizeSyncTime(value).split(':').map(Number);
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

export function nextSyncTime(value, now = Date.now()) {
  return nextSlot({ times: [value], weekdaysOnly: false, skipDates: [] }, 0, now);
}

function allowedDate(preferences, date) {
  const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
  if (preferences.skipDates.includes(key)) return false;
  return !preferences.weekdaysOnly || preferences.workDates.includes(key) ||
    (date.getDay() !== 0 && date.getDay() !== 6);
}

export function activeToday(preferences, pausedUntil, now = Date.now()) {
  return !(pausedUntil > now) && allowedDate(preferences, new Date(now));
}

// Preserve the first entry for the popup. Compare real local instants so the
// spring DST jump can reorder or merge times without duplicating a task.
function slots(preferences, day) {
  if (!allowedDate(preferences, day)) return [];
  return preferences.times.map(time => scheduledTimeToday(time, day)).sort((a, b) => a - b);
}

function nextSlot(preferences, pausedUntil, now) {
  const start = Math.max(now + 1, pausedUntil);
  const day = new Date(start);
  day.setHours(12, 0, 0, 0);
  // With up to 100 exceptions, even 100 consecutive skipped weekdays fit.
  for (let i = 0; i < 160; i++) {
    const slot = slots(preferences, day).find(time => time >= start);
    if (slot !== undefined) return slot;
    day.setDate(day.getDate() + 1);
  }
  throw new Error('找不到可用的同步日期，请检查时间设置。');
}

export function syncPlan(preferences, pausedUntil = 0, lastRun, now = Date.now()) {
  const active = activeToday(preferences, pausedUntil, now);
  // Keep the expired pause boundary until the next settings change so a
  // browser that slept past resume never replays a slot inside the pause.
  const slot = active ? slots(preferences, new Date(now)).filter(at => at >= pausedUntil && at <= now).at(-1) : undefined;
  const next = nextSlot(preferences, pausedUntil, now);
  const attempted = slot !== undefined && (lastRun?.slotAt ?? lastRun?.at ?? -Infinity) >= slot;
  const failed = attempted && lastRun.status === 'error';
  const waiting = Boolean(failed && lastRun.waitingForLogin);
  const retryAt = failed && !waiting && !lastRun.unconfirmed && (lastRun.retries ?? 0) <= 3
    ? lastRun.at + 30 * 60_000 : Infinity;
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const retry = retryAt < next && retryAt < midnight.getTime();
  const due = slot !== undefined && (!attempted || (retry && retryAt <= now));
  // A long read can cross the next slot after the previous alarm was
  // consumed. Schedule a prompt catch-up instead of silently losing the slot.
  const alarmAt = due ? Math.min(now + 30_000, next) : retry ? retryAt : next;
  return { active, slot, next, failed, waiting, due, alarmAt };
}
