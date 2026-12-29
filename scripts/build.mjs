import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const wantExe = process.argv.includes('--exe');

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`\n命令失败：${cmd} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
}

fs.mkdirSync('dist', { recursive: true });

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/cli.cjs',
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'none',
  logLevel: 'info',
});

if (!wantExe) {
  console.log('\n已打包 JS：dist/cli.cjs（node dist/cli.cjs 即可运行）');
  process.exit(0);
}

// Node SEA（单可执行文件）：把 js 注入本机 node.exe 的副本。
// 优点是不需要下载预编译运行时，也不依赖系统 patch 工具。
const blob = path.resolve('dist/sea-prep.blob');
const seaConfig = path.resolve('dist/sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: path.resolve('dist/cli.cjs'),
      output: blob,
      disableExperimentalSEAWarning: true,
    },
    null,
    2,
  ),
);

run(process.execPath, ['--experimental-sea-config', seaConfig]);

const exeName = process.platform === 'win32' ? 'mcodex.exe' : 'mcodex';
const exe = path.resolve('dist', exeName);
fs.copyFileSync(process.execPath, exe);

const postject = path.resolve('node_modules/postject/dist/cli.js');
if (!fs.existsSync(postject)) {
  console.error('\n缺少 postject：npm i -D postject');
  process.exit(1);
}

run(process.execPath, [
  postject,
  exe,
  'NODE_SEA_BLOB',
  blob,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
]);

console.log(`\n已生成 ${exe}（${(fs.statSync(exe).size / 1024 / 1024).toFixed(1)} MB）`);
console.log('如需安装包：用 Inno Setup 编译 installer/mcodex.iss');
