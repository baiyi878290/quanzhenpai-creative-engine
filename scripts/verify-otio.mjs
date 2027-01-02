/**
 * OpenTimelineIO 集成门禁（卡片 3）
 *
 * 断言四件事：
 *   ① OTIO 可用时走 OTIO（engine=otio），字段映射正确，unreadable 原样透传
 *   ② OTIO 不可用时回落原生解析（engine=native），并说明为什么没用 OTIO
 *   ③ .otio 输入在 OTIO 不可用时如实报错，绝不假成功
 *   ④ EDL 没声明帧率且调用方没给 fps → fps_required（不自猜）；声明了则放行
 * 另加一条真实验收：同一份 EDL，OTIO 与原生两条链路读出的片段数/总帧数必须一致。
 *
 * 跑法：npm run verify:otio
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureOtio, detectOtio } from '../src/desktop/otio.ts';
import { runEditKit } from '../src/desktop/editProject.ts';

const checks = [];
const results = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message || '断言失败'); };

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-otio-gate-'));
fs.mkdirSync(path.join(WORK, 'edit'), { recursive: true });
fs.mkdirSync(path.join(WORK, 'exports'), { recursive: true });

const EDL = [
  'TITLE: GATE',
  'FCM: NON-DROP FRAME',
  '',
  '001  AX       V     C        00:00:00:00 00:00:04:00 00:00:00:00 00:00:04:00',
  '* FROM CLIP NAME: A',
  '002  BX       V     C        00:00:04:00 00:00:08:00 00:00:04:00 00:00:08:00',
  '* FROM CLIP NAME: B',
  '003  AX       V     D    025 00:00:08:00 00:00:10:00 00:00:08:00 00:00:10:00',
  '* COMMENT: 备注行',
  '',
].join('\n');
const EDL_NO_FCM = [
  '001  AX       V     C        00:00:00:00 00:00:04:00 00:00:00:00 00:00:04:00',
  '002  BX       V     C        00:00:04:00 00:00:08:00 00:00:04:00 00:00:08:00',
  '',
].join('\n');
const FCPXML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" name="FFVideoFormat1080p25" frameDuration="1/25s"/>
    <asset id="a1" name="shot1" duration="100/25s"/>
  </resources>
  <library><event name="e"><project name="p"><sequence duration="200/25s" format="r1"><spine>
    <asset-clip ref="a1" name="shot1" offset="0s" duration="100/25s" start="0s"/>
    <transition offset="100/25s" duration="10/25s" name="dissolve"/>
    <clip name="title" offset="100/25s" duration="100/25s"/>
  </spine></sequence></project></event></library>
  <effect id="fx1" name="grade"/>
  <marker start="10/25s" duration="5/25s"/>
  <marker start="50/25s" duration="5/25s"/>
</fcpxml>`;

fs.writeFileSync(path.join(WORK, 'edit', 'timeline.edl'), EDL, 'utf8');
fs.writeFileSync(path.join(WORK, 'edit', 'plain.edl'), EDL_NO_FCM, 'utf8');
fs.writeFileSync(path.join(WORK, 'edit', 'cut.fcpxml'), FCPXML, 'utf8');
fs.writeFileSync(path.join(WORK, 'edit', 'timeline.otio'), '{"OTIO":true}', 'utf8');

/** OTIO 规范化输出：2 个片段、总 200 帧、三类未纳入字段 */
const OTIO_DATA = {
  ok: true,
  data: {
    fps: 25,
    durationFrames: 200,
    tracks: [{
      index: 0,
      name: 'V1',
      kind: 'video',
      clips: [
        { name: 'A', in: 0, out: 100, duration: 100, startFrame: 0, reel: '' },
        { name: 'B', in: 100, out: 200, duration: 100, startFrame: 100, reel: '' },
      ],
    }],
    unreadable: [
      { field: 'transitions', count: 2, reason: '转场未纳入统一模型' },
      { field: 'effects', count: 1, reason: '特效未纳入统一模型' },
      { field: 'markers', count: 3, reason: '标记点未纳入统一模型' },
    ],
    otioVersion: '0.17.0',
  },
};

