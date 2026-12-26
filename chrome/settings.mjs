// SPDX-License-Identifier: GPL-3.0-only

import { preferencesOf, normalizePreferences, resumeTime } from './preferences.mjs';
import { normalizeSyncTime, syncPlan } from './schedule.mjs';

const store = chrome.storage.local;
export const settingsKeys = [
  'preferences', 'settingsRevision', 'syncTime', 'pausedUntil', 'autoSync', 'lastRun',
  'binding', 'musicHealth', 'musicSourceId',
];

export function settingsView(state, now = Date.now()) {
  const preferences = preferencesOf(state);
  const autoSync = Boolean(state.binding && state.autoSync);
  const pausedUntil = autoSync && state.pausedUntil > now ? state.pausedUntil : 0;
  const revision = state.settingsRevision ?? 0;
  const plan = syncPlan(preferences, state.pausedUntil, state.lastRun, now);
  return { preferences, autoSync, pausedUntil, revision, nextAt: autoSync ? plan.alarmAt : 0 };
}

export function requirePreview(id, state) {
  if (!id || id !== state.neteaseAccount?.id || id !== state.songSnapshot?.account?.id ||
      (state.autoSync && state.musicSourceId && id !== state.musicSourceId)) {
    throw Object.assign(new Error('请先刷新网易云并核对账号。'), { code: 'PREVIEW_REQUIRED' });
  }
}

export function requireRevision(revision, state) {
  if (revision !== (state.settingsRevision ?? 0)) {
    throw new Error('同步设置已变更，请重新读取后再操作。');
  }
}

// All callers run in the background write queue. The options page cannot
// enable a schedule, change its bound identity or issue a signature write.
export async function changeSettings(state, message, ensureAlarm) {
  const { action, revision } = message;
  const current = preferencesOf(state);
  const now = Date.now();
  const changes = { settingsRevision: (state.settingsRevision ?? 0) + 1 };
  let reset = false;
  if (action === 'schedule') {
    if (!state.binding || typeof message.enabled !== 'boolean') throw new Error('请先绑定你的飞书账号。');
    const enabling = message.enabled && !state.autoSync;
    if (message.enabled) requirePreview(message.musicId, state);
    if (enabling) changes.musicSourceId = message.musicId;
    // A stale popup may still turn off automation without overwriting a newer time.
    const stale = revision !== (state.settingsRevision ?? 0);
    const time = stale && !message.enabled ? current.times[0] : normalizeSyncTime(message.time);
    if (current.times.slice(1).includes(time)) throw new Error('此时间已在同步设置中，请选择其他时间。');
    changes.syncTime = time;
    if (state.preferences) changes.preferences = { ...current, times: [time, ...current.times.slice(1)] };
    changes.autoSync = message.enabled;
    if (!message.enabled) changes.pausedUntil = 0;
    reset = enabling || time !== current.times[0];
  } else {
    requireRevision(revision, state);
    if (action === 'pause') {
      if (!state.autoSync || !state.binding) throw new Error('请先在弹窗中开启每日同步。');
      changes.pausedUntil = resumeTime(message.days, now);
      reset = true;
    } else {
      const prefs = normalizePreferences(message.preferences);
      changes.preferences = prefs;
      changes.syncTime = prefs.times[0];
      reset = ['times', 'weekdaysOnly', 'skipDates', 'workDates'].some(key =>
        JSON.stringify(current[key]) !== JSON.stringify(prefs[key]));
    }
  }
  // Do not backfill a newly added time, a paused slot or a previous retry.
  if (reset && (changes.autoSync ?? state.autoSync)) changes.lastRun = { status: 'scheduled', at: now };
  const keys = [...new Set([...Object.keys(changes), 'lastRun', 'musicSourceId', 'musicHealth'])];
  const before = Object.fromEntries(keys.filter(k => state[k] !== undefined).map(k => [k, state[k]]));
  await store.set(changes);
  try {
    if (changes.autoSync === false) await store.remove(['lastRun', 'pausedUntil']);
    await ensureAlarm();
  } catch (error) {
    await store.remove(keys.filter(key => state[key] === undefined));
    await store.set(before);
    await ensureAlarm().catch(() => {});
    throw error;
  }
  const saved = settingsView(await store.get(settingsKeys));
  return action === 'schedule' ? { ...saved, syncTime: saved.preferences.times[0] } : saved;
}
