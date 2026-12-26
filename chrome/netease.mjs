// SPDX-License-Identifier: GPL-3.0-only

import { normalizeCoverUrl, normalizeSongId } from './cover.mjs';

const musicOrigin = 'https://music.163.com';
const cookieRule = 2;
const nonce = '0CoJUm6Qyw8W8jud';
const iv = '0102030405060708';
const publicExponent = 0x10001n;
const modulus = BigInt('0x00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7');
const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const encoder = new TextEncoder();

function loginRequired(message) {
  return Object.assign(new Error(message), { code: 'NETEASE_LOGIN_REQUIRED' });
}

function base64(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function aes(text, key) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', encoder.encode(key), { name: 'AES-CBC' }, false, ['encrypt'],
  );
  return base64(await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: encoder.encode(iv) }, cryptoKey, encoder.encode(text),
  ));
}

function pow(base, exponent, divisor) {
  let result = 1n;
  while (exponent > 0n) {
    if (exponent & 1n) result = result * base % divisor;
    base = base * base % divisor;
    exponent >>= 1n;
  }
  return result;
}

function rsa(secret) {
  const hex = Array.from(secret).reverse()
    .map(character => character.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return pow(BigInt('0x' + hex), publicExponent, modulus).toString(16).padStart(256, '0');
}

function randomSecret() {
  const random = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(random, value => alphabet[value % alphabet.length]).join('');
}

async function encrypted(data) {
  const secret = randomSecret();
  const first = await aes(JSON.stringify(data), nonce);
  return { params: await aes(first, secret), encSecKey: rsa(secret) };
}

async function musicCookies(path) {
  // Chrome sorts matching cookies by longest path, then oldest creation time.
  const cookies = await chrome.cookies.getAll({ url: musicOrigin + path });
  const values = new Map();
  for (const cookie of cookies) {
    if (values.has(cookie.name)) continue;
    if (/^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name) &&
        /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/.test(cookie.value)) {
      values.set(cookie.name, cookie.value);
    }
  }
  return {
    header: Array.from(values, ([name, value]) => name + '=' + value).join('; '),
    session: values.get('MUSIC_U'),
    csrf: values.get('__csrf') ?? '',
  };
}

function apiError(label, result) {
  const code = result?.code ?? '未知';
  const detail = [result?.message, result?.msg]
    .find(value => typeof value === 'string' && value.trim())?.trim().slice(0, 80);
  return new Error(
    label + '失败（网易云代码 ' + code + (detail ? '：' + detail : '') + '）。',
  );
}

async function request(path, data, label, context) {
  const { header, csrf, session } = await musicCookies(path);
  // Keep the credential in memory only for the duration of one read.
  if (context && 'session' in context && context.session !== session) {
    throw new Error('网易云会话已变化，请刷新后重试。');
  }
  const body = await encrypted({ ...data, csrf_token: csrf });
  const rules = chrome.declarativeNetRequest;
  await rules.updateSessionRules({ removeRuleIds: [cookieRule] });
  if (header) {
    await rules.updateSessionRules({
      addRules: [{
        id: cookieRule,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'cookie', operation: 'set', value: header }],
        },
        condition: {
          urlFilter: '|' + musicOrigin + path + '?', initiatorDomains: [chrome.runtime.id],
          requestMethods: ['post'], resourceTypes: ['xmlhttprequest'],
        },
      }],
    });
  }
  try {
    let response;
    try {
      response = await fetch(musicOrigin + path + '?csrf_token=' + encodeURIComponent(csrf), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        credentials: 'include',
        body: new URLSearchParams(body),
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? '请求超时' : '网络请求失败';
      throw new Error(label + '失败（' + reason + '）。');
    }
    if (!response.ok) throw new Error(label + '失败（HTTP ' + response.status + '）。');
    const result = await response.json().catch(() => null);
    if (!result) throw new Error(label + '失败（网易云返回了无法识别的数据）。');
    if (Number(result.code) === -460) {
      throw Object.assign(new Error(label + '暂时受限（-460），请稍后再试。'), { code: 'NETEASE_RESTRICTED' });
    }
    if (Number(result.code) === 301) {
      throw Object.assign(new Error(label + '暂时无法验证网页登录态（301），请稍后重试。'), { code: 'NETEASE_UNVERIFIED' });
    }
    if (Number(result.code) !== 200) throw apiError(label, result);
    if (context) context.session = session;
    return result;
  } finally {
    await rules.updateSessionRules({ removeRuleIds: [cookieRule] });
  }
}

