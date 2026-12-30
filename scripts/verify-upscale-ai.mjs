/**
 * AI 超分（M2-2）验证：Real-ESRGAN 分块推理输出 4× / 2×。
 *
 * 需要权重 F:\DevCache\models\realesr-general-x4v3\model.onnx（可用 QUANFRAME_MODEL_DIR 指定根目录）。
 * 权重缺失时输出 SKIP 并以 0 退出。
 *
 * 用法：node scripts/verify-upscale-ai.mjs
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODEL = path.join(process.env.QUANFRAME_MODEL_DIR || 'F:/DevCache/models', 'realesr-general-x4v3', 'model.onnx');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
const probeStream = (file) => {
  const res = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', file]);
  return JSON.parse(String(res.stdout || '{}')).streams?.[0] || {};
};

if (!fs.existsSync(MODEL)) {
  console.log(`SKIP  未找到权重：${MODEL}`);
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-upscale-'));
const bundleDir = path.join(ROOT, '.tmp-upscale-test');
try {
  const src = path.join(tmp, 'src.mp4');
  run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=0.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
  ]);
  check('测试片段生成成功', fs.existsSync(src));

  await build({
    entryPoints: [path.join(ROOT, 'src', 'desktop', 'upscaler.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['onnxruntime-node'],
    outfile: path.join(bundleDir, 'upscaler.cjs'),
    logLevel: 'error',
  });
  const mod = await import(pathToFileURL(path.join(bundleDir, 'upscaler.cjs')).href);
  check('upscaler.ts 可独立打包', typeof mod.upscaleVideo === 'function');
  check('权重可用性检测为真', mod.upscaleModelAvailable() === true);

  const out4 = path.join(tmp, 'x4.mp4');
  const r4 = await mod.upscaleVideo(src, out4, 4);
  const s4 = probeStream(out4);
  check('4× 超分输出尺寸正确', s4.width === 1280 && s4.height === 720, `${s4.width}x${s4.height}`);
  check('4× 超分帧数完整', Math.abs(r4.frames - 13) <= 2, `${r4.frames} 帧（源 13 帧）`);
  check('4× 推理后端为 DirectML 或 CPU 回退', Boolean(r4.provider), r4.provider);

  const out2 = path.join(tmp, 'x2.mp4');
  const r2 = await mod.upscaleVideo(src, out2, 2);
  const s2 = probeStream(out2);
  check('2× 超分输出尺寸正确', s2.width === 640 && s2.height === 360, `${s2.width}x${s2.height}`);
  check('2× 超分音轨保留', Boolean(String(run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', out2]).stdout || '').trim()));

  // 与插值放大做客观对比：AI 超分的画面细节熵应明显高于 lanczos（先抽帧再算，cv2 不能直接读视频）
  const detail = (file) => {
    const frame = path.join(tmp, `detail-${path.basename(file)}.png`);
    run('ffmpeg', ['-y', '-v', 'error', '-ss', '0.2', '-i', file, '-frames:v', '1', frame]);
    const res = run('python', [
      '-c',
      `import cv2
img=cv2.imread(r'${frame}',cv2.IMREAD_GRAYSCALE)
print(0.0 if img is None else float(cv2.Laplacian(img,cv2.CV_64F).var()))`,
    ]);
    return Number(String(res.stdout || '').trim()) || 0;
  };
  const interp = path.join(tmp, 'interp.mp4');
  run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', 'scale=iw*4:ih*4:flags=lanczos', '-c:v', 'libx264', '-crf', '18', interp]);
  const aiDetail = detail(out4);
  const interpDetail = detail(interp);
  check('AI 超分细节高于插值放大（拉普拉斯方差）', aiDetail > interpDetail, `${aiDetail.toFixed(1)} vs ${interpDetail.toFixed(1)}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(bundleDir, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
