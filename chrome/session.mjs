// SPDX-License-Identifier: GPL-3.0-only

import { accountChanged, openNeteaseLogin } from './netease.mjs';
import { activeToday } from './schedule.mjs';
import { preferencesOf } from './preferences.mjs';
import { updateVersion } from './updates.mjs';

function monitoring(state) {
  return state.autoSync && state.binding && activeToday(preferencesOf(state), state.pausedUntil);
}

const monitorKeys = ['autoSync', 'binding', 'preferences', 'pausedUntil'];

const store = chrome.storage.local;
export const healthAlarm = 'netease-health';
export const cookieAlarm = 'netease-cookie-check';
const notificationId = 'netease-login';
const sixHours = 6 * 60 * 60_000;
const halfHour = 30 * 60_000;
const labels = {
  login: ['!', '#C52F3B', '请重新登录网易云音乐'],
  changed: ['!', '#C52F3B', '网易云账号已切换，请登录原账号以恢复同步'],
  temporary: ['…', '#B36200', '暂时无法读取网易云，请稍后刷新'],
  sync: ['!', '#C52F3B', '上次每日同步未完成，点击查看原因'],
  uncertain: ['!', '#C52F3B', '无法确认同步结果，请先在飞书核对签名'],
  update: ['↑', '#2563EB', '有新版本，点击查看更新'],
  ok: ['', '', '网易云听歌同步飞书签名'],
};

async function badge(state) {
  const [text, color, title] = labels[state];
  if (color) await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
  await chrome.action.setBadgeText({ text });
}

async function canNotify() {
  return chrome.permissions.contains({ permissions: ['notifications'] });
}

async function display(health, enabled) {
  const state = enabled ? health?.state ?? 'ok' : 'ok';
  await restoreBadge();
  if (!(await canNotify())) return;
  if (state !== 'login') {
    await chrome.notifications.clear(notificationId);
  } else if (!health.notified) {
    await chrome.notifications.create(notificationId, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title: '网易云音乐需要重新登录',
      message: '点击打开网易云网页版。登录原账号后，插件会自动检查，尝试补上今天错过的同步。',
    });
    await store.set({ musicHealth: { ...health, notified: true } });
  }
}

// Optional APIs may first become available while this worker is running.
export function listenForNotifications() {
  function clicked(id) {
    if (id === notificationId) return openLogin();
  }
  function register() {
    const event = chrome.notifications?.onClicked;
    if (event && !event.hasListener(clicked)) event.addListener(clicked);
  }
  register();
  chrome.permissions.onAdded.addListener(register);
}

export function checkDueAt(nextSlot, health, now) {
  const interval = health?.state === 'temporary' && health.failures <= 3 ? halfHour : sixHours;
  const last = Math.min(health?.at ?? 0, now);
  const preflight = nextSlot - 15 * 60_000;
  return Math.min(last + interval, last < preflight ? preflight : Infinity);
}

export async function scheduleHealth(nextSlot) {
  const { musicHealth } = await store.get('musicHealth');
  const now = Date.now();
  const due = checkDueAt(nextSlot, musicHealth, now);
  const alarm = await chrome.alarms.get(healthAlarm);
  const existing = alarm?.scheduledTime ?? alarm?.when;
  // Never keep postponing an overdue check when the popup is reopened.
  if (existing === due || (due <= now && existing <= now + 30_000)) return;
  await chrome.alarms.create(healthAlarm, { when: Math.max(now + 30_000, due) });
}

export async function stopHealth(keepSource = false) {
  await Promise.all([chrome.alarms.clear(healthAlarm), chrome.alarms.clear(cookieAlarm)]);
  await store.remove(keepSource ? ['musicHealth'] : ['musicSourceId', 'musicHealth']);
  await chrome.storage.session.remove('loginChecks');
  await display(null, false).catch(() => {});
}

// Music and release requests finish independently. Serialize the three
// action API calls so a late update cannot overwrite a login warning.
let badgeQueue = Promise.resolve();
export function restoreBadge() {
  badgeQueue = badgeQueue.catch(() => {}).then(refreshBadge);
  return badgeQueue;
}

async function refreshBadge() {
  const settings = await store.get([...monitorKeys, 'musicHealth', 'lastRun', 'extensionUpdates']);
  const { musicHealth, lastRun } = settings;
  let state = 'ok';
  if (monitoring(settings)) {
    state = musicHealth?.state ?? 'ok';
    if (state === 'ok' && lastRun?.status === 'error') {
      state = lastRun.unconfirmed ? 'uncertain' : 'sync';
    }
  }
  if (state === 'ok' && updateVersion(settings.extensionUpdates)) state = 'update';
  await badge(state).catch(() => {});
}

