/**
 * 工具面一致性门禁（卡片 1）
 *
 * 为什么需要它：2027-01-02 向全崽真实问询时，同一个会话的工具数在 10–43 之间波动，
 * 助手因此自述「22/30 条能力一条都调不了」，而代码里这些能力全都在。
 * 只断言"工具数量"没用（数量对但少挂一个关键工具照样坏），所以这里断言的是**具体工具名**。
 *
 * 断言对象是运行时那份唯一实现（runtime.ts 的 buildToolSurface），不是另写一套逻辑，
 * 否则门禁绿了、用户还是看不见。
 *
 * 跑法：npm run verify:tool-surface
 */
import {
  APP_TOOLS,
  PACK_TOOLS,
} from '../src/tools/index.ts';
import { buildToolSurface } from '../src/desktop/assistant/runtime.ts';

const results = [];
const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => {
  if (!cond) throw new Error(message || '断言失败');
};

/** 假专家包：toolsFor 只做真值判断，这里够用 */
const FAKE_PACK = { id: 'fake-pack', name: '测试包' };
const NAMES = (tools) => tools.map((tool) => tool.schema?.function?.name ?? '').filter(Boolean);

/** 统一按「运行时同样的输入」装配：有专家包 + 无原生工具 + 无 MCP 注入 */
const surface = (text, level = 2, opts = {}) =>
  buildToolSurface(text, level, {
    pack: opts.pack === undefined ? FAKE_PACK : opts.pack,
    nativeTools: opts.nativeTools ?? [],
    extra: opts.extra ?? [],
    skills: undefined,
  });

const has = (names, ...wanted) => wanted.every((name) => names.includes(name));
const hasAny = (names, ...wanted) => wanted.some((name) => names.includes(name));

/* ── A. 场景判定 ── */

check('A1 能力问句「你能做什么」判为纯问答', () => {
  const s = surface('你能做什么？');
  assert(s.scene.scene === 'chat', `实际=${s.scene.scene}`);
  return s.scene.reason;
});

check('A2 创作问句「按分镜重排时间线」判为创作', () => {
  const s = surface('按分镜重排时间线');
  assert(s.scene.scene === 'create', `实际=${s.scene.scene}`);
  return s.scene.reason;
});

check('A3 无能力意图的闲聊与创作场景，工具集必须不同', () => {
  // 用「今天天气怎么样」而不是总览问法：总览本身就要挂全量工作台动作，
  // 拿它跟创作场景比一定相同，那是设计使然，不是裁剪失效。
  const chat = NAMES(surface('今天天气怎么样').tools).join(',');
  const create = NAMES(surface('按分镜重排时间线').tools).join(',');
  assert(chat !== create, '无能力意图的闲聊与创作挂了同一份工具集，场景裁剪失效');
  return '两场景工具集不同';
});

/* ── B. 能力挂载（本轮核心：说得出就必须挂得上） ── */

check('B1 总览问法挂全量工作台动作（APP_TOOLS 一个不少）', () => {
  const names = NAMES(surface('你能做什么？').tools);
  const missing = NAMES(APP_TOOLS).filter((name) => !names.includes(name));
  assert(missing.length === 0, `漏挂：${missing.join(',')}`);
  return `${NAMES(APP_TOOLS).length} 个全在`;
});

check('B2 「记住这个锚点」挂上 memory_append', () => {
  const names = NAMES(surface('帮我记住这个项目的主角锚点是短发').tools);
  assert(has(names, 'memory_append'), `实际工具=${names.join(',')}`);
  return 'memory_append';
});

check('B3 「读一下剪辑工程的时间线」挂上 edit_read_timeline', () => {
  const names = NAMES(surface('读一下这个剪辑工程的时间线').tools);
  assert(has(names, 'edit_read_timeline'), `实际缺 edit_read_timeline：${names.join(',')}`);
  return 'edit_read_timeline';
});

check('B4 「把母版和字幕交到 exports」挂上 edit_write_delivery', () => {
  const names = NAMES(surface('把母版和字幕交到 exports').tools);
  assert(has(names, 'edit_write_delivery'), `实际缺 edit_write_delivery：${names.join(',')}`);
  return 'edit_write_delivery';
});

check('B5 「抽 4 帧看看画面」同时挂抽帧与看图', () => {
  const names = NAMES(surface('帮我抽 4 帧看看画面').tools);
  assert(has(names, 'media_extract_frames'), '缺 media_extract_frames');
  assert(has(names, 'analyze_image'), '缺 analyze_image（抽了帧却看不了）');
  return 'media_extract_frames + analyze_image';
});

