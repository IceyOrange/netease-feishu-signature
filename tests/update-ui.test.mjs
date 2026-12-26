// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

const html = readFileSync(new URL('../chrome/options.html', import.meta.url), 'utf8');
let instance = 0;

async function load(t, os, saved, installType = 'development') {
  const ui = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, {
    open: false, setAttribute(key, value) { this[key] = value; }, classList: { toggle() {} },
    addEventListener(event, listener) { this[event] = listener; },
  }]));
  ui.updates.querySelectorAll = () => [ui.chooseFolder, ui.manageExtensions];
  const calls = { tabs: [], writes: [], picks: [] };
  // A handle from a previous session must survive every failed selection.
  const db = {
    close() {},
    transaction(name, mode) {
      if (mode !== 'readonly') calls.writes.push(mode);
      const tx = { objectStore: () => ({ get: () => ({ result: saved }) }) };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  const mocks = {
    document: { getElementById: id => ui[id], querySelectorAll: () => [] }, location: { hash: '' },
    MutationObserver: class { observe() {} },
    window: { addEventListener() {}, async showDirectoryPicker(options) {
      calls.picks.push(options);
      if (calls.error) throw new DOMException('private-path', calls.error);
      return calls.chosen;
    } },
    navigator: { locks: { request: (name, options, task) => task({}) } },
    indexedDB: { open() {
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    } },
    fetch: async () => Response.json({ 'manifest.json': '0'.repeat(64) }),
    chrome: {
      runtime: {
        id: 'test', getManifest: () => ({}), getURL: path => path, getPlatformInfo: async () => ({ os }),
        sendMessage: async () => ({ ok: true, result: { current: '3.3.1', latest: '3.4.0', available: true } }),
      },
      management: { getSelf: async () => ({ installType }) },
      storage: { local: { onChanged: { addListener() {} } } },
      permissions: { contains: async () => false },
      tabs: { create: ({ url }) => calls.tabs.push(url) },
    },
  };
  for (const [key, value] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  await import(`../chrome/update-ui.mjs?test=${++instance}`);
  await setImmediate();
  return { ui, calls };
}

for (const os of ['mac', 'win', 'linux']) {
  test('按系统显示文件夹路径指引和示例 ' + os, async t => {
    const { ui } = await load(t, os);
    assert.equal(ui.setupSteps.hidden, false);
    assert.equal(ui.directory.open, true);
    assert.equal(ui.install.hidden, true);
    assert.equal(ui.folderActions.hidden, true);
    assert.equal(ui.macPath.hidden, os !== 'mac');
    assert.equal(ui.winPath.hidden, os !== 'win');
    assert.equal(ui.otherPath.hidden, os !== 'linux');
    assert.equal(ui.example.hidden, os === 'linux');
    if (os === 'mac') {
      assert.match(html, /id="macPath".*⌘.*⇧.*G/);
      assert.equal(ui.pathExample.textContent, '~/Documents/netease-feishu-signature');
    } else if (os === 'win') {
      assert.match(html, /id="winPath".*Alt.*D.*地址栏/);
      assert.equal(ui.pathExample.textContent, '%USERPROFILE%\\Documents\\netease-feishu-signature');
    }
  });
}

test('取消、受限或拒绝授权只提示迁移，不显示尝试的路径或替换原目录', async t => {
  const { ui, calls } = await load(t, 'mac', { name: 'original' });
  assert.equal(ui.folderSummary.textContent, '一键更新已设置');
  assert.equal(ui.setupSteps.hidden, true);
  ui.changeFolder.click();
  assert.equal(ui.setupSteps.hidden, false);
  for (const error of ['AbortError', 'NotAllowedError', 'SecurityError']) {
    ui.restricted.open = false;
    calls.error = error;
    await ui.chooseFolder.click();
    assert.equal(calls.picks.at(-1).startIn, 'documents');
    assert.equal(ui.restricted.open, true);
    if (error === 'AbortError') assert.match(ui.folderFeedback.textContent, /未更改.*如果.*系统文件/);
    else assert.match(ui.folderFeedback.textContent, /权限/);
    assert.doesNotMatch(ui.folderFeedback.textContent, /private-path|手动更新/);
    assert.equal(ui.chooseFolder.disabled, false);
    assert.equal(ui.manual.open, false);
    assert.equal(ui.updateFeedback.textContent, '');
    assert.match(ui.folderHint.textContent, /original/);
    assert.equal(ui.install.hidden, false);
  }
  calls.error = null;
  calls.chosen = { getFileHandle() { throw new DOMException('private-path', 'NotFoundError'); } };
  await ui.chooseFolder.click();
  assert.match(ui.folderFeedback.textContent, /原文件夹/);
  assert.match(ui.folderHint.textContent, /original/);
  assert.deepEqual(calls.writes, []);
  await ui.manageExtensions.click();
  await ui.locate.click();
  assert.deepEqual(calls.tabs, ['chrome://extensions/', 'chrome://extensions/?id=test']);
});

test('一键更新只展示四个步骤，附加说明默认收起', () => {
  const steps = html.match(/<ol id="setupSteps"[\s\S]*?<\/ol>/)[0];
  assert.equal(steps.match(/<li\b/g).length, 4);
  assert.match(steps, /加载来源[\s\S]*?id="locate"[\s\S]*?id="chooseFolder"[\s\S]*?id="pathGuide"[\s\S]*?允许读写/);
  assert.match(html, /<details id="example" hidden>/);
  assert.match(html, /<details id="restricted">/);
});

test('不支持一键更新时仍可定位普通安装目录并手动更新', async t => {
  const { ui, calls } = await load(t, 'mac', null, 'normal');
  assert.equal(ui.setupSteps.hidden, true);
  assert.equal(ui.directory.open, false);
  assert.equal(ui.manual.open, true);
  assert.equal(ui.install.hidden, true);
  assert.equal(ui.chooseFolder.hidden, true);
  await ui.manualLocate.click();
  assert.deepEqual(calls.tabs, ['chrome://extensions/?id=test']);
});

test('已设置时不重复引导，用户可以展开再收起步骤，不改动保存的目录', async t => {
  const { ui, calls } = await load(t, 'win', { name: '示例' });
  assert.equal(ui.install.hidden, false);
  assert.equal(ui.setupSteps.hidden, true);
  assert.equal(ui.folderActions.hidden, false);
  assert.equal(ui.changeFolder['aria-expanded'], 'false');
  ui.changeFolder.click();
  assert.equal(ui.setupSteps.hidden, false);
  assert.equal(ui.changeFolder['aria-expanded'], 'true');
  ui.changeFolder.click();
  assert.equal(ui.setupSteps.hidden, true);
  assert.deepEqual(calls.writes, []);
  assert.deepEqual(calls.picks, []);
});
