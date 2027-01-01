/**
 * 压测合成项目生成器（只写 F:\mCodex Studio\projects 下的 stress-* 目录）
 *
 * 结构与真实项目完全一致：
 *   project.json   —— 对齐 src/desktop/store.ts 的 ProjectMeta，额外带 stress: true 便于清理
 *   canvas.json    —— { nodes, edges, groups, settings }，节点 type=text，网格布局（每行 12 个，间距 260x160）
 *   board.json     —— 分镜数组（no/scene/shotSize/camera/seconds/visual/dialogue/prompt/image，另带 shot/size/move/content）
 *   script.md      —— 指定体积的剧本正文
 *   library.json   —— []
 *   assets/        —— 最小合法 PNG 占位文件 stress-0001.png …
 *
 * 抖动用固定 seed 的自实现 LCG（不用 Math.random），同 scale 反复生成完全一致，便于复现。
 *
 * 跑法：
 *   node scripts/stress-gen-project.mjs                      # 生成三档（已存在则重建）
 *   node scripts/stress-gen-project.mjs --scale peak
 *   node scripts/stress-gen-project.mjs --scale extreme --run-id 20270101T1200-extreme
 *   node scripts/stress-gen-project.mjs --dry-run --scale peak
 *   node scripts/stress-gen-project.mjs --cleanup            # 删掉所有合格 stress 项目
 */
import fs from 'node:fs';
import path from 'node:path';

const DATA_ROOT = 'F:\\mCodex Studio';
const PROJECTS_ROOT = path.join(DATA_ROOT, 'projects');
const STRESS_ROOT = path.join(DATA_ROOT, 'diagnostics', 'stress');
const SEED = 20270101;

/** 三档规模（节点 / 分镜 / 剧本字节 / 素材文件） */
const SCALES = {
  normal: { id: 'stress-normal', name: '压测·常规', nodes: 10, shots: 8, scriptBytes: 1024, assets: 5 },
  peak: { id: 'stress-peak', name: '压测·峰值', nodes: 200, shots: 100, scriptBytes: 100 * 1024, assets: 50 },
  extreme: { id: 'stress-extreme', name: '压测·极限', nodes: 1000, shots: 1000, scriptBytes: 1024 * 1024, assets: 200 },
};
const SCALE_ORDER = ['normal', 'peak', 'extreme'];

const COLS = 12;
const GAP_X = 260;
const GAP_Y = 160;
const NODE_W = 240;
const NODE_H = 120;

/** 最小合法 1x1 透明 PNG（占位素材用，不引入任何依赖） */
const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const SHOT_SIZES = ['远景', '全景', '中景', '近景', '特写'];
const CAMERA_MOVES = ['固定机位', '缓推', '缓拉', '横移', '摇镜', '跟拍'];
const SCENES = ['S01', 'S02', 'S03', 'S04'];

/** 自实现 LCG：seed 固定即可复现，避免 Math.random */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}T${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function parseArgs(argv) {
  const out = { scale: 'all', runId: '', dryRun: false, cleanup: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scale') out.scale = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--scale=')) out.scale = arg.slice('--scale='.length);
    else if (arg === '--run-id') out.runId = String(argv[i + 1] ?? ''), (i += 1);
    else if (arg.startsWith('--run-id=')) out.runId = arg.slice('--run-id='.length);
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--cleanup') out.cleanup = true;
  }
  return out;
}

/* ───────────────── 内容构造 ───────────────── */

function buildProjectMeta(scale) {
  const now = new Date().toISOString();
  return {
    id: scale.id,
    name: `${scale.name}（${scale.nodes} 节点 / ${scale.shots} 分镜）`,
    mode: '国内流量剧',
    group: '压测',
    note: `合成数据：${scale.nodes} 节点 / ${scale.shots} 分镜 / ${scale.assets} 素材，仅用于压测`,
    updatedAt: now,
    createdAt: now,
    stress: true,
  };
}

function buildCanvas(scale) {
  const rand = makeRandom(SEED);
  const jitter = () => Math.round((rand() - 0.5) * 24);
  const nodes = [];
  for (let i = 0; i < scale.nodes; i += 1) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    nodes.push({
      id: `n${i + 1}`,
      type: 'text',
      x: col * GAP_X + jitter(),
      y: row * GAP_Y + jitter(),
      w: NODE_W,
      h: NODE_H,
      z: i + 1,
      text: `压测节点 #${i + 1}\n合成文本，用于验证大画布的加载与首帧渲染。`,
      visible: true,
    });
  }
  const edgeCount = Math.min(Math.max(0, Math.round(scale.nodes * 0.8)), Math.max(0, nodes.length - 1));
  const edges = [];
  for (let i = 0; i < edgeCount; i += 1) {
    edges.push({ id: `e${i + 1}`, from: nodes[i].id, to: nodes[i + 1].id });
  }
  return { nodes, edges, groups: [], settings: {} };
}

