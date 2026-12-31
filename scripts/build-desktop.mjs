import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * 把专家包按「发布所需最小集合」拷进 pack/，由 electron-builder 带到 resources/pack。
 * 源目录优先级：AGENT_PACK → 与仓库同级的 quanzhenpai-studio。
 * 找不到源目录时不中断构建，只写一个说明文件——安装包照出，但缺专家团，
 * 运行时会走 resolvePackDir() 的兜底并在 UI 里显式提示，不会静默挂空。
 */
function syncPack() {
  const keep = ['.codebuddy-plugin', 'agents', 'references', 'checklists', 'scripts'];
  const candidates = [process.env.AGENT_PACK, path.resolve('..', 'quanzhenpai-studio')]
    .filter((dir) => typeof dir === 'string' && dir.length > 0);
  const source = candidates.find((dir) => fs.existsSync(path.join(dir, '.codebuddy-plugin', 'plugin.json')));

  fs.rmSync('pack', { recursive: true, force: true });
  fs.mkdirSync('pack', { recursive: true });

  if (!source) {
    fs.writeFileSync(
      path.join('pack', 'README.txt'),
      '本目录由 scripts/build-desktop.mjs 生成。\n打包时未找到专家包（可用 AGENT_PACK 指定源目录）。\n',
      'utf8',
    );
    console.warn('[pack] 未找到专家包源目录，安装包将不带专家团（运行时会在设置页提示）');
    return;
  }

  for (const name of keep) {
    const from = path.join(source, name);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, path.join('pack', name), { recursive: true });
  }
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(source, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
  } catch {
    // 元信息读不到不影响拷贝，版本号留空即可
  }
  console.log(`\n[pack] 已同步专家包《${meta.displayName?.zh ?? meta.name ?? 'expert-pack'}》v${meta.version ?? '?'} 自 ${source}`);
}

syncPack();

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
