// 打包单文件 Windows exe（Node.js SEA: 图标/版本信息 → 注入 blob → dist/home-wifi-manager.exe）
// 用法：npm install && npm run build:exe
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const buildDir = path.join(root, 'build');
const blob = path.join(buildDir, 'sea-prep.blob');
const iconPath = path.join(buildDir, 'icon.ico');
const out = path.join(dist, 'home-wifi-manager.exe');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

fs.mkdirSync(dist, { recursive: true });
fs.mkdirSync(buildDir, { recursive: true });

console.log('[1/5] 生成图标 …');
execFileSync(process.execPath, [path.join(root, 'scripts', 'make-icon.mjs')], { cwd: root, stdio: 'inherit' });

console.log('[2/5] 生成 SEA blob …');
execFileSync(process.execPath, ['--experimental-sea-config', path.join(root, 'sea-config.json')], { cwd: root, stdio: 'inherit' });

console.log('[3/5] 复制 node 运行时 …');
fs.copyFileSync(process.execPath, out);

console.log('[4/5] 注入 SEA blob …');
const postjectCli = path.join(root, 'node_modules', 'postject', 'dist', 'cli.js');
if (!fs.existsSync(postjectCli)) {
  console.error('找不到 postject，请先执行：npm install');
  process.exit(1);
}
execFileSync(process.execPath, [postjectCli, out, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE], { cwd: root, stdio: 'inherit' });

console.log('[5/5] 写入图标与版本信息 …');
try {
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(out), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const icons = iconFile.icons.map((item) => item.data);
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const seen = new Set();
  for (const g of groups) {
    const key = g.id + '/' + g.lang;
    if (seen.has(key)) continue;
    seen.add(key);
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, icons);
  }
  if (!groups.length) ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, icons);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0] || ResEdit.Resource.VersionInfo.createEmpty();
  vi.setFileVersion(1, 0, 0, 0, 1033);
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    CompanyName: 'CY1511',
    ProductName: 'home-wifi-manager',
    FileDescription: '家庭 Wi-Fi 设备管家',
    FileVersion: pkg.version + '.0',
    ProductVersion: pkg.version + '.0',
    InternalName: 'home-wifi-manager',
    OriginalFilename: 'home-wifi-manager.exe',
    LegalCopyright: 'MIT License © 2026 CY1511',
  });
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(out, Buffer.from(exe.generate()));
  console.log('  图标组 ' + Math.max(groups.length, 1) + ' 个，版本信息已写入');
} catch (e) {
  console.warn('  跳过图标/版本信息（不影响功能）：' + e.message);
}

console.log('完成：' + out + '（' + (fs.statSync(out).size / 1024 / 1024).toFixed(1) + ' MB）');
