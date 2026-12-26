// SPDX-License-Identifier: GPL-3.0-only

const detailsUrl = 'https://internal-api-lark-api.feishu.cn/passport/users/details/';
const accountUrl = 'https://login.feishu.cn/accounts/web/user';
const requestRule = 1;

function accountId(profile) {
  for (const key of ['user_id', 'userId', 'id', 'uid', 'open_id']) {
    const value = profile?.[key];
    if (typeof value === 'string' && value.trim() && value !== '0') return key + ':' + value;
    if (Number.isSafeInteger(value) && value > 0) return key + ':' + value;
  }
  return null;
}

// HTTP 200 alone says nothing about whether the signature was accepted.
function verdict(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'unknown';
  const codes = [];
  if (Object.hasOwn(body, 'code')) codes.push(body.code);
  if (body.BaseResp != null) codes.push(body.BaseResp.StatusCode);
  const denied = [body, body.data].some(value =>
    value?.success === false || value?.ok === false || value?.error);
  if (denied || codes.some(code => /^-?\d+$/.test(String(code)) && Number(code) !== 0)) return 'rejected';
  return codes.length && codes.every(code => code === 0 || code === '0') ? 'accepted' : 'unknown';
}

function unconfirmed(message) {
  return Object.assign(new Error(message + '请先在飞书核对签名。'), { code: 'FEISHU_UNCONFIRMED' });
}

export async function readFeishuAccount() {
  const response = await fetch(accountUrl, {
    headers: { 'x-api-version': '1.0.28', 'x-app-id': '1', 'x-device-info': 'platform=websdk' },
    credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5500),
  }).catch(() => null);
  if (!response?.ok) throw new Error('无法核对飞书账号，请检查网络和飞书网页版的登录状态，再刷新飞书。');

  const body = await response.json().catch(() => null);
  const profile = body?.user ?? body?.data?.user ?? body?.data ?? body;
  const id = accountId(profile);
  const names = [profile?.name, profile?.cn_name, profile?.en_name, profile?.nick_name]
    .filter(value => typeof value === 'string' && value.trim());
  const result = verdict(body);
  if (!id || !names.length || result === 'rejected' ||
      (result === 'unknown' && (body?.code !== undefined || body?.BaseResp !== undefined))) {
    throw new Error('无法确认飞书账号，请在当前 Chrome 中登录飞书网页版后刷新飞书。');
  }

  const name = names[0].trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80);
  return { id, name };
}

async function sessionCookie() {
  const cookie = await chrome.cookies.get({ url: detailsUrl, name: 'session' });
  if (!cookie?.value || !/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(cookie.value)) {
    throw new Error('请在当前 Chrome 中重新登录飞书网页版，再刷新飞书账号。');
  }
  return cookie.value;
}

// Keep the session in this closure only. Never return it to the popup or save it.
export async function prepareFeishuWrite() {
  const session = await sessionCookie();
  const account = await readFeishuAccount();
  return { account, submit: (signature, beforeSend) => writeFeishu(signature, session, beforeSend) };
}

export async function writeFeishu(signature, verifiedSession, beforeSend) {
  const session = await sessionCookie();
  if (verifiedSession !== undefined && session !== verifiedSession) {
    throw new Error('飞书登录状态发生变化，请刷新飞书并核对账号后再同步。');
  }
  const rules = chrome.declarativeNetRequest;
  await rules.updateSessionRules({ removeRuleIds: [requestRule] });
  await rules.updateSessionRules({
    addRules: [{
      id: requestRule,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'cookie', operation: 'set', value: 'session=' + session }],
      },
      condition: {
        urlFilter: '|' + detailsUrl + '|', initiatorDomains: [chrome.runtime.id],
        requestMethods: ['put'], resourceTypes: ['xmlhttprequest'],
      },
    }],
  });

  try {
    beforeSend?.();
    const response = await fetch(detailsUrl, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'omit',
      body: JSON.stringify({ description: signature, descriptionType: 0 }),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!response) throw unconfirmed('无法连接飞书，暂时无法确认同步结果。');
    const body = await response.json().catch(() => null);
    const result = verdict(body);
    if (response.ok && result === 'unknown') throw unconfirmed('无法确认飞书签名是否已更新。');
    if (!response.ok || result !== 'accepted') {
      throw new Error('飞书更新签名失败。请刷新飞书账号，核对签名后再试。');
    }
    return { status: 'submitted' };
  } finally {
    // Cleanup failure must not turn an accepted or ambiguous PUT into a retry.
    const clear = () => rules.updateSessionRules({ removeRuleIds: [requestRule] });
    await clear().catch(clear).catch(() => console.warn('清理飞书临时规则失败'));
  }
}