export async function readNeteaseAccount(context = {}) {
  let negative = 0;
  for (const path of ['/weapi/w/nuser/account/get', '/weapi/nuser/account/get']) {
    let result;
    try {
      // A fallback reads fresh cookies, even when the first response was 301.
      result = await request(path, {}, '网易云账号读取', context);
    } catch (error) {
      if (error.code !== 'NETEASE_UNVERIFIED') throw error;
      negative++;
      continue;
    }
    const body = result.data ?? result;
    const id = [body.account?.id, body.profile?.userId]
      .map(value => typeof value === 'string' ? value.trim() : value)
      .find(value => (Number.isSafeInteger(value) && value > 0) ||
        (typeof value === 'string' && /^[1-9]\d*$/.test(value)));
    if (!id) {
      if (body.account === null && body.profile === null) negative++;
      delete context.session;
      continue;
    }
    if (body.profile?.userId != null && String(body.profile.userId) !== String(id)) {
      throw new Error('网易云返回的账号不匹配，请刷新后重试。');
    }
    let name = body.profile?.nickname;
    // Some account responses identify the session but omit the public profile.
    // Fetch that profile by the verified ID instead of treating it as logged out.
    if (typeof name !== 'string' || !name.trim()) {
      const detail = await request('/weapi/v1/user/detail/' + id, {}, '网易云昵称读取', context);
      const profile = detail.profile ?? detail.data?.profile;
      if (String(profile?.userId) !== String(id)) {
        throw new Error('网易云昵称返回的账号不匹配，请刷新后重试。');
      }
      name = profile?.nickname;
    }
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('网易云已返回账号，但昵称缺失，请稍后刷新重试。');
    }
    return { id: String(id), name: name.trim() };
  }
  if (negative === 2) {
    throw loginRequired('网易云未返回已登录账号，请在当前 Chrome 打开 music.163.com，确认页面显示你的昵称后刷新扩展；仅登录桌面客户端或手机 App 不会同步网页登录态。');
  }
  throw new Error('网易云账号读取失败（返回数据缺少有效账号 ID），请稍后刷新重试。');
}

export function accountChanged(account) {
  return Object.assign(new Error('网易云账号已切换。请登录原账号。如需换号，请关闭每日同步，刷新网易云并核对后再开启。'),
    { code: 'NETEASE_ACCOUNT_CHANGED', changedAccount: account });
}

function latestPlayback(records) {
  const now = Date.now();
  let latest;
  let best = -1;
  for (const record of records) {
    const value = record?.playTime;
    const raw = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    const time = Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
    // Ten-digit Unix seconds and thirteen-digit milliseconds share one scale.
    const ms = time < 1e10 ? time * 1000 : time;
    const playedAt = ms >= 1e12 && ms <= now ? ms : undefined;
    // Preserve the old ordering for short counters without using them as dates.
    const rank = playedAt ?? (time < 1e9 ? time : 0);
    if (rank > best) {
      latest = { record, playedAt };
      best = rank;
    }
  }
  return latest;
}

export async function readRecentSong(expectedId) {
  const context = {};
  const account = await readNeteaseAccount(context);
  if (expectedId && expectedId !== account.id) throw accountChanged(account);
  let result;
  try {
    result = await request('/weapi/play-record/song/list', { limit: 10 }, '网易云最近播放读取', context);
  } catch (error) {
    // History alone cannot decide whether the user needs to log in again.
    if (error.code === 'NETEASE_UNVERIFIED') await readNeteaseAccount();
    throw error;
  }
  const records = result.data?.list;
  if (!Array.isArray(records)) throw new Error('网易云最近播放返回格式异常，请稍后重试。');
  if (!records.length) return { account, song: null };
  const { record: latest, playedAt } = latestPlayback(records);
  const song = latest?.data ?? latest?.song ?? latest?.resource;
  const title = typeof song?.name === 'string' ? song.name.trim() : '';
  const artists = song?.ar ?? song?.artists;
  const artist = Array.isArray(artists)
    ? artists.map(item => typeof item?.name === 'string' ? item.name.trim() : '').filter(Boolean).join(' / ')
    : '';
  if (!title || !artist) throw new Error('网易云最近播放记录缺少歌名或歌手。');
  const coverUrl = [song.al?.picUrl, song.album?.picUrl, song.album?.blurPicUrl]
    .map(normalizeCoverUrl).find(Boolean);
  const id = normalizeSongId(song.id ?? song.songId ?? latest.resourceId);
  return { account, song: {
    title, artist, ...(playedAt ? { playedAt } : {}), ...(id ? { id } : {}), ...(coverUrl ? { coverUrl } : {}),
  } };
}

// The recent-play response can omit artwork. Resolve the exact song ID against
// public metadata separately, without account cookies or temporary cookie rules.
export async function readSongCover(value) {
  const id = normalizeSongId(value);
  if (!id) return null;
  const query = new URLSearchParams({ id, ids: '[' + id + ']' });
  const response = await fetch(musicOrigin + '/api/song/detail/?' + query, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('专辑封面信息读取失败（HTTP ' + response.status + '）。');
  const body = await response.json().catch(() => null);
  if (!body || !Array.isArray(body.songs)) throw new Error('专辑封面信息返回格式异常。');
  const song = body.songs.find(item => String(item.id) === id);
  return [song?.al?.picUrl, song?.album?.picUrl, song?.album?.blurPicUrl]
    .map(normalizeCoverUrl).find(Boolean) ?? null;
}

export function openNeteaseLogin() {
  return chrome.tabs.create({ url: musicOrigin + '/#/', active: true });
}
