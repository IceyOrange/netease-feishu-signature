// SPDX-License-Identifier: GPL-3.0-only

import { defaultSyncTime, normalizeSyncTime } from './schedule.mjs';
import { defaultTemplate, normalizeTemplate } from './signature.mjs';

export function normalizeDates(values) {
  if (!Array.isArray(values) || values.length > 100) throw new Error('每组最多填写 100 个日期。');
  for (const value of values) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
      throw new Error('请填写有效的日期，例如 2027-01-01。');
    }
  }
  return [...new Set(values)].sort();
}

export function normalizePreferences(value) {
  const { times, weekdaysOnly, maxAgeHours, template } = value ?? {};
  if (!Array.isArray(times) || times.length < 1 || times.length > 6) {
    throw new Error('请设置 1 至 6 个同步时间。');
  }
  const normalized = times.map(normalizeSyncTime);
  if (new Set(normalized).size !== times.length) throw new Error('同步时间不能重复。');
  if (typeof weekdaysOnly !== 'boolean' || ![0, 24, 72, 168].includes(maxAgeHours)) {
    throw new Error('请重新选择工作日和歌曲的时间范围。');
  }
  const skipDates = normalizeDates(value.skipDates);
  const workDates = normalizeDates(value.workDates);
  if (skipDates.some(date => workDates.includes(date))) throw new Error('同一天不能既是休假日又是补班日。');
  return { times: normalized, weekdaysOnly, skipDates, workDates, maxAgeHours, template: normalizeTemplate(template) };
}

export function preferencesOf(state) {
  return state.preferences ?? {
    times: [state.syncTime ?? defaultSyncTime], weekdaysOnly: false,
    skipDates: [], workDates: [], maxAgeHours: 0, template: defaultTemplate,
  };
}

export function resumeTime(days, now = Date.now()) {
  if (![0, 1, 3, 7].includes(days)) throw new Error('请选择暂停 1、3 或 7 天。');
  if (!days) return 0;
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return date.getTime();
}
