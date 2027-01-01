/**
 * 能力体系门禁（P5 单一入口）
 *
 * 一条命令跑完全部单元 + 集成断言：`node scripts/verify-capabilities.mjs`
 *
 * 为什么单入口：能力分散在 src/agent/capabilities.ts（注册表）、src/desktop/mediaKit.ts（音视频）、
 * src/desktop/editProject.ts（工程/交付）、src/tools/*.ts（工具面）四处，分头验证会出现
 * 「注册表绿了但兜底链断了」「kit 绿了但工具没接线」这类缝隙。这里按「用户能感知的行为」串成 8 个覆盖块，
 * 每块都走真实实现，只有 Electron 专属的那一层（IPC/系统通知）用桩替代并在输出里注明。
 *
 * 零 npm 依赖：只 import 项目源码 + Node 内置模块。源码是 .ts，因此
 *   1) 未带 --experimental-transform-types 时，本脚本先自我重启一次（带 flag），保证 `node <本文件>` 直接可用；
 *   2) 注册一个模块解析钩子，把源码里 `import './x.js'` 映射到 `./x.ts`（Node 类型剥离不做扩展名改写）。
 * 两条都在进程内完成，不需要 tsx / esbuild / 构建产物。
 *
 * 测试隔离：所有写操作只发生在 <数据目录>/projects/stress-cap-<时间戳>/ 内；
 *   真实素材（用户 7 个项目）只读，结束时按「路径+字节数+mtime」逐文件指纹复查其未被改动，
 *   最后删掉本次创建的项目并断言残留为空。
 *
 * 覆盖块：
 *   1. 注册表单元（注册/查询/执行、多跳兜底、环路、超时、根因 code、元信息一致性）
 *   2. 媒体集成（probe → 抽帧 → make_srt → 烧字幕 → 响度归一 → ProRes → 拼接，全走真实 ffmpeg）
 *   3. 结构化写入（单镜单字段 patch 的其余字节不变、快照回滚逐字节还原、越界句柄拒绝）
 *   4. 项目记忆（追加两次的分区结构与时间倒序、新进程读回）
 *   5. 工程状态 + 交付口（4 种格式解析、坏文件可定位、交付产物 sha256 与清单一致、重名不覆盖、越界拒绝）
 *   6. 检索出处（本地 HTTP 桩页面，断言 url/fetchedAt/quote 三字段）
 *   7. 通知（notify_user 降级到 event_only，断言产生 assistant.notice 事件）
 *   8. 视觉（未配置时明确报错不伪造成功；真实视觉调用交给 scripts/verify-vision.mjs）
 *
 * 退出码：0 = 全部通过；1 = 有 FAIL（SKIP 不算失败，但会在汇总里单列）。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const REAL_DATA = process.env.VERIFY_CAP_DATA || 'F:\\mCodex Studio';
const SAMPLE_PROJECT = '20261231-64f8d3';
const TS_FLAG = '--experimental-transform-types';

/* ── 0. 自我重启：让 `node scripts/verify-capabilities.mjs` 能直接吃 .ts 源码 ── */
if (!process.execArgv.includes(TS_FLAG)) {
  const child = spawnSync(
    process.execPath,
    [TS_FLAG, '--no-warnings', import.meta.filename, ...process.argv.slice(2)],
    { stdio: 'inherit', cwd: ROOT },
  );
  process.exit(child.status ?? 1);
}

/* ── 1. 解析钩子：源码里的 './x.js' → './x.ts'（类型剥离不改写扩展名） ── */
const RESOLVE_HOOK = [
  'export async function resolve(specifier, context, next) {',
  '  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {',
  '    try { return await next(specifier.slice(0, -3) + ".ts", context); } catch { /* 真 .js 就回原样 */ }',
  '  }',
  '  return next(specifier, context);',
  '}',
].join('\n');
register(`data:text/javascript,${encodeURIComponent(RESOLVE_HOOK)}`);

