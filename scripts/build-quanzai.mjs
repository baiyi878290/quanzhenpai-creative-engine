import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const wantPackage = process.argv.includes('--package');
const OUT = 'dist-quanzai';

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['electron'],
  logLevel: 'info',
};

await build({ ...common, entryPoints: ['src/quanzai/main.ts'], outfile: `${OUT}/main.cjs` });
await build({ ...common, entryPoints: ['src/quanzai/preload.ts'], outfile: `${OUT}/preload.cjs` });
// 插件子进程引导：必须作为独立文件存在，插件在它下面以纯 Node 方式运行
await build({ ...common, entryPoints: ['src/quanzai/plugins/bootstrap.ts'], outfile: `${OUT}/plugin-bootstrap.cjs` });
await build({
  entryPoints: ['src/desktop/renderer/quanzai.js'],
  outfile: `${OUT}/quanzai-renderer.js`,
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  format: 'iife',
  logLevel: 'info',
});
// 团队工作台：独立窗口 + 独立脚本，样式令牌单独成文件，避免和编码界面互相覆盖
await build({
  entryPoints: ['src/desktop/renderer/team.js'],
  outfile: `${OUT}/team-renderer.js`,
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  format: 'iife',
  logLevel: 'info',
});

fs.copyFileSync('src/desktop/renderer/quanzai.html', `${OUT}/quanzai.html`);
fs.copyFileSync('src/desktop/renderer/quanzai.css', `${OUT}/quanzai.css`);
fs.copyFileSync('src/desktop/renderer/team.html', `${OUT}/team.html`);
fs.copyFileSync('src/desktop/renderer/team.css', `${OUT}/team.css`);
fs.copyFileSync('src/desktop/renderer/team.tokens.css', `${OUT}/team.tokens.css`);

// 供本地 `electron dist-quanzai` 直接跑；打包时由 extraMetadata.main 覆盖入口
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
fs.writeFileSync(
  `${OUT}/package.json`,
  `${JSON.stringify({ name: 'quanzai', version: pkg.version, main: 'main.cjs', productName: '全崽' }, null, 2)}\n`,
  'utf8',
);

console.log('\n全崽已构建：dist-quanzai/main.cjs + preload.cjs + quanzai-renderer.js + team-renderer.js');
console.log('启动：npx electron dist-quanzai/main.cjs');

if (!wantPackage) process.exit(0);

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const result = spawnSync(
  npx,
  [
    'electron-builder',
    '--win',
    'portable',
    '--publish',
    'never',
    '--config',
    'electron-builder.quanzai.yml',
    // 复用项目已装的 Electron，避免打包阶段再访问 GitHub 下载运行时（本机当前访问不了 GitHub）
    '-c.electronDist=node_modules/electron/dist',
  ],
  // Windows 上 npx.cmd 必须经 shell 执行，否则 spawnSync 会静默失败
  { stdio: 'inherit', shell: process.platform === 'win32' },
);
if (result.status !== 0) {
  console.error('\n全崽打包失败，可单独执行：npx electron-builder --win portable --config electron-builder.quanzai.yml');
}
process.exit(result.status ?? 1);
