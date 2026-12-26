// SPDX-License-Identifier: GPL-3.0-only

import { readFeishuAccount, prepareFeishuWrite } from './feishu.mjs';
import { readNeteaseAccount, readRecentSong, readSongCover } from './netease.mjs';
import { normalizeSongId } from './cover.mjs';
import { formatSignature } from './signature.mjs';
import {
  defaultSyncTime, scheduledTimeToday, nextSyncTime, normalizeSyncTime,
} from './schedule.mjs';
import {
  healthAlarm, cookieAlarm, checkDueAt, scheduleHealth, stopHealth, restoreBadge,
  openLogin, continueLoginChecks, cookieChanged, scheduleRecovery, listenForNotifications, observeMusic,
} from './session.mjs';

const alarmName = 'daily-signature-sync';
const legacyAlarmNames = ['daily-hong-kong-sync', 'daily-10-hong-kong'];
const retryDelayMs = 30 * 60 * 1000;
const maxRetryAttempts = 3;
const store = chrome.storage.local;
let active;
let alarmRefresh;
const pendingReads = new Map();
const pendingCovers = new Map();
let coverGeneration = 0;

function desiredAlarmTime(syncTime, lastRun, now) {
  const daily = nextSyncTime(syncTime, now);
  const scheduledToday = scheduledTimeToday(syncTime, now);
  const failedToday = lastRun?.status === 'error' && Number(lastRun.at ?? 0) >= scheduledToday;
  if (!failedToday || lastRun.waitingForLogin || lastRun.unconfirmed || Number(lastRun.retries ?? 0) > maxRetryAttempts) return daily;
  const retryAt = Number(lastRun.at) + retryDelayMs;
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  // A retry that spills into tomorrow is unnecessary; the daily alarm covers it.
  return retryAt <= endOfToday.getTime() && retryAt < daily ? retryAt : daily;
}

async function ensureAlarm() {
  for (const name of legacyAlarmNames) await chrome.alarms.clear(name);
  const { autoSync, binding, syncTime = defaultSyncTime, timeZone, lastRun } =
    await store.get(['autoSync', 'binding', 'syncTime', 'timeZone', 'lastRun']);
  if (timeZone !== undefined) await store.remove('timeZone');
  if (!autoSync || !binding) {
    await chrome.alarms.clear(alarmName);
    await stopHealth();
    return;
  }
  const now = Date.now();
  const existing = await chrome.alarms.get(alarmName);
  const existingTime = existing?.scheduledTime ?? existing?.when;
  const desired = desiredAlarmTime(syncTime, lastRun, now);
  const overdue = typeof existingTime === 'number' && existingTime <= now;
  const ranSinceExisting = Boolean(existing) && Number(lastRun?.at ?? 0) >= existingTime;
  // A due alarm that has not produced a run yet may have been delayed by Chrome.
  // Replacing it would silently skip the current day's sync, so leave it to fire.
  const pendingDue = overdue && existingTime >= scheduledTimeToday(syncTime, now) && !ranSinceExisting;
  if (!existing || timeZone !== undefined || (!pendingDue && existingTime !== desired)) {
    await chrome.alarms.create(alarmName, { when: desired });
  }
  await scheduleHealth(syncTime);
}

function runScheduled(trigger) {
  // All wakeups use the same queue. Re-read settings and lastRun inside it.
  return enqueue(async () => {
    try {
      const { autoSync, binding, syncTime = defaultSyncTime, lastRun, musicHealth } =
        await store.get(['autoSync', 'binding', 'syncTime', 'lastRun', 'musicHealth']);
      if (!autoSync || !binding) return;
      const now = Date.now();
      const today = scheduledTimeToday(syncTime, now);
      const attempted = Number(lastRun?.at ?? 0) >= today;
      const failed = attempted && lastRun.status === 'error';
      const waiting = failed && lastRun.waitingForLogin;
      const retry = failed && !waiting && !lastRun.unconfirmed && Number(lastRun.retries ?? 0) <= maxRetryAttempts &&
        now >= lastRun.at + retryDelayMs;
      const due = now >= today && (!attempted || retry);
      const check = trigger === cookieAlarm || now >= checkDueAt(syncTime, musicHealth, now);
      if (due && (trigger === alarmName || trigger === 'startup')) {
        await handle('sync', { automatic: true });
      } else if (check || (waiting && trigger === 'startup')) {
        // Skip only a preflight overlapping a pending daily alarm. Tomorrow's
        // alarm is no reason to skip today's independent health checks.
        if (due && trigger === healthAlarm) {
          const daily = await chrome.alarms.get(alarmName);
          if ((daily?.scheduledTime ?? daily?.when) <= now) return;
        }
        // A preflight must never change the signature. Only resume a daily run
        // that was actually blocked by the music account earlier today.
        if (waiting && now >= today) {
          await handle('sync', { automatic: true });
        } else {
          await observeMusic(trigger === cookieAlarm ? 'cookie' : 'check',
            async () => ({ account: await readNeteaseAccount() }));
        }
      }
    } finally {
      await ensureAlarm();
      if (trigger === cookieAlarm) await continueLoginChecks();
    }
  });
}

