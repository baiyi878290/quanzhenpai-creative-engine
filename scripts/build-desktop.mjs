import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const wantPackage = process.argv.includes('--package');

fs.mkdirSync('dist-desktop', { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['electron', 'onnxruntime-node'],
  logLevel: 'info',
};

await build({ ...common, entryPoints: ['src/desktop/main.ts'], outfile: 'dist-desktop/main.cjs' });
await build({ ...common, entryPoints: ['src/desktop/preload.ts'], outfile: 'dist-desktop/preload.cjs' });
await build({
  entryPoints: ['src/desktop/renderer/assistant.js'],
  outfile: 'dist-desktop/assistant-renderer.js',
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  format: 'iife',
  logLevel: 'info',
});
// 3D-BOX：three.js 场景打成浏览器 IIFE，页面仍是经典 script，不引 importmap、不改 CSP
await build({
  entryPoints: ['src/renderer/box3d/index.js'],
  outfile: 'src/desktop/renderer/box3d.bundle.js',
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  format: 'iife',
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});

console.log('\n桌面端已构建：dist-desktop/main.cjs + preload.cjs + assistant-renderer.js + box3d.bundle.js');
console.log('启动：npx electron .');

if (!wantPackage) {
  process.exit(0);
}

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const r = spawnSync(npx, [
  'electron-builder', '--win', 'portable', '--publish', 'never',
  // 复用项目已安装的 Electron，避免打包阶段再次访问 GitHub 下载运行时。
  '-c.electronDist=node_modules/electron/dist',
], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (r.status !== 0) {
  console.error('\n打包失败，可单独执行：npx electron-builder --win portable');
  process.exit(r.status ?? 1);
}
console.log('\n安装包输出在 release/ 目录');
