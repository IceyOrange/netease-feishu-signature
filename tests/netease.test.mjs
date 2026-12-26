// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readNeteaseAccount, readRecentSong, readSongCover } from '../chrome/netease.mjs';

let recent;
let cleanupCount = 0;
let detail;
let detailRequest;
let accountResponses = [];
let profileResponse;
let accountPaths = [];
globalThis.chrome = {
  cookies: { async getAll() { return [{ name: '__csrf', value: 'test-csrf' }]; } },
  runtime: { id: 'test-extension' },
  declarativeNetRequest: {
    async updateSessionRules(rule) { if (rule.removeRuleIds) cleanupCount++; },
  },
};
globalThis.fetch = async (url, options) => {
  if (String(url).includes('/api/song/detail/')) {
    detailRequest = { url: new URL(url), options };
    return detail;
  }
  if (String(url).includes('/nuser/account/get')) {
    accountPaths.push(new URL(url).pathname);
    if (accountResponses.length) return Response.json(accountResponses.shift());
    return Response.json({ code: 200, account: { id: 1 }, profile: { nickname: '测试账号' } });
  }
  if (String(url).includes('/weapi/v1/user/detail/')) return Response.json(profileResponse);
  if (recent instanceof Error) throw recent;
  return recent;
};

test('账号空响应尝试备用接口，并兼容 data 包裹的账号', async () => {
  accountPaths = [];
  accountResponses = [
    { code: 200, account: null, profile: null },
    { code: 200, data: { profile: { userId: 12, nickname: ' 备用账号 ' } } },
  ];
  assert.deepEqual(await readNeteaseAccount(), { id: '12', name: '备用账号' });
  assert.deepEqual(accountPaths, ['/weapi/w/nuser/account/get', '/weapi/nuser/account/get']);
});

test('已识别账号但没有昵称时，补取相同账号的资料', async () => {
  accountResponses = [{ code: 200, account: { id: 12 }, profile: null }];
  profileResponse = { code: 200, profile: { userId: 12, nickname: ' 补全昵称 ' } };
  assert.deepEqual(await readNeteaseAccount(), { id: '12', name: '补全昵称' });
  accountResponses = [{ code: 200, account: { id: 12 } }];
  profileResponse = { code: 200, profile: { userId: 13, nickname: '其他账号' } };
  await assert.rejects(readNeteaseAccount(), /账号不匹配/);
});

test('确认为未登录时提供网页登录指引，账号信息不完整时仅提示刷新', async () => {
  accountResponses = Array.from({ length: 2 }, () => ({ code: 200, account: null, profile: null }));
  await assert.rejects(readNeteaseAccount(), /当前 Chrome.*昵称.*桌面客户端或手机 App/);
  for (const id of [0, -1, {}, 'invalid', '0']) {
    accountResponses = Array.from({ length: 2 }, () => ({ code: 200, account: { id }, profile: { nickname: '昵称' } }));
    await assert.rejects(readNeteaseAccount(), /无法确认网易云账号.*刷新/);
  }
});

test('仅两次明确否定身份才判为未登录，混合异常不清除登录态', async () => {
  accountPaths = [];
  accountResponses = [{ code: 301 }];
  assert.equal((await readNeteaseAccount()).id, '1');
  assert.equal(accountPaths.length, 2);
  accountResponses = [{ code: 301 }, { code: 200, account: null, profile: null }];
  await assert.rejects(readNeteaseAccount(), { code: 'NETEASE_LOGIN_REQUIRED' });
  accountResponses = [{ code: 200 }, { code: 301 }];
  await assert.rejects(readNeteaseAccount(), /无法确认网易云账号.*刷新/);
  accountResponses = [{ code: 301 }, { code: -460 }];
  await assert.rejects(readNeteaseAccount(), { code: 'NETEASE_RESTRICTED' });
});