async function readSongSnapshot(source = 'preview', previewId) {
  const { account, song } = await observeMusic(source, readRecentSong, previewId);
  const { artwork } = await store.get('artwork');
  const snapshot = {
    account, signature: song === null ? null : formatSignature(song),
    songId: song?.id ?? null,
    coverUrl: song?.coverUrl ?? (song?.id && artwork?.songId === song.id ? artwork.coverUrl : null), at: Date.now(),
  };
  await store.set({ neteaseAccount: account, songSnapshot: snapshot });
  return snapshot;
}

function requireAccount(profile, binding) {
  if (profile.id !== binding.accountId) {
    throw Object.assign(new Error('当前飞书账号与已绑定账号不同。'), { code: 'FEISHU_ACCOUNT_CHANGED' });
  }
}

async function bind(account, replace = false) {
  const existing = (await store.get('binding')).binding;
  if (existing && !replace) throw new Error('扩展已绑定一个飞书账号，请先核对后再改绑。');
  const profile = await readFeishuAccount();
  if (profile.id !== account?.id || profile.name !== account?.name) {
    throw new Error('飞书账号已变化，请重新检查后再绑定。');
  }
  const sameAccount = existing?.accountId === profile.id;
  if (existing && !sameAccount) {
    await store.set({ autoSync: false });
    await store.remove(['lastRun', 'lastSync']);
    await stopHealth();
    await chrome.alarms.clear(alarmName);
  }
  await store.set({ binding: {
    accountId: profile.id,
    accountName: profile.name,
    lastSyncedSignature: sameAccount ? existing.lastSyncedSignature ?? null : null,
  } });
  return {
    status: existing && !sameAccount ? 'rebound' : 'bound',
    name: profile.name,
    accountId: profile.id,
    autoSync: existing && !sameAccount ? false : Boolean((await store.get('autoSync')).autoSync),
  };
}

async function unbind() {
  // An artwork request may finish after the user has cleared their data.
  coverGeneration++;
  pendingCovers.clear();
  await store.remove(['binding', 'autoSync', 'lastRun', 'lastSync', 'neteaseAccount', 'songSnapshot', 'artwork']);
  await chrome.storage.session.remove(['checkedAccount', 'checkError']);
  await chrome.alarms.clear(alarmName);
  await stopHealth();
  await store.remove('musicLog');
  return { status: 'unbound' };
}

function requirePreview(id, account, snapshot, pinnedId) {
  if (!id || id !== account?.id || id !== snapshot?.account?.id || (pinnedId && id !== pinnedId)) {
    throw Object.assign(new Error('请先刷新网易云并核对账号。'), { code: 'PREVIEW_REQUIRED' });
  }
}

async function sync(binding, automatic, previewId) {
  if (!binding) throw new Error('请先检查并绑定你的飞书账号。');
  const snapshot = await readSongSnapshot(automatic ? 'daily' : 'manual', previewId);
  const target = snapshot.signature;
  if (target === null) return { status: 'no-song' };
  const artwork = {
    ...(snapshot.songId ? { songId: snapshot.songId } : {}),
    ...(snapshot.coverUrl ? { coverUrl: snapshot.coverUrl } : {}),
  };
  const { account, submit } = await prepareFeishuWrite();
  requireAccount(account, binding);
  // The user may have edited their signature in Feishu since the last sync.
  if (automatic && !binding.pending && target === binding.lastSyncedSignature) {
    return { status: 'unchanged', signature: target, ...artwork };
  }
  await store.set({ binding: { ...binding, pending: true } });
  await submit(target);
  const { pending, ...state } = binding;
  await store.set({ binding: { ...state, lastSyncedSignature: target } });
  return { status: 'updated', signature: target, ...artwork };
}

