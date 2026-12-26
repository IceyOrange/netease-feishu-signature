// SPDX-License-Identifier: GPL-3.0-only

import { fetchRelease, newer } from './updates.mjs';
import { allowed, verifyPackage } from './update-package.mjs';

const index = 'package-files.json';
const MiB = 1024 * 1024;
const wrongFolder = '请选择当前插件的原文件夹。可先点「定位原目录」查看加载来源。';
const modified = '原文件缺失或已被修改。请先备份你的改动，再手动更新。';
const invalid = '缺少有效的安装包文件清单，请手动更新。';
const downloadFailed = '未能下载完整安装包，请稍后重试或手动更新。';

function requireValue(value, message) {
  if (!value) throw new Error(message);
}

async function hash(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function inventory(bytes) {
  requireValue(bytes && bytes.length <= 16384, invalid);
  let files;
  try {
    files = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error(invalid);
  }
  requireValue(files?.['manifest.json'] && Object.keys(files).length < 64, invalid);
  for (const [path, digest] of Object.entries(files)) {
    requireValue(allowed(path) && path !== index && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest), invalid);
  }
  return files;
}

export async function localIndex() {
  const result = await fetch(chrome.runtime.getURL(index), { cache: 'no-store' });
  requireValue(result.ok, invalid);
  const bytes = new Uint8Array(await result.arrayBuffer());
  inventory(bytes);
  return bytes;
}

// Fetch fresh metadata, never an asset URL from storage or the page.
export async function downloadUpdate(version) {
  const manifest = chrome.runtime.getManifest();
  const release = await fetchRelease();
  requireValue(release.version === version && newer(version, manifest.version), '发布版本已变化，请重新检查更新。');
  const { assetId, size, digest } = release;
  requireValue(assetId && digest && size >= 22 && size <= 4 * MiB, 'GitHub 未提供有效的校验信息，请查看发布说明。');
  const url = 'https://api.github.com/repos/IceyOrange/netease-feishu-signature/releases/assets/' + assetId;
  const bytes = new Uint8Array(size);
  try {
    const response = await fetch(url, {
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/octet-stream' }, signal: AbortSignal.timeout(30000),
    });
    requireValue(response.status === 200 && (response.url === url ||
      new URL(response.url).origin === 'https://release-assets.githubusercontent.com'), downloadFailed);
    const reader = response.body.getReader();
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > size) {
        await reader.cancel();
        throw new Error(downloadFailed);
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    requireValue(offset === size, downloadFailed);
  } catch {
    throw new Error(downloadFailed);
  }
  const files = await verifyPackage(bytes, release, manifest);
  const hashes = inventory(files.get(index));
  requireValue(Object.keys(hashes).length === files.size - 1, invalid);
  for (const [path, data] of files) {
    if (path !== index) requireValue(await hash(data) === hashes[path], invalid);
  }
  return files;
}

// Paths have passed the same allowlist for local and incoming packages. Never
// enumerate a user directory or create subdirectories.
async function entry(folder, path) {
  const parts = path.split('/');
  const name = parts.pop();
  const dir = parts.length ? await folder.getDirectoryHandle(parts[0]) : folder;
  return { dir, name };
}

async function read(folder, path) {
  const { dir, name } = await entry(folder, path);
  try {
    const file = await (await dir.getFileHandle(name)).getFile();
    requireValue(file.size <= (path === index ? 16384 : 2 * MiB), modified);
    return new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
}

async function write(handle, bytes) {
  const stream = await handle.createWritable();
  try {
    await stream.write(bytes);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

function same(a, b) {
  return a?.length === b.length && b.every((byte, i) => a[i] === byte);
}

export async function verifyFolder(folder, indexBytes) {
  const hashes = inventory(indexBytes);
  requireValue(same(await read(folder, index), indexBytes), wrongFolder);
  const original = new Map([[index, indexBytes]]);
  let total = 0;
  for (const [path, digest] of Object.entries(hashes)) {
    const data = await read(folder, path);
    requireValue(data, modified);
    total += data.length;
    requireValue(total <= 8 * MiB && await hash(data) === digest, modified);
    original.set(path, data);
  }
  const manifest = JSON.parse(new TextDecoder().decode(original.get('manifest.json')));
  const installed = chrome.runtime.getManifest();
  requireValue(manifest.version === installed.version && manifest.key === installed.key, wrongFolder);

  // Two extracted copies can be identical. Confirm Chrome actually loads from
  // this one using a short-lived, random, non-executable file.
  const token = crypto.randomUUID();
  const marker = 'folder-check-' + token + '.txt';
  requireValue(!await read(folder, marker), wrongFolder);
  const handle = await folder.getFileHandle(marker, { create: true });
  try {
    await write(handle, new TextEncoder().encode(token));
    const response = await fetch(chrome.runtime.getURL(marker), { cache: 'no-store' }).catch(() => null);
    requireValue(response?.ok && await response.text() === token, wrongFolder);
  } finally {
    await folder.removeEntry(marker);
  }
  return original;
}

// Keep the old bytes until every replacement has been read back. A writable
// stream commits one file at close(), not an entire installation at once.
export async function installFiles(folder, indexBytes, files) {
  const original = await verifyFolder(folder, indexBytes);
  requireValue([...original.keys()].every(path => files.has(path)), '新版目录结构有变化，请手动更新。');
  const plan = [];
  for (const [path, data] of files) {
    requireValue(allowed(path), invalid);
    if (same(original.get(path), data)) continue;
    if (!original.has(path)) requireValue(!await read(folder, path), '新版文件与已有文件重名，请手动更新。');
    plan.push({ path, data, ...await entry(folder, path) });
  }
  const order = path => path === 'manifest.json' ? 2 : path === index ? 1 : 0;
  plan.sort((a, b) => order(a.path) - order(b.path));
  const changed = [];
  try {
    for (const item of plan) {
      const { path, data, dir, name } = item;
      const old = original.get(path);
      const current = await read(folder, path);
      requireValue(old ? same(current, old) : !current, modified);
      const handle = await dir.getFileHandle(name, { create: !old });
      changed.push(item);
      await write(handle, data);
      requireValue(same(await read(folder, path), data), modified);
    }
  } catch {
    let restored = true;
    for (const { path, dir, name, data } of changed.reverse()) {
      try {
        // Preserve unrelated edits made by another program during the update.
        const current = await read(folder, path);
        const old = original.get(path);
        if (!old) {
          if (!current) continue;
          requireValue(current.length === 0 || same(current, data), modified);
          await dir.removeEntry(name);
        } else if (!same(current, old)) {
          requireValue(same(current, data), modified);
          await write(await dir.getFileHandle(name), old);
          requireValue(same(await read(folder, path), old), modified);
        }
      } catch {
        restored = false;
      }
    }
    throw new Error(restored ? '更新失败，已保留原版本。请检查目录写入权限或手动更新。' :
      '更新中断，部分文件未能恢复。请用完整安装包覆盖原目录，再重新加载插件。');
  }
}