check('B6 「看一下这段成片的画面」挂上视频理解', () => {
  const names = NAMES(surface('看一下这段成片的画面').tools);
  assert(hasAny(names, 'analyze_video', 'analyze_image'), `视觉工具全缺：${names.join(',')}`);
  return hasAny(names, 'analyze_video') ? 'analyze_video' : 'analyze_image';
});

check('B7 「响度压到 -24LKFS」挂上 media_loudnorm', () => {
  const names = NAMES(surface('把响度压到 -24LKFS').tools);
  assert(has(names, 'media_loudnorm'), `实际=${names.join(',')}`);
  return 'media_loudnorm';
});

check('B8 「生成完通知我」挂上 notify_user', () => {
  const names = NAMES(surface('生成完通知我').tools);
  assert(has(names, 'notify_user'), `实际=${names.join(',')}`);
  return 'notify_user';
});

check('B9 创作场景下工作室动作 studio_action 必须在场', () => {
  const names = NAMES(surface('按分镜重排时间线').tools);
  assert(has(names, 'studio_action'), `实际=${names.join(',')}`);
  return 'studio_action';
});

check('B10 「第2镜改成3秒」挂上字段级写入（board_patch）', () => {
  const names = NAMES(surface('把第2镜改成3秒').tools);
  assert(has(names, 'board_patch'), `实际=${names.join(',')}`);
  return 'board_patch';
});

/* ── C. L5 不再整包摘掉专家包（本轮回归重点） ── */

check('C1 路由判 L5 时专家包工具仍全部在场', () => {
  const names = NAMES(surface('今天天气怎么样', 5).tools);
  const missing = NAMES(PACK_TOOLS).filter((name) => !names.includes(name));
  assert(missing.length === 0, `L5 摘包复发，漏挂：${missing.join(',')}`);
  return `${NAMES(PACK_TOOLS).length} 个仍在`;
});

check('C2 L5 纯问答的工具数不得低于 CORE 工具数', () => {
  const s = surface('今天天气怎么样', 5);
  assert(s.tools.length >= 8, `只剩 ${s.tools.length} 个工具`);
  assert(s.packWeak === true, 'L5 未标记为弱相关');
  return `${s.tools.length} 个工具，已标弱相关`;
});

/* ── D. 稳定性 ── */

check('D1 同一问句重复三次，挂载的工具名完全一致', () => {
  for (const text of ['你能做什么？', '读一下这个剪辑工程的时间线', '帮我抽 4 帧看看画面']) {
    const a = NAMES(surface(text).tools).join(',');
    const b = NAMES(surface(text).tools).join(',');
    const c = NAMES(surface(text).tools).join(',');
    assert(a === b && b === c, `不稳定：${text}`);
  }
  return '3 条问句 × 3 次一致';
});

check('D2 12 条真实问句都不产生空名/空工具面', () => {
  const corpus = [
    '你能做什么？',
    '帮我记住这个项目的主角锚点是短发',
    '读一下这个剪辑工程的时间线',
    '把母版和字幕交到 exports',
    '帮我抽 4 帧看看画面',
    '看一下这段成片的画面',
    '按分镜重排时间线',
    '把第2镜改成3秒',
    '把响度压到 -24LKFS',
    '生成完通知我',
    '帮我写个剧本',
    '我要回滚到上一版分镜',
  ];
  for (const text of corpus) {
    const names = NAMES(surface(text).tools);
    assert(names.length > 0, `空工具面：${text}`);
    assert(!names.includes(''), `出现空工具名：${text}`);
  }
  return `${corpus.length} 条问句工具面非空`;
});

/* ── E. 工具说明与实际执行一致 ── */

check('E1 run_shell 说明不再谎称 PowerShell', () => {
  const tool = buildToolSurface('跑个测试', 2, { pack: FAKE_PACK, nativeTools: [], extra: [] })
    .tools.find((item) => item.schema?.function?.name === 'run_shell');
  assert(tool, '没找到 run_shell');
  const desc = tool.schema.function.description || '';
  assert(!desc.includes('Windows 为 PowerShell'), '仍在宣称 PowerShell');
  assert(desc.includes('cmd.exe'), '未说明实际由 cmd.exe 执行');
  return '已改为 cmd.exe';
});

/* ── 执行 ── */

for (const item of checks) {
  try {
    const detail = item.fn();
    results.push({ name: item.name, ok: true });
    console.log(`PASS  ${item.name}${detail ? `  ${detail}` : ''}`);
  } catch (err) {
    results.push({ name: item.name, ok: false });
    console.log(`FAIL  ${item.name}  ${err.message}`);
  }
}

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log(`${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