async function handle(action, message = {}) {
  const { binding, autoSync, syncTime = defaultSyncTime, lastRun, neteaseAccount, songSnapshot, artwork, musicSourceId } =
    await store.get(['binding', 'autoSync', 'syncTime', 'lastRun', 'neteaseAccount', 'songSnapshot', 'artwork', 'musicSourceId']);
  switch (action) {
    case 'status':
      return { name: binding?.accountName,
        binding: binding ? { accountId: binding.accountId, accountName: binding.accountName } : null,
        autoSync: Boolean(autoSync), syncTime, lastRun, neteaseAccount,
        songSnapshot: songSnapshot && !songSnapshot.coverUrl && songSnapshot.songId && artwork?.songId === songSnapshot.songId
          ? { ...songSnapshot, coverUrl: artwork.coverUrl } : songSnapshot };
    case 'check':
      return readFeishuAccount();
    case 'bind':
      return bind(message.account, message.replace === true);
    case 'unbind':
      return unbind();
    case 'preview':
      try {
        const result = await readSongSnapshot();
        if (autoSync && binding && lastRun?.waitingForLogin && lastRun.at >= scheduledTimeToday(syncTime)) {
          // Recover even if the browser missed the login cookie event.
          await scheduleRecovery();
        }
        return result;
      } finally {
        refreshAlarm().catch(reportFailure);
      }
    case 'neteaseLogin':
      await openLogin();
      return { opened: true };
    case 'feishuLogin':
      await chrome.tabs.create({ url: 'https://www.feishu.cn/messenger/', active: true });
      return { opened: true };
    case 'schedule':
      if (!binding || typeof message.enabled !== 'boolean') throw new Error('请先绑定你的飞书账号。');
      {
        const time = normalizeSyncTime(message.time);
        const previous = await store.get(['musicSourceId', 'musicHealth', 'lastRun']);
        const settings = { autoSync: message.enabled, syncTime: time };
        if (message.enabled && !autoSync) {
          requirePreview(message.musicId, neteaseAccount, songSnapshot);
          settings.musicSourceId = message.musicId;
          // Enabling after today's time schedules the next run, even across
          // browser restarts. Never inherit an earlier failed day's retry.
          settings.lastRun = { status: 'scheduled', at: Date.now() };
        }
        await store.set(settings);
        try {
          await chrome.alarms.clear(alarmName);
          await ensureAlarm();
          if (!message.enabled) await store.remove('lastRun');
        } catch (error) {
          if (!lastRun) await store.remove('lastRun');
          await store.set({ autoSync: Boolean(autoSync), syncTime, ...previous });
          await chrome.alarms.clear(alarmName).catch(() => {});
          await ensureAlarm().catch(() => {});
          throw error;
        }
        return { autoSync: message.enabled, syncTime: time };
      }
    case 'sync':
      try {
        const automatic = Boolean(message.automatic);
        if (!automatic) requirePreview(message.musicId, neteaseAccount, songSnapshot, autoSync && musicSourceId);
        const result = await sync(binding, automatic, message.musicId);
        const lastSync = { at: Date.now(), status: result.status, automatic };
        await store.set({ lastSync, ...(autoSync ? { lastRun: lastSync } : {}) });
        return result;
      } catch (error) {
        // A failed manual click must not queue a future automatic write or
        // replace a pending daily recovery with an unrelated retry.
        const now = Date.now();
        const unconfirmed = error.code === 'FEISHU_UNCONFIRMED';
        const lastSync = {
          status: 'error', at: now, automatic: Boolean(message.automatic),
          reason: error.musicFailure ?? (unconfirmed ? 'unconfirmed' :
            error.code === 'PREVIEW_REQUIRED' ? 'preview' : 'feishu'),
        };
        if (!message.automatic) {
          // Do not replay a previous daily failure after an ambiguous manual PUT.
          if (unconfirmed && autoSync && lastRun?.status === 'error') {
            await store.set({ lastSync, lastRun: {
              status: 'error', at: now, unconfirmed: true,
            } });
          } else {
            await store.set({ lastSync });
          }
          throw error;
        }
        const failedToday = lastRun?.status === 'error' &&
          Number(lastRun.at ?? 0) >= scheduledTimeToday(syncTime, now);
        const waitingForLogin = ['NETEASE_LOGIN_REQUIRED', 'NETEASE_ACCOUNT_CHANGED'].includes(error.code);
        const messageText = error.code === 'FEISHU_ACCOUNT_CHANGED'
          ? '当前飞书账号与已绑定账号不同。' : '请核对飞书账号和签名。';
        await store.set({ lastSync, lastRun: {
          status: 'error', at: now, waitingForLogin, unconfirmed,
          ...(error.musicFailure ? { musicFailure: error.musicFailure } : { message: messageText }),
          retries: waitingForLogin ? 0 : failedToday ? Number(lastRun.retries ?? 0) + 1 : 1,
        } });
        throw error;
      } finally {
        await restoreBadge().catch(reportFailure);
      }
    default:
      throw new Error('无法识别该操作。');
  }
}

