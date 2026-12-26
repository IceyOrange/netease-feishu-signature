// SPDX-License-Identifier: GPL-3.0-only

import { readFeishuAccount, prepareFeishuWrite } from './feishu.mjs';
import { readNeteaseAccount, readRecentSong, readSongCover } from './netease.mjs';
import { normalizeSongId } from './cover.mjs';
import { formatSignature, ageStatus } from './signature.mjs';
import { syncPlan } from './schedule.mjs';
import { preferencesOf } from './preferences.mjs';
import { changeSettings, requirePreview, requireRevision, settingsKeys, settingsView } from './settings.mjs';
import { checkUpdates, getUpdateState, scheduleUpdates, setAutoCheck, updateAlarm, updateVersion } from './updates.mjs';
import {
  healthAlarm, cookieAlarm, checkDueAt, scheduleHealth, stopHealth, restoreBadge,
  openLogin, continueLoginChecks, cookieChanged, scheduleRecovery, listenForNotifications, observeMusic,
} from './session.mjs';

const alarmName = 'daily-signature-sync';
const legacyAlarmNames = ['daily-hong-kong-sync', 'daily-10-hong-kong'];
const optionActions = new Set(['preferences', 'savePreferences', 'pause', 'updateState', 'checkUpdates', 'autoCheck']);
const pendingStops = new Set();
const store = chrome.storage.local;
let active;
let alarmRefresh;
const pendingReads = new Map();
const pendingCovers = new Map();
let coverGeneration = 0;

async function ensureAlarm() {
  for (const name of legacyAlarmNames) await chrome.alarms.clear(name);
  const state = await store.get([...settingsKeys, 'timeZone', 'neteaseAccount']);
  if (state.timeZone !== undefined) await store.remove('timeZone');
  if (!state.autoSync || !state.binding) {
    await chrome.alarms.clear(alarmName);
    await stopHealth();
    return;
  }
  if (!state.musicSourceId && state.neteaseAccount?.id) {
    await store.set({ musicSourceId: state.neteaseAccount.id });
  }
  const now = Date.now();
  const plan = syncPlan(preferencesOf(state), state.pausedUntil, state.lastRun, now);
  const existing = await chrome.alarms.get(alarmName);
  const when = existing?.scheduledTime ?? existing?.when;
  // Reopening the popup must not replace an overdue Chrome alarm with tomorrow's.
  const pending = plan.due && when >= plan.slot && when <= plan.alarmAt;
  if (!pending && when !== plan.alarmAt) await chrome.alarms.create(alarmName, { when: plan.alarmAt });
  if (plan.active) {
    await scheduleHealth(plan.next);
  } else {
    // Stop monitoring without losing the pinned source. Wake on an eligible
    // day, never during a pause or a whole day deliberately excluded by the user.
    await stopHealth(true);
    const midnight = new Date(plan.next);
    midnight.setHours(0, 0, 0, 0);
    const preflight = Math.max(plan.next - 15 * 60_000, midnight.getTime(), state.pausedUntil ?? 0);
    if (preflight < plan.next) await chrome.alarms.create(healthAlarm, { when: preflight });
  }
}