export async function cookieChanged({ cookie, removed, cause }) {
  if (cookie.name !== 'MUSIC_U' || !/^\.?music\.163\.com$/i.test(cookie.domain) ||
      (removed && cause === 'overwrite')) return;
  // A successful account probe can itself rotate MUSIC_U. Do not let each
  // rotation start a new probe. Expirations still get checked promptly.
  if (!removed) {
    const { musicHealth } = await store.get('musicHealth');
    if (musicHealth?.state === 'ok') return;
  }
  return scheduleRecovery();
}

// HTTPS host permissions do not expose every cookie change event. After the
// user opens the login page, check at about 30s, 2min and 5min at most.
export async function openLogin() {
  await openNeteaseLogin();
  if (!monitoring(await store.get(monitorKeys))) return;
  await chrome.storage.session.set({ loginChecks: 2 });
  await scheduleRecovery();
}

export async function continueLoginChecks() {
  const { loginChecks } = await chrome.storage.session.get('loginChecks');
  if (!loginChecks) return;
  const state = await store.get([...monitorKeys, 'musicHealth']);
  if (!monitoring(state) || !['login', 'changed', 'temporary'].includes(state.musicHealth?.state)) {
    await chrome.storage.session.remove('loginChecks');
    return;
  }
  await chrome.storage.session.set({ loginChecks: loginChecks - 1 });
  await scheduleRecovery(loginChecks === 2 ? 1.5 : 3);
}

export async function scheduleRecovery(delayInMinutes = 0.5) {
  if (!monitoring(await store.get(monitorKeys))) return;
  const existing = await chrome.alarms.get(cookieAlarm);
  // A real login can bring a later fallback forward. Never postpone a check.
  if (existing && (existing.scheduledTime ?? 0) <= Date.now() + delayInMinutes * 60_000) return;
  await chrome.alarms.create(cookieAlarm, { delayInMinutes });
}

function failureType(error) {
  switch (error?.code) {
    case 'NETEASE_LOGIN_REQUIRED': return 'login';
    case 'NETEASE_ACCOUNT_CHANGED': return 'changed';
    case 'NETEASE_RESTRICTED': return 'restricted';
    case 'NETEASE_UNVERIFIED': return 'unverified';
    default: return 'unavailable';
  }
}

export async function observeMusic(source, read, previewId) {
  let result;
  let error;
  try {
    const { autoSync, musicSourceId, neteaseAccount } =
      await store.get(['autoSync', 'musicSourceId', 'neteaseAccount']);
    const expected = autoSync ? musicSourceId ?? neteaseAccount?.id : previewId;
    if (autoSync && !expected) throw new Error('请关闭每日同步，刷新网易云账号后重新开启。');
    result = await read(expected);
  } catch (failure) {
    error = failure;
  }
  const settings = await store.get([...monitorKeys, 'musicHealth', 'musicSourceId', 'neteaseAccount', 'musicLog']);
  const { autoSync, binding, musicHealth, musicSourceId, neteaseAccount, musicLog = [] } = settings;
  const enabled = Boolean(autoSync && binding);
  const account = result?.account ?? error?.changedAccount;
  // Migrate the last known account before a confirmed logout clears its cache.
  const expected = musicSourceId ?? neteaseAccount?.id;
  const updates = {};
  if (enabled && expected) {
    updates.musicSourceId = expected;
    if (account && account.id !== expected) error = accountChanged(account);
  }
  if (!enabled && error?.code === 'NETEASE_ACCOUNT_CHANGED') {
    error.message = '网易云账号已切换，未写入飞书。请刷新网易云并核对账号后再同步。';
  }
  const reason = error ? failureType(error) : 'ok';
  const state = ['ok', 'login', 'changed'].includes(reason) ? reason : 'temporary';
  const at = Date.now();
  if (state === 'login' || state === 'changed' || (account && account.id !== neteaseAccount?.id)) {
    await store.remove(['neteaseAccount', 'songSnapshot', 'artwork']);
  }
  if (account) updates.neteaseAccount = account;
  // Only fixed categories and timestamps enter the diagnostic ring.
  updates.musicLog = [...musicLog.slice(-19), { at, source, reason }];
  if (monitoring(settings)) {
    updates.musicHealth = {
      at, state,
      failures: state === 'temporary' ? (musicHealth?.failures ?? 0) + 1 : 0,
      notified: Boolean(musicHealth?.notified && state !== 'ok'),
    };
  }
  await store.set(updates);
  if (updates.musicHealth) await display(updates.musicHealth, true).catch(() => {});
  if (error) {
    error.musicFailure = reason;
    throw error;
  }
  return result;
}
