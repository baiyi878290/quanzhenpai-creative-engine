/**
 * 相机关键帧动画（sequence.play）
 *
 * 关键帧：{ yaw, pitch, dist, target?: {x,y,z}, duration?: ms }
 * 第一个关键帧立即生效当作起点，其余逐个用 easeInOutCubic 走过去。
 * 结束时不靠阻尼收敛，而是把末帧值精确写回并 snapView，保证调用方拿到的返回值确定。
 *
 * 总时长封顶 7 秒：3D 桥单条指令默认 8 秒超时，再长就该拆成多段。
 */
import S from './state.js';
import { renderNow, snapView } from './render.js';

const MAX_TOTAL_MS = 7000;
const DEFAULT_STEP_MS = 800;

const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

function clampView(frame, base) {
  return {
    yaw: num(frame.yaw, base.yaw),
    pitch: Math.min(80, Math.max(-80, num(frame.pitch, base.pitch))),
    dist: Math.min(8, Math.max(0.6, num(frame.dist, base.dist))),
    target: frame.target
      ? {
        x: num(frame.target.x, base.target.x),
        y: num(frame.target.y, base.target.y),
        z: num(frame.target.z, base.target.z),
      }
      : { ...base.target },
  };
}

function apply(frame) {
  S.yaw = frame.yaw;
  S.pitch = frame.pitch;
  S.dist = frame.dist;
  S.target.set(frame.target.x, frame.target.y, frame.target.z);
  S.yawT = frame.yaw;
  S.pitchT = frame.pitch;
  S.distT = frame.dist;
  S.targetT.set(frame.target.x, frame.target.y, frame.target.z);
  renderNow();
}

/** 播放：返回 Promise，到末帧后解析（桥会 await 它） */
export function playSequence(p) {
  const raw = Array.isArray(p.keyframes) ? p.keyframes : [];
  if (raw.length < 2) return Promise.resolve({ ok: false, error: 'sequence.play 至少需要 2 个关键帧（起点 + 终点）' });
  const base = {
    yaw: S.yaw,
    pitch: S.pitch,
    dist: S.dist,
    target: { x: S.target.x, y: S.target.y, z: S.target.z },
  };
  const frames = raw.map((frame, index) => {
    const previous = index === 0 ? base : clampView(raw[index - 1] || {}, base);
    return {
      ...clampView(frame || {}, previous),
      duration: Math.max(60, num(frame && frame.duration, index === 0 ? 0 : DEFAULT_STEP_MS)),
    };
  });
  const total = frames.reduce((sum, frame) => sum + frame.duration, 0);
  if (total > MAX_TOTAL_MS) {
    return Promise.resolve({
      ok: false,
      error: `关键帧总时长 ${total}ms 超过上限 ${MAX_TOTAL_MS}ms，请拆成多段 sequence.play`,
    });
  }

  // 起点立即生效，避免第一段从「当前视角」莫名跳一下
  apply(frames[0]);
  const startedAt = performance.now();
  const startFrame = { ...frames[0] };
  let index = 1;
  let segmentStart = startedAt;
  const fromFrame = { ...startFrame };

  return new Promise((resolve) => {
    // 用 setTimeout 而不是 requestAnimationFrame：窗口被遮挡 / 最小化时 rAF 会被节流甚至暂停，
    // 而运镜的「结束」是调用方要等的确定事件，不能因为看不见窗口就永远不返回。
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const watchdog = setTimeout(() => {
      finish({ ok: false, error: `运镜未在 ${total + 5000}ms 内完成（关键帧 ${frames.length} 个）` });
    }, total + 5000);

    const step = () => {
      if (settled) return;
      try {
        const now = performance.now();
        if (index >= frames.length) {
          apply(frames[frames.length - 1]);
          snapView();
          clearTimeout(watchdog);
          finish({
            ok: true,
            keyframes: frames.length,
            finished: true,
            ms: Math.round(now - startedAt),
            yaw: +S.yaw.toFixed(2),
            pitch: +S.pitch.toFixed(2),
            dist: +S.dist.toFixed(3),
            target: { x: +S.target.x.toFixed(3), y: +S.target.y.toFixed(3), z: +S.target.z.toFixed(3) },
            frames: S.frames,
          });
          return;
        }
        const target = frames[index];
        const progress = Math.min(1, (now - segmentStart) / target.duration);
        const eased = easeInOutCubic(progress);
        apply({
          yaw: fromFrame.yaw + (target.yaw - fromFrame.yaw) * eased,
          pitch: fromFrame.pitch + (target.pitch - fromFrame.pitch) * eased,
          dist: fromFrame.dist + (target.dist - fromFrame.dist) * eased,
          target: {
            x: fromFrame.target.x + (target.target.x - fromFrame.target.x) * eased,
            y: fromFrame.target.y + (target.target.y - fromFrame.target.y) * eased,
            z: fromFrame.target.z + (target.target.z - fromFrame.target.z) * eased,
          },
        });
        if (progress >= 1) {
          index += 1;
          fromFrame.yaw = target.yaw;
          fromFrame.pitch = target.pitch;
          fromFrame.dist = target.dist;
          fromFrame.target = { ...target.target };
          segmentStart = now;
        }
        setTimeout(step, 16);
      } catch (err) {
        clearTimeout(watchdog);
        finish({ ok: false, error: `运镜失败：${(err && err.message) || String(err)}` });
      }
    };
    setTimeout(step, 16);
  });
}
