// SPDX-License-Identifier: GPL-3.0-only

export const updateAlarm = 'github-release-check';
const repo = 'IceyOrange/netease-feishu-signature';
const assetName = 'netease-feishu-signature.zip';
const day = 24 * 60 * 60_000;
const retry = 3 * 60 * 60_000;
const unavailable = '暂时无法检查更新，请稍后重试。';
const invalid = '未找到可用的正式版安装包。';

function validVersion(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(value) &&
    value.split('.').every(part => Number(part) <= 65535);
}

export function newer(latest, current) {
  if (!validVersion(latest) || !validVersion(current)) return false;
  const installed = current.split('.').map(Number);
  const parts = latest.split('.').map(Number);
  const index = parts.findIndex((part, i) => part !== installed[i]);
  return index !== -1 && parts[index] > installed[index];
}

// Only version metadata is needed for a check. Never follow a redirect, use
// account credentials, or trust a URL or presentation text from the response.
export async function fetchRelease() {
  let response;
  let release;
  try {
    response = await fetch('https://api.github.com/repos/' + repo + '/releases/latest', {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (response.ok) release = await response.json();
  } catch {
    throw new Error(unavailable);
  }
  if (response.status === 403 || response.status === 429) throw new Error('GitHub 暂时限制了请求，请稍后重试。');
  if (!response.ok || response.redirected) throw new Error(unavailable);
  const tag = release?.tag_name;
  const version = typeof tag === 'string' ? tag.replace(/^v/, '') : '';
  const asset = Array.isArray(release?.assets) && release.assets.find(item => item?.name === assetName);
  if (!validVersion(version) || release.draft !== false || release.prerelease !== false ||
      !asset || (asset.state !== undefined && asset.state !== 'uploaded')) throw new Error(invalid);
  const digest = typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(asset.digest)
    ? asset.digest.slice(7).toLowerCase() : '';
  const size = Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : 0;
  const assetId = Number.isSafeInteger(asset.id) && asset.id > 0 ? asset.id : 0;
  return { version, assetId, url: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + assetName, digest, size };
}

async function read() {
  const { extensionUpdates } = await chrome.storage.local.get('extensionUpdates');
  return { ...extensionUpdates };
}

function view(state) {
  const current = chrome.runtime.getManifest().version;
  const latest = validVersion(state.latest) ? state.latest : '';
  return { current, latest, available: newer(latest, current), auto: state.auto !== false,
    checkedAt: state.checkedAt ?? 0, error: state.error ?? '' };
}

export async function getUpdateState() {
  return view(await read());
}

// Badge and popup share the same opt-out, even after a manual check.
export function updateVersion(state) {
  const { auto, available, latest } = view(state ?? {});
  return auto && available ? latest : '';
}

// Serialize brief storage/alarms operations, never the GitHub request itself.
// Disabling automatic checks also invalidates an outstanding request's result.
let queue = Promise.resolve();
let pending;

function serialized(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function arm(when) {
  const alarm = await chrome.alarms.get(updateAlarm);
  if ((alarm?.scheduledTime ?? alarm?.when) !== when) await chrome.alarms.create(updateAlarm, { when });
}

function startCheck() {
  const result = fetchRelease().then(
    ({ version }) => ({ latest: version, error: '' }),
    error => ({ error: error.message }),
  );
  const task = result.then(outcome => serialized(async () => {
    if (pending !== task) return getUpdateState();
    pending = undefined;
    const state = await read();
    const now = Date.now();
    if (!outcome.error) state.checkedAt = now;
    Object.assign(state, outcome, { nextAt: now + (outcome.error ? retry : day) });
    await chrome.storage.local.set({ extensionUpdates: state });
    if (state.auto !== false) await arm(state.nextAt);
    return view(state);
  }));
  return task;
}

async function request(manual, enabled) {
  const result = await serialized(async () => {
    const state = await read();
    if (enabled !== undefined) {
      state.auto = enabled;
      await chrome.storage.local.set({ extensionUpdates: state });
      if (!enabled) pending = undefined;
    }
    if (!manual && state.auto === false) {
      await chrome.alarms.clear(updateAlarm);
      return { state: view(state) };
    }
    if (pending) return { task: pending };
    const now = Date.now();
    if (!manual && state.nextAt > now && state.nextAt <= now + day) {
      await arm(state.nextAt);
      return { state: view(state) };
    }
    pending = startCheck();
    return { task: pending };
  });
  return result.task ?? result.state;
}

export async function scheduleUpdates() {
  return request(false);
}

export async function checkUpdates() {
  return request(true);
}

export async function setAutoCheck(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('请选择是否自动检查更新。');
  return request(false, enabled);
}
