// SPDX-License-Identifier: GPL-3.0-only

import { defaultSyncTime } from './schedule.mjs';
import { normalizeCoverUrl, normalizeSongId } from './cover.mjs';

const byId = id => document.getElementById(id);
const controls = Array.from(document.querySelectorAll('button, input'));
let checkedAccount;
let bound = false;
let bindingId;
let bindingReady = false;
let musicId;
let hasSong = false;
let revision = 0;
let pausedUntil = 0;
let preferences;
let ageHint = '';
let busy = false;
let initializing = true;
let checking = false;
let actionVersion = 0;
let savedSchedule = { enabled: false, time: defaultSyncTime };
let expectedCoverUrl = null;
let currentSongId = null;
let coverRevision = 0;
const coverLookups = new Map();
const failedCovers = new Set();

byId('cover').addEventListener('load', () => {
  const cover = byId('cover');
  if (cover.complete && cover.src === expectedCoverUrl && cover.naturalWidth > 0) {
    cover.hidden = false;
    byId('coverFrame').title = '专辑封面';
  }
});
byId('cover').addEventListener('error', () => {
  byId('cover').hidden = true;
  byId('coverFrame').title = '封面暂时无法加载';
  if (expectedCoverUrl) {
    failedCovers.add(expectedCoverUrl);
    lookupCover(true);
  }
});

function applyCover(value) {
  const cover = byId('cover');
  const url = normalizeCoverUrl(value);
  if (url === expectedCoverUrl && url && (!cover.complete || cover.naturalWidth > 0)) {
    if (cover.complete && cover.naturalWidth > 0) cover.hidden = false;
    return;
  }
  expectedCoverUrl = url;
  cover.hidden = true;
  if (url) cover.src = url;
  else cover.removeAttribute('src');
}

function lookupCover(force = false) {
  const songId = currentSongId;
  const revision = coverRevision;
  if (!songId) return;
  const key = songId + (force ? ':refresh' : '');
  if (!coverLookups.has(key)) coverLookups.set(key, send('cover', { songId, force }));
  coverLookups.get(key).then(result => {
    if (revision !== coverRevision || songId !== currentSongId) return;
    const url = normalizeCoverUrl(result?.coverUrl);
    if (url && !failedCovers.has(url)) applyCover(url);
    else byId('coverFrame').title = '暂未获得专辑封面';
  }).catch(() => {
    if (revision === coverRevision) byId('coverFrame').title = '封面暂时无法加载，不影响签名同步。';
  });
}

function songCover(signature, value, songId) {
  currentSongId = signature ? normalizeSongId(songId) : null;
  coverRevision += 1;
  byId('coverFrame').hidden = !signature;
  const url = signature ? normalizeCoverUrl(value) : null;
  applyCover(url);
  if (signature && !url) lookupCover();
}

function status(message = '', isError = false) {
  byId('status').textContent = message;
  byId('status').classList.toggle('error', isError);
}

function accountStatus(id, name) {
  const element = byId(id);
  const connected = typeof name === 'string' && name.trim();
  element.textContent = connected ? name.trim() : '点击登录';
  element.classList.toggle('connected', Boolean(connected));
  element.title = connected ? name.trim() : '';
}

function songStatus(signature, emptyText = '暂无最近播放', coverUrl, songId) {
  hasSong = Boolean(signature);
  const element = byId('song');
  element.textContent = signature?.replace(/^🎵\s*/, '') ?? emptyText;
  element.title = signature ?? '';
  element.classList.toggle('has-song', Boolean(signature));
  songCover(signature, coverUrl, songId);
}

function showPreview({ account, signature, coverUrl, songId, age }) {
  ageHint = age === 'expired' ? '这首歌的播放时间超出了设置的范围，自动同步会跳过。仍可手动同步。'
    : age === 'unknown-time' ? '播放时间未知，自动同步会跳过。仍可手动同步。' : '';
  musicId = account.id;
  accountStatus('neteaseAccount', account.name);
  songStatus(signature, undefined, coverUrl, songId);
  updateControls();
}

