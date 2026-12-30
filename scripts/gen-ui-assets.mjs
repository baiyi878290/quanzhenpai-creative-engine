/**
 * UI 素材批量生成（小云雀 CLI）
 *
 * 按《UI素材批量生成与落地计划》的 15 张清单，逐张调用 pippit-tool-cli 生成、
 * 下载原图到 .gen-src/、裁切转码为规范 webp、并写回 assets/ui/manifest.json。
 *
 * 用法：
 *   node scripts/gen-ui-assets.mjs --dry-run              # 只打印将执行的命令
 *   node scripts/gen-ui-assets.mjs --only=hero-light      # 只跑指定 id（逗号分隔）
 *   node scripts/gen-ui-assets.mjs                        # 全量 15 张
 *
 * 积分保护：每张生成前查余额，低于 MIN_CREDITS 立即中止并如实报告。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const UI_DIR = path.join(ROOT, 'src/desktop/renderer/assets/ui');
const RAW_DIR = path.join(ROOT, '.gen-src');
const MANIFEST = path.join(UI_DIR, 'manifest.json');
const CLI = process.env.PIPPIT_CLI || path.join(os.homedir(), '.trae-cn/sdks/versions/node/current/pippit-tool-cli.cmd');
// .cmd 在 cmd.exe 下载入会踩引号转义，这里直接定位它包装的 JS 入口，用 node 执行，参数交给系统处理
const CLI_RUN_JS = process.env.PIPPIT_CLI_RUN_JS || path.join(path.dirname(CLI), 'node_modules/@pippit-dev/cli/scripts/run.js');
const MODEL = '图片模型 2.5 Pro';
const MIN_CREDITS = 40;
const POLL_LIMIT = 40;
const POLL_INTERVAL = 15000;

const PREFIX = '极简扁平风格，深色底 #0D0D0D 为主、金色 #C9A94E 作线稿与点缀，无文字、无 logo、无水印、无 UI 控件截图，主体居中占画面 55–65%，四周留白 ≥12%，柔光、低饱和';
// 空态与封面统一走线稿：明确否掉 3D 体积与投影，否则模型容易给出带高光的立体物
const LINE_PREFIX = '扁平线稿插画，深色底 #0D0D0D 铺满，仅金色 #C9A94E 细线描边（线宽均匀），无 3D 体积、无投影、无明暗渐变、无实体色块填充、无照片质感，无文字、无 logo、无水印，主体居中占画面 55–65%，四周留白 ≥12%';

/** 15 条素材清单：id / 用途 / 主题 / 主体 / 目标尺寸 / CLI 比例枚举 */
const ASSETS = [
  { id: 'hero-light', usage: '首页 hero 背景（亮色）', theme: 'light', size: [2400, 1200], ratio: '13', dir: 'hero', subject: '奶油白 #F8F5EE 大面积平铺，仅右下角一缕极淡金色光晕 #C9A94E，中央 70% 区域完全干净，无任何具体物体，超宽构图，柔和高调' },
  { id: 'empty-projects', usage: '项目页空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '一个空白项目卡片的扁平插画，虚线描边，轻微悬浮阴影' },
  { id: 'empty-assets', usage: '资产页空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '一个空的素材抽屉与胶片盒的扁平插画' },
  { id: 'empty-skills', usage: '技能页空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '空的能力卡片与一枚齿轮的扁平插画' },
  { id: 'empty-roles', usage: '角色与场景空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '两个空白人物剪影框的扁平插画，主体只占画面中间一小块，四周留白非常充足' },
  { id: 'empty-ext', usage: '扩展接入空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '插座与插头分离的扁平插画' },
  { id: 'empty-board', usage: '分镜页空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '四格空白分镜宫格板的扁平插画' },
  { id: 'empty-script', usage: '剧本页空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '一叠空白稿纸与钢笔的扁平插画' },
  { id: 'empty-timeline', usage: '时间线空态插画', theme: 'both', size: [560, 360], ratio: '2', dir: 'empty', subject: '一段空白时间轴轨道与播放头的扁平插画' },
  { id: 'cover-01', usage: '模板封面：三集成片工作台', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '三层叠放的影片画框，逐层错位的扁平插画' },
  { id: 'cover-02', usage: '模板封面：卡点诊断', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '节拍波形与诊断标尺的扁平插画' },
  { id: 'cover-03', usage: '模板封面：角色定妆', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '取景框内的人物轮廓与光位示意' },
  { id: 'cover-04', usage: '模板封面：立项提案', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '一份提案文档与印章的扁平插画' },
  { id: 'cover-05', usage: '模板封面：三集剧本', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '三页错位叠放的剧本稿纸的扁平插画' },
  { id: 'cover-06', usage: '模板封面：资产板', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '角色、场景、道具三格资产对照板的扁平插画' },
  { id: 'cover-07', usage: '模板封面：分镜表', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '分镜表格与机位走位箭头的扁平插画' },
  { id: 'cover-08', usage: '模板封面：提示词', theme: 'both', size: [640, 400], ratio: '2', dir: 'covers', subject: '一张提示词卡片与镜头光圈符号的扁平插画' },
];

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const onlyArg = argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : null;
const targets = only ? ASSETS.filter((a) => only.includes(a.id)) : ASSETS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI_RUN_JS, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.status !== 0) throw new Error(`CLI 退出码 ${res.status}：${out.slice(0, 400)}`);
  return out;
}

// CLI 输出可能带前导提示行、JSON 又是多行美化格式；按花括号配对截取再解析。
// 必须从最外层（最靠前的 `{`）开始试，否则会误命中 images[0] 这类内层对象。
function parseJson(out) {
  const starts = [];
  for (let i = out.indexOf('{'); i >= 0; i = out.indexOf('{', i + 1)) starts.push(i);
  for (const start of starts) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < out.length; i += 1) {
      const ch = out[i];
      if (inStr) {
        if (ch === '\\') i += 1;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(out.slice(start, i + 1)); } catch { break; }
        }
      }
    }
  }
  throw new Error(`无法解析 CLI 输出：${out.slice(0, 300)}`);
}

function balance() {
  try { return Number(parseJson(runCli(['get-credit-balance'])).total_remain_amount); } catch { return null; }
}

function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const [w, h] = String(r.stdout || '').trim().split(',').map(Number);
  if (!w || !h) throw new Error(`ffprobe 读取失败：${file}`);
  return { w, h };
}

