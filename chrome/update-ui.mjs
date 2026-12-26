// SPDX-License-Identifier: GPL-3.0-only

import { localIndex, verifyFolder, downloadUpdate, installFiles } from './install.mjs';

const el = id => document.getElementById(id);
const permissions = { origins: chrome.runtime.getManifest().optional_host_permissions };
const access = { mode: 'readwrite' };
const lockName = 'signature-extension-install';
const form = el('preferences');
const panel = el('updates');
let info;
let folder;
let packaged;
let granted = false;
let busy = false;
let writing = false;

function feedback(message, error = false) {
  el('updateFeedback').textContent = message;
  el('updateFeedback').classList.toggle('error', error);
}

function render() {
  if (!info) return;
  const { current, auto, available, latest, checkedAt, error } = info;
  el('version').textContent = 'v' + current;
  if (!busy) el('autoCheck').checked = auto;
  const label = available ? '发现新版本 v' + latest : latest === current ? '已是最新版本' :
    latest ? 'GitHub 最新正式版为 v' + latest : '尚未检查';
  const time = checkedAt ? ' · 上次成功检查 ' + new Date(checkedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  el('updateStatus').textContent = (error ? error + (latest ? '上次检查时，' + label : '') : label) + time;
  el('updateStatus').classList.toggle('new', available);
  el('available').hidden = !available;
  el('install').hidden = !packaged || !folder;
  el('install').textContent = '更新到 v' + latest;
  el('folderSummary').textContent = folder ? '已选择插件文件夹 · ' + folder.name : packaged ? '设置一键更新' : '查找插件文件夹';
  el('chooseFolder').hidden = !packaged;
  el('forget').hidden = !folder && !granted;
  if (!packaged) el('folderHint').textContent = '当前安装方式或浏览器不支持一键更新，请使用下方的手动更新。';
  else if (folder) el('folderHint').textContent = '更新时会核对原目录和文件。Chrome 可能要求重新授权文件夹或允许访问 GitHub 下载站点。';
  else el('folderHint').textContent = '首次使用，请授权读写当初加载插件时选中的文件夹。插件会在本机记住它，授权过期时需再次确认。';
  if (available && !folder) el('directory').open = true;
  if (available && !packaged) el('manual').open = true;
  for (const control of panel.querySelectorAll('button, input')) control.disabled = busy;
}

async function run(task) {
  if (busy) return;
  busy = true;
  feedback('');
  render();
  try {
    await task();
  } catch (error) {
    if (error.name === 'AbortError') feedback('已取消。');
    else {
      feedback(error instanceof DOMException || error.name !== 'Error' ?
        '无法访问文件夹或下载站点，请重新选择文件夹或手动更新。' : error.message, true);
      el('manual').open = true;
    }
  } finally {
    busy = false;
    render();
  }
}

async function state(action = 'updateState', fields = {}) {
  const response = await chrome.runtime.sendMessage({ action, ...fields });
  if (!response?.ok) throw new Error(response?.message || '无法读取版本信息，请重新打开设置。');
  info = response.result;
}

// Store a structured-cloned handle on this device, never a string path.
async function remember(value) {
  const read = value === undefined;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('extension-updates', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('locations');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('locations', read ? 'readonly' : 'readwrite');
      const store = tx.objectStore('locations');
      const request = read ? store.get('install') : value ? store.put(value, 'install') : store.delete('install');
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function checkSaved() {
  if (form.dataset.editing === 'true') throw new Error('请先保存同步设置，再更新或重新加载插件。');
}

// Keep other options tabs from discarding a draft by reloading this extension.
let releaseDraft;
new MutationObserver(() => {
  if (form.dataset.editing === 'true' && navigator.locks && !releaseDraft) {
    const held = new Promise(resolve => { releaseDraft = resolve; });
    navigator.locks.request(lockName, { mode: 'shared' }, () => held);
  } else if (form.dataset.editing !== 'true' && releaseDraft) {
    releaseDraft();
    releaseDraft = null;
  }
}).observe(form, { attributes: true, attributeFilter: ['data-editing'] });

function exclusive(task) {
  return navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, lock => {
    if (!lock) throw new Error('请先保存各设置页的修改，或等待正在进行的同步和更新完成。');
    return task();
  });
}

async function reload(task) {
  checkSaved();
  await exclusive(async () => {
    checkSaved();
    writing = true;
    form.inert = true;
    try {
      if (task) await task();
      feedback('正在重新加载插件…');
      chrome.runtime.reload();
    } finally {
      form.inert = false;
      writing = false;
    }
  });
}

async function install() {
  checkSaved();
  const version = info.latest;
  // Request on the click itself. Previously granted origins need no new prompt.
  granted = await chrome.permissions.request(permissions);
  if (!granted) throw new Error('未获得 GitHub 下载权限，未更改文件。');
  const selected = await remember();
  if (!selected || !await folder.isSameEntry(selected)) {
    folder = selected;
    throw new Error('目录选择已在其他页面更改，请重新确认。');
  }
  if (await folder.queryPermission(access) !== 'granted' &&
      await folder.requestPermission(access).catch(() => 'denied') !== 'granted') {
    throw new Error('请再次点击更新以确认文件夹权限，或重新选择插件文件夹。');
  }
  feedback('正在从 GitHub 下载并校验安装包…');
  const files = await downloadUpdate(version);
  await reload(async () => {
    feedback('正在核对并替换文件，请保持此页面打开…');
    await installFiles(folder, packaged, files);
  });
}

window.addEventListener('beforeunload', event => {
  if (writing) event.preventDefault();
});
el('checkUpdates').addEventListener('click', () => run(async () => {
  feedback('正在检查 GitHub 正式版…');
  await state('checkUpdates');
  feedback('');
}));
el('autoCheck').addEventListener('change', event => {
  const enabled = event.target.checked;
  run(() => state('autoCheck', { enabled }));
});
el('chooseFolder').addEventListener('click', () => run(async () => {
  const chosen = await window.showDirectoryPicker({ ...access, id: 'extension-update' });
  await exclusive(() => verifyFolder(chosen, packaged));
  await remember(chosen);
  folder = chosen;
  el('directory').open = false;
  feedback('已确认并记住原目录。' + (info.available ? '现在可以点击更新。' : '有新版时可直接点击更新。'));
}));
el('locate').addEventListener('click', () => run(() =>
  chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id })));
el('forget').addEventListener('click', () => run(async () => {
  await remember(null);
  folder = null;
  await chrome.permissions.remove(permissions);
  granted = await chrome.permissions.contains(permissions);
  feedback('已忘记目录和下载权限。');
}));
el('install').addEventListener('click', () => run(install));
el('reloadExtension').addEventListener('click', () => run(() => reload()));

async function init() {
  if (window.showDirectoryPicker && navigator.locks && (await chrome.management.getSelf()).installType === 'development') {
    packaged = await localIndex().catch(() => null);
    folder = await remember().catch(() => null);
  }
  granted = await chrome.permissions.contains(permissions);
  await state();
  chrome.storage.local.onChanged.addListener(changes => {
    if (changes.extensionUpdates && !busy) state().then(render).catch(() => {});
  });
  if (location.hash === '#updates') requestAnimationFrame(() => panel.scrollIntoView());
}

run(init);