async function send(action, fields) {
  const response = await chrome.runtime.sendMessage({ action, ...fields });
  if (!response?.ok) {
    const needsLogin = response?.code === 'NETEASE_LOGIN_REQUIRED';
    if (action === 'preview' || response?.code?.startsWith('NETEASE_') || response?.code === 'PREVIEW_REQUIRED') {
      musicId = undefined;
      byId('neteaseAccount').classList.toggle('connected', false);
    }
    if (response?.code === 'FEISHU_ACCOUNT_CHANGED') {
      bindingReady = false;
      byId('account').classList.toggle('connected', false);
    }
    if (response?.code === 'NETEASE_ACCOUNT_CHANGED') {
      accountStatus('neteaseAccount', response.changedAccount?.name);
      songStatus(null, '请核对账号');
    } else if (needsLogin) {
      accountStatus('neteaseAccount');
      songStatus(null, '登录后读取');
    }
    throw Object.assign(new Error(needsLogin
      ? '请点网易云下方的「点击登录」，在网页版登录后刷新账号。'
      : response?.message || '插件暂时无法连接，请关闭弹窗后重新打开。'), { code: response?.code });
  }
  return response.result;
}

function showPlan(state) {
  revision = state.revision ?? revision;
  preferences = state.preferences ?? preferences;
  pausedUntil = state.pausedUntil ?? 0;
  const timeHint = preferences?.times?.length > 1
    ? '这里只显示第一个同步时间。其他时间请在「设置」中修改。'
    : '每日同步时间，使用电脑本地时间';
  byId('syncTime').title = timeHint;
  byId('syncTime').setAttribute('aria-label', timeHint);
  byId('scheduleState').title = state.nextAt
    ? '下次同步 ' + new Date(state.nextAt).toLocaleString('zh-CN', { hour12: false }) : '';
}

function planLabel() {
  if (!byId('auto').checked) return '已关闭';
  if (pausedUntil > Date.now()) return '已暂停';
  const count = preferences?.times?.length ?? 1;
  if (preferences?.weekdaysOnly) return count > 1 ? '工作日 ' + count + ' 次' : '仅工作日';
  return count > 1 ? '每天 ' + count + ' 次' : '已开启';
}

function updateControls() {
  const blocked = busy || initializing;
  document.querySelector('main').setAttribute('aria-busy', String(blocked));
  for (const control of controls) control.disabled = blocked;
  for (const id of ['neteaseLogin', 'feishuLogin']) {
    byId(id).setAttribute('aria-disabled', String(blocked));
    byId(id).tabIndex = blocked ? -1 : 0;
  }
  // Turning off an existing schedule is a local operation, even while offline.
  const ready = bindingReady && Boolean(musicId);
  byId('auto').disabled = blocked || !(ready || (bound && savedSchedule.enabled));
  byId('syncTime').disabled = blocked || !ready;
  byId('sync').disabled = blocked || !ready || !hasSong;
  byId('check').disabled = blocked || checking;
  byId('unbind').disabled = blocked || !bound;
  byId('scheduleState').textContent = checking ? '核对账号中…' : !bindingReady
    ? bound ? '请检查飞书账号' : '绑定飞书后开启'
    : !musicId ? '请刷新网易云' : planLabel();
}

function showAccount(account) {
  checkedAccount = account;
  accountStatus('account', account.name);
  bindingReady = bound && account.id === bindingId;
  byId('pairing').hidden = bindingReady;
  byId('check').title = '刷新飞书账号';
  if (!bindingReady) {
    byId('current').textContent = bound
      ? '当前飞书账号与已绑定账号不同。可切回原账号，也可改绑。改绑会关闭每日同步。'
      : '同步会覆盖此账号的原签名。能看到签名的人也能看到你分享的歌曲。';
    byId('bind').textContent = bound ? '改绑为此账号' : '绑定此账号';
  }
  updateControls();
}

