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
  const result = await videoSuperRes({ input: video, output: out, scale: 2, maxFrames: 4 });
  check('真实模型跑通前 4 帧', result.frames === 4 && fs.statSync(out).size > 0,
    JSON.stringify({ frames: result.frames, size: fs.statSync(out).size, provider: result.provider }));
} else {
  console.log('SKIP  真实模型链路（未检测到 nanovsr/model.onnx 权重）');
}

console.log(`\n${passed}/${passed + failures.length} 通过${failures.length ? `，失败：${failures.join(' / ')}` : ''}`);
if (failures.length) process.exit(1);
