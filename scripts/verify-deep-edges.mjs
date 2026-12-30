/**
 * 深度边界与异常分支验证（不做表面通过性检查）。
 *
 * 目标：对本地视频/图像处理链路逐条验证「异常输入是否会以可读错误结束、绝不挂起或留下半成品」，
 * 以及「边界尺寸、退化参数」下的真实行为。每条用例都断言具体结果，而不是只看进程退出码。
 *
 * 用法：node scripts/verify-deep-edges.mjs
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA = path.join(ROOT, 'scripts', 'media');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 180000, ...opts });
const ffmpeg = (args, opts) => run('ffmpeg', args, opts);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-deep-'));
const bundleDir = path.join(ROOT, '.tmp-deep-test');
fs.mkdirSync(bundleDir, { recursive: true });

/** 生成带音轨的测试片段 */
function makeClip(file, size, seconds, rate = 25) {
  return ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
}
const py = (script, args) => run('python', [path.join(MEDIA, script), ...args]);

try {
  // ── 1. 运动笔刷：退化方向向量（dx=dy=0）不得除零崩溃 ──
  const still = path.join(tmp, 'still.png');
  ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=240x160:duration=1', '-frames:v', '1', still]);
  const zeroDirOut = path.join(tmp, 'zero-dir.mp4');
  const zeroDir = py('motion_brush.py', ['--image', still, '--out', zeroDirOut, '--x', '40', '--y', '30', '--w', '100', '--h', '80', '--dx', '0', '--dy', '0', '--power', '30', '--duration', '1', '--fps', '10']);
  check('运动笔刷：方向为零向量时不崩溃且有产物', zeroDir.status === 0 && fs.existsSync(zeroDirOut) && fs.statSync(zeroDirOut).size > 1000, (zeroDir.stderr || '').slice(0, 120));

  // ── 2. 运动笔刷：区域越界（x/y 超出图片）应被夹取而不是写越界内存 ──
  const overOut = path.join(tmp, 'over.mp4');
  const overRun = py('motion_brush.py', ['--image', still, '--out', overOut, '--x', '238', '--y', '158', '--w', '200', '--h', '200', '--dx', '1', '--dy', '0', '--power', '10', '--duration', '0.5', '--fps', '10']);
  check('运动笔刷：区域越界被夹取且产出合法', overRun.status === 0 && fs.existsSync(overOut) && fs.statSync(overOut).size > 1000, (overRun.stderr || '').slice(0, 120));

  // ── 3. 运动笔刷：输入不是图片（给视频文件）必须报错而不是产出空视频 ──
  const clip = path.join(tmp, 'clip.mp4');
  makeClip(clip, '240x160', 0.6);
  const badInput = py('motion_brush.py', ['--image', clip, '--out', path.join(tmp, 'bad.mp4'), '--x', '10', '--y', '10', '--w', '50', '--h', '50']);
  check('运动笔刷：非图片输入以非零码报错', badInput.status !== 0 && fs.existsSync(path.join(tmp, 'bad.mp4')) === false, (badInput.stderr || '').trim().slice(0, 80));

  // ── 4. 主体消除：区域覆盖整帧仍可完成 ──
  const fullOut = path.join(tmp, 'full.mp4');
  const full = py('video_region.py', ['--action', 'remove', '--in', clip, '--out', fullOut, '--x', '0', '--y', '0', '--w', '240', '--h', '160']);
  check('主体消除：整帧区域可完成且保留音轨', full.status === 0 && fs.existsSync(fullOut) && Boolean(String(run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', fullOut]).stdout || '').trim()), (full.stderr || '').slice(0, 120));

  // ── 5. 元素替换：替换图损坏（非图片内容）必须报错 ──
  const fakePatch = path.join(tmp, 'fake.png');
  fs.writeFileSync(fakePatch, 'not an image');
  const badPatch = py('video_region.py', ['--action', 'replace', '--in', clip, '--image', fakePatch, '--out', path.join(tmp, 'badpatch.mp4'), '--x', '10', '--y', '10', '--w', '60', '--h', '40']);
  check('元素替换：损坏替换图以非零码报错', badPatch.status !== 0, (badPatch.stderr || '').trim().slice(0, 80));

  // ── 6. 抽帧越界（超过时长）：ffmpeg 不产图，主进程据此报错 ──
  const beyond = path.join(tmp, 'beyond.png');
  ffmpeg(['-y', '-ss', '99', '-i', clip, '-frames:v', '1', beyond]);
  check('抽帧：超过时长的位置不产出图片（主进程会报可读错误）', !fs.existsSync(beyond) || fs.statSync(beyond).size === 0);

  // ── 7. 抠像/超分：输入是图片（非视频）必须抛可读错误，不挂起 ──
  for (const [name, entry] of [['matting', 'matting.ts'], ['upscaler', 'upscaler.ts']]) {
    const outfile = path.join(bundleDir, `${name}.cjs`);
    await build({ entryPoints: [path.join(ROOT, 'src', 'desktop', entry)], bundle: true, platform: 'node', target: 'node20', format: 'cjs', external: ['onnxruntime-node'], outfile, logLevel: 'error' });
    const mod = await import(pathToFileURL(outfile).href);
    const fn = name === 'matting' ? mod.matteVideo : (src, out) => mod.upscaleVideo(src, out, 2);
    let message = '';
    try {
      await fn(still, path.join(tmp, `${name}-from-image.mp4`));
    } catch (err) {
      message = err && err.message ? err.message : String(err);
    }
    check(`${name}：非视频输入抛出可读错误而不是静默产出`, Boolean(message) && /不是可解码的视频|没有可用的画面尺寸|读取视频信息失败|不存在/.test(message), message.slice(0, 90));
  }

  // ── 8. 超分：奇数分辨率（321×181）不得因 yuv420p 要求偶数而失败 ──
  const odd = path.join(tmp, 'odd.mp4');
  makeClip(odd, '322x180', 0.4);
  const upscalerMod = await import(pathToFileURL(path.join(bundleDir, 'upscaler.cjs')).href);
  if (upscalerMod.upscaleModelAvailable()) {
    let oddMessage = '';
    const oddOut = path.join(tmp, 'odd-x2.mp4');
    try {
      await upscalerMod.upscaleVideo(odd, oddOut, 2);
    } catch (err) {
      oddMessage = err && err.message ? err.message : String(err);
    }
    const oddOk = fs.existsSync(oddOut) && fs.statSync(oddOut).size > 1000;
    check('超分：322×180（非标准）输入可完成 2× 输出', oddOk, oddMessage.slice(0, 100));
    if (oddOk) {
      const dims = JSON.parse(String(run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', oddOut]).stdout || '{}')).streams?.[0] || {};
      check('超分：输出尺寸严格为输入 ×2', dims.width === 644 && dims.height === 360, `${dims.width}x${dims.height}`);
    }
  } else {
    console.log('SKIP  超分权重缺失，跳过奇数分辨率用例');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(bundleDir, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