const src = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const results = [];
let currentBlock = '';
const block = (title) => {
  currentBlock = title;
  console.log(`\n── ${title} ──`);
};
const check = (name, ok, detail = '') => {
  results.push({ block: currentBlock, name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const skips = [];
const skip = (name, detail = '') => {
  skips.push({ block: currentBlock, name, detail });
  console.log(`SKIP  ${name}${detail ? `  ${detail}` : ''}`);
};

/**
 * 跑完才允许退出：如果断言中途把事件循环清空（例如 await 一个永不返回的能力），
 * Node 会静默退出并给 0，那种「没跑完也算通过」的门禁比没有门禁更危险。
 */
let finished = false;
process.on('beforeExit', () => {
  if (finished) return;
  console.error('\n门禁没有跑完就退出了（事件循环被清空），退出码按失败处理');
  process.exitCode = 1;
});

const stripTrailing = (text) => String(text ?? '').replace(/[.\s]+$/, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** 工具返回形如 "标签\n{json}" 或纯 JSON：都解析成对象，解析不了返回 null */
function parseJsonOut(text) {
  const raw = String(text ?? '');
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const tail = raw.slice(start);
  try {
    return JSON.parse(tail);
  } catch {
    // 被截断时尽力而为：去掉最后不完整的一行再试
    const cut = tail.lastIndexOf('\n');
    if (cut <= 0) return null;
    try { return JSON.parse(tail.slice(0, cut)); } catch { return null; }
  }
}

/** 真实项目指纹：路径 + 字节数 + mtime（毫秒），用来证明只读约束没被破坏 */
function fingerprint(dir) {
  const rows = [];
  const walk = (abs, rel) => {
    let stat;
    try { stat = fs.statSync(abs); } catch { return; }
    if (stat.isDirectory()) {
      rows.push(`${rel}|dir|${stat.mtimeMs}`);
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(abs, name), `${rel}/${name}`);
      return;
    }
    rows.push(`${rel}|${stat.size}|${stat.mtimeMs}`);
  };
  walk(dir, path.basename(dir));
  return rows.sort().join('\n');
}

/** 抽帧/烧字幕等媒体算子由 kit 直接落盘，这里只核对「文件真的在且不是空壳」 */
function fileInfo(abs) {
  try {
    const stat = fs.statSync(abs);
    return { exists: true, bytes: stat.size };
  } catch {
    return { exists: false, bytes: 0 };
  }
}

/* ── 夹具：全部落在本次创建的 stress-cap-* 项目里 ── */
const WORK_ID = `stress-cap-${Date.now().toString(36)}`;
const WORK = path.join(REAL_DATA, 'projects', WORK_ID);
const ASSETS = path.join(WORK, 'assets');
const EXPORTS = path.join(WORK, 'exports');

const BOARD_ORIGINAL = `${JSON.stringify([
  {
    no: 1, scene: '雨夜街头', shotSize: '全景', camera: '固定', seconds: 2,
    visual: '雨夜街头，霓虹倒映在积水里', dialogue: '你来了。',
    prompt: 'cinematic rainy street, neon reflection', image: 'assets/s1.png',
    note: '用户手改：这一镜不许动',
  },
  {
    no: 2, scene: '巷口', shotSize: '中景', camera: '手持', seconds: 1.5,
    visual: '主角回头，雨点打在肩上', dialogue: '三年了。',
    prompt: 'medium shot, rain on shoulder', image: 'assets/s2.png',
    note: '用户手改：保留构图',
  },
  {
    no: 3, scene: '天台', shotSize: '特写', camera: '推', seconds: 2.5,
    visual: '眼神收紧，远处广告牌闪烁', dialogue: '这次不会再输。',
    prompt: 'close up, blinking billboard', image: 'assets/s3.png',
    note: '用户手改：保留眼神',
  },
], null, 2)}\n`;

const CANVAS_ORIGINAL = `${JSON.stringify({
  version: 1,
  nodes: [
    { id: 'n1', type: 'image', x: 10, y: 20, w: 300, h: 200, z: 1, title: '主形象', params: { prompt: 'p1', model: 'm1', ratio: '3:4' }, visible: true },
    { id: 'n2', type: 'video', x: 400, y: 20, w: 300, h: 200, z: 2, title: '片头', params: { prompt: 'p2' }, visible: true },
  ],
}, null, 2)}\n`;

const EDL_BODY = `TITLE: 验证用剪辑
FCM: NON-DROP FRAME

001  AX       V     C        00:00:00:00 00:00:02:00 01:00:00:00 01:00:02:00
* FROM CLIP NAME: shot1.mp4
002  AX       V     C        00:00:02:00 00:00:04:00 01:00:02:00 01:00:04:00
* FROM CLIP NAME: shot2.mp4
003  AX       A     C        00:00:00:00 00:00:04:00 01:00:00:00 01:00:04:00
* FROM CLIP NAME: bgm.wav
`;

const FCPXML_BODY = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" name="FFVideoFormat1080p25" frameDuration="1/25s"/>
    <asset id="a1" name="shot1" duration="100/25s"/>
  </resources>
  <library>
    <event name="e">
      <project name="p">
        <sequence duration="200/25s" format="r1">
          <spine>
            <asset-clip ref="a1" name="shot1" offset="0s" duration="100/25s" start="0s"/>
            <clip name="title" offset="100/25s" duration="100/25s"/>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

const DAVINCI_BODY = `${JSON.stringify({
  frameRate: 25,
  tracks: [
    { name: 'V1', type: 'video', clips: [{ name: 'a.mp4', start: 0, end: 50 }, { name: 'b.mp4', start: 50, end: 100 }] },
    { name: 'A1', type: 'audio', clips: [{ name: 'bgm.wav', start: 0, end: 100 }] },
  ],
}, null, 2)}\n`;

const SRT_BODY = `1
00:00:00,000 --> 00:00:02,000
你来了。

2
00:00:02,000 --> 00:00:03,500
三年了。

3
00:00:03,500 --> 00:00:06,000
这次不会再输。
`;

const BROKEN_EDL = `TITLE: 坏时间码
FCM: NON-DROP FRAME

001  AX       V     C        00:00:00:00 00:00:0X:00 01:00:00:00 01:00:02:00
`;

const BROKEN_JSON = `{
  "frameRate": 25,
  "tracks": [
}
`;

function findSampleVideo() {
  const preferred = path.join(REAL_DATA, 'projects', SAMPLE_PROJECT, 'assets');
  const scan = (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => /\.(mp4|mov)$/i.test(name)).map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  const hit = scan(preferred)[0];
  if (hit) return hit;
  for (const id of fs.readdirSync(path.join(REAL_DATA, 'projects'))) {
    const found = scan(path.join(REAL_DATA, 'projects', id, 'assets'))[0];
    if (found) return found;
  }
  return '';
}

function seedWorkProject(sampleVideo) {
  for (const dir of [ASSETS, EXPORTS, path.join(WORK, 'edit')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, 'project.json'), `${JSON.stringify({
    id: WORK_ID, name: '能力体系门禁', mode: '国内流量剧', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
  fs.copyFileSync(sampleVideo, path.join(ASSETS, 'source.mp4'));
  fs.writeFileSync(path.join(WORK, 'board.json'), BOARD_ORIGINAL, 'utf8');
  fs.writeFileSync(path.join(WORK, 'canvas.json'), CANVAS_ORIGINAL, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'timeline.edl'), EDL_BODY, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'cut.fcpxml'), FCPXML_BODY, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'timeline.json'), DAVINCI_BODY, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'sub.srt'), SRT_BODY, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'broken.edl'), BROKEN_EDL, 'utf8');
  fs.writeFileSync(path.join(WORK, 'edit', 'broken.json'), BROKEN_JSON, 'utf8');
}

async function main() {
  if (!fs.existsSync(path.join(REAL_DATA, 'projects'))) throw new Error(`数据目录不存在：${REAL_DATA}（可用 VERIFY_CAP_DATA 覆盖）`);
  const sampleVideo = findSampleVideo();
  if (!sampleVideo) throw new Error(`在 ${REAL_DATA} 里找不到可用的 mp4 素材`);

  const realProjects = fs.readdirSync(path.join(REAL_DATA, 'projects'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('stress-cap-'));
  console.log(`数据目录 ${REAL_DATA}`);
  console.log(`真实项目 ${realProjects.length} 个：${realProjects.join('、')}`);
  console.log(`样本素材 ${sampleVideo}（只读）`);
  const before = new Map(realProjects.map((id) => [id, fingerprint(path.join(REAL_DATA, 'projects', id))]));
  // 上一次被 Ctrl-C / 管道截断打断时可能留下目录：记下来单独提示，不计入本次判定（也不替别人删）
  const stale = fs.readdirSync(path.join(REAL_DATA, 'projects')).filter((name) => name.startsWith('stress-cap-'));
  if (stale.length) console.log(`注意：检测到 ${stale.length} 个上次中断留下的目录（不计入本次判定）：${stale.join('、')}`);

  seedWorkProject(sampleVideo);
  console.log(`测试项目 ${WORK_ID}（结束会删除）`);

  /* ── 加载真实模块 ── */
  const cap = await src('src/agent/capabilities.ts');
  const mediaKitMod = await src('src/desktop/mediaKit.ts');
  const editKitMod = await src('src/desktop/editProject.ts');
  const notifyMod = await src('src/desktop/notify.ts');
  const channelsMod = await src('src/desktop/bridge/channels.ts');
  const toolsIndex = await src('src/tools/index.ts');
  const mediaTools = await src('src/tools/media.ts');
  const patchTools = await src('src/tools/projectPatch.ts');
  const memoryTools = await src('src/tools/projectMemory.ts');
  const editTools = await src('src/tools/editProject.ts');
  const notifyTools = await src('src/tools/notify.ts');
  const visionTools = await src('src/tools/vision.ts');
  const webTools = await src('src/tools/web.ts');

  const mediaKit = async (payload) => JSON.stringify(await mediaKitMod.runMediaKit(payload));
  const editKit = async (payload) => JSON.stringify(await editKitMod.runEditKit(payload));
  const capCtx = () => ({ root: WORK, mediaKit, editKit });
  const toolCtx = (extra = {}) => ({ root: WORK, approval: { mode: 'auto' }, readOnly: false, maxOutput: 20000, ...extra });

  /* ══ 覆盖块 1：注册表单元 ══ */
  block('1. 注册表单元：注册 / 查询 / 兜底链 / 环路 / 超时 / 根因');

  check('注册表拒绝非法 id', (() => {
    try {
      cap.registerCapability({ id: 'Bad Id', title: 'x', when: 'x', tier: 1, run: async () => ({ ok: true }) });
      return false;
    } catch (err) {
      return /小写点分/.test(err.message);
    }
  })());

  check('注册表拒绝缺 run 的能力', (() => {
    try {
      cap.registerCapability({ id: 'test.no_run', title: 'x', when: 'x', tier: 1 });
      return false;
    } catch (err) {
      return /缺少 run/.test(err.message);
    }
  })());

  cap.registerCapability({
    id: 'test.primary',
    title: '主档（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'primary_failed', hint: '主档失败：没有可用的编码器', tried: [] } }),
    fallbacks: ['test.mid'],
  });
  cap.registerCapability({
    id: 'test.mid',
    title: '中间档（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'mid_failed', hint: '中间档也失败', tried: [] } }),
    fallbacks: ['test.final'],
  });
  cap.registerCapability({
    id: 'test.final',
    title: '末档（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: true, data: { answer: 42 } }),
  });

  check('按 id 能查到已注册能力', cap.getCapability('test.final')?.id === 'test.final');
  const multiHop = await cap.runCapability('test.primary', {}, capCtx());
  check('多跳兜底：主档→中间档→末档最终成功', multiHop.ok === true && multiHop.data?.via === 'test.final' && multiHop.data?.answer === 42);
  check('多跳兜底：tried 顺序与降级链一致', JSON.stringify(multiHop.data?.tried) === JSON.stringify(['test.primary', 'test.mid', 'test.final']),
    `tried=${JSON.stringify(multiHop.data?.tried)}`);

  cap.registerCapability({
    id: 'test.root_cause',
    title: '根因档（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'codec_missing', hint: '没有可用的 libx264 编码器', tried: [] } }),
    fallbacks: ['test.noise'],
  });
  cap.registerCapability({
    id: 'test.noise',
    title: '噪音档（测试）',
    when: '单元测试用（诊断档，报错与根因无关）',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'probe_failed', hint: '诊断档：读不到媒体信息', tried: [] } }),
  });
  const rootCause = await cap.runCapability('test.root_cause', {}, capCtx());
  check('全部失败时返回根因 code（不是最后一档的噪音）', rootCause.ok === false && rootCause.error?.code === 'codec_missing',
    `code=${rootCause.error?.code}`);
  check('全部失败的 hint 同时带上降级轨迹', /降级也失败/.test(rootCause.error?.hint || '') && /test\.noise/.test(rootCause.error?.hint || ''));

  cap.registerCapability({
    id: 'test.loop_a',
    title: '环路 A（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'loop_a', hint: 'A 失败', tried: [] } }),
    fallbacks: ['test.loop_b'],
  });
  cap.registerCapability({
    id: 'test.loop_b',
    title: '环路 B（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'loop_b', hint: 'B 失败', tried: [] } }),
    fallbacks: ['test.loop_a'],
  });
  const loopStart = Date.now();
  const loop = await cap.runCapability('test.loop_a', {}, capCtx());
  check('环路保护：A→B→A 不无限循环', loop.ok === false && Date.now() - loopStart < 2000,
    `tried=${JSON.stringify(loop.error?.tried)} 耗时=${Date.now() - loopStart}ms`);
  check('环路保护：每个能力只执行一次', JSON.stringify(loop.error?.tried) === JSON.stringify(['test.loop_a', 'test.loop_b']));

  cap.registerCapability({
    id: 'test.slow',
    title: '慢档（测试）',
    when: '单元测试用',
    tier: 3,
    timeoutMs: 60,
    // 卡住但保留一个真实定时器：纯 new Promise(() => {}) 会让事件循环提前清空，
    // Node 会静默退出（退出码 0），门禁就成了「没跑完也算通过」
    run: () => new Promise((resolve) => { setTimeout(() => resolve({ ok: true }), 400); }),
    fallbacks: ['test.slow_backup'],
  });
  cap.registerCapability({
    id: 'test.slow_backup',
    title: '慢档兜底（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: true, data: { rescued: true } }),
  });
  const slowStart = Date.now();
  const timeout = await cap.runCapability('test.slow', {}, capCtx());
  const slowCost = Date.now() - slowStart;
  check('超时降级：卡死的一档被掐断并走兜底', timeout.ok === true && timeout.data?.via === 'test.slow_backup', `耗时 ${slowCost}ms`);
  check('超时确实在 timeoutMs 附近触发（不是等到底）', slowCost < 1500, `耗时 ${slowCost}ms`);

  cap.registerCapability({
    id: 'test.dangling',
    title: '悬空兜底（测试）',
    when: '单元测试用',
    tier: 3,
    run: async () => ({ ok: false, error: { code: 'dangling_failed', hint: '没有注册兜底档', tried: [] } }),
    fallbacks: ['test.not_exists'],
  });
  const dangling = await cap.runCapability('test.dangling', {}, capCtx());
  check('兜底档不存在时报原档错误（不伪装成 unknown_capability）', dangling.error?.code === 'dangling_failed');

  const unknown = await cap.runCapability('test.not_registered', {}, capCtx());
  check('未注册能力给出 unknown_capability + 可用清单', unknown.error?.code === 'unknown_capability' && /可用能力/.test(unknown.error?.hint || ''));

  // 兜底链自洽：真实能力的每个 fallbacks 都必须存在（悬空 id 会在运行时变成静默失败）
  const metas = cap.listCapabilities();
  const ids = new Set(metas.map((item) => item.id));
  const danglingReal = metas.filter((item) => !item.id.startsWith('test.') && item.fallbacks.some((next) => !ids.has(next)));
  check('真实能力的兜底链没有悬空 id', danglingReal.length === 0,
    danglingReal.map((item) => `${item.id}→${item.fallbacks.filter((n) => !ids.has(n)).join('/')}`).join('；'));

  check('元信息完整：id/中文名/when/tier 都在，且不含 run', metas.every((item) =>
    /^[a-z0-9_.]+$/.test(item.id) && item.title && item.when && [1, 2, 3].includes(item.tier) && item.run === undefined));
  check('listCapabilities 支持按 tier 过滤', cap.listCapabilities({ tier: 2 }).every((item) => item.tier === 2)
    && cap.listCapabilities({ tier: 2 }).length > 0);

  const expectedCaps = [
    'media.probe', 'media.extract_frames', 'media.extract_frames.lite', 'media.concat', 'media.concat.reencode',
    'media.subtitle_burn', 'media.subtitle_burn.lite', 'media.make_srt', 'media.make_srt.lite',
    'media.loudnorm', 'media.loudnorm.single', 'media.export_prores', 'media.export_prores.short',
    'edit.read_timeline', 'edit.read_timeline.loose', 'edit.write_delivery', 'edit.write_delivery.partial',
    'notify.user', 'notify.user.event_only',
  ];
  const missingCaps = expectedCaps.filter((id) => !ids.has(id));
  check(`工具模块加载后注册了全部 ${expectedCaps.length} 条能力`, missingCaps.length === 0, `缺 ${missingCaps.join('、') || '无'}`);

  /* ══ 覆盖块 2：媒体集成（真实 ffmpeg） ══ */
  block('2. 媒体集成：probe → 抽帧 → make_srt → 烧字幕 → 响度归一 → ProRes → 拼接');

  if (!mediaKitMod.hasFfmpeg()) {
    skip('整个媒体块', '未检测到系统 ffmpeg/ffprobe（PATH 上没有），媒体断言全部跳过');
  } else {
    const source = 'assets/source.mp4';
    const probe = await mediaKitMod.runMediaKit({ op: 'probe', root: WORK, file: source });
    const info = probe.data?.probe;
    check('probe 读出真实参数（1280x720 / 有音轨）', probe.ok === true && info?.video?.width === 1280 && info?.video?.height === 720,
      `${info?.video?.width}x${info?.video?.height} ${info?.video?.codec} ${info?.video?.fps}fps`);
    check('probe 报出音轨采样率与声道', info?.audio?.codec === 'aac' && info.audio.sampleRate > 0 && info.audio.channels === 2,
      `${info?.audio?.codec} ${info?.audio?.sampleRate}Hz ${info?.audio?.channels}ch`);

    const probeTool = parseJsonOut(await mediaTools.mediaProbeTool.run({ file: source }, toolCtx({ mediaKit })));
    check('工具层 media_probe → 注册表 → kit 全链路连通', probeTool?.ok === true && probeTool?.data?.via === 'media.probe');

    const outside = await mediaKitMod.runMediaKit({ op: 'probe', root: WORK, file: 'C:/Windows/System32/drivers/etc/hosts' });
    check('项目外输入被拒（outside_project）', outside.ok === false && outside.error?.code === 'outside_project', `code=${outside.error?.code}`);
    const missing = await mediaKitMod.runMediaKit({ op: 'probe', root: WORK, file: 'assets/none.mp4' });
    check('不存在的输入给出 file_missing', missing.ok === false && missing.error?.code === 'file_missing');

    const capProbe = await cap.runCapability('media.probe', { file: source }, capCtx());
    check('能力层 media.probe 返回 via/tried 轨迹', capProbe.ok === true && capProbe.data?.via === 'media.probe'
      && JSON.stringify(capProbe.data?.tried) === JSON.stringify(['media.probe']));

    // 抽帧：两条时间点，产物必须是真图片
    const frames = await mediaKitMod.runMediaKit({ op: 'extract_frames', root: WORK, file: source, timings: [0.2, 1.4], prefix: 'gt' });
    const frameFiles = frames.data?.files || [];
    check('抽帧产出 2 张且每张 >2KB', frames.ok === true && frameFiles.length === 2
      && frameFiles.every((item) => fileInfo(item.path).bytes > 2000),
      frameFiles.map((item) => `${path.basename(item.path)}=${item.bytes}B`).join(' '));
    check('抽帧时间点与请求一致', JSON.stringify(frameFiles.map((item) => item.t)) === JSON.stringify([0.2, 1.4]));

    // make_srt：从 board.json 的 dialogue 累计时间轴
    const srt = await mediaKitMod.runMediaKit({ op: 'make_srt', root: WORK, source: 'board', name: 'gate', outDir: 'exports' });
    const srtAbs = srt.data?.outputs?.[0]?.path;
    const srtText = srtAbs ? fs.readFileSync(srtAbs, 'utf8') : '';
    check('make_srt 生成 3 段字幕且时间码合规', srt.ok === true && srt.data?.cues === 3
      && (srtText.match(/\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/g) || []).length === 3,
      `cues=${srt.data?.cues} 总时长=${srt.data?.totalSeconds}s`);
    check('make_srt 时间轴按镜头时长累计（2+1.5+2.5=6s）', Math.abs(Number(srt.data?.totalSeconds) - 6) < 0.01, `总时长=${srt.data?.totalSeconds}s`);

    // 烧字幕：音轨必须留下，时长不能漂
    const burn = await mediaKitMod.runMediaKit({ op: 'subtitle_burn', root: WORK, file: source, srt: 'exports/gate.srt', name: 'burn', fontName: 'Microsoft YaHei' });
    check('烧字幕成功且保留音轨', burn.ok === true && burn.data?.audioKept === true && fileInfo(burn.data?.outputs?.[0]?.path).bytes > 0,
      `${path.basename(burn.data?.outputs?.[0]?.path || '')} ${burn.data?.outputs?.[0]?.bytes}B`);
    check('烧字幕时长与源一致（±0.5s）', Math.abs(Number(burn.data?.probe?.seconds) - Number(info?.seconds)) <= 0.5,
      `${burn.data?.probe?.seconds}s vs ${info?.seconds}s`);

    // 响度归一：实测 LUFS 必须落在 -24±1.5
    const loud = await mediaKitMod.runMediaKit({ op: 'loudnorm', root: WORK, file: source, name: 'gate-loud' });
    const lufs = Number(loud.data?.measuredAfter?.inputLufs);
    check('响度归一的实测 LUFS 在 -24±1.5', loud.ok === true && Number.isFinite(lufs) && Math.abs(lufs + 24) <= 1.5,
      `实测 ${lufs} LUFS（目标 -24，偏差 ${Number.isFinite(lufs) ? (lufs + 24).toFixed(2) : 'N/A'}）`);
    check('响度归一写出 48k 音轨且画面未被重编码错', loud.data?.probe?.audio?.sampleRate === 48000 && loud.data?.withinTolerance === true);

    // ProRes：短样片 2 秒，断言 pix_fmt / 音频
    const proresStarted = Date.now();
    const prores = await mediaKitMod.runMediaKit({ op: 'export_prores', root: WORK, file: source, seconds: 2, name: 'gate-prores' });
    const proresCost = Date.now() - proresStarted;
    const proresProbe = prores.data?.probe;
    check('ProRes 导出 3840x2160 prores_ks 且 yuv422p10le', prores.ok === true
      && /prores/i.test(proresProbe?.video?.codec || '') && proresProbe?.video?.pixFmt === 'yuv422p10le'
      && proresProbe?.video?.width === 3840 && proresProbe?.video?.height === 2160,
      `${proresProbe?.video?.codec} ${proresProbe?.video?.pixFmt} ${proresProbe?.video?.width}x${proresProbe?.video?.height} 耗时 ${proresCost}ms`);
    check('ProRes 音轨为 PCM 48k', /pcm/i.test(proresProbe?.audio?.codec || '') && proresProbe?.audio?.sampleRate === 48000,
      `${proresProbe?.audio?.codec} ${proresProbe?.audio?.sampleRate}Hz`);
    check('ProRes 只导了 2 秒（-t 生效）', Number(proresProbe?.seconds) > 1.5 && Number(proresProbe?.seconds) < 2.6, `${proresProbe?.seconds}s`);

    // 拼接：从同一条素材切两段再无损接上（-c copy 路径）
    const segA = path.join(ASSETS, 'seg-a.mp4');
    const segB = path.join(ASSETS, 'seg-b.mp4');
    const cutOk = [
      spawnSync('ffmpeg', ['-y', '-ss', '0', '-t', '1', '-i', path.join(ASSETS, 'source.mp4'), '-c', 'copy', segA], { windowsHide: true }).status === 0,
      spawnSync('ffmpeg', ['-y', '-ss', '2', '-t', '1', '-i', path.join(ASSETS, 'source.mp4'), '-c', 'copy', segB], { windowsHide: true }).status === 0,
    ].every(Boolean);
    check('夹具：同源两段（各 1 秒）已切好', cutOk && fileInfo(segA).exists && fileInfo(segB).exists);
    const concat = await mediaKitMod.runMediaKit({ op: 'concat', root: WORK, files: ['assets/seg-a.mp4', 'assets/seg-b.mp4'], name: 'gate-cat' });
    check('无损拼接产出单条且时长≈两段之和', concat.ok === true && concat.data?.variant === 'default'
      && Math.abs(Number(concat.data?.probe?.seconds) - Number(concat.data?.expectedSeconds)) <= 0.5,
      `产物 ${concat.data?.probe?.seconds}s / 期望 ${concat.data?.expectedSeconds}s`);

    // 真实能力的多跳兜底：输入不存在 → 主档/低配档/诊断档全失败，报根因而不是最后一档
    const capFail = await cap.runCapability('media.extract_frames', { file: 'assets/none.mp4' }, capCtx());
    check('媒体能力的多跳兜底全失败时报根因 code', capFail.ok === false && capFail.error?.code === 'file_missing',
      `code=${capFail.error?.code} tried=${JSON.stringify(capFail.error?.tried)}`);
    check('媒体能力兜底轨迹覆盖主档+低配档+诊断档', JSON.stringify(capFail.error?.tried)
      === JSON.stringify(['media.extract_frames', 'media.extract_frames.lite', 'media.probe']));

    // 供后面交付口复用：母版直接用响度归一的产物
    fs.writeFileSync(path.join(WORK, '.gate-state.json'), JSON.stringify({
      master: path.relative(WORK, loud.data?.outputs?.[0]?.path || '').replace(/\\/g, '/'),
      loudSeconds: loud.data?.probe?.seconds,
    }), 'utf8');
  }

  /* ══ 覆盖块 3：结构化写入 ══ */
  block('3. 结构化写入：单镜单字段 patch / 快照回滚 / 越界句柄');

  const boardBefore = fs.readFileSync(path.join(WORK, 'board.json'), 'utf8');
  const boardBeforeDoc = JSON.parse(boardBefore);
  const patchOut = parseJsonOut(await patchTools.boardPatchTool.run({ shot: 2, fields: { visual: '主角回头，雨水顺着下巴滴落' } }, toolCtx()));
  const boardAfter = fs.readFileSync(path.join(WORK, 'board.json'), 'utf8');
  const boardAfterDoc = JSON.parse(boardAfter);
  check('board_patch 只改目标字段', boardAfterDoc[1].visual === '主角回头，雨水顺着下巴滴落' && patchOut?.shot === 2);
  check('未指定的其他镜头逐字节不变', JSON.stringify(boardAfterDoc[0]) === JSON.stringify(boardBeforeDoc[0])
    && JSON.stringify(boardAfterDoc[2]) === JSON.stringify(boardBeforeDoc[2]));
  check('同一镜的其余字段逐字节不变', Object.keys(boardBeforeDoc[1])
    .filter((key) => key !== 'visual')
    .every((key) => JSON.stringify(boardBeforeDoc[1][key]) === JSON.stringify(boardAfterDoc[1][key])));
  check('白名单外的字段（note）原样保留', boardAfterDoc[1].note === '用户手改：保留构图');
  check('镜头总数不变（没有被整段重写）', boardAfterDoc.length === boardBeforeDoc.length && patchOut?.untouchedShots === 2);

  const handle = patchOut?.snapshot;
  const snapshotAbs = handle ? path.join(WORK, ...String(handle).split('/')) : '';
  check('写入前留下了快照，句柄形如 .trae/snapshots/<ts>-board.json',
    Boolean(handle) && /^\.trae\/snapshots\/\d+-board\.json$/.test(String(handle)), String(handle));
  check('快照内容与原文逐字节一致', Boolean(snapshotAbs) && fs.existsSync(snapshotAbs)
    && fs.readFileSync(snapshotAbs, 'utf8') === boardBefore);

  const rollbackOut = parseJsonOut(await patchTools.projectRollbackTool.run({ handle }, toolCtx()));
  check('project_rollback 还原后与原文件逐字节一致', fs.readFileSync(path.join(WORK, 'board.json'), 'utf8') === boardBefore,
    `rollback ok=${rollbackOut?.ok}`);
  check('回滚本身也留了备份快照（可再回滚）', /^\.trae\/snapshots\//.test(String(rollbackOut?.backup || '')));

  const badHandle = await patchTools.projectRollbackTool.run({ handle: '../../../etc/passwd' }, toolCtx());
  check('越界快照句柄被拒', /handle 不合法/.test(badHandle), stripTrailing(badHandle).slice(0, 40));
  const nonSnapshot = await patchTools.projectRollbackTool.run({ handle: 'board.json' }, toolCtx());
  check('非快照路径的句柄被拒', /handle 不合法/.test(nonSnapshot));
  const badField = await patchTools.boardPatchTool.run({ shot: 1, fields: { type: 'video' } }, toolCtx());
  check('白名单外字段被拒并列出可改字段', /不允许修改字段/.test(badField) && /visual/.test(badField));
  const noShot = await patchTools.boardPatchTool.run({ shot: 99, fields: { visual: 'x' } }, toolCtx());
  check('不存在的镜号给出可读错误', /找不到第 99 镜/.test(noShot));

  const canvasBefore = fs.readFileSync(path.join(WORK, 'canvas.json'), 'utf8');
  const canvasOut = parseJsonOut(await patchTools.canvasPatchTool.run({ nodeId: 'n1', fields: { x: 420, title: '主形象·改' } }, toolCtx()));
  const canvasDoc = JSON.parse(fs.readFileSync(path.join(WORK, 'canvas.json'), 'utf8'));
  const canvasBeforeDoc = JSON.parse(canvasBefore);
  check('canvas_patch 改到指定节点', canvasDoc.nodes[0].x === 420 && canvasDoc.nodes[0].title === '主形象·改', `nodes=${canvasOut?.nodes}`);
  check('canvas_patch 不碰其他节点与未指定字段', JSON.stringify(canvasDoc.nodes[1]) === JSON.stringify(canvasBeforeDoc.nodes[1])
    && canvasDoc.nodes[0].params.prompt === 'p1' && canvasDoc.nodes[0].params.ratio === '3:4');
  await patchTools.projectRollbackTool.run({ handle: canvasOut?.snapshot }, toolCtx());
  check('canvas 回滚后逐字节还原', fs.readFileSync(path.join(WORK, 'canvas.json'), 'utf8') === canvasBefore);

  /* ══ 覆盖块 4：项目记忆 ══ */
  block('4. 项目记忆：分区结构 / 时间倒序 / 新进程读回');

  const memFile = path.join(WORK, '.trae', 'memory.md');
  const append1 = parseJsonOut(await memoryTools.memoryAppendTool.run(
    { section: '角色锚点', text: '林澈：左手腕有旧伤疤，眼神偏冷', time: '2027-01-02 10:00' }, toolCtx()));
  const append2 = parseJsonOut(await memoryTools.memoryAppendTool.run(
    { section: '角色锚点', text: '林澈：雨戏里刘海压在左眼', time: '2027-01-02 11:30' }, toolCtx()));
  const cross = parseJsonOut(await memoryTools.memoryAppendTool.run(
    { section: '场景与机位', text: '巷口：机位在 1.2 米高，仰角 15 度', time: '2027-01-02 11:40' }, toolCtx()));
  const memText = fs.readFileSync(memFile, 'utf8');
  check('memory_append 两次都成功并回报条目数', append1?.ok === true && append2?.ok === true && append2?.entries === 2,
    `entries=${append2?.entries}`);
  check('五个标准分区齐全且顺序固定', (() => {
    const order = ['角色锚点', '服装与造型', '场景与机位', '决策记录', '待办'].map((name) => memText.indexOf(`## ${name}`));
    return order.every((index) => index >= 0) && order.every((index, i) => i === 0 || index > order[i - 1]);
  })());
  check('分区内时间倒序（最新结论在最上面）', (() => {
    const lines = memText.split('\n').filter((line) => /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} /.test(line));
    const anchor = lines.filter((line) => line.includes('林澈'));
    return anchor.length === 2 && anchor[0].includes('11:30') && anchor[1].includes('10:00');
  })(), memText.split('\n').filter((line) => line.startsWith('- ')).join(' | ').slice(0, 120));
  check('追加到另一个分区不影响已有分区', cross?.section === '场景与机位'
    && (memText.match(/林澈/g) || []).length === 2 && /仰角 15 度/.test(memText));

  const badSection = await memoryTools.memoryAppendTool.run({ section: '不存在的分区', text: 'x' }, toolCtx());
  check('非法分区名被拒并给出可选分区', /无法识别分区/.test(badSection) && /角色锚点/.test(badSection));

  const readBack = parseJsonOut(await memoryTools.memoryReadTool.run({ section: '角色锚点' }, toolCtx()));
  check('memory_read 能按分区读回', readBack?.ok === true && (readBack.sections?.['角色锚点'] || []).length === 2);

  // 新进程读回：真的再起一个 node 子进程，证明记忆落在磁盘而不是进程内存
  const harnessFile = path.join(os.tmpdir(), `mcodex-cap-memory-${process.pid}.mjs`);
  fs.writeFileSync(harnessFile, [
    `import { register } from 'node:module';`,
    `register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(RESOLVE_HOOK)}));`,
    `const mod = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/tools/projectMemory.ts')).href)});`,
    `const out = await mod.memoryReadTool.run({}, ${JSON.stringify({ root: WORK, approval: { mode: 'auto' }, readOnly: true, maxOutput: 20000 })});`,
    `console.log(out);`,
  ].join('\n'), 'utf8');
  const child = spawnSync(process.execPath, [TS_FLAG, '--no-warnings', harnessFile], { encoding: 'utf8', cwd: ROOT, windowsHide: true });
  fs.rmSync(harnessFile, { force: true });
  const childOut = String(child.stdout || '');
  check('新进程读回同一份项目记忆', child.status === 0 && /刘海压在左眼/.test(childOut) && /仰角 15 度/.test(childOut),
    child.status === 0 ? '子进程读回成功' : `子进程退出码 ${child.status}：${String(child.stderr || '').split('\n')[0]}`);

  const summary = memoryTools.projectMemorySummary(WORK);
  check('运行时注入摘要包含最新结论且标注每区条数上限', /\[项目记忆 \.trae\/memory\.md\]/.test(summary)
    && /刘海压在左眼/.test(summary) && summary.length <= 1600, `${summary.length} 字符`);

  /* ══ 覆盖块 5：工程状态 + 交付口 ══ */
  block('5. 工程状态 + 交付口：4 种格式 / 坏文件定位 / sha256 清单 / 重名不覆盖 / 越界拒绝');

  const edl = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.edl' });
  check('EDL 解析出 2 条轨道 3 个片段', edl.ok === true && edl.data?.format === 'edl' && edl.data?.trackCount === 2 && edl.data?.clipCount === 3,
    `fps=${edl.data?.fps} tracks=${edl.data?.trackCount} clips=${edl.data?.clipCount}`);
  check('EDL 帧率按 FCM 推断为 25（NON-DROP 不被误当丢帧）', edl.data?.fps === 25 && edl.data?.durationFrames === 90100,
    `fps=${edl.data?.fps} durationFrames=${edl.data?.durationFrames}`);
  check('EDL 片段的入出点与起始帧可读', (edl.data?.tracks?.[0]?.clips || []).length === 2
    && edl.data.tracks[0].clips[0].in === '00:00:00:00' && edl.data.tracks[0].clips[0].startFrame === 90000);

  const fcpxml = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/cut.fcpxml' });
  check('FCPXML 解析出 1 条轨道 2 个片段', fcpxml.ok === true && fcpxml.data?.format === 'fcpxml'
    && fcpxml.data?.trackCount === 1 && fcpxml.data?.clipCount === 2,
    `fps=${fcpxml.data?.fps} clips=${fcpxml.data?.clipCount}`);
  check('FCPXML 帧率来自 format frameDuration（1/25s → 25）', fcpxml.data?.fps === 25 && fcpxml.data?.durationFrames === 200,
    `durationFrames=${fcpxml.data?.durationFrames}`);

  const davinci = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/timeline.json' });
  check('达芬奇 JSON 解析出 2 条轨道 3 个片段', davinci.ok === true && davinci.data?.format === 'davinci'
    && davinci.data?.trackCount === 2 && davinci.data?.clipCount === 3, `fps=${davinci.data?.fps}`);
  check('达芬奇 JSON 的轨道类型被区分（视频/音频）', (davinci.data?.tracks || []).map((track) => track.kind).join(',') === 'video,audio');

  const srtTimeline = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/sub.srt', fps: 25 });
  check('SRT 解析出字幕轨 3 个片段', srtTimeline.ok === true && srtTimeline.data?.format === 'srt'
    && srtTimeline.data?.clipCount === 3 && srtTimeline.data?.tracks?.[0]?.kind === 'subtitle',
    `clips=${srtTimeline.data?.clipCount}`);

  const badEdl = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/broken.edl' });
  check('坏 EDL 报出行号（可定位）', badEdl.ok === false && badEdl.error?.code === 'edl_bad_timecode'
    && /第 \d+ 行/.test(badEdl.error?.hint || ''), badEdl.error?.hint);
  const badJson = await editKitMod.runEditKit({ op: 'read_timeline', root: WORK, file: 'edit/broken.json' });
  check('坏 JSON 报出行号附近（可定位）', badJson.ok === false && badJson.error?.code === 'json_invalid'
    && /第 \d+ 行附近/.test(badJson.error?.hint || ''), badJson.error?.hint);

  const loose = await cap.runCapability('edit.read_timeline', { file: 'edit/broken.edl' }, capCtx());
  check('坏工程在主档失败后降级到宽松档且不编造片段', loose.ok === true && loose.data?.via === 'edit.read_timeline.loose'
    && (loose.data?.tracks || []).length === 0, `via=${loose.data?.via}`);

  const stateFile = path.join(WORK, '.gate-state.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
  const masterRel = state.master || 'assets/source.mp4';
  const delivery1 = await editKitMod.runEditKit({
    op: 'write_delivery', root: WORK,
    master: masterRel, masterName: 'master.mp4',
    subtitles: 'exports/gate.srt',
    cover: 'assets/source.mp4', coverAt: 1,
    timeline: 'edit/timeline.edl',
  });
  const files1 = delivery1.data?.files || [];
  const names1 = files1.map((item) => item.name);
  check('交付口四类产物齐全', delivery1.ok === true && files1.length === 4
    && ['master.mp4', 'subtitles.srt', 'cover.jpg', 'timeline.json'].every((name) => names1.includes(name)), names1.join('、'));
  check('交付产物的 sha256 与磁盘实际内容一致', files1.every((item) => {
    const abs = path.join(EXPORTS, item.name);
    return fs.existsSync(abs) && sha256(fs.readFileSync(abs)) === item.sha256 && fs.statSync(abs).size === item.size;
  }));
  const manifestFile = path.join(EXPORTS, 'delivery-manifest.json');
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
  const lastEntry = manifest?.deliveries?.[manifest.deliveries.length - 1];
  check('交付清单落盘且与本次产物一致', Boolean(lastEntry)
    && JSON.stringify(lastEntry.files.map((item) => [item.name, item.sha256]).sort())
      === JSON.stringify(files1.map((item) => [item.name, item.sha256]).sort()));
  check('交付清单记下了来源文件（可对账）', lastEntry?.sources?.['master.mp4'] === masterRel
    || String(lastEntry?.sources?.['master.mp4'] || '').endsWith(masterRel), JSON.stringify(lastEntry?.sources || {}));

  const delivery2 = await editKitMod.runEditKit({
    op: 'write_delivery', root: WORK,
    master: masterRel, masterName: 'master.mp4',
    subtitles: 'exports/gate.srt',
    cover: 'assets/source.mp4', coverAt: 1,
    timeline: 'edit/timeline.edl',
  });
  const names2 = (delivery2.data?.files || []).map((item) => item.name);
  check('重名不覆盖：第二次交付自动加 -2 后缀', delivery2.ok === true && names2.includes('master-2.mp4') && names2.includes('subtitles-2.srt'),
    names2.join('、'));
  check('第一次交付的产物字节未被改写', files1.every((item) => {
    const abs = path.join(EXPORTS, item.name);
    return fs.existsSync(abs) && sha256(fs.readFileSync(abs)) === item.sha256;
  }));

  const outsideDir = await editKitMod.runEditKit({ op: 'write_delivery', root: WORK, master: masterRel, subdir: 'C:/Windows/Temp' });
  check('越界交付目录被拒（outside_project）', outsideDir.ok === false && outsideDir.error?.code === 'outside_project');
  const rootDir = await editKitMod.runEditKit({ op: 'write_delivery', root: WORK, master: masterRel, subdir: '.' });
  check('交付目录不能是项目根（bad_delivery_dir）', rootDir.ok === false && rootDir.error?.code === 'bad_delivery_dir');
  const outsideMaster = await editKitMod.runEditKit({ op: 'write_delivery', root: WORK, master: 'C:/Windows/win.ini' });
  check('越界母版被拒并说明必须在项目内', outsideMaster.ok === false && outsideMaster.error?.code === 'delivery_failed'
    && /必须位于项目目录内/.test(outsideMaster.error?.hint || ''), outsideMaster.error?.hint);
  const partial = await cap.runCapability('edit.write_delivery', { master: 'C:/Windows/win.ini', subtitles: 'exports/gate.srt' }, capCtx());
  check('交付缺件时降级到 partial 档并列出 missing', partial.ok === true && partial.data?.via === 'edit.write_delivery.partial'
    && (partial.data?.missing || []).length === 1, `via=${partial.data?.via} missing=${JSON.stringify(partial.data?.missing)}`);

  /* ══ 覆盖块 6：检索出处 ══ */
  block('6. 检索出处：url / fetchedAt / quote 三字段');

  const PAGE_HTML = `<!doctype html><html><head><title>雨夜镜头布光参考</title>
<style>.x{color:red}</style><script>var leak='脚本不该出现';</script></head>
<body><h1>布光笔记</h1>
<p>雨夜街头的主光用 3200K 侧逆光，积水反射补足暗部，机位高度 1.2 米。</p>
<p>无关段落：这里讲的是棚拍白背景。</p></body></html>`;
  const server = http.createServer((req, res) => {
    if (req.url === '/doc') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_HTML);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const fetched = await webTools.webFetchTool.run({ url: `http://127.0.0.1:${port}/doc`, query: '侧逆光' }, toolCtx());
    check('web_fetch 返回 url 字段', new RegExp(`URL：http://127\\.0\\.0\\.1:${port}/doc`).test(fetched));
    check('web_fetch 返回 fetchedAt（ISO 时间）', /fetchedAt：\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(fetched));
    check('web_fetch 返回命中片段 quote 且含查询词', /quote：.*侧逆光/.test(fetched)
      && !/quote：（正文里没有包含查询词的片段）/.test(fetched));
    check('quote 以命中词所在段落为起点且不超过配额', (() => {
      const line = fetched.split('\n').find((item) => item.startsWith('quote：')) || '';
      const body = line.replace(/^quote：/, '').trim();
      return body.length > 0 && body.length <= 210 && /主光用 3200K 侧逆光/.test(body);
    })(), fetched.split('\n').find((item) => item.startsWith('quote：'))?.slice(0, 90));
    check('脚本内容被剔除（出处只来自正文）', !/脚本不该出现/.test(fetched));
  } finally {
    server.close();
  }
  check('quoteFrom 命中时以命中词为中心截取', /侧逆光/.test(webTools.quoteFrom('雨夜街头的主光用 3200K 侧逆光，积水反射补足暗部', '侧逆光')));
  check('quoteFrom 找不到命中词时返回空串（不编造出处）', webTools.quoteFrom('这里只有棚拍白背景', '侧逆光') === '');

  // 真实联网检索属外部依赖：失败只记 SKIP，不算回归
  try {
    const search = await Promise.race([
      webTools.webSearchTool.run({ query: '全帧引擎 QuanFrame', count: 3 }, toolCtx({ maxOutput: 4000 })),
      sleep(15000).then(() => { throw new Error('15 秒未返回'); }),
    ]);
    check('真实检索结果带 url/fetchedAt/quote', /url: https?:/.test(search) && /fetchedAt: \d{4}-\d{2}-\d{2}T/.test(search) && /quote: /.test(search));
  } catch (err) {
    skip('真实联网检索', `外部依赖不可用：${err.message}（本地桩已覆盖三字段契约）`);
  }

  /* ══ 覆盖块 7：通知 ══ */
  block('7. 通知：notify_user 降级到 event_only 并产生 notice 事件');

  const notices = [];
  const notifier = notifyMod.createNotifier({
    send: (channel, payload) => notices.push({ channel, payload }),
    // 桩：系统通知固定"弹不出来"，用来逼降级链走 event_only 档
    systemNotify: () => false,
    systemEnabled: () => true,
  });
  const notifyBridge = async (payload) => {
    if (payload.silent !== true) {
      return JSON.stringify({ ok: false, error: { code: 'system_notify_unavailable', hint: '系统通知不可用（桩）' } });
    }
    const notice = notifier.notify({
      title: payload.title, message: payload.message, level: payload.level, source: payload.source, silent: true,
    });
    return JSON.stringify({ ok: true, data: notice });
  };
  const notifyOut = parseJsonOut(await notifyTools.notifyUserTool.run(
    { title: '交付包已生成', message: '母版、字幕、封面与时间线已写入 exports/', level: 'success' },
    toolCtx({ notify: notifyBridge }),
  ));
  check('notify_user 主档失败后降级到 event_only', notifyOut?.ok === true && notifyOut?.data?.via === 'notify.user.event_only',
    `via=${notifyOut?.data?.via}`);
  check('降级轨迹包含两档', JSON.stringify(notifyOut?.data?.tried) === JSON.stringify(['notify.user', 'notify.user.event_only']));
  check('产生了 assistant.notice 事件', notices.length === 1 && notices[0].payload?.type === 'assistant.notice'
    && notices[0].channel === channelsMod.CH_EVENT.assistantRun, `channel=${notices[0]?.channel}`);
  check('notice 事件带标题/正文/级别/来源', notices[0]?.payload?.title === '交付包已生成'
    && /母版、字幕、封面/.test(notices[0]?.payload?.text || '') && notices[0]?.payload?.level === 'success'
    && notices[0]?.payload?.source === 'agent');
  check('event_only 档不谎报系统通知已弹出', notices[0]?.payload?.systemShown === false);

  const okBridge = async (payload) => JSON.stringify({ ok: true, data: { systemShown: true, title: payload.title } });
  const primaryOut = parseJsonOut(await notifyTools.notifyUserTool.run({ title: '跑完了', message: '导出完成' }, toolCtx({ notify: okBridge })));
  check('桥正常时走主档 notify.user（不无谓降级）', primaryOut?.ok === true && primaryOut?.data?.via === 'notify.user');
  const noBridge = await notifyTools.notifyUserTool.run({ title: 'x', message: 'y' }, toolCtx());
  check('没有通知桥时如实报「没有接入」', /当前会话没有接入通知能力/.test(noBridge));

  /* ══ 覆盖块 8：视觉 ══ */
  block('8. 视觉：未配置时明确报错，不伪造成功');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'main.ts'), 'utf8');
  check('主进程保留了「未配置视觉模型」的明确文案', /VISION_NOT_CONFIGURED = '未配置视觉模型，请在设置 → 模型接入/.test(mainSrc));

  const visionStub = async () => JSON.stringify({ ok: false, error: '未配置视觉模型，请在设置 → 模型接入中配置支持图片输入的模型' });
  const visionOut = await visionTools.analyzeImageTool.run({ file: 'assets/source.mp4' }, toolCtx({ vision: visionStub }));
  check('未配置时 analyze_image 明确报失败', /^读图 .*失败：/.test(visionOut), visionOut.split('\n')[0]);
  check('未配置时报错指向「设置 → 模型接入」', /设置 → 模型接入/.test(visionOut));
  check('未配置时不伪造成功（没有「完成」字样）', !/读图 .*完成/.test(visionOut));

  const noVisionBridge = await visionTools.analyzeImageTool.run({ file: 'assets/source.mp4' }, toolCtx());
  check('没有视觉桥时如实报「没有接入」', /当前会话没有接入视觉能力/.test(noVisionBridge));

  try {
    const settingsFile = path.join(REAL_DATA, 'settings.json');
    const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
    const hasVision = Boolean(settings?.visionModel) || Boolean(settings?.apiConfigs?.llm?.baseUrl);
    skip('真实视觉调用', hasVision
      ? '本机已配置模型接口；真实读图/看视频的链路与防幻觉对照由 scripts/verify-vision.mjs 覆盖'
      : '本机未配置视觉模型，无法跑真实调用');
  } catch (err) {
    skip('真实视觉调用', `读取设置失败：${err.message}`);
  }

  /* ══ 覆盖块 9：接线与隔离收口 ══ */
  block('9. 接线一致性 + 测试隔离');

  const appToolNames = toolsIndex.APP_TOOLS.map((tool) => tool.schema.function.name);
  const expectedTools = [
    'media_probe', 'media_extract_frames', 'media_concat', 'media_subtitle_burn', 'media_make_srt',
    'media_loudnorm', 'media_export_prores', 'board_patch', 'canvas_patch', 'project_rollback',
    'memory_read', 'memory_write', 'memory_append', 'edit_read_timeline', 'edit_write_delivery',
    'notify_user', 'analyze_image', 'analyze_video',
  ];
  const missingTools = expectedTools.filter((name) => !appToolNames.includes(name));
  check(`APP_TOOLS 挂载了全部 ${expectedTools.length} 个工具`, missingTools.length === 0, `缺 ${missingTools.join('、') || '无'}`);

  const writeTools = ['board_patch', 'canvas_patch', 'project_rollback', 'memory_write', 'memory_append', 'edit_write_delivery'];
  check('写类工具都在 WRITE_TOOLS（只读模式会被挡）', writeTools.every((name) => toolsIndex.WRITE_TOOLS.has(name))
    && !toolsIndex.WRITE_TOOLS.has('media_probe'));

  const readOnlyOut = await patchTools.boardPatchTool.run({ shot: 1, fields: { visual: 'x' } }, toolCtx({ readOnly: true }));
  check('只读模式下 board_patch 直接拒绝', /只读模式/.test(readOnlyOut));

  // 执行卡片中文名：缺一条，界面上就会露出原始工具名
  const assistantSrc = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'assistant.js'), 'utf8');
  const labelBlock = /const TOOL_LABELS = \{([\s\S]*?)\n  \};/.exec(assistantSrc)?.[1] || '';
  const labeled = new Set([...labelBlock.matchAll(/^\s{4}([\w]+):/gm)].map((match) => match[1]));
  const missingLabels = appToolNames.filter((name) => !labeled.has(name));
  check('每个工具都有中文名（执行卡片不露出原始工具名）', missingLabels.length === 0, `缺 ${missingLabels.join('、') || '无'}`);

  const dupNames = appToolNames.filter((name, index) => appToolNames.indexOf(name) !== index);
  check('工具名没有重复', dupNames.length === 0, dupNames.join('、'));

  // 隔离收口：删掉本次项目，再复查 7 个真实项目逐文件指纹
  fs.rmSync(WORK, { recursive: true, force: true });
  check('测试项目已删除', !fs.existsSync(WORK));
  const leftovers = fs.readdirSync(path.join(REAL_DATA, 'projects'))
    .filter((name) => name.startsWith('stress-cap-') && name !== WORK_ID && !stale.includes(name));
  check('本次没有新增残留的 stress-cap-* 项目', leftovers.length === 0, leftovers.join('、'));

  const changed = [];
  for (const id of realProjects) {
    const nowFingerprint = fingerprint(path.join(REAL_DATA, 'projects', id));
    if (nowFingerprint !== before.get(id)) changed.push(id);
  }
  check(`用户 ${realProjects.length} 个真实项目完全未被改动（路径+字节数+mtime）`, changed.length === 0, changed.join('、'));
}

main()
  .catch((err) => {
    console.error(`\n门禁异常中断：${err && err.stack ? err.stack : String(err)}`);
    // 异常路径也要清理，否则会留下 stress-cap-* 项目
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
    process.exitCode = 1;
  })
  .then(() => {
    finished = true;
    const failed = results.filter((item) => !item.ok);
    const passed = results.length - failed.length;
    console.log('\n════════ 汇总 ════════');
    const blocks = [...new Set(results.map((item) => item.block))];
    for (const name of blocks) {
      const rows = results.filter((item) => item.block === name);
      const bad = rows.filter((item) => !item.ok).length;
      console.log(`${bad === 0 ? 'PASS' : 'FAIL'}  ${name}　${rows.length - bad}/${rows.length}`);
    }
    console.log(`\n断言 ${results.length} 条：PASS ${passed} / FAIL ${failed.length}　SKIP ${skips.length} 条`);
    if (skips.length) skips.forEach((item) => console.log(`  SKIP ${item.name}：${item.detail}`));
    if (failed.length) {
      failed.forEach((item) => console.log(`  FAIL ${item.name}${item.detail ? `　${item.detail}` : ''}`));
      process.exitCode = 1;
    } else {
      console.log('全部断言通过。');
    }
  });