async function work(task) {
  if (busy) return;
  const focused = document.activeElement;
  actionVersion += 1;
  busy = true;
  updateControls();
  status();
  try {
    await task();
  } catch (error) {
    status(error.message, error.code !== 'NETEASE_LOGIN_REQUIRED');
  } finally {
    busy = false;
    updateControls();
    if (focused && document.activeElement === document.body && !focused.disabled && !focused.closest('[hidden]')) {
      focused.focus({ preventScroll: true });
    }
  }
}

for (const id of ['neteaseLogin', 'feishuLogin']) {
  byId(id).addEventListener('click', event => {
    event.preventDefault();
    if (busy || initializing) return;
    work(async () => {
      await send(id);
      status(id === 'neteaseLogin' && savedSchedule.enabled ? '登录原账号后，插件会自动检查。' : '登录后，请点账号旁的刷新按钮。');
    });
  });
}
byId('neteaseRefresh').addEventListener('click', () => work(async () => {
  coverLookups.clear();
  failedCovers.clear();
  showPreview(await send('preview'));
  status(ageHint);
}));
byId('check').addEventListener('click', () => work(async () => {
  checking = true;
  byId('pairing').hidden = true;
  bindingReady = false;
  checkedAccount = undefined;
  byId('account').classList.toggle('connected', false);
  updateControls();
  try {
    showAccount(await send('check'));
  } finally {
    checking = false;
    updateControls();
  }
}));
byId('settings').addEventListener('click', () => work(() => chrome.runtime.openOptionsPage()));
byId('bind').addEventListener('click', () => work(async () => {
  const result = await send('bind', { account: checkedAccount, replace: bound, bindingId });
  bound = true;
  bindingId = result.accountId;
  bindingReady = true;
  accountStatus('account', result.name);
  byId('pairing').hidden = true;
  if (!result.autoSync) byId('auto').checked = savedSchedule.enabled = false;
}));
byId('sync').addEventListener('click', () => work(async () => {
  const result = await send('sync', { musicId, bindingId, revision });
  if (result.status === 'updated' || result.status === 'unchanged') {
    songStatus(result.signature, undefined, result.coverUrl, result.songId);
  } else if (result.status === 'no-song') {
    songStatus(null);
  } else if (result.status === 'error') {
    status(result.message, true);
  }
}));
byId('unbind').addEventListener('click', () => {
  byId('unbindConfirm').hidden = false;
  byId('unbind').setAttribute('aria-expanded', 'true');
  byId('cancelUnbind').focus();
});
byId('cancelUnbind').addEventListener('click', () => {
  byId('unbindConfirm').hidden = true;
  byId('unbind').setAttribute('aria-expanded', 'false');
  byId('unbind').focus();
});
byId('confirmUnbind').addEventListener('click', () => work(async () => {
  await send('unbind', { bindingId });
  pausedUntil = 0;
  bound = false;
  bindingId = undefined;
  musicId = undefined;
  coverLookups.clear();
  failedCovers.clear();
  accountStatus('neteaseAccount');
  songStatus(null, '请刷新网易云');
  bindingReady = false;
  byId('auto').checked = savedSchedule.enabled = false;
  byId('unbindConfirm').hidden = true;
  byId('unbind').setAttribute('aria-expanded', 'false');
  if (checkedAccount) showAccount(checkedAccount);
  else {
    accountStatus('account');
    byId('pairing').hidden = true;
  }
}));

