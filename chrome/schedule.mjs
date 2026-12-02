// SPDX-License-Identifier: GPL-3.0-only

export const defaultSyncTime = '09:30';

export function normalizeSyncTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value ?? '');
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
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
  const today = scheduledTimeToday(value, now);
  if (today > now) return today;
  const [hour, minute] = normalizeSyncTime(value).split(':').map(Number);
  // Advance the local calendar date, not 24 hours: the computer handles DST.
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(hour, minute, 0, 0);
  return tomorrow.getTime();
}