function buildBoard(scale) {
  const rand = makeRandom(SEED + 1);
  const rows = [];
  for (let i = 0; i < scale.shots; i += 1) {
    const no = i + 1;
    const size = SHOT_SIZES[Math.floor(rand() * SHOT_SIZES.length)];
    const move = CAMERA_MOVES[Math.floor(rand() * CAMERA_MOVES.length)];
    const scene = SCENES[Math.floor(rand() * SCENES.length)];
    const content = `第${no}镜：${scene}，夜雨街头，人物立于积水反光的路口，${size}取景，光线来自侧后方。`;
    rows.push({
      no,
      shot: `S${pad2(SCENES.indexOf(scene) + 1)}-${String(no).padStart(3, '0')}`,
      size,
      move,
      content,
      dialogue: no % 3 === 0 ? `角色：第${no}镜的台词，压低音量。` : '',
      prompt: `${size}+主体动作+夜雨街道+侧逆光+${move}+35mm`,
      // 真实 Shot 字段（src/desktop/actions.ts），保证应用侧能直接读
      scene,
      shotSize: size,
      camera: move,
      seconds: Math.round((1.5 + rand() * 2.5) * 10) / 10,
      visual: content,
      image: '',
    });
  }
  return rows;
}

const SCRIPT_LINES = [
  '第一场 夜 外 老城区街口',
  '雨下得不大，积水把人行横道的白线泡成一片模糊的亮。',
  '人物把伞压低了一点，脚步停在路口，没有立刻过街。',
  '第二场 夜 内 法医办公室',
  '日光灯管在头顶闪了两下，桌面摊着三份未签字的报告。',
  '对话压得很低，谁都没提那个名字，但谁都在等对方先说。',
  '第三场 日 外 天台',
  '天色泛青，栏杆上残留着夜里的水痕，风把衣角掀起来。',
  '这一镜只需要一个背影，剩下的交给观众想象。',
];

/** 按字节截断但保证落在完整 UTF-8 字符边界上（避免末尾出现半个汉字） */
function cutUtf8(buffer, limit) {
  if (buffer.length <= limit) return buffer.toString('utf8');
  let end = limit;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

function buildScript(scale) {
  const target = scale.scriptBytes;
  const parts = [];
  let bytes = 0;
  let index = 0;
  while (bytes < target) {
    const line = SCRIPT_LINES[index % SCRIPT_LINES.length];
    parts.push(line);
    bytes += Buffer.byteLength(`${line}\n`, 'utf8');
    index += 1;
  }
  return cutUtf8(Buffer.from(parts.join('\n'), 'utf8'), target);
}

/* ───────────────── 清理 ───────────────── */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** 合格 = 目录名以 stress- 开头 且 project.json 里 stress === true，两条同时满足才动 */
function listStressProjects() {
  let entries;
  try {
    entries = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('stress-')) continue;
    const dir = path.join(PROJECTS_ROOT, entry.name);
    const meta = readJson(path.join(dir, 'project.json'));
    if (!meta || meta.stress !== true) continue;
    out.push({ id: entry.name, dir, meta });
  }
  return out;
}