test('最近播放取播放时间最新的一首，兼容歌曲字段', async () => {
  recent = Response.json({ code: 200, data: { list: [
    { playTime: 100, data: { name: '旧歌曲', ar: [{ name: '旧歌手' }] } },
    { playTime: 300, song: { name: ' 最新歌曲 ', artists: [{ name: '甲' }, { name: '乙' }] } },
    { playTime: 200, data: { name: '中间歌曲', ar: [{ name: '歌手' }] } },
  ] } });
  assert.deepEqual(await readRecentSong(), {
    account: { id: '1', name: '测试账号' }, song: { title: '最新歌曲', artist: '甲 / 乙' },
  });
});

test('先统一播放时间的秒和毫秒，再按精确时间选出最新一首', async () => {
  const latest = Date.parse('2025-01-01T00:00:00Z');
  const data = { name: '最新歌曲', ar: [{ name: '歌手' }] };
  for (const playTime of [latest / 1000, String(latest / 1000), latest, String(latest)]) {
    recent = Response.json({ code: 200, data: { list: [
      { playTime: 'bad', data: { ...data, name: '无效时间' } },
      { playTime: latest - 1, data: { ...data, name: '较早歌曲' } },
      { playTime, data },
      { playTime: Date.now() + 86_400_000, data: { ...data, name: '错误的未来时间' } },
    ] } });
    assert.deepEqual((await readRecentSong()).song, { title: '最新歌曲', artist: '歌手', playedAt: latest });
  }
});

test('可显示时间未知的歌曲，但不把读取时刻、计数器或畸形值当作播放时间', async () => {
  const now = Date.now();
  for (const playTime of [null, undefined, 0, -5, 500, 'bad', [now], now + 86_400_000, now * 1000, now - 0.5]) {
    recent = Response.json({ code: 200, data: { list: [
      { playTime, data: { name: '歌曲', ar: [{ name: '歌手' }] } },
    ] } });
    assert.deepEqual((await readRecentSong()).song, { title: '歌曲', artist: '歌手' });
  }
});

test('明确的空列表返回无最近播放', async () => {
  recent = Response.json({ code: 200, data: { list: [] } });
  assert.equal((await readRecentSong()).song, null);
});

test('从新旧专辑结构提取封面，升级为 HTTPS，图片缺失不影响歌曲', async () => {
  for (const album of [
    { al: { picUrl: 'http://p1.music.126.net/album/cover.jpg' } },
    { album: { picUrl: 'https://p1.music.126.net/album/cover.jpg' } },
    { album: { blurPicUrl: 'https://p1.music.126.net/album/cover.jpg' } },
  ]) {
    recent = Response.json({ code: 200, data: { list: [
      { data: { name: '歌曲', ar: [{ name: '歌手' }], ...album } },
    ] } });
    assert.equal((await readRecentSong()).song.coverUrl, 'https://p1.music.126.net/album/cover.jpg');
  }
  recent = Response.json({ code: 200, data: { list: [
    { data: { name: '歌曲', ar: [{ name: '歌手' }], al: { picUrl: 'https://example.com/cover.jpg' } } },
  ] } });
  assert.deepEqual((await readRecentSong()).song, { title: '歌曲', artist: '歌手' });
});

test('最近播放没有封面时保留歌曲 ID，详情补取只匹配该歌曲且不附带 Cookie', async () => {
  recent = Response.json({ code: 200, data: { list: [
    { resourceId: 123, data: { name: '无封面歌曲', ar: [{ name: '歌手' }] } },
  ] } });
  const { song } = await readRecentSong();
  assert.equal(song.id, '123');
  assert.equal(song.coverUrl, undefined);
  detail = Response.json({ code: 200, songs: [
    { id: 999, al: { picUrl: 'https://p1.music.126.net/wrong.jpg' } },
    { id: 123, album: { picUrl: '//p2.music.126.net/correct.jpg' } },
  ] });
  assert.equal(await readSongCover(song.id), 'https://p2.music.126.net/correct.jpg');
  assert.equal(detailRequest.url.searchParams.get('ids'), '[123]');
  assert.equal(detailRequest.options.credentials, 'omit');
  assert.equal(await readSongCover('not-a-song-id'), null);
});

