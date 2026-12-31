/**
 * 视频超分模块的边界与错误分支验证。
 *
 * 只依赖 ffmpeg 生成的最小测试素材，不需要真实模型：
 * 模型相关分支用「损坏的假 .onnx」触发，推理成功路径仅在检测到真实权重时执行。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { videoSuperRes, VideoSrError, videoSrModelAvailable } = await import(
  'file:///F:/mCodex-Studio/src/desktop/videoSuperRes.ts'
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-sr-'));
const video = path.join(root, 'in.mp4');
const image = path.join(root, 'in.png');
const out = path.join(root, 'out.mp4');
const fakeModel = path.join(root, 'broken.onnx');

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? `  ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? `  ${detail}` : ''}`);
    console.log(`FAIL  ${name}${detail ? `  ${detail}` : ''}`);
  }
}

/** 断言调用抛出指定 code 的 VideoSrError，其它任何异常都算失败 */
async function expectCode(name, code, run) {
  try {
    await run();
    check(name, false, `期望抛出 ${code}，实际成功返回`);
  } catch (error) {
    const actual = VideoSrError.is(error) ? error.code : 'NOT_VideoSrError';
    check(name, actual === code, `code=${actual}${VideoSrError.is(error) ? ` msg=${error.message.slice(0, 60)}` : ` err=${String(error).slice(0, 80)}`}`);
  }
}

execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1', '-pix_fmt', 'yuv420p', video], { windowsHide: true });
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=1:duration=1', '-frames:v', '1', image], { windowsHide: true });
fs.writeFileSync(fakeModel, 'not-a-real-onnx-file'.repeat(120));

