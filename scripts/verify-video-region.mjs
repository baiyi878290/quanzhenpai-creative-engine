/**
 * 本地视频区域处理验证：主体消除 / 元素替换
 *
 * 验证目标：scripts/media/video_region.py 真跑通，且主进程与画布接线完整。
 *  1) 用 ffmpeg 生成带音轨的测试片段与替换图；
 *  2) 依次跑 remove / replace，断言产物存在、时长未被截断、音轨保留、画面区域真的变了；
 *  3) 静态断言 main.ts 与 canvas.js 的接线（避免只改了脚本没接上入口）。
 *
 * 用法：node scripts/verify-video-region.mjs
 * 退出码 0 表示全部通过。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'media', 'video_region.py');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });

/** 取一帧的均值亮度，用来判断区域是否真的被替换 */
function frameMean(file, at) {
  const out = path.join(path.dirname(file), `probe-${Date.now()}.png`);
  run('ffmpeg', ['-y', '-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', out]);
  const py = run('python', [
    '-c',
    `import sys,numpy as np,cv2
img=cv2.imread(r'${out}')
print(float(np.mean(img)))`,
  ]);
  fs.rmSync(out, { force: true });
  const value = Number(String(py.stdout || '').trim());
  return Number.isFinite(value) ? value : -1;
}

function duration(file) {
  const res = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  return Number(String(res.stdout || '').trim()) || 0;
}

function hasAudio(file) {
  const res = run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', file]);
  return Boolean(String(res.stdout || '').trim());
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-video-region-'));
try {
  check('video_region.py 存在', fs.existsSync(SCRIPT));

  const src = path.join(tmp, 'src.mp4');
  const made = run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=1.6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
  ]);
  check('测试片段生成成功', made.status === 0 && fs.existsSync(src), made.stderr?.slice(0, 120) || '');

  const patch = path.join(tmp, 'patch.png');
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:size=120x80:duration=1', '-frames:v', '1', patch]);
  check('替换图生成成功', fs.existsSync(patch));

  const srcDuration = duration(src);
  const srcMean = frameMean(src, 0.8);

  const region = ['--x', '80', '--y', '40', '--w', '120', '--h', '80'];

  // 1) 主体消除
  const removed = path.join(tmp, 'removed.mp4');
  const removeRun = run('python', [SCRIPT, '--action', 'remove', '--in', src, '--out', removed, ...region]);
  check('主体消除脚本退出码为 0', removeRun.status === 0, (removeRun.stderr || '').slice(0, 160));
  check('主体消除产出文件', fs.existsSync(removed) && fs.statSync(removed).size > 1000);
  const removedDuration = duration(removed);
  check('主体消除后时长未被截断', Math.abs(removedDuration - srcDuration) < 0.25, `${srcDuration.toFixed(2)}s → ${removedDuration.toFixed(2)}s`);
  check('主体消除后音轨保留', hasAudio(removed));
  check('主体消除确实改变了画面', frameMean(removed, 0.8) !== srcMean, `均值 ${srcMean.toFixed(2)} → ${frameMean(removed, 0.8).toFixed(2)}`);

  // 2) 元素替换
  const replaced = path.join(tmp, 'replaced.mp4');
  const replaceRun = run('python', [SCRIPT, '--action', 'replace', '--in', src, '--image', patch, '--out', replaced, ...region]);
  check('元素替换脚本退出码为 0', replaceRun.status === 0, (replaceRun.stderr || '').slice(0, 160));
  check('元素替换产出文件', fs.existsSync(replaced) && fs.statSync(replaced).size > 1000);
  check('元素替换后时长未被截断', Math.abs(duration(replaced) - srcDuration) < 0.25);
  check('元素替换后音轨保留', hasAudio(replaced));

  // 3) 运动笔刷：图片区域按方向与强度持续位移
  const still = path.join(tmp, 'still.png');
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=480x270:duration=1', '-frames:v', '1', still]);
  const brushed = path.join(tmp, 'motion-brush.mp4');
  const brushRun = run('python', [
    path.join(ROOT, 'scripts', 'media', 'motion_brush.py'),
    '--image', still, '--out', brushed,
    '--x', '120', '--y', '60', '--w', '200', '--h', '140',
    '--dx', '1', '--dy', '0', '--power', '30', '--duration', '2', '--fps', '25',
  ]);
  check('运动笔刷脚本退出码为 0', brushRun.status === 0, (brushRun.stderr || '').slice(0, 160));
  check('运动笔刷产出视频', fs.existsSync(brushed) && fs.statSync(brushed).size > 1000);
  check('运动笔刷时长符合请求', Math.abs(duration(brushed) - 2) < 0.25, `${duration(brushed).toFixed(2)}s`);
  check('运动笔刷首尾帧确实不同（区域真的在动）', frameMean(brushed, 0.2) !== frameMean(brushed, 1.8));

  // 4) 接线断言
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'main.ts'), 'utf8');
  const canvasSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'studio.html'), 'utf8');
  check('主进程已接 objectRemove / elementReplace', /objectRemove/.test(mainSrc) && /elementReplace/.test(mainSrc) && /video_region\.py/.test(mainSrc));
  check('主进程已接 motionBrush', /motionBrush/.test(mainSrc) && /motion_brush\.py/.test(mainSrc));
  check('画布已接三个入口函数', /function runVideoObjectRemove/.test(canvasSrc) && /function runVideoElementReplace/.test(canvasSrc) && /function runVideoMotionBrush/.test(canvasSrc));
  check('视频面板存在三个按钮', /id="vdRunObjectRemove"/.test(htmlSrc) && /id="vdRunElementReplace"/.test(htmlSrc) && /id="vdRunMotionBrush"/.test(htmlSrc));
  check('运动笔刷方向与强度控件存在', /id="vdMotionDir"/.test(htmlSrc) && /id="vdMotionPower"/.test(htmlSrc) && /id="vdMotionSec"/.test(htmlSrc));

  // 5) 镜头控制：参数必须真的能传到服务商适配层，且不支持的服务商不下发
  const providerSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'videoProviders.ts'), 'utf8');
  check('服务商适配层已接镜头控制', /klingCameraControl/.test(providerSrc) && /camera_control/.test(providerSrc));
  check('镜头控制能力表存在（仅可灵开放）', /CAMERA_SUPPORTED_PROVIDERS[\s\S]{0,80}kling:\s*true/.test(providerSrc));
  check('主进程透传 camera 参数', /camera:\s*payload\.camera/.test(mainSrc));
  check('画布生成请求携带镜头参数', /camera:\s*videoCameraParam\(node, provider\)/.test(canvasSrc));
  check('画布按服务商能力门控镜头参数', /function videoCameraParam[\s\S]{0,400}CV_CAMERA_SUPPORT\[provider\]/.test(canvasSrc));
  check('视频面板存在镜头控制控件', /id="vdCamMove"/.test(htmlSrc) && /id="vdApplyCamera"/.test(htmlSrc));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
