/**
 * 镜头断言门禁（verify:shot）
 *
 * 断言 assert_shot.py 的 S7/S8/S9 **不再是可以永远跳过的空壳**：
 *   1. 三条必须给出 status（pass/fail/info），不许再是 skip；
 *   2. 证据等级必须是 machine-proxy（代理指标要能被报告识别）；
 *   3. 没人脸时必须 info —— 没样本就判 pass 是最危险的假通过；
 *   4. 不给 --actions 时 S8 只能 info，给了才走判定；
 *   5. 退出码语义不变：文件不存在 = 2；
 *   6. 临界带纪律不许被删（源码里 id_margin 与"临界"必须还在）。
 *
 * 素材：优先用 SHOT_SAMPLE 指定的片子；没有就现场合成一条 3 秒纯色+移动方块
 * （无人脸、无文字），这样换台机器也能跑，不依赖 F 盘的样片库。
 *
 * 跑法：node scripts/verify-shot.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail: detail || '' });
  } catch (error) {
    results.push({ ok: false, name, detail: error.message });
  }
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const packRoot = process.env.AGENT_PACK || path.resolve('..', 'quanzhenpai-studio');
const script = path.join(packRoot, 'scripts', 'assert_shot.py');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-shot-'));
const outJson = path.join(tmp, 'out.json');

const py = (args) => {
  const r = spawnSync('python', [script, ...args], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
};

/** 跑一次断言器并读回 JSON；quiet 会抑制逐行人读输出 */
const runShot = (video, extra = []) => {
  const r = py([video, '--json', outJson, '--quiet', ...extra]);
  assert(r.code === 0 || r.code === 1, `断言器返回 ${r.code}，非 0/1：${r.out.slice(-400)}`);
  return { code: r.code, data: JSON.parse(fs.readFileSync(outJson, 'utf8')) };
};

/** 现场合成：640×360/12fps/3s，纯色背景 + 移动方块，无人脸无文字 */
const synth = () => {
  const file = path.join(tmp, 'synthetic.mp4');
  const code = `
import cv2, numpy as np
w, h, fps, n = 640, 360, 12, 36
vw = cv2.VideoWriter(${JSON.stringify(file)}, cv2.VideoWriter_fourcc(*'mp4v'), fps, (w, h))
for i in range(n):
    f = np.full((h, w, 3), 40, np.uint8)
    x = 20 + int((w - 140) * i / n)
    cv2.rectangle(f, (x, 120), (x + 100, 220), (200, 200, 200), -1)
    vw.write(f)
vw.release()
print('ok')
`;
  const r = spawnSync('python', ['-c', code], { encoding: 'utf8' });
  assert(r.status === 0, `合成素材失败：${r.stderr?.slice(-200)}`);
  return file;
};

let video = process.env.SHOT_SAMPLE && fs.existsSync(process.env.SHOT_SAMPLE) ? process.env.SHOT_SAMPLE : '';
let source = 'SHOT_SAMPLE';
if (!video) {
  video = synth();
  source = '现场合成（无人脸/无文字）';
}

const base = runShot(video);
const pick = (data, id) => data.assertions.find((a) => a.id === id);

check('三条不再 skip', () => {
  const rows = ['S7', 'S8', 'S9'].map((id) => pick(base.data, id));
  const missing = rows.filter((row) => !row).map((_, i) => ['S7', 'S8', 'S9'][i]);
  assert(!missing.length, `输出里缺断言：${missing.join('、')}`);
  const skipped = rows.filter((row) => row.status === 'skip').map((row) => row.id);
  assert(!skipped.length, `${skipped.join('、')} 仍是 skip`);
  return rows.map((row) => `${row.id}=${row.status}`).join(' / ');
});

check('证据等级为 machine-proxy', () => {
  const bad = ['S7', 'S8', 'S9']
    .map((id) => pick(base.data, id))
    .filter((row) => row.evidence !== 'machine-proxy');
  assert(!bad.length, `证据等级不对：${bad.map((r) => `${r.id}=${r.evidence}`).join('、')}`);
  return '3/3 均为 machine-proxy';
});

check('没人脸时 S7 必须 info，不许 pass', () => {
  const s7 = pick(base.data, 'S7');
  if (s7.status === 'skip') throw new Error('仍是 skip');
  // 只有现场合成片保证"无人脸"；用户给的真实片可能有人脸，此时只要求不是 skip
  if (source !== 'SHOT_SAMPLE') {
    assert(s7.status === 'info', `无人脸素材的 S7 应为 info，实际 ${s7.status}`);
    assert(String(s7.rule).includes('无脸'), 'rule 未写明"无脸可判"');
    const faceKey = Object.keys(s7.value).find((key) => key.includes('人脸'));
    return `info · ${faceKey ? s7.value[faceKey] : '?'} 帧有脸`;
  }
  return `${s7.status}（真实素材，不强制 info）`;
});

check('未给 --actions 时 S8 只报不判', () => {
  const s8 = pick(base.data, 'S8');
  assert(s8.status === 'info', `未给 --actions 时 S8 应为 info，实际 ${s8.status}`);
  assert(String(s8.rule).includes('--actions'), 'rule 未说明需要 --actions');
  return 'info';
});

check('给了 --actions 才走判定', () => {
  const { data } = runShot(video, ['--actions', '前=0-1.5,后=1.5-3']);
  const s8 = pick(data, 'S8');
  assert(['pass', 'fail'].includes(s8.status), `给了 --actions 后 S8 应判 pass/fail，实际 ${s8.status}`);
  return s8.status;
});

check('输出结构未变', () => {
  for (const key of ['file', 'meta', 'assertions', 'summary', 'verdict']) {
    assert(key in base.data, `JSON 缺顶层字段 ${key}`);
  }
  return 'file/meta/assertions/summary/verdict 齐';
});

check('输入错误退出码为 2', () => {
  const r = py([path.join(tmp, 'not-a-video.mp4')]);
  assert(r.code === 2, `不存在的文件应返回 2，实际 ${r.code}`);
  return 'rc=2';
});

check('临界带纪律未被删除', () => {
  const text = fs.readFileSync(script, 'utf8');
  assert(text.includes('id_margin'), '源码里找不到 id_margin，临界带可能被删');
  assert(text.includes('临界'), '源码里找不到「临界」说明，纪律可能被删');
  return 'id_margin + 临界说明都在';
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n素材：${source}\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
