/**
 * 发丝级抠像（M2-1）验证：RMBG-1.4 逐帧 alpha → 带 Alpha 的 ProRes 4444。
 *
 * 需要本机已有权重 F:\DevCache\models\rmbg-1.4\model.onnx（或用 QUANFRAME_MODEL_DIR 指定）。
 * 权重缺失时本脚本输出 SKIP 并以 0 退出，避免在没装权重的机器上误报失败。
 *
 * 用法：node scripts/verify-matte-ai.mjs
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODEL = path.join(process.env.QUANFRAME_MODEL_DIR || 'F:/DevCache/models', 'rmbg-1.4', 'model.onnx');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });

if (!fs.existsSync(MODEL)) {
  console.log(`SKIP  未找到权重：${MODEL}`);
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-matte-'));
// 打好的 bundle 必须放在项目内，否则解析不到 node_modules/onnxruntime-node
const bundleDir = path.join(ROOT, '.tmp-matte-test');
try {
  const src = path.join(tmp, 'src.mp4');
  run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=0.6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
  ]);
  check('测试片段生成成功', fs.existsSync(src));

  // 把 matting.ts 单独打成 CJS 再跑，避免为了测试启动整个 Electron
  const bundle = path.join(bundleDir, 'matting.cjs');
  await build({
    entryPoints: [path.join(ROOT, 'src', 'desktop', 'matting.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['onnxruntime-node'],
    outfile: bundle,
    logLevel: 'error',
  });
  check('matting.ts 可独立打包', fs.existsSync(bundle));

  const { matteVideo } = await import(pathToFileURL(bundle).href);
  const out = path.join(tmp, 'matte.mov');
  const result = await matteVideo(src, out);
  check('抠像流程跑通', fs.existsSync(out) && fs.statSync(out).size > 10000, `provider=${result.provider} frames=${result.frames}`);
  check('推理后端为 DirectML 或 CPU 回退', Boolean(result.provider), result.provider);
  check('帧数与源片一致', Math.abs(result.frames - 15) <= 2, `${result.frames} 帧（源 15 帧）`);

  const probe = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,width,height', '-of', 'json', out]);
  const stream = JSON.parse(String(probe.stdout || '{}')).streams?.[0] || {};
  check('编码为 ProRes', String(stream.codec_name || '').includes('prores'), String(stream.codec_name || ''));
  check('像素格式带 Alpha 通道', /yuva/.test(String(stream.pix_fmt || '')), String(stream.pix_fmt || ''));
  check('分辨率保持原尺寸', stream.width === 320 && stream.height === 180, `${stream.width}x${stream.height}`);

  const audio = run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', out]);
  check('原音轨保留', Boolean(String(audio.stdout || '').trim()));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(bundleDir, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