/** 假 Python：-c 探测（返回版本 + 支持的扩展名）；--out 落盘；否则返回规范化 JSON */
const otioRunnerOk = async (args) => {
  if (args.includes('-c')) {
    return { ok: true, stdout: JSON.stringify({ version: '0.18.1', suffixes: ['edl', 'fcpxml', 'otio'] }) };
  }
  const outAt = args.indexOf('--out');
  if (outAt >= 0) {
    fs.writeFileSync(args[outAt + 1], '{"OTIO":true}', 'utf8');
    return { ok: true, stdout: JSON.stringify({ ok: true, data: { out: args[outAt + 1] } }) };
  }
  return { ok: true, stdout: JSON.stringify(OTIO_DATA) };
};
/** 假 Python：装了 OTIO 但只有核心适配器（实测 0.18.1 的默认状态：EDL/FCPXML 需插件包） */
const otioRunnerCoreOnly = async (args) => {
  if (args.includes('-c')) {
    return { ok: true, stdout: JSON.stringify({ version: '0.18.1', suffixes: ['otio', 'otioz', 'otiod'] }) };
  }
  return { ok: true, stdout: JSON.stringify(OTIO_DATA) };
};
/** 假 Python：完全不可用（模拟没装 opentimelineio） */
const otioRunnerMissing = async () => ({ ok: false, stdout: '', error: '未安装 opentimelineio' });

/* ── ① OTIO 可用路径 ── */
check('① OTIO 可用：EDL 走 engine=otio，字段与 unreadable 原样透传', async () => {
  configureOtio(otioRunnerOk);
  // EDL 必须显式给 fps 才交给 OTIO（无帧率时 OTIO 会按 24 算，见 ⑬）
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25 });
  assert(r.ok, `期望成功：${r.error?.code} ${r.error?.hint}`);
  assert(r.data.engine === 'otio', `engine=${r.data.engine}`);
  assert(r.data.fps === 25, `fps=${r.data.fps}`);
  assert(r.data.clipCount === 2 && r.data.durationFrames === 200, `clips=${r.data.clipCount} frames=${r.data.durationFrames}`);
  assert((r.data.unreadable || []).length === 3, `unreadable=${JSON.stringify(r.data.unreadable)}`);
  return `engine=otio clips=${r.data.clipCount} unreadable=${r.data.unreadable.length}`;
});

check('② exportOtio=true：产出 exports/<同名>.otio 并回路径', async () => {
  configureOtio(otioRunnerOk);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25, exportOtio: true });
  assert(r.ok, `期望成功：${r.error?.hint}`);
  assert(r.data.otioFile === 'exports/plain.otio', `otioFile=${r.data.otioFile}`);
  assert(fs.existsSync(path.join(WORK, 'exports', 'plain.otio')), '.otio 文件没有真正落盘');
  return r.data.otioFile;
});

/* ── ② OTIO 不可用路径 ── */
check('③ OTIO 不可用：回落原生解析且说明原因，不假报 otio', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.edl' });
  assert(r.ok, `期望回落成功：${r.error?.code} ${r.error?.hint}`);
  assert(r.data.engine === 'native', `engine=${r.data.engine}`);
  assert((r.data.notes || []).some((note) => note.includes('OTIO 未参与')), `notes=${JSON.stringify(r.data.notes)}`);
  assert(r.data.clipCount === 3, `clips=${r.data.clipCount}`);
  return `engine=native clips=${r.data.clipCount}`;
});