async function saveSchedule() {
  const schedule = {
    enabled: byId('auto').checked,
    time: byId('syncTime').value,
  };
  try {
    const saved = await send('schedule', { ...schedule, bindingId, revision, ...(schedule.enabled ? { musicId } : {}) });
    showPlan(saved);
    if (saved.syncTime) byId('syncTime').value = schedule.time = saved.syncTime;
    savedSchedule = schedule;
    if (!schedule.enabled && !musicId) status('每日同步已关闭。要使用新账号，请先刷新网易云。');
  } catch (error) {
    byId('auto').checked = savedSchedule.enabled;
    byId('syncTime').value = savedSchedule.time;
    throw error;
  }
}
for (const id of ['auto', 'syncTime']) {
  byId(id).addEventListener('change', () => work(saveSchedule));
}

async function initialize() {
  updateControls();
  let state;
  try {
    state = await send('status');
  } catch (error) {
    initializing = false;
    songStatus(null, '暂无法读取');
    status(error.message, true);
    updateControls();
    return;
  }
  showPlan(state);
  if (state.updateVersion) {
    byId('updateLink').textContent = '发现新版本 v' + state.updateVersion + '，查看更新 →';
    byId('updateLink').hidden = false;
  }
  bound = Boolean(state.binding?.accountId);
  bindingId = state.binding?.accountId;
  // Cached account names are for display only; writes still require a live check.
  bindingReady = false;
  accountStatus('account', state.binding?.accountName);
  accountStatus('neteaseAccount', state.neteaseAccount?.name);
  for (const id of ['account', 'neteaseAccount']) byId(id).classList.toggle('connected', false);
  byId('auto').checked = Boolean(state.autoSync);
  byId('syncTime').value = state.syncTime ?? defaultSyncTime;
  savedSchedule = { enabled: byId('auto').checked, time: byId('syncTime').value };
  const cached = state.songSnapshot;
  if (cached) {
    songStatus(cached.signature, undefined, cached.coverUrl, cached.songId);
    byId('song').title = cached.signature ? `${cached.signature}\n上次读取的歌曲，正在更新…` : '正在更新最近播放…';
  }

  initializing = false;
  checking = true;
  byId('song').setAttribute('aria-busy', 'true');
  updateControls();
  let previewError;
  let previewNeedsLogin = false;
  let checkError;
  let previousError = '';
  if (state.lastSync?.reason === 'unconfirmed' || (state.lastRun?.unconfirmed && state.lastSync?.status !== 'pending')) {
    previousError = '无法确认上次同步是否成功。请先在飞书核对签名，避免重复同步。';
  } else if (state.autoSync && state.lastRun?.status === 'error' && state.lastSync?.status !== 'pending') {
    previousError = state.lastRun.musicFailure ? '上次每日同步未完成。请在「设置」中查看网易云检查记录。'
      : '上次每日同步失败。' + (state.lastRun.message || '请核对飞书账号。');
  }
  const refreshVersion = actionVersion;
  const showRefreshError = () => {
    if (!busy && actionVersion === refreshVersion) {
      status(checkError || previewError || previousError || ageHint,
        Boolean(checkError || (previewError ? !previewNeedsLogin : previousError)));
    }
  };
  const preview = send('preview').then(showPreview).catch(error => {
    previewError = error.message;
    previewNeedsLogin = error.code === 'NETEASE_LOGIN_REQUIRED';
    if (previewNeedsLogin || error.code === 'NETEASE_ACCOUNT_CHANGED') return;
    if (!state.neteaseAccount) byId('neteaseAccount').textContent = '暂无法确认';
    if (!cached) songStatus(null, '暂无法读取');
    else byId('song').title = cached.signature ? `${cached.signature}\n这是上次读取的歌曲，本次更新失败。${error.message}` : error.message;
  }).finally(() => {
    byId('song').setAttribute('aria-busy', 'false');
    updateControls();
    showRefreshError();
  });
  const check = send('check').then(showAccount).catch(error => {
    bindingReady = false;
    checkError = error.message;
  }).finally(() => {
    checking = false;
    updateControls();
    showRefreshError();
  });
  await Promise.allSettled([preview, check]);
}

initialize();
