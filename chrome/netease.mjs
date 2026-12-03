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

async function musicCookies() {
  const [domainCookies, urlCookies] = await Promise.all([
    chrome.cookies.getAll({ domain: 'music.163.com' }),
    chrome.cookies.getAll({ url: musicOrigin + '/' }),
  ]);
  const values = new Map();
  for (const cookie of [...domainCookies, ...urlCookies]) {
    if (/^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name) &&
        /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/.test(cookie.value)) {
      values.set(cookie.name, cookie.value);
    }
  }
  return {
    header: Array.from(values, ([name, value]) => name + '=' + value).join('; '),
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

async function request(path, data, label) {
  const { header, csrf } = await musicCookies();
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
          urlFilter: '||music.163.com/', initiatorDomains: [chrome.runtime.id],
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
    if (Number(result.code) === 301 || Number(result.code) === -460) {
      throw loginRequired('扩展未能识别网易云网页登录态，请在 music.163.com 页面确认已显示你的昵称后重试。');
    }
    if (Number(result.code) !== 200) throw apiError(label, result);
    return result;
  } finally {
    await rules.updateSessionRules({ removeRuleIds: [cookieRule] });
  }
}

export async function readNeteaseAccount() {
  let emptySession = false;
  for (const path of ['/weapi/w/nuser/account/get', '/weapi/nuser/account/get']) {
    const result = await request(path, {}, '网易云账号读取');
    const body = result.data ?? result;
    const id = [body.account?.id, body.profile?.userId]
      .map(value => typeof value === 'string' ? value.trim() : value)
      .find(value => (Number.isSafeInteger(value) && value > 0) ||
        (typeof value === 'string' && /^[1-9]\d*$/.test(value)));
    emptySession = body.account === null && body.profile === null;
    if (!id) continue;
    let name = body.profile?.nickname;
    // Some account responses identify the session but omit the public profile.
    // Fetch that profile by the verified ID instead of treating it as logged out.
    if (typeof name !== 'string' || !name.trim()) {
      const detail = await request('/weapi/v1/user/detail/' + id, {}, '网易云昵称读取');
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
  if (emptySession) {
    throw loginRequired('网易云未返回已登录账号，请在当前 Chrome 打开 music.163.com，确认页面显示你的昵称后刷新扩展；仅登录桌面客户端或手机 App 不会同步网页登录态。');
  }
  throw new Error('网易云账号读取失败（返回数据缺少有效账号 ID），请稍后刷新重试。');
}

export async function readRecentSong() {
  const account = await readNeteaseAccount();
  const result = await request('/weapi/play-record/song/list', { limit: 10 }, '网易云最近播放读取');
  const records = result.data?.list;
  if (!Array.isArray(records)) throw new Error('网易云最近播放返回格式异常，请稍后重试。');
  if (!records.length) return { account, song: null };
  const latest = records.reduce((current, item) =>
    Number(item?.playTime ?? 0) > Number(current?.playTime ?? 0) ? item : current, records[0]);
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
  return { account, song: { title, artist, ...(id ? { id } : {}), ...(coverUrl ? { coverUrl } : {}) } };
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
