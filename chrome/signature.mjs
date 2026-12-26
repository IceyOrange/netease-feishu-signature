// SPDX-License-Identifier: GPL-3.0-only

export const defaultTemplate = '🎵 {title} · {artist}';
const placeholder = /\{(title|artist)\}/g;

export function normalizeTemplate(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请填写签名格式。');
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) {
    throw new Error('签名格式不能包含换行或控制字符。');
  }
  const template = value.trim();
  if (Array.from(template).length > 80) throw new Error('签名格式最多 80 个字符。');
  const literal = template.replace(placeholder, '');
  if (literal === template || /[{}]/.test(literal)) {
    throw new Error('请使用 {title} 或 {artist}，不支持其他占位符。');
  }
  return template;
}

function cleanPart(value) {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}\p{Cs}\p{Bidi_Control}]+/gu, ' ').trim() : '';
}

export function formatSignature(song, template = defaultTemplate) {
  const title = cleanPart(song?.title);
  const artist = cleanPart(song?.artist);
  if (!title || !artist) throw new Error('最近播放记录缺少可用的歌名或歌手。');
  // A single replacement pass keeps braces and dollar signs in song metadata literal.
  return normalizeTemplate(template).replace(placeholder, (_, key) => key === 'title' ? title : artist);
}

export function ageStatus(playedAt, maxAgeHours, now = Date.now()) {
  if (!maxAgeHours) return null;
  if (!Number.isSafeInteger(playedAt) || playedAt < 1e12 || playedAt > now) return 'unknown-time';
  return now - playedAt > maxAgeHours * 3_600_000 ? 'expired' : null;
}
