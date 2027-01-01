/**
 * 五级触发门禁（P2）
 *
 * 断言 routeRole 的分级、命中岗位与注入量上限。分级错不会报错，只会**悄悄少给或多给上下文**，
 * 所以必须用门禁把每一级的边界钉住。
 *
 * 跑法：node scripts/verify-pack-route.mjs（需 tsx 解析 TS）
 * 可用 AGENT_PACK 指定包目录，缺省取与本仓库同级的 quanzhenpai-studio。
 */
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';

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
const pack = loadPack(packRoot);
if (!pack) {
  console.log(`FAIL  专家包不可加载  — ${packRoot}`);
  process.exit(1);
}

// 从包内数据取材，避免把岗位 id 写死在测试里（包改版后测试不会假绿）
const lead = pack.roles.find((role) => role.lead);
const namedRole = pack.roles.find((role) => role.profession.length >= 3 && !role.lead);
const instinctWithToken = pack.instincts.find((item) =>
  item.trigger.split(/[、，,；;／/|（）()「」“”"]+/).some((t) => t.trim().length >= 3),
);
const token = instinctWithToken
  ? instinctWithToken.trigger
      .split(/[、，,；;／/|（）()「」“”"]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3)
      .sort((a, b) => b.length - a.length)[0]
  : '';

check('第 1 级：职务点名命中对应岗位', () => {
  const route = routeRole(pack, `让${namedRole.profession}先出个方案`);
  assert(route.level === 1, `期望 level=1，实际 ${route.level}（${route.reason}）`);
  assert(route.roleId === namedRole.id, `期望 ${namedRole.id}，实际 ${route.roleId}`);
  assert(route.block.includes('首产物'), '第 1 级注入缺「首产物」');
  assert(route.block.includes('拒绝条件'), '第 1 级注入缺「拒绝条件」');
  return `${namedRole.id} · ${route.reason}`;
});

check('第 1 级：花名点名同样命中', () => {
  const route = routeRole(pack, `${namedRole.name}，这段你看下`);
  assert(route.level === 1 && route.roleId === namedRole.id, `实际 level=${route.level} role=${route.roleId}`);
  return route.roleId;
});

check('第 2 级：触发词命中', () => {
  assert(token, '包内找不到可用触发词，无法验证第 2 级');
  const route = routeRole(pack, `这个项目${token}怎么处理`);
  assert(route.level <= 2, `期望 level<=2，实际 ${route.level}（${route.reason}）`);
  if (route.level === 2) assert(route.roleId, '第 2 级未给出岗位');
  return `token=「${token}」→ level=${route.level} ${route.roleId ?? ''}`;
});

check('第 3 级：知识库命中只标层级', () => {
  const route = routeRole(pack, '这一段整体怎么把握', true);
  assert(route.level === 3, `期望 level=3，实际 ${route.level}（${route.reason}）`);
  assert(route.block === '', '第 3 级不应重复注入（预读由 prefetchKnowledge 负责）');
  return route.reason;
});

check('第 4 级：有创作语汇无对口岗 → 兜底注入', () => {
  const route = routeRole(pack, '剧组的盒饭要订几份', false);
  assert(route.level === 4, `期望 level=4，实际 ${route.level}（${route.reason}）`);
  assert(route.block.includes(pack.displayName), '兜底注入缺包名');
  assert(route.block.length <= 800, `兜底注入 ${route.block.length} 字，超过 800`);
  return `${route.block.length} 字`;
});

check('第 5 级：无关话题零注入', () => {
  const route = routeRole(pack, '帮我写个 Python 冒泡排序并用 pytest 验证', false);
  assert(route.level === 5, `期望 level=5，实际 ${route.level}（${route.reason}）`);
  assert(route.block === '', '第 5 级必须零注入');
  return route.reason;
});

check('空输入与未挂包都落到第 5 级', () => {
  assert(routeRole(pack, '   ').level === 5, '空输入应为 5');
  assert(routeRole(null, '帮我拆分镜').level === 5, '未挂包应为 5');
  return '两条均 5';
});

check('注入量硬上限', () => {
  const l1 = routeRole(pack, `让${namedRole.profession}先出个方案`);
  const l2 = routeRole(pack, `这个项目${token}怎么处理`);
  assert(l1.block.length <= 1210, `第 1 级 ${l1.block.length} 字，超过上限`);
  assert(l2.block.length <= 910, `第 2 级 ${l2.block.length} 字，超过上限`);
  return `1级 ${l1.block.length} / 2级 ${l2.block.length}`;
});

check('主理人岗位在包内可识别', () => {
  assert(lead, '包内没有 lead 角色');
  assert(pack.instincts.some((i) => i.id === lead.id), '主理人缺少本能定义');
  return `${lead.id} · ${lead.name}`;
});

// ---------------------------------------------------------------- 入口分组（EP-1）

/** 与 route.ts 的 triggerTokens 同口径切词（不滤弱词，作为"无触发词命中"的严格判据） */
const splitTrigger = (instinct) =>
  instinct.trigger
    .split(/[、，,；;／/|（）()「」“”"]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 12);

check('入口分组：6 个入口 / roleIds 合计 46 / 与 roles 一一对应', () => {
  const entries = pack.entryPoints ?? [];
  assert(entries.length === 6, `期望 6 个入口，实际 ${entries.length}`);
  const all = entries.flatMap((entry) => entry.roleIds);
  assert(all.length === 46, `roleIds 合计 ${all.length} 条，期望 46`);
  const dup = [...new Set(all.filter((id, i) => all.indexOf(id) !== i))];
  assert(!dup.length, `重岗：${dup.join(', ')}`);
  const declared = new Set(all);
  const actual = new Set(pack.roles.map((role) => role.id));
  const missing = [...actual].filter((id) => !declared.has(id));
  const ghost = [...declared].filter((id) => !actual.has(id));
  assert(!missing.length, `漏岗：${missing.join(', ')}`);
  assert(!ghost.length, `幽灵岗：${ghost.join(', ')}`);
  return entries.map((entry) => `${entry.code}${entry.name}(${entry.roleIds.length})`).join(' / ');
});

check('入口收窄：入口命中但入口内无触发词 → 第 2 级该入口内首个 P1', () => {
  /* 2027-01-01 修：原句写死 '这项目到底能不能做'，而 model-researcher 的触发词里也有「能不能做」，
     于是「入口内无触发词命中」这个分支根本验证不到（断言永远 FAIL，只是此前脚本不汇总、看不见）。
     改为**从包内数据里挑一句**：只命中 1 个入口、且不命中任何岗位触发词。包改版后它会自己重挑。 */
  const build = (word) => `这个${word}的事儿怎么定`;
  const candidate = (pack.entryPoints ?? [])
    .flatMap((entry) => entry.keywords.map((word) => ({ entry, word })))
    .find(({ word }) => {
      const s = build(word);
      const hitEntry = (pack.entryPoints ?? []).filter((e) => e.keywords.some((w) => s.includes(w)));
      if (hitEntry.length !== 1) return false;
      return !pack.instincts.flatMap(splitTrigger).some((t) => s.includes(t));
    });
  assert(candidate, '包内找不到「只命中入口、不命中岗位触发词」的测试句');
  const sentence = build(candidate.word);
  const entry = (pack.entryPoints ?? []).filter((e) =>
    e.keywords.some((word) => sentence.includes(word)),
  )[0];
  assert(entry, `测试句「${sentence}」没有命中任何入口`);
  const fired = pack.instincts.flatMap(splitTrigger).filter((t) => sentence.includes(t));
  assert(!fired.length, `测试句意外命中岗位触发词「${fired.join('、')}」，验证不了入口内无命中的分支`);
  const route = routeRole(pack, sentence);
  assert(route.level === 2, `期望 level=2，实际 ${route.level}（${route.reason}）`);
  assert(route.roleId, '第 2 级未给出岗位');
  assert(
    entry.roleIds.includes(route.roleId),
    `roleId ${route.roleId} 不属于入口「${entry.name}」`,
  );
  assert(route.block.includes('首产物'), '第 2 级注入缺「首产物」');
  return `「${sentence}」→ 入口「${entry.name}」→ ${route.roleId}（${route.reason}）`;
});

check('兜底未被入口吃掉：无入口词无触发词 → 仍落第 4 级', () => {
  const sentence = '这个剧组今天吃什么盒饭';
  const hits = (pack.entryPoints ?? []).filter((entry) =>
    entry.keywords.some((word) => sentence.includes(word)),
  );
  assert(!hits.length, `测试句意外命中入口「${hits.map((e) => e.name).join('/')}」`);
  const fired = pack.instincts.flatMap(splitTrigger).filter((t) => sentence.includes(t));
  assert(!fired.length, `测试句意外命中岗位触发词「${fired.join('、')}」，验证不了兜底`);
  const route = routeRole(pack, sentence, false);
  assert(route.level === 4, `期望 level=4，实际 ${route.level}（${route.reason}）`);
  return `「${sentence}」→ level=${route.level} ${route.reason}`;
});


/* ── 真实指令语料（2026-12-31 补）──
   上面 12 条测的是「分级机制」，不测「用户一句话能不能落到对的人」。
   这里用 20 句不点岗名的自然语言，按**包内 profession 关键词**定位期望岗，
   统计 命中率 / 兜底率 / 错配率。先只统计不设阈值，跑两轮再收紧。 */
const CORPUS = [
  // [语料, 期望岗位职业名关键词（任一命中即算对；null = 应落兜底/无关）]
  ['这场戏不好看，帮我改', ['剧本医生', '编剧']],
  ['主角动机立不住', ['剧本医生', '编剧']],
  ['台词太书面了', ['剧本医生', '编剧']],
  ['这个结局太仓促', ['剧本医生', '编剧']],
  ['开场三十秒抓不住人', ['剧本医生', '编剧', '剪辑']],
  ['这场戏到底要表达什么', ['导演', '编剧']],
  ['整体风格定不下来', ['导演', '剧集总监']],
  ['这条片子气质不对', ['导演', '美术']],
  ['帮我看看这个本子能不能投', ['监制', '制片', '剧本医生']],
  ['这个题材有市场吗', ['市场', '监制', '制片']],
  ['预算超了，能不能省一点', ['制片']],
  ['明天开机要准备什么', ['制片']],
  ['排期来不及了', ['制片', '制片协调']],
  ['这条能过审吗', ['质检', '审核', '监制']],
  ['片头这个标识要合规吗', ['质检', '审核']],
  ['验收标准是什么', ['质检']],
  ['这条算不算不合格', ['质检']],
  ['帮我挑毛病', ['质检', '剧本医生']],
  ['镜头太晃了，能不能稳一点', ['摄影', '导演']],
  ['平台要竖屏，重新构图', ['摄影']],
  ['灯怎么打，脸不能黑', ['摄影', '灯光']],
  ['这个镜头焦段用多少', ['摄影']],
  ['这场戏几台机器', ['摄影', '导演']],
  ['画幅要改 2.39 吗', ['摄影']],
  ['前景太空了', ['摄影', '美术']],
  ['这个场景在哪找，搭景还是实拍', ['美术']],
  ['美术风格不统一', ['美术']],
  ['道具看着太新', ['美术', '道具']],
  ['服装颜色撞了', ['美术', '服装']],
  ['化妆不像那个年代', ['化妆', '美术']],
  ['这条片子的色调偏绿了', ['调色']],
  ['整体太暗了看不清', ['调色', '摄影']],
  ['肤色偏黄', ['调色']],
  ['这个分镜我没看懂，谁在打谁', ['分镜']],
  ['这个群演站位怎么排', ['分镜', '导演']],
  ['机位怎么切比较顺', ['分镜', '剪辑']],
  ['帮我出一版分镜', ['分镜']],
  ['帮我把这段剪得更紧张', ['剪辑']],
  ['这段节奏不够紧凑', ['剪辑']],
  ['剪完了但看着很碎', ['剪辑']],
  ['这段能不能再快一点', ['剪辑']],
  ['这里切得太早了', ['剪辑']],
  ['字幕要不要压片', ['字幕', '质检']],
  ['这句台词配字幕怎么断', ['字幕', '剧本医生']],
  ['主角这个表情不对，能不能再收一点', ['表演']],
  ['演员哭不出来怎么办', ['表演']],
  ['演得太假了', ['表演']],
  ['这个角色选谁演比较合适', ['选角']],
  ['演员气质不对', ['选角', '表演']],
  ['动作设计太飘了，没有重量', ['武术', '动作编舞']],
  ['打戏要不要吊威亚', ['特技', '动作指导']],
  ['这个打斗危险吗，需要武行吗', ['特技']],
  ['追车戏怎么保证安全', ['特技']],
  ['这段打斗怎么设计招式', ['武术', '动作编舞']],
  ['兵器用刀还是棍', ['武术']],
  ['提示词写出来人物总换脸', ['提示词', '模型']],
  ['模型总是做不出手部动作', ['提示词', '模型']],
  ['这个模型和那个模型哪个快', ['模型']],
  ['出片太慢了，通道选哪个', ['模型', '制片']],
  ['这个模型多少钱一次', ['模型', '制片']],
  ['首尾帧怎么给', ['提示词', '模型']],
  ['参考图怎么分工', ['提示词']],
  ['配乐太满了，能不能留白', ['配乐', '声音']],
  ['这段音乐能不能换', ['配乐', '声音']],
  ['环境音太吵', ['声音']],
  ['人声听不清', ['声音', '调色']],
  ['这条素材不够清晰', ['VFX', '质检', '摄影']],
  ['画面有闪烁和变形', ['瑕疵修复', 'VFX']],
  ['穿帮了', ['瑕疵修复', 'VFX', '场记']],
  ['前后两个镜头衣服不一样', ['场记', '服装', '导演']],
  ['光位跨镜不连续', ['场记', '摄影']],
  ['手部多了一根手指', ['瑕疵修复', 'VFX', '模型']],
  // 「拆解」是 instinct-matrix.md 里该岗的写法，agents/*.md 的 profession 是「拉片分析师」；
  // 本表按 profession 匹配，故用「拉片」（与下一行同岗标签保持一致）
  ['这个知识库里的参数对不对', ['拉片', '资产', '质检']],
  ['这条判据有依据吗', ['拉片', '知识', '质检']],
  ['把这条写进台账', ['资产', '拉片', '质检']],
  ['留出集怎么选片', ['拉片', '资产']],
  ['版本更新了要不要重测', ['模型']],
  ['这个镜头模型能不能做', ['模型', '提示词']],
  ['今天剧组吃什么盒饭', null],
  ['我先睡了，明天再说', null],
  ['帮我把这段剪得更紧张', ['剪辑']],
  ['预算不够还要拍爆炸', ['制片', '特技']],
  ['主角台词太多', ['剧本医生', '编剧']],
  ['片头片尾要加什么', ['剪辑', '美术', '质检']],
  ['旁白谁来写', ['剧本医生', '编剧', '声音']],
  ['配音对不上口型', ['口型', '配音', '声音', '字幕']],
  ['混音响度够不够', ['声音']],
  ['交付母版怎么出', ['质检', '制片', '剪辑']],
  ['码率给多少', ['摄影', '质检', '剪辑']],
  ['色彩空间用 Rec709 还是 2020', ['调色', '摄影']],
  ['要不要出 HDR 版', ['调色']],
  ['竖屏和横屏要两版', ['剪辑', '摄影']],
  ['平台审核老是被打回', ['质检', '审核']],
  ['这个标题会不会违规', ['质检', '审核']],
  ['背景音乐有版权吗', ['声音', '配乐', '质检']],
  ['这段能不能商用', ['质检', '制片']],
  ['演员合同怎么签', ['制片', '监制']],
  ['场地租金超了', ['制片']],
  ['明天下雨怎么办', ['制片', '制片协调']],
  ['器材不够用', ['制片', '摄影']],
  ['录音设备谁准备', ['声音', '制片']],
  ['灯光器材清单呢', ['摄影', '制片']],
  ['安全预案要不要报备', ['特技', '制片']],
  ['这家特效公司报价多少', ['制片', 'VFX', '质检']],
  ['批量生成跑不通', ['提示词', '模型']],
  ['抽卡抽了三十次还不行', ['模型', '提示词']],
  ['参数怎么设', ['提示词', '模型']],
  ['这条要返修几次', ['VFX', '瑕疵修复', '制片']],
  ['客户说不好看但没说哪不好', ['导演', '剧本医生']],
  ['评审会怎么过', ['监制', '导演', '质检']],
  ['两个版本哪个好', ['资产', '剪辑', '导演']],
  ['导出设置在哪改', ['剪辑', '质检']],
  ['素材命名太乱', ['资产', '制片协调']],
  ['找不到上一版文件', ['资产']],
  ['版本号怎么编', ['资产', '制片协调']],
  ['这段素材能用吗，授权呢', ['资产', '质检']],
  ['广告投放要多久', ['平台', '制片', '监制']],
  ['这个项目谁来盯进度', ['制片协调', '制片']],
  ['排期表重排一下', ['制片', '制片协调']],
  ['演员档期冲突', ['选角', '制片', '市场']],
  ['妆造来不及', ['化妆', '美术', '制片']],
  ['现场收音有风噪', ['声音']],
  ['这条画面脏', ['瑕疵修复', 'VFX']],
  ['两个镜头之间跳了一下', ['剪辑', '场记', '导演']],
  ['景别接不上', ['分镜', '剪辑']],
  ['轴线跳了', ['分镜', '场记']],
  ['这段要不要加空镜', ['剪辑', '分镜']],
  ['情绪不够再收一点', ['表演']],
  ['这句台词改成口语', ['剧本医生', '编剧']],
  ['人物名字前后不一致', ['场记', '剧本医生', '美术']],
  ['这场戏要不要删', ['导演', '剧本医生']],
  ['节奏全片怎么排', ['剪辑', '导演']],
  ['打斗和文戏怎么配比', ['导演', '武术']],
  ['这一段要不要慢动作', ['剪辑', '武术', '摄影']],
  ['威亚点怎么定', ['特技']],
  ['群演有二十个人怎么调度', ['导演', '分镜']],
  ['机位不够只有两台', ['摄影', '导演']],
  ['焦段要广一点还是长一点', ['摄影']],
  ['景深要浅', ['摄影']],
  ['反光板怎么摆', ['摄影', '美术']],
  ['夜戏噪点太多', ['摄影', '调色']],
  ['这条片子像广告不像短剧', ['导演', '剧本医生']],
  ['结尾要不要留钩子', ['剧本医生', '编剧']],
  ['这一集多长合适', ['剧本医生', '制片']],
  ['这个 IP 能不能改编', ['监制', '剧本医生']],

  // ---- 3.137/3.138 新增五域（KD-D / KD-F / KD-G）：这 32 句只按"用户会怎么说"写，
  //      不为凑数改措辞；跑出来哪句不对，先查包内触发词是不是缺，而不是改句子。
  // 美学拆解（visual-aesthetics）
  ['这场戏要什么调性，帮我定一下', ['导演', '分镜', '美术']],
  ['画面有没有味道，我说不上来', ['导演', '美术']],
  ['这段看起来像不像电影', ['分镜', '导演']],
  ['给我讲讲这部片的符号怎么用', ['美术', '导演']],
  ['色彩氛围我想要更冷一点', ['美术', '调色', '导演']],
  ['这个构图太满了，怎么留白', ['摄影', '美术', '导演']],
  ['帮我做一次美学拆解', ['导演', '分镜', '美术']],
  ['光线太硬了，想要柔一点', ['摄影', '美术']],
  // 场景一致性（scene-consistency）
  ['这两个场景看着不连续', ['场记', '美术']],
  ['上一场和这一场的光位对不上', ['场记', '摄影', '美术']],
  ['场景设计前后不一致', ['美术', '场记']],
  ['衣服颜色上一场是灰的这一场变蓝了', ['场记', '美术', '服装']],
  ['连戏出问题了，帮我查一遍', ['场记']],
  ['场景陈设太新了', ['美术']],
  // 走位与调度（staging-solver）
  ['三个人站位怎么排', ['分镜', '走位', '导演']],
  ['两人对峙的机位怎么切', ['分镜', '摄影', '导演']],
  ['这条走位太乱了', ['走位', '分镜', '导演']],
  ['打斗编排的走位怎么设计', ['走位', '武术']],
  ['镜头怎么切能保住他的压迫感', ['分镜', '导演']],
  ['逆光下两个人站位怎么调', ['分镜', '摄影']],
  ['我想先做个白模预演看看走位', ['走位', '分镜']],
  // 配乐交付（bgm-cue-sheet）
  ['BGM 怎么铺，我拿不准', ['配乐', '声音']],
  ['主题曲要几条', ['配乐']],
  ['配乐的情绪线怎么走', ['配乐']],
  ['音乐动机用同一段旋律变奏', ['配乐']],
  ['配乐版权能不能商用', ['配乐', '制片', '质检']],
  ['环境声和配乐抢了，怎么压', ['声音', '配乐']],
  // 工具链与剪辑执行（director-toolchain / ai-editing-agent）
  ['字卡动效用什么做', ['后期']],
  ['片头片尾用什么工具做', ['后期']],
  ['Remotion 还是 HyperFrames 更好改', ['后期']],
  ['导出设置怎么改才不掉画质', ['剪辑', '质检']],
  ['每个切点都有啪的一声', ['剪辑']],
];
const corpusRows = CORPUS.map(([text, want]) => {
  const r = routeRole(pack, text);
  const got = pack.roles.find((x) => x.id === r.roleId);
  const gotName = got ? got.profession : '';
  let verdict = 'n/a';
  if (want === null) verdict = r.level >= 4 ? 'ok' : 'over';
  else if (!got) verdict = 'miss';
  else if (want.some((w) => gotName.includes(w))) verdict = 'ok';
  else verdict = 'wrong';
  return { text, want, got: gotName || '(兜底)', level: r.level, verdict };
});
const total = CORPUS.length;
const nOk = corpusRows.filter((x) => x.verdict === 'ok').length;
const nFallback = corpusRows.filter((x) => x.level >= 4 && x.want !== null).length;
const nWrong = corpusRows.filter((x) => x.verdict === 'wrong' || x.verdict === 'miss').length;
const rate = Math.round((nOk / total) * 100);
// 把明细写盘：Electron 的 console 在重定向时会丢，落 JSON 才拿得到确定数字
try {
  writeFileSync(
    process.env.ROUTE_CORPUS_OUT || 'route-corpus.json',
    JSON.stringify({ total, rate, nOk, nFallback, nWrong, rows: corpusRows }, null, 2),
  );
} catch (e) { /* 写盘失败不影响断言 */ }
check(`真实语料 ${total} 句：命中 ${nOk}/${total}（${rate}%），该命中却兜底 ${nFallback}，错配 ${nWrong}`, () => {
  for (const row of corpusRows.filter((x) => x.verdict !== 'ok')) {
    console.log(`      · [${row.verdict}] "${row.text}" → ${row.got}（期望 ${row.want ? row.want.join('/') : '兜底'}，level=${row.level}）`);
  }
  assert(rate >= 90, `命中率 ${rate}% < 90% 门槛`);
  assert(nFallback <= 2, `该命中却兜底 ${nFallback} 句 > 2`);
  assert(nWrong <= 2, `错配 ${nWrong} 句 > 2`);
  return `命中率 ${rate}%`;
});

/* 收尾：打印逐项结论并给非零退出码。
   2027-01-01 补：此前本脚本只 check 不汇总，**断言失败也返回 0**，
   `npm run verify:route` 等于永远绿——门禁被当成摆设。与 verify-pack-instinct 口径对齐。 */
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(
  `\n${results.length - failed.length}/${results.length} 通过`
  + (failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''),
);
process.exit(failed.length ? 1 : 0);