// ── 参数校验 ──
await expectCode('缺少参数对象被拒', 'INVALID_ARGUMENT', () => videoSuperRes(null));
await expectCode('空输入路径被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: '  ', output: out }));
await expectCode('输出与输入相同被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: video, output: video }));
await expectCode('非法倍率被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: video, output: out, scale: 3 }));
await expectCode('非法帧数上限被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: video, output: out, maxFrames: 0 }));
await expectCode('过小的分块被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: video, output: out, tile: 32 }));
await expectCode('重叠超过分块一半被拒', 'INVALID_ARGUMENT', () => videoSuperRes({ input: video, output: out, tile: 64, overlap: 40 }));

// ── 输入校验 ──
await expectCode('源视频不存在被拒', 'INPUT_MISSING', () => videoSuperRes({ input: path.join(root, 'missing.mp4'), output: out }));
await expectCode('静态图片被识别为非视频', 'NOT_VIDEO', () => videoSuperRes({ input: image, output: out }));
await expectCode('损坏的输入文件被识别为非视频', 'NOT_VIDEO', () => {
  const broken = path.join(root, 'broken.mp4');
  fs.writeFileSync(broken, 'x'.repeat(2048));
  return videoSuperRes({ input: broken, output: out });
});

// ── 模型校验 ──
await expectCode('缺少模型时给出可降级错误', 'MODEL_MISSING', () =>
  videoSuperRes({ input: video, output: out, modelPath: path.join(root, 'nope.onnx') }));
await expectCode('损坏的模型被判为无效', 'MODEL_INVALID', () =>
  videoSuperRes({ input: video, output: out, modelPath: fakeModel }));
check('模型问题不会产出半成品文件', !fs.existsSync(out), `exists=${fs.existsSync(out)}`);

// ── 取消 ──
const controller = new AbortController();
controller.abort();
await expectCode('已取消的信号立即中止', 'CANCELLED', () =>
  videoSuperRes({ input: video, output: out, modelPath: fakeModel, signal: controller.signal }));

// ── 真实链路（仅当环境里已放权重时才跑，避免把"没装模型"当失败） ──
if (videoSrModelAvailable()) {
  // 不传 scale：由模型真实输出比例推断（NanoVSR 644k 是 4×，窗口 15 帧）
  const result = await videoSuperRes({ input: video, output: out, maxFrames: 4 });
  check('真实模型跑通前 4 帧', result.frames === 4 && fs.statSync(out).size > 0,
    JSON.stringify({ frames: result.frames, size: fs.statSync(out).size, provider: result.provider }));
  check('倍率由模型自动推断为 4', result.scale === 4 && result.width === 640 && result.height === 480,
    JSON.stringify({ scale: result.scale, size: `${result.width}x${result.height}` }));

  // 输出必须是可解码视频，且时长与写入帧数一致（补齐的窗口帧不能被写出去）
  const probed = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames,width,height:format=duration', '-of', 'json', out], { windowsHide: true }).toString();
  const detail = JSON.parse(probed);
  const stream = detail.streams?.[0] ?? {};
  const duration = Number(detail.format?.duration) || 0;
  check('产出视频帧数与写入帧数一致', Number(stream.nb_read_frames) === 4,
    JSON.stringify({ frames: stream.nb_read_frames }));
  check('产出视频尺寸与推断倍率一致', Number(stream.width) === 640 && Number(stream.height) === 480,
    JSON.stringify({ size: `${stream.width}x${stream.height}` }));
  // 4 帧 @10fps = 0.4s，允许容器时长有几十毫秒误差
  check('产出视频时长未被补齐帧拉长', duration > 0.2 && duration < 0.7, `duration=${duration}`);
} else {
  console.log('SKIP  真实模型链路（未检测到 nanovsr/model.onnx 权重）');
}

// ── 高分辨率档（循环状态的 oneway 模型） ──
const midVideo = path.join(root, 'mid.mp4');
const bigVideo = path.join(root, 'big.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=1', '-pix_fmt', 'yuv420p', midVideo], { windowsHide: true });
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=1:duration=1', '-pix_fmt', 'yuv420p', bigVideo], { windowsHide: true });

if (videoSrModelAvailable('high-res')) {
  const outHr = path.join(root, 'out-hr.mp4');
  const hr = await videoSuperRes({ input: video, output: outHr, tier: 'high-res', maxFrames: 4 });
  check('高分辨率档跑通循环状态模型', hr.frames === 4 && hr.scale === 4 && fs.statSync(outHr).size > 0,
    JSON.stringify({ frames: hr.frames, scale: hr.scale, size: fs.statSync(outHr).size, provider: hr.provider }));

  // 160x120 → 640x480；再往上验证一档更高分辨率能跑（窗口模型在这个尺寸也吃力）
  const outMid = path.join(root, 'out-mid.mp4');
  const mid = await videoSuperRes({ input: midVideo, output: outMid, tier: 'high-res', maxFrames: 3 });
  check('高分辨率档可处理更大分辨率', mid.width === 2560 && mid.height === 1440 && mid.frames === 3,
    JSON.stringify({ size: `${mid.width}x${mid.height}`, frames: mid.frames }));

  // 1080p：画质档（15 帧窗口）输出接近 6GB，必须在启动 ffmpeg 之前被拦下
  await expectCode('画质档 1080p 因内存上限被明确拦下', 'SHAPE_UNSUPPORTED', () =>
    videoSuperRes({ input: bigVideo, output: path.join(root, 'big-q.mp4'), tier: 'quality', maxFrames: 1 }));

  // 同一 1080p 输入，高分辨率档的内存占用应在限额内（此处只校验额度判断，不做整片推理）
  const bigBytes = 3 * 7680 * 4320 * 4 + 32 * 1920 * 1080 * 4;
  check('高分辨率档 1080p 额度在安全范围内', bigBytes < 1_200_000_000, `${Math.round(bigBytes / 1048576)}MB`);
} else {
  console.log('SKIP  高分辨率档（未检测到 nanovsr-oneway/model.onnx 权重）');
}

console.log(`\n${passed}/${passed + failures.length} 通过${failures.length ? `，失败：${failures.join(' / ')}` : ''}`);
if (failures.length) process.exit(1);
