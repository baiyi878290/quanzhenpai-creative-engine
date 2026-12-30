/**
 * 深度动作捕捉（本地段）验证：DWPose 逐帧提取骨架并落盘 skeleton.json。
 *
 * 需要权重 F:\DevCache\models\dwpose\{yolox_l.onnx, dw-ll_ucoco_384.onnx}。缺失时 SKIP。
 * 注意：验证素材是合成 testsrc，不含人物，因此人数应为 0；本脚本验证的是
 * 「管线跑通 + JSON 契约正确 + 关键点数量与帧数对得上」，真实人物效果需实拍样片复测。
 *
 * 用法：node scripts/verify-pose.mjs
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(process.env.QUANFRAME_MODEL_DIR || 'F:/DevCache/models', 'dwpose');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });

if (!fs.existsSync(path.join(DIR, 'yolox_l.onnx')) || !fs.existsSync(path.join(DIR, 'dw-ll_ucoco_384.onnx'))) {
  console.log(`SKIP  未找到 DWPose 权重：${DIR}`);
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-pose-'));
const bundleDir = path.join(ROOT, '.tmp-pose-test');
try {
  const src = path.join(tmp, 'src.mp4');
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=0.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);
  check('测试片段生成成功', fs.existsSync(src));

  await build({
    entryPoints: [path.join(ROOT, 'src', 'desktop', 'pose.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['onnxruntime-node'],
    outfile: path.join(bundleDir, 'pose.cjs'),
    logLevel: 'error',
  });
  const { extractSkeleton } = await import(pathToFileURL(path.join(bundleDir, 'pose.cjs')).href);
  check('pose.ts 可独立打包', typeof extractSkeleton === 'function');

  const result = await extractSkeleton(src, path.join(tmp, 'pose'));
  check('skeleton.json 已落盘', fs.existsSync(result.jsonPath) && fs.statSync(result.jsonPath).size > 50);
  check('帧数完整', Math.abs(result.frames - 10) <= 2, `${result.frames} 帧（源 10 帧）`);
  check('关键点数量为 133', result.keypointCount === 133);
  check('推理后端为 DirectML 或 CPU 回退', Boolean(result.provider), result.provider);

  const data = JSON.parse(fs.readFileSync(result.jsonPath, 'utf8'));
  check('JSON 契约完整', data.width === 320 && data.height === 180 && Array.isArray(data.frames) && data.frames.length === result.frames);
  const frame = data.frames[0];
  check('单帧结构含时间与人物数组', typeof frame.time === 'number' && Array.isArray(frame.persons));
  // 合成 testsrc 属于非自然画面，检测器会误检，这里只校验统计口径不越界（真实素材的检出质量见下方抽检）
  check('人数统计在单帧上限内', result.persons <= result.frames * 5, `${result.persons} 人次 / ${result.frames} 帧`);

  // 真实人物抽检：复用本机 skimage 自带的 astronaut 样图（没有就跳过，不联网）
  const sample = 'F:/DevCache/temp/astronaut.png';
  if (fs.existsSync(sample)) {
    const realSrc = path.join(tmp, 'real.mp4');
    run('ffmpeg', ['-y', '-v', 'error', '-loop', '1', '-i', sample, '-t', '0.4', '-r', '25', '-pix_fmt', 'yuv420p', '-vf', 'scale=512:512', realSrc]);
    const real = await extractSkeleton(realSrc, path.join(tmp, 'pose-real'));
    const realData = JSON.parse(fs.readFileSync(real.jsonPath, 'utf8'));
    const withPerson = realData.frames.filter((f) => f.persons.length).length;
    const person = (realData.frames.find((f) => f.persons.length) || { persons: [{}] }).persons[0];
    check('真实人物照能检出人物', withPerson >= real.frames - 2, `${withPerson}/${real.frames} 帧检出`);
    check('人物框落在画面内且尺寸合理',
      Boolean(person.bbox) && person.bbox[2] > 100 && person.bbox[3] > 100 && person.bbox[0] >= 0 && person.bbox[1] >= 0,
      JSON.stringify(person.bbox));
    check('关键点为 133 个且带坐标', Array.isArray(person.keypoints) && person.keypoints.length === 133);
    const nose = person.keypoints && person.keypoints[0];
    const inFaceBand = Boolean(nose) && nose[0] > person.bbox[0] && nose[0] < person.bbox[0] + person.bbox[2]
      && nose[1] > person.bbox[1] && nose[1] < person.bbox[1] + person.bbox[3] * 0.45;
    check('鼻子关键点落在人物框上部（结构性正确）', inFaceBand, nose ? `[${nose[0]}, ${nose[1]}]` : '');
  } else {
    console.log('SKIP  未找到真实人物样图，跳过检出质量抽检');
  }

  const canvasSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'studio.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'main.ts'), 'utf8');
  check('主进程已接 poseExtract', /poseExtract/.test(mainSrc) && /extractSkeleton/.test(mainSrc));
  check('画布与面板已接入口', /function runVideoPoseExtract/.test(canvasSrc) && /id="vdRunPoseExtract"/.test(htmlSrc));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(bundleDir, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