function runScheduled(trigger) {
  // All wakeups use the same queue. Re-read settings and lastRun inside it.
  return enqueue(async () => {
    try {
      const state = await store.get(settingsKeys);
      if (!state.autoSync || !state.binding) return;
      const now = Date.now();
      const plan = syncPlan(preferencesOf(state), state.pausedUntil, state.lastRun, now);
      if (!plan.active) return;
      const { due, waiting, slot } = plan;
      const check = trigger === cookieAlarm || now >= checkDueAt(plan.next, state.musicHealth, now);
      if (due && (trigger === alarmName || trigger === 'startup')) {
        await handle('sync', { automatic: true, slot });
      } else if (check || (waiting && trigger === 'startup')) {
        // Skip only a preflight overlapping a pending daily alarm. Tomorrow's
        // alarm is no reason to skip today's independent health checks.
        if (due && trigger === healthAlarm) {
          const daily = await chrome.alarms.get(alarmName);
          if ((daily?.scheduledTime ?? daily?.when) <= now) return;
        }
        // A preflight must never change the signature. Only resume a daily run
        // that was actually blocked by the music account earlier today.
        if (waiting) {
          await handle('sync', { automatic: true, slot });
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
  const state = await store.get(['artwork', 'preferences']);
  const { artwork } = state;
  const { template, maxAgeHours } = preferencesOf(state);
  const snapshot = {
    account, signature: song === null ? null : formatSignature(song, template),
    age: song ? ageStatus(song.playedAt, maxAgeHours) : null,
    songId: song?.id ?? null,
    coverUrl: song?.coverUrl ?? (song?.id && artwork?.songId === song.id ? artwork.coverUrl : null), at: Date.now(),
  };
  await store.set({ neteaseAccount: account, songSnapshot: snapshot });
  return snapshot;
}

function requireAccount(profile, binding) {
  if (profile.id !== binding.accountId) {
    throw Object.assign(new Error('当前飞书账号与已绑定账号不同。请切回原账号，或刷新飞书后改绑。'), { code: 'FEISHU_ACCOUNT_CHANGED' });
  }
}

async function bind(account, replace = false) {
  const existing = (await store.get('binding')).binding;
  if (existing && !replace) throw new Error('扩展已绑定一个飞书账号，请先核对后再改绑。');
  const profile = await readFeishuAccount();
  if (profile.id !== account?.id || profile.name !== account?.name) {
    throw new Error('飞书账号已变化，请刷新飞书并核对昵称后再绑定。');
  }
  const sameAccount = existing?.accountId === profile.id;
  if (existing && !sameAccount) {
    await store.set({ autoSync: false });
    await store.remove(['lastRun', 'lastSync', 'pausedUntil']);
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
  await store.remove(['binding', 'autoSync', 'lastRun', 'lastSync', 'neteaseAccount', 'songSnapshot', 'artwork', 'pausedUntil']);
  await chrome.storage.session.remove(['checkedAccount', 'checkError']);
  await chrome.alarms.clear(alarmName);
  await stopHealth();
  await store.remove('musicLog');
  return { status: 'unbound' };
}

function checkStop(automatic, state, slot) {
  const cancel = [...pendingStops].some(request => {
    if (request.action === 'pause') return automatic && request.revision === (state.settingsRevision ?? 0);
    return request.bindingId === state.binding.accountId && (automatic || request.action === 'unbind');
  });
  if (cancel || (automatic && syncPlan(preferencesOf(state), state.pausedUntil, state.lastRun).slot !== slot)) {
    throw Object.assign(new Error('同步已取消。'), { code: 'SYNC_CANCELLED' });
  }
}

async function sync(state, { automatic, musicId, slot }) {
  const { binding, autoSync } = state;
  if (!binding) throw new Error('请先检查并绑定你的飞书账号。');
  const snapshot = await readSongSnapshot(automatic ? 'daily' : 'manual', musicId);
  checkStop(automatic, state, slot);
  if (automatic && snapshot.age) return { status: snapshot.age };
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
  checkStop(automatic, state, slot);
  // Persist an ambiguous outcome *before* issuing PUT. A browser exit after
  // sending but before recording the response must never replay this slot.
  const at = Date.now();
  const update = { lastSync: { status: 'pending', at, automatic } };
  if (autoSync) update.lastRun = { status: 'error', at, unconfirmed: true, slotAt: slot ?? at };
  await store.set(update);
  await submit(target, () => checkStop(automatic, state, slot));
  return { status: 'updated', signature: target, ...artwork };
}

function handle(action, message) {
  // Installation holds this lock exclusively. Keep the shared lock through
  // the final storage write, including cancellation and unconfirmed results.
  const work = () => performAction(action, message);
  if (action === 'sync' && globalThis.navigator?.locks) {
    return navigator.locks.request('signature-extension-install', { mode: 'shared' }, work);
  }
  return work();
}

async function performAction(action, message = {}) {
  const state = await store.get([...settingsKeys, 'neteaseAccount', 'songSnapshot', 'artwork', 'lastSync', 'extensionUpdates']);
  const { binding, autoSync, lastRun, neteaseAccount, songSnapshot, artwork } = state;
  const automatic = Boolean(message.automatic);
  if (!automatic && (['sync', 'schedule', 'unbind'].includes(action) || (action === 'bind' && message.replace))) {
    if (!binding || message.bindingId !== binding.accountId) {
      throw Object.assign(new Error('飞书绑定已变化，请重新打开弹窗核对。'), { code: 'FEISHU_ACCOUNT_CHANGED' });
    }
    if (action === 'sync' || (action === 'schedule' && message.enabled)) requireRevision(message.revision, state);
  }
  switch (action) {
    case 'preferences':
      return settingsView(state);
    case 'savePreferences':
    case 'pause':
    case 'schedule':
      return changeSettings(state, message, ensureAlarm).finally(() => restoreBadge().catch(reportFailure));
    case 'status':
      return { name: binding?.accountName, updateVersion: updateVersion(state.extensionUpdates),
        binding: binding ? { accountId: binding.accountId, accountName: binding.accountName } : null,
        ...settingsView(state), syncTime: preferencesOf(state).times[0], lastRun, lastSync: state.lastSync, neteaseAccount,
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
        if (autoSync && binding && syncPlan(preferencesOf(state), state.pausedUntil, lastRun).waiting) {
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
    case 'sync':
      try {
        if (!automatic) requirePreview(message.musicId, state);
        const result = await sync(state, message);
        const lastSync = { at: Date.now(), status: result.status, automatic };
        const run = automatic ? { ...lastSync, slotAt: message.slot } : lastSync;
        const update = { lastSync, ...(autoSync ? { lastRun: run } : {}) };
        if (result.status === 'updated') {
          const { pending, ...bound } = binding;
          update.binding = { ...bound, lastSyncedSignature: result.signature };
        }
        await store.set(update).catch(error => {
          // If persisting a successful response fails, retain the pre-write
          // marker instead of scheduling a second submission.
          if (result.status === 'updated') {
            throw Object.assign(new Error('飞书已接受更新，但未能保存本机记录。请先在飞书核对签名。'),
              { code: 'FEISHU_UNCONFIRMED' });
          }
          throw error;
        });
        return result;
      } catch (error) {
        if (error.code === 'SYNC_CANCELLED') {
          if (lastRun) await store.set({ lastRun });
          else await store.remove('lastRun');
          await store.set({ lastSync: { status: 'cancelled', at: Date.now(), automatic } });
          return { status: 'cancelled' };
        }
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
          if (autoSync && (unconfirmed || lastRun)) {
            await store.set({ lastSync, lastRun: unconfirmed
              ? { status: 'error', at: now, unconfirmed: true } : lastRun });
          } else {
            if (autoSync) await store.remove('lastRun');
            await store.set({ lastSync });
          }
          throw error;
        }
        const failedSlot = lastRun?.status === 'error' && (lastRun.slotAt ?? lastRun.at) >= message.slot;
        const waitingForLogin = ['NETEASE_LOGIN_REQUIRED', 'NETEASE_ACCOUNT_CHANGED'].includes(error.code);
        const messageText = error.code === 'FEISHU_ACCOUNT_CHANGED'
          ? '当前飞书账号与已绑定账号不同。请切回原账号，或刷新飞书后改绑。' : '请刷新飞书账号并核对签名。';
        await store.set({ lastSync, lastRun: {
          status: 'error', at: now, slotAt: message.slot, waitingForLogin, unconfirmed,
          ...(error.musicFailure ? { musicFailure: error.musicFailure } : { message: messageText }),
          retries: waitingForLogin ? 0 : failedSlot ? Number(lastRun.retries ?? 0) + 1 : 1,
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
  const { artwork, neteaseAccount } = await store.get(['artwork', 'neteaseAccount']);
  if (!force && artwork?.songId === songId && artwork.coverUrl) return artwork;
  if (!pendingCovers.has(songId)) {
    const generation = coverGeneration;
    const request = readSongCover(songId).then(async coverUrl => {
      const result = { songId, coverUrl };
      // A separate cache avoids replacing a newer song snapshot with a late
      // artwork response. Only matching song IDs are combined for display.
      const current = (await store.get('neteaseAccount')).neteaseAccount;
      if (coverUrl && generation === coverGeneration && current?.id && current.id === neteaseAccount?.id) {
        await store.set({ artwork: result });
      }
      return result;
    }).finally(() => { if (generation === coverGeneration) pendingCovers.delete(songId); });
    pendingCovers.set(songId, request);
  }
  return pendingCovers.get(songId);
}

function showUpdateResult(request) {
  return request.finally(() => restoreBadge().catch(reportFailure));
}

function run(action, message) {
  // GitHub never needs a cookie rule or a place in the signature write queue.
  if (action === 'updateState') return getUpdateState();
  if (action === 'checkUpdates') return showUpdateResult(checkUpdates());
  if (action === 'autoCheck') return showUpdateResult(setAutoCheck(message.enabled));
  if (action === 'preferences') return handle(action, message);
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
  // Local edits share the write queue and revision checks, but need no cookie
  // rules. A slow account preview must not block saving or pausing a schedule.
  const localEdit = action === 'schedule' || action === 'savePreferences' || action === 'pause';
  return enqueue(async () => {
    try {
      return await handle(action, { ...message, automatic: false, slot: undefined });
    } finally {
      if (action === 'sync') await ensureAlarm().catch(reportFailure);
    }
  }, !localEdit);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const action = message?.action;
  const page = optionActions.has(action) ? 'options.html' : 'popup.html';
  if (sender.id !== chrome.runtime.id || sender.url?.split('#')[0] !== chrome.runtime.getURL(page)) return;
  if (action === 'unbind' || (action === 'pause' && [1, 3, 7].includes(message.days)) ||
      (action === 'schedule' && message.enabled === false)) pendingStops.add(message);
  run(action, message).finally(() => pendingStops.delete(message)).then(
    result => reply({ ok: true, result }),
    error => reply({ ok: false, message: error.message, ...(error.code ? { code: error.code } : {}),
      ...(error.changedAccount ? { changedAccount: error.changedAccount } : {}) }),
  );
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === updateAlarm) return showUpdateResult(scheduleUpdates()).catch(reportFailure);
  if ([alarmName, healthAlarm, cookieAlarm].includes(alarm.name)) {
    return runScheduled(alarm.name).catch(reportFailure);
  }
});
function reportFailure(error) {
  console.warn('后台检查或同步未完成', error.code ?? 'unavailable');
}
chrome.cookies.onChanged.addListener(change => cookieChanged(change).catch(reportFailure));
function startup() {
  showUpdateResult(scheduleUpdates()).catch(reportFailure);
  return runScheduled('startup').catch(reportFailure);
}
chrome.runtime.onStartup.addListener(startup);
chrome.runtime.onInstalled.addListener(startup);
listenForNotifications();
// A terminated worker cannot run its finally blocks. Remove both of this
// extension's temporary rules in the same queue before any new network reads.
enqueue(async () => {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1, 2] }).catch(reportFailure);
  const { lastSync } = await store.get('lastSync');
  if (lastSync?.status === 'pending') {
    await store.set({ lastSync: { ...lastSync, status: 'error', reason: 'unconfirmed' } });
  }
}).catch(reportFailure);
refreshAlarm().then(restoreBadge).catch(reportFailure);
showUpdateResult(scheduleUpdates()).catch(reportFailure);