function enqueue(task, waitForReads = true) {
  const blockers = [active, ...(waitForReads ? pendingReads.values() : [])];
  const request = Promise.allSettled(blockers)
    .then(task)
    .finally(() => {
      // An older request must not unlock a newer request queued behind it.
      if (active === request) active = undefined;
    });
  active = request;
  return request;
}

function refreshAlarm() {
  if (!alarmRefresh) {
    alarmRefresh = enqueue(ensureAlarm, false).finally(() => { alarmRefresh = undefined; });
  }
  return alarmRefresh;
}

async function artworkFor(value, force = false) {
  const songId = normalizeSongId(value);
  if (!songId) return { songId: null, coverUrl: null };
  const { artwork } = await store.get('artwork');
  if (!force && artwork?.songId === songId && artwork.coverUrl) return artwork;
  if (!pendingCovers.has(songId)) {
    const generation = coverGeneration;
    const request = readSongCover(songId).then(async coverUrl => {
      const result = { songId, coverUrl };
      // A separate cache avoids replacing a newer song snapshot with a late
      // artwork response. Only matching song IDs are combined for display.
      if (coverUrl && generation === coverGeneration) await store.set({ artwork: result });
      return result;
    }).finally(() => { if (generation === coverGeneration) pendingCovers.delete(songId); });
    pendingCovers.set(songId, request);
  }
  return pendingCovers.get(songId);
}

function run(action, message) {
  if (action === 'cover') return artworkFor(message?.songId, message?.force === true);
  if (action === 'neteaseLogin' || action === 'feishuLogin') return handle(action, message);
  // Each service has its own temporary cookie rule. Read one service at a time,
  // but let NetEase and Feishu refresh independently and share in-flight reads.
  if (action === 'status') {
    // The popup can show its cached data even while a scheduled sync is running.
    // Alarm reconciliation stays in the write queue and cannot delay this read.
    refreshAlarm().catch(reportFailure);
    return handle(action, message);
  }
  if (action === 'preview' || action === 'check') {
    if (active) return active.catch(() => {}).then(() => run(action, message));
    if (!pendingReads.has(action)) {
      const request = handle(action, message).finally(() => { pendingReads.delete(action); });
      pendingReads.set(action, request);
    }
    return pendingReads.get(action);
  }
  // Network/account writes wait for reads so cookie rules cannot change beneath
  // a refresh. Scheduling only touches local settings and can finish immediately.
  return enqueue(async () => {
    try {
      return await handle(action, action === 'sync' ? { musicId: message?.musicId } : message);
    } finally {
      if (action === 'sync') await ensureAlarm().catch(reportFailure);
    }
  }, action !== 'schedule');
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  run(message?.action, message).then(
    result => reply({ ok: true, result }),
    error => reply({ ok: false, message: error.message, ...(error.code ? { code: error.code } : {}),
      ...(error.changedAccount ? { changedAccount: error.changedAccount } : {}) }),
  );
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => {
  if ([alarmName, healthAlarm, cookieAlarm].includes(alarm.name)) {
    return runScheduled(alarm.name).catch(reportFailure);
  }
});
function reportFailure(error) {
  console.warn('后台检查或同步未完成', error.code ?? 'unavailable');
}
chrome.cookies.onChanged.addListener(change => cookieChanged(change).catch(reportFailure));
chrome.runtime.onStartup.addListener(() => runScheduled('startup').catch(reportFailure));
chrome.runtime.onInstalled.addListener(() => runScheduled('startup').catch(reportFailure));
listenForNotifications();
refreshAlarm().then(restoreBadge).catch(reportFailure);