check('④ .otio 输入在 OTIO 不可用时如实报错（不假成功）', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.otio' });
  assert(!r.ok, '.otio 在无 OTIO 时被当成功读出来了');
  assert(/otio/i.test(r.error?.code || ''), `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

/* ── ③ 帧率契约 ── */
check('⑤ EDL 无 FCM 且未传 fps：返回 fps_required', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl' });
  assert(!r.ok && r.error?.code === 'fps_required', `code=${r.error?.code} hint=${r.error?.hint}`);
  return `code=${r.error.code}`;
});

check('⑥ EDL 无 FCM 但显式传 fps：正常解析', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25 });
  assert(r.ok, `期望成功：${r.error?.code}`);
  assert(r.data.fps === 25 && r.data.clipCount === 2, `fps=${r.data.fps} clips=${r.data.clipCount}`);
  return `fps=${r.data.fps} clips=${r.data.clipCount}`;
});

check('⑦ EDL 自带 FCM 时不误拦（不算自猜）', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.edl' });
  assert(r.ok && r.data.fps === 25, `ok=${r.ok} fps=${r.data?.fps}`);
  return `fps=${r.data.fps}`;
});

/* ── ④ 原生 unreadable ── */
check('⑧ 原生 EDL 的转场/备注计入 unreadable', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.edl' });
  const fields = (r.data.unreadable || []).map((item) => item.field);
  assert(fields.includes('transitions'), `fields=${fields.join(',')}`);
  assert(fields.includes('comments'), `fields=${fields.join(',')}`);
  return fields.join(',');
});

check('⑨ 原生 FCPXML 的 effect/transition/marker 计入 unreadable（≥3 类）', async () => {
  configureOtio(otioRunnerMissing);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/cut.fcpxml' });
  assert(r.ok, `期望成功：${r.error?.code} ${r.error?.hint}`);
  const fields = (r.data.unreadable || []).map((item) => item.field);
  for (const field of ['effects', 'transitions', 'markers']) {
    assert(fields.includes(field), `缺 ${field}，实际=${fields.join(',')}`);
  }
  return fields.join(',');
});

/* ── ⑤ 两条链路一致性（验收标准） ── */
check('⑩ 同一份 EDL：OTIO 与原生读出的片段数/总帧数/帧率一致', async () => {
  configureOtio(otioRunnerMissing);
  const native = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25 });
  configureOtio(otioRunnerOk);
  const viaOtio = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25 });
  assert(native.ok && viaOtio.ok, '两条链路必须都成功');
  assert(native.data.durationFrames === viaOtio.data.durationFrames,
    `时长不一致：native=${native.data.durationFrames} otio=${viaOtio.data.durationFrames}`);
  assert(native.data.clipCount === viaOtio.data.clipCount,
    `片段数不一致：native=${native.data.clipCount} otio=${viaOtio.data.clipCount}`);
  assert(native.data.fps === viaOtio.data.fps, `帧率不一致：${native.data.fps} vs ${viaOtio.data.fps}`);
  return `duration=${native.data.durationFrames} clips=${native.data.clipCount} fps=${native.data.fps}`;
});

check('⑪ 未注入执行器时 detectOtio 如实返回不可用（不抛错）', async () => {
  configureOtio(null);
  const status = await detectOtio();
  assert(status.ok === false, '未注入却报告可用');
  assert(status.reason.length > 0, '没有给出原因');
  return status.reason;
});

check('⑬ 无显式 fps 的 EDL 即使 OTIO 可用也不交给 OTIO（OTIO 会按 24fps 算）', async () => {
  configureOtio(otioRunnerOk);
  // timeline.edl 有 FCM 头：原生能读到 25fps，OTIO 无 --fps 时会当 24fps → 必须走原生
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.edl' });
  assert(r.ok, `期望回落原生：${r.error?.code} ${r.error?.hint}`);
  assert(r.data.engine === 'native', `engine=${r.data.engine}`);
  assert(r.data.fps === 25, `fps=${r.data.fps}`);
  const notes = (r.data.notes || []).join('|');
  assert(notes.includes('24fps'), `notes 没说明原因：${notes}`);
  return `engine=native fps=${r.data.fps}`;
});

check('⑫ 装了 OTIO 但缺 EDL 适配器：回落原生并说明要装哪个包', async () => {
  configureOtio(otioRunnerCoreOnly);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/plain.edl', fps: 25 });
  assert(r.ok, `期望回落成功：${r.error?.code} ${r.error?.hint}`);
  assert(r.data.engine === 'native', `engine=${r.data.engine}`);
  const notes = (r.data.notes || []).join('|');
  assert(notes.includes('otio-cmx3600-adapter'), `notes 没告诉缺哪个包：${notes}`);
  return '已说明缺 otio-cmx3600-adapter';
});

check('⑭ FCPXML 走内置解析（OTIO 会丢 generator 片段）', async () => {
  configureOtio(otioRunnerOk);
  const r = await runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/cut.fcpxml' });
  assert(r.ok, `期望成功：${r.error?.code}`);
  assert(r.data.engine === 'native', `engine=${r.data.engine}`);
  assert(r.data.clipCount === 2, `clips=${r.data.clipCount}`);
  const notes = (r.data.notes || []).join('|');
  assert(notes.includes('FCPXML 用内置解析'), `notes 没说明：${notes}`);
  return `engine=native clips=${r.data.clipCount}`;
});

/* ── 执行 ── */
for (const item of checks) {
  try {
    const detail = await item.fn();
    results.push({ name: item.name, ok: true });
    console.log(`PASS  ${item.name}${detail ? `  ${detail}` : ''}`);
  } catch (err) {
    results.push({ name: item.name, ok: false });
    console.log(`FAIL  ${item.name}  ${err.message}`);
  }
}
configureOtio(null);
try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* 临时目录 */ }

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log(`${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