function toWebp(src, dst, [tw, th]) {
  const { w, h } = probe(src);
  const targetRatio = tw / th;
  let cw = w;
  let ch = Math.round(w / targetRatio);
  if (ch > h) { ch = h; cw = Math.round(h * targetRatio); }
  const vf = `crop=${cw}:${ch}:(iw-${cw})/2:(ih-${ch})/2,scale=${tw}:${th}:flags=lanczos`;
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', vf, '-c:v', 'libwebp', '-quality', '82', '-compression_level', '6', dst], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg 失败：${(r.stderr || '').slice(0, 300)}`);
  return fs.statSync(dst).size;
}

function upsertManifest(entry) {
  const data = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : { version: 1, root: 'assets/ui', items: [] };
  data.items = (data.items || []).filter((it) => it.id !== entry.id);
  data.items.push(entry);
  data.items.sort((a, b) => a.id.localeCompare(b.id));
  fs.writeFileSync(MANIFEST, `${JSON.stringify(data, null, 2)}\n`);
}

const results = [];
for (const asset of targets) {
  const flat = asset.id.startsWith('empty-') || asset.id.startsWith('cover-');
  const prompt = `${flat ? LINE_PREFIX : PREFIX}，${asset.subject}`;
  const genArgs = ['generate-image', '--model', MODEL, '--ratio', asset.ratio, '--resolution', '2K', '--effort', 'medium', '--generate-image-count', '1', '--prompt', prompt];
  if (DRY) {
    console.log(`[dry] ${asset.id} → ${CLI} ${genArgs.map(q).join(' ')}`);
    continue;
  }
  const left = balance();
  if (left !== null && left < MIN_CREDITS) {
    console.error(`积分不足（${left} < ${MIN_CREDITS}），已停止。已完成：${results.length}/${targets.length}`);
    break;
  }
  try {
    const gen = parseJson(runCli(genArgs));
    let files = null;
    for (let i = 0; i < POLL_LIMIT; i += 1) {
      await sleep(POLL_INTERVAL);
      const res = parseJson(runCli(['query-result', '--run-id', gen.run_id, '--thread-id', gen.thread_id, '--download-dir', RAW_DIR]));
      if (res.completed) {
        if (!res.images || !res.images.length) throw new Error(`生成完成但无图片：${JSON.stringify(res).slice(0, 200)}`);
        files = res.images;
        break;
      }
      if (res.error_message) throw new Error(`生成失败：${res.error_message}`);
    }
    if (!files) throw new Error(`轮询 ${POLL_LIMIT} 次仍未完成`);
    const raw = files[0].output_path;
    const rel = `${asset.dir}/${asset.id}.webp`;
    fs.mkdirSync(path.join(UI_DIR, asset.dir), { recursive: true });
    const bytes = toWebp(raw, path.join(UI_DIR, rel), asset.size);
    upsertManifest({
      id: asset.id,
      file: rel,
      size: `${asset.size[0]}x${asset.size[1]}`,
      usage: asset.usage,
      theme: asset.theme,
      bytes,
      prompt,
      model: `${MODEL}（2K / 中度 / ratio ${asset.ratio}）`,
      source: 'pippit-tool-cli generate-image',
      runId: gen.run_id,
      threadId: gen.thread_id,
      raw: path.relative(ROOT, raw),
      createdAt: new Date().toISOString().slice(0, 10),
    });
    results.push({ id: asset.id, ok: true, bytes, creditsLeft: balance() });
    console.log(`OK   ${asset.id}  ${(bytes / 1024).toFixed(1)}KB  余额 ${balance()}`);
  } catch (err) {
    results.push({ id: asset.id, ok: false, error: String(err && err.message || err) });
    console.error(`FAIL ${asset.id}  ${String(err && err.message || err).slice(0, 200)}`);
  }
}

if (!DRY) {
  const okList = results.filter((r) => r.ok);
  const badList = results.filter((r) => !r.ok);
  console.log(`\n完成 ${okList.length}/${targets.length}；失败 ${badList.length}`);
  if (badList.length) console.log(`失败明细：\n${badList.map((r) => `- ${r.id}: ${r.error}`).join('\n')}`);
  process.exit(badList.length ? 1 : 0);
}