function countProjects() {
  try {
    return fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

function removeStressProjects(reason) {
  const targets = listStressProjects();
  if (!targets.length) {
    console.log(`  没有合格的 stress 项目需要删除（${reason}）`);
    return [];
  }
  const removed = [];
  for (const target of targets) {
    try {
      fs.rmSync(target.dir, { recursive: true, force: true });
      console.log(`  已删除  ${target.dir}`);
      removed.push(target.dir);
    } catch (error) {
      console.log(`  删除失败 ${target.dir}：${error.message}`);
    }
  }
  return removed;
}

/* ───────────────── 生成 ───────────────── */

/** 返回将写入的相对路径清单（dry-run 与真实写入共用，保证预览与落盘一致） */
function planFiles(scale) {
  const files = ['project.json', 'canvas.json', 'board.json', 'script.md', 'library.json'];
  const assets = [];
  for (let i = 0; i < scale.assets; i += 1) {
    assets.push(`assets/stress-${String(i + 1).padStart(4, '0')}.png`);
  }
  return { files, assets };
}

function writeProject(scale) {
  const dir = path.join(PROJECTS_ROOT, scale.id);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

  const started = process.hrtime.bigint();
  const meta = buildProjectMeta(scale);
  const canvas = buildCanvas(scale);
  const board = buildBoard(scale);
  const script = buildScript(scale);
  const plan = planFiles(scale);

  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(meta, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'canvas.json'), JSON.stringify(canvas), 'utf8');
  fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify(board, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'script.md'), script, 'utf8');
  fs.writeFileSync(path.join(dir, 'library.json'), '[]', 'utf8');
  for (const rel of plan.assets) {
    fs.writeFileSync(path.join(dir, rel), PLACEHOLDER_PNG);
  }
  const cost = Number(process.hrtime.bigint() - started) / 1e6;

  const scriptBytes = fs.statSync(path.join(dir, 'script.md')).size;
  const stat = {
    id: scale.id,
    dir,
    nodes: canvas.nodes.length,
    edges: canvas.edges.length,
    shots: board.length,
    scriptBytes,
    assets: plan.assets.length,
    files: plan.files.length + plan.assets.length,
    writeMs: Math.round(cost),
  };
  console.log(`  生成完成 ${dir}`);
  console.log(`    节点 ${stat.nodes} / 连线 ${stat.edges} / 分镜 ${stat.shots} / 剧本 ${(scriptBytes / 1024).toFixed(1)}KB / 素材 ${stat.assets} 个 / 耗时 ${stat.writeMs}ms`);
  return stat;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const runId = args.runId || `${stamp()}-${args.scale === 'all' ? 'all' : args.scale}`;
  const runDir = path.join(STRESS_ROOT, runId);

  console.log(`数据根目录：${DATA_ROOT}`);
  console.log(`项目目录：  ${PROJECTS_ROOT}`);
  console.log(`产物目录：  ${runDir}`);

  /* 只清理：不动 scale */
  if (args.cleanup) {
    console.log(`\n[清理] 逐个删除合格 stress 项目（目录名 stress- 开头 且 project.json.stress === true）`);
    const removed = removeStressProjects('--cleanup');
    console.log(`\n清理完成：删除 ${removed.length} 个，剩余项目数 ${countProjects()}`);
    console.log(`产物路径：${runDir}（本次未写入）`);
    return;
  }

  if (!['all', ...SCALE_ORDER].includes(args.scale)) {
    console.log(`未知的 --scale：${args.scale}（可选 normal|peak|extreme|all）`);
    process.exitCode = 2;
    return;
  }
  const picked = args.scale === 'all' ? SCALE_ORDER : [args.scale];

  if (args.dryRun) {
    console.log(`\n[演练] --dry-run 不写盘，只打印将写入的内容`);
    for (const key of picked) {
      const scale = SCALES[key];
      const plan = planFiles(scale);
      const dir = path.join(PROJECTS_ROOT, scale.id);
      const exists = fs.existsSync(dir);
      console.log(`\n  规模 ${key} → ${scale.id}${exists ? '（已存在，正式执行时会先按规则删除再重建）' : ''}`);
      console.log(`    节点 ${scale.nodes} / 连线 ${Math.min(Math.round(scale.nodes * 0.8), Math.max(0, scale.nodes - 1))} / 分镜 ${scale.shots} / 剧本 ${(scale.scriptBytes / 1024).toFixed(0)}KB / 素材 ${scale.assets} 个`);
      for (const rel of plan.files) console.log(`    ${path.join(dir, rel)}`);
      for (const rel of plan.assets.slice(0, 3)) console.log(`    ${path.join(dir, rel)}`);
      if (plan.assets.length > 3) console.log(`    … 其余 ${plan.assets.length - 3} 个素材文件（assets/stress-XXXX.png）`);
    }
    console.log(`\n[演练] 结束，未写入任何文件`);
    console.log(`产物路径：${runDir}（正式执行时才创建）`);
    return;
  }

  fs.mkdirSync(runDir, { recursive: true });

  const stats = [];
  const startedAll = Date.now();
  for (const key of picked) {
    const scale = SCALES[key];
    console.log(`\n[${key}] ${scale.id}`);
    const dir = path.join(PROJECTS_ROOT, scale.id);
    if (fs.existsSync(dir)) {
      console.log(`  已存在，按规则重建：${dir}`);
      const meta = readJson(path.join(dir, 'project.json'));
      if (meta && meta.stress === true) {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`  已删除旧目录`);
      } else {
        console.log(`  旧目录 project.json 里 stress !== true，拒绝覆盖，跳过本档`);
        continue;
      }
    }
    stats.push(writeProject(scale));
  }

  const summary = {
    runId,
    generatedAt: new Date().toISOString(),
    seed: SEED,
    scales: picked,
    projects: stats,
    totalMs: Date.now() - startedAll,
  };
  fs.writeFileSync(path.join(runDir, 'gen.json'), JSON.stringify(summary, null, 2), 'utf8');

  console.log(`\n合计生成 ${stats.length} 个项目，总耗时 ${summary.totalMs}ms`);
  console.log(`产物路径：${runDir}`);
  for (const item of stats) console.log(`  ${item.dir}`);
}

main();