test('封面详情失败时给出刷新提示，不显示技术错误码', async () => {
  detail = new Response('', { status: 503 });
  await assert.rejects(readSongCover('123'), { message: '暂时无法读取专辑封面，请稍后刷新网易云。' });
  detail = Response.json({ code: 200, songs: {} });
  await assert.rejects(readSongCover('123'), /专辑封面.*刷新/);
});

test('异常返回格式不能被误判为没有歌曲', async () => {
  recent = Response.json({ code: 200, data: {} });
  await assert.rejects(readRecentSong(), /无法读取网易云最近播放/);
});

test('接口失败保留操作名称，隐藏原始消息和错误代码，并清除临时规则', async () => {
  recent = Response.json({ code: 400, message: '请求参数错误' });
  const before = cleanupCount;
  await assert.rejects(readRecentSong(), { message: '暂时无法读取网易云最近播放，请稍后刷新网易云。' });
  assert.equal(cleanupCount - before, 4);
});

test('不可解析的返回不会误报为未登录', async () => {
  recent = new Response('<html>服务暂不可用</html>');
  await assert.rejects(readRecentSong(), /无法读取网易云最近播放/);
});

test('最近播放 301 时重新核验账号，账号仍有效不提示重登', async () => {
  recent = Response.json({ code: 301 });
  await assert.rejects(readRecentSong(), { code: 'NETEASE_UNVERIFIED', message: /无法确认网易云的登录状态.*刷新/ });
  recent = Response.json({ code: 301 });
  accountResponses = [{ code: 200, account: { id: 1 }, profile: { nickname: '示例' } }, { code: 301 }, { code: 301 }];
  await assert.rejects(readRecentSong(), { code: 'NETEASE_LOGIN_REQUIRED' });
});

test('HTTP 和网络失败都保留最近播放上下文', async () => {
  recent = new Response('', { status: 503 });
  await assert.rejects(readRecentSong(), { message: '暂时无法读取网易云最近播放，请稍后刷新网易云。' });
  recent = new TypeError('Failed to fetch');
  await assert.rejects(readRecentSong(), /最近播放.*检查网络.*刷新/);
});

test('按实际请求路径匹配 Cookie，保留 Chrome 优先返回的同名值，备用接口重新读取', async t => {
  const urls = [];
  const headers = [];
  const original = chrome.cookies.getAll;
  const update = chrome.declarativeNetRequest.updateSessionRules;
  t.after(() => {
    chrome.cookies.getAll = original;
    chrome.declarativeNetRequest.updateSessionRules = update;
  });
  chrome.cookies.getAll = async query => {
    urls.push(query);
    return [
      { name: '__csrf', value: 'scoped-' + urls.length },
      { name: '__csrf', value: 'root' }, { name: 'invalid', value: 'bad;value' },
    ];
  };
  chrome.declarativeNetRequest.updateSessionRules = async rule => {
    if (rule.addRules) headers.push(rule.addRules[0].action.requestHeaders[0].value);
  };
  accountResponses = [{ code: 301 }];
  await readNeteaseAccount();
  assert.deepEqual(urls, [
    { url: 'https://music.163.com/weapi/w/nuser/account/get' },
    { url: 'https://music.163.com/weapi/nuser/account/get' },
  ]);
  assert.deepEqual(headers, ['__csrf=scoped-1', '__csrf=scoped-2']);
});

test('账号与播放请求之间切换会话时停止读取', async t => {
  const original = chrome.cookies.getAll;
  t.after(() => { chrome.cookies.getAll = original; });
  let invocation = 0;
  chrome.cookies.getAll = async () => [{ name: 'MUSIC_U', value: String(++invocation) }];
  await assert.rejects(readRecentSong(), /登录状态已变化/);
});
