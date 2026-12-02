// SPDX-License-Identifier: GPL-3.0-only

// Artwork is optional. Only use NetEase image hosts; never load arbitrary URLs
// from a server response or a previously saved snapshot into the popup.
export function normalizeCoverUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.startsWith('//') ? 'https:' + value : value);
    const allowed = ['music.126.net', 'music.163.com'].some(host =>
      url.hostname === host || url.hostname.endsWith('.' + host));
    if (!allowed || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    url.protocol = 'https:';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function normalizeSongId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const id = String(value ?? '');
  return /^[1-9]\d{0,19}$/.test(id) ? id : null;
}
