// SPDX-License-Identifier: GPL-3.0-only

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const chromeDir = process.argv[2] ? resolve(process.argv[2]) : join(root, 'chrome');
// The VM linker reads native ESM syntax (including multi-line imports and
// re-exports) without executing any extension code or depending on Chrome.
if (!vm.SourceTextModule && !process.execArgv.includes('--experimental-vm-modules')) {
  execFileSync(process.execPath, [
    '--experimental-vm-modules', '--no-warnings', fileURLToPath(import.meta.url), chromeDir,
  ], { stdio: 'inherit' });
  process.exit(0);
}
const manifest = JSON.parse(readFileSync(join(chromeDir, 'manifest.json'), 'utf8'));
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert(manifest.manifest_version === 3, 'manifest_version 必须为 3');
assert(/^\d+\.\d+\.\d+$/.test(manifest.version), 'version 必须使用三段式版本号');
assert(packageJson.version === manifest.version, 'package.json 与 manifest.json 版本不一致');
assert(packageJson.license === 'GPL-3.0-only', 'package.json 许可证必须为 GPL-3.0-only');
assert(manifest.minimum_chrome_version === '120', '最低 Chrome 版本应保持为 120');
assert(!manifest.host_permissions.includes('<all_urls>'), '不得请求 <all_urls>');
assert(readFileSync(join(root, 'LICENSE'), 'utf8').includes('GNU GENERAL PUBLIC LICENSE'), '缺少 GPL-3.0 正文');
assert(existsSync(join(root, 'NOTICE')), '缺少 NOTICE');
assert(existsSync(join(root, 'TRADEMARKS.md')), '缺少商标声明');

for (const [size, relativePath] of Object.entries(manifest.icons)) {
  const file = join(chromeDir, relativePath);
  assert(existsSync(file), `缺少图标：${relativePath}`);
  const png = readFileSync(file);
  assert(png.subarray(1, 4).toString() === 'PNG', `${relativePath} 不是 PNG`);
  assert(png.readUInt32BE(16) === Number(size), `${relativePath} 宽度不正确`);
  assert(png.readUInt32BE(20) === Number(size), `${relativePath} 高度不正确`);
}

const modules = new Map();
for (const name of readdirSync(chromeDir, { recursive: true }).filter(name => name.endsWith('.mjs'))) {
  const file = join(chromeDir, name);
  const identifier = pathToFileURL(file).href;
  modules.set(identifier, new vm.SourceTextModule(readFileSync(file, 'utf8'), { identifier }));
}
for (const module of modules.values()) {
  if (module.status !== 'unlinked') continue;
  await module.link((specifier, referrer) => {
    const source = relative(chromeDir, fileURLToPath(referrer.identifier));
    const target = modules.get(new URL(specifier, referrer.identifier).href);
    assert(/^\.{1,2}\//.test(specifier) && target, `${source} 缺少本地模块 ${specifier}`);
    return target;
  });
}

assert(manifest.options_ui?.page === 'options.html', '缺少扩展选项页');
assert(manifest.action.default_popup === 'popup.html', '缺少弹窗入口');
assert(existsSync(join(chromeDir, manifest.background.service_worker)), '缺少扩展后台');
const html = readFileSync(join(chromeDir, 'popup.html'), 'utf8');
const options = readFileSync(join(chromeDir, 'options.html'), 'utf8');
const css = ['popup.css', 'options.css'].map(file => readFileSync(join(chromeDir, file), 'utf8')).join('\n');
const assets = [
  ...Array.from((html + options).matchAll(/<(?:script|img|link)\b[^>]*\b(?:src|href)="([^"]+)"/g), match => match[1]),
  ...Array.from(css.matchAll(/url\(["']?([^"')]+)["']?\)/g), match => match[1]),
];
for (const asset of new Set(assets.filter(path => !path.startsWith('#')))) {
  assert(existsSync(join(chromeDir, asset)), `扩展缺少本地资源：${asset}`);
}

for (const id of [
  'tab-schedule', 'tab-signature', 'tab-updates', 'tab-records', 'schedule', 'signature', 'records',
  'actions', 'saveFeedback', 'timeHint', 'dateCount', 'times', 'addTime', 'weekdaysOnly', 'skipDates', 'workDates', 'maxAgeHours',
  'template', 'customFormat', 'insertArtist', 'insertSong', 'withNote', 'preview', 'save', 'pauseDays', 'pause', 'nextAt',
  'platforms', 'setupSteps', 'folderActions', 'folderHint', 'folderSummary', 'changeFolder', 'manualLocate',
  'pathGuide', 'restricted', 'folderFeedback', 'manageExtensions', 'pathExample',
  'updates', 'autoCheck', 'checkUpdates', 'install', 'chooseFolder', 'locate', 'forget', 'reloadExtension',
  'notify', 'feedback', 'lastSync', 'rows', 'empty', 'clear',
]) {
  assert(options.includes(`id="${id}"`), `options.html 缺少 #${id}`);
}
for (const id of ['updateLink', 'neteaseLogin', 'song', 'check', 'bind', 'syncTime', 'auto', 'sync', 'unbind', 'status']) {
  assert(html.includes(`id="${id}"`), `popup.html 缺少 #${id}`);
}

console.log(`验证通过：Chrome 扩展 ${manifest.version}`);
