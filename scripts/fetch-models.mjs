/**
 * 3D 模型包抓取（CC0）
 *
 * 源：Poly Haven（https://polyhaven.com，全部 CC0，可商用、可再分发）。
 * 做法：读公开 API 的模型清单 → 取每个模型的 1k glTF 变体 → 把 .gltf/.bin/贴图
 * 全部嵌进一个 GLB（渲染层只按单文件字节加载，多文件 glTF 用不了）→ 写 manifest.json。
 *
 * 用法：
 *   node scripts/fetch-models.mjs                    # 抓全部（默认并发 4）
 *   node scripts/fetch-models.mjs --limit 20         # 只抓前 20 个（按清单顺序）
 *   node scripts/fetch-models.mjs --balanced 220     # 按类别轮转取 220 个（避免全是字母序靠前的家具）
 *   node scripts/fetch-models.mjs --prune            # 删掉清单里没有的 .glb（换选集合时用）
 *   node scripts/fetch-models.mjs --only bench,chair # 只抓指定 id
 *   node scripts/fetch-models.mjs --variant 2k       # 换贴图精度（默认 1k）
 *   node scripts/fetch-models.mjs --force            # 已存在也重下
 *
 * 产物写在 assets/models/（不入库，打包时作为 extraResources 带到 resources/models）。
 * 失败不静默：每个失败模型都会打印原因，最后汇总并以非 0 退出。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(ROOT, 'assets', 'models');
const API = 'https://api.polyhaven.com';
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const LIMIT = Number(argOf('limit', '0')) || 0;
const CONCURRENCY = Math.max(1, Number(argOf('concurrency', '4')) || 4);
const VARIANT = String(argOf('variant', '1k'));
const ONLY = String(argOf('only', '')).split(',').map((item) => item.trim()).filter(Boolean);
const FORCE = args.includes('--force');
const BALANCED = Number(argOf('balanced', '0')) || 0;
const PRUNE = args.includes('--prune');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url, attempt = 0) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (err) {
    if (attempt >= 2) throw err;
    await sleep(600 * (attempt + 1));
    return getJson(url, attempt + 1);
  }
}

async function getBytes(url, attempt = 0) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (attempt >= 2) throw err;
    await sleep(600 * (attempt + 1));
    return getBytes(url, attempt + 1);
  }
}

/** 把多文件 glTF 打成单文件 GLB：buffer 与贴图全部嵌进 BIN chunk */
function packGlb(gltf, files) {
  const json = JSON.parse(JSON.stringify(gltf));
  const parts = [];
  let offset = 0;
  const append = (bytes) => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) {
      parts.push(Buffer.alloc(pad));
      offset += pad;
    }
    const start = offset;
    parts.push(bytes);
    offset += bytes.length;
    return start;
  };

  const bufferBase = [];
  for (const buffer of json.buffers || []) {
    const bytes = buffer.uri && buffer.uri.startsWith('data:')
      ? Buffer.from(buffer.uri.slice(buffer.uri.indexOf(',') + 1), 'base64')
      : files.get(buffer.uri);
    if (!bytes) throw new Error(`缺少 buffer 文件：${buffer.uri}`);
    bufferBase.push(append(Buffer.from(bytes)));
  }
  for (const view of json.bufferViews || []) {
    view.byteOffset = (view.byteOffset || 0) + (bufferBase[view.buffer] || 0);
    view.buffer = 0;
  }

  const images = json.images || [];
  for (let i = 0; i < images.length; i += 1) {
    const image = images[i];
    if (!image.uri) continue;
    let bytes;
    let mime = image.mimeType || '';
    if (image.uri.startsWith('data:')) {
      mime = mime || image.uri.slice(5, image.uri.indexOf(';'));
      bytes = Buffer.from(image.uri.slice(image.uri.indexOf(',') + 1), 'base64');
    } else {
      bytes = files.get(image.uri);
      mime = mime || (/\.png$/i.test(image.uri) ? 'image/png' : 'image/jpeg');
    }
    if (!bytes) throw new Error(`缺少贴图：${image.uri}`);
    const start = append(Buffer.from(bytes));
    json.bufferViews = json.bufferViews || [];
    json.bufferViews.push({ buffer: 0, byteOffset: start, byteLength: bytes.length });
    images[i] = { bufferView: json.bufferViews.length - 1, mimeType: mime };
  }
  json.buffers = [{ byteLength: offset }];

  const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonChunk = Buffer.concat([jsonBytes, Buffer.alloc((4 - (jsonBytes.length % 4)) % 4, 0x20)]);
  const binChunk = offset
    ? Buffer.concat([...parts, Buffer.alloc((4 - (offset % 4)) % 4)])
    : Buffer.alloc(0);
  const total = 12 + 8 + jsonChunk.length + (binChunk.length ? 8 + binChunk.length : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  if (binChunk.length) {
    const cursor = 20 + jsonChunk.length;
    out.writeUInt32LE(binChunk.length, cursor);
    out.writeUInt32LE(0x004e4942, cursor + 4);
    binChunk.copy(out, cursor + 8);
  }
  return out;
}

function sanitizeKind(categories) {
  const first = Array.isArray(categories) && categories.length ? String(categories[0]) : 'prop';
  return first.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'prop';
}

async function fetchOne(id) {
  const files = await getJson(`${API}/files/${id}`);
  const variants = files.gltf || {};
  const picked = variants[VARIANT] ? VARIANT : Object.keys(variants).find((key) => variants[key]);
  if (!picked) throw new Error('该模型没有 glTF 版本');
  const variant = variants[picked];
  const gltfUrl = variant.gltf && variant.gltf.url;
  if (!gltfUrl) throw new Error('glTF 变体缺少下载地址');
  const gltf = JSON.parse((await getBytes(gltfUrl)).toString('utf8'));
  const includes = (variant.gltf && variant.gltf.include) || {};

  const needed = new Set();
  for (const buffer of gltf.buffers || []) {
    if (buffer.uri && !buffer.uri.startsWith('data:')) needed.add(buffer.uri);
  }
  for (const image of gltf.images || []) {
    if (image.uri && !image.uri.startsWith('data:')) needed.add(image.uri);
  }
  const local = new Map();
  for (const relative of needed) {
    // include 的 key 与 glTF 里的相对路径一致
    const entry = includes[relative] || Object.entries(includes).find(([key]) => key.endsWith(relative))?.[1];
    if (!entry) throw new Error(`清单里没有资源 ${relative}`);
    local.set(relative, await getBytes(entry.url));
  }
  return { glb: packGlb(gltf, local), variant: picked };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  const previous = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { version: '', models: [] };
  const known = new Map((previous.models || []).map((item) => [item.id, item]));

  console.log('读取 Poly Haven 模型清单…');
  const catalog = await getJson(`${API}/assets?t=models`);
  let ids = Object.keys(catalog).sort();
  if (ONLY.length) ids = ids.filter((id) => ONLY.includes(id));
  if (BALANCED > 0) {
    // 按首个类别分组后轮转取：纯字母序会让包体挤在 A~C 段（大量家具/椅子）
    const buckets = new Map();
    for (const id of ids) {
      const key = sanitizeKind((catalog[id] || {}).categories);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(id);
    }
    const picked = [];
    const queues = [...buckets.values()];
    while (picked.length < BALANCED && queues.some((queue) => queue.length)) {
      for (const queue of queues) {
        if (picked.length >= BALANCED) break;
        const next = queue.shift();
        if (next) picked.push(next);
      }
    }
    ids = picked.sort();
    console.log(`均衡选取 ${ids.length} 个，覆盖 ${buckets.size} 个类别`);
  }
  if (LIMIT > 0) ids = ids.slice(0, LIMIT);
  console.log(`待处理 ${ids.length} 个模型，贴图精度 ${VARIANT}，并发 ${CONCURRENCY}`);

  const models = new Map(known);
  const failures = [];
  let done = 0;
  let downloaded = 0;

  // 每抓一批就落一次清单：中断后重跑能按清单跳过已完成的部分，不用从头再来
  const flushManifest = () => {
    const list = [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(manifestPath, `${JSON.stringify({
      version: `polyhaven-${VARIANT}`,
      license: 'CC0',
      source: 'https://polyhaven.com',
      generatedAt: new Date().toISOString(),
      count: list.length,
      bytes: list.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
      models: list,
    }, null, 2)}\n`, 'utf8');
  };
  flushManifest();

  const queue = [...ids];
  const worker = async () => {
    for (;;) {
      const id = queue.shift();
      if (!id) return;
      const meta = catalog[id] || {};
      const kind = sanitizeKind(meta.categories);
      const target = path.join(OUT_DIR, kind, `${id}.glb`);
      const existing = known.get(id);
      if (!FORCE && existing && fs.existsSync(path.join(OUT_DIR, existing.file))) {
        done += 1;
        continue;
      }
      try {
        const { glb, variant } = await fetchOne(id);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, glb);
        models.set(id, {
          id,
          name: String(meta.name || id),
          file: path.join(kind, `${id}.glb`).split(path.sep).join('/'),
          kind,
          tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 12) : [],
          license: 'CC0',
          author: Array.isArray(meta.authors) ? meta.authors.join(', ') : String(meta.authors || ''),
          source: 'polyhaven',
          variant,
          bytes: glb.length,
        });
        downloaded += 1;
        done += 1;
        if (downloaded % 10 === 0) {
          flushManifest();
          console.log(`  已抓 ${downloaded} 个（累计处理 ${done}/${ids.length}）`);
        }
      } catch (err) {
        failures.push({ id, error: (err && err.message) || String(err) });
        console.log(`  失败 ${id}：${(err && err.message) || err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const list = [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
  const totalBytes = list.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
  flushManifest();

  if (PRUNE) {
    const keep = new Set(list.map((item) => path.join(OUT_DIR, item.file)));
    let pruned = 0;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.glb$/i.test(entry.name) && !keep.has(full)) {
          fs.unlinkSync(full);
          pruned += 1;
        }
      }
    };
    walk(OUT_DIR);
    console.log(`清理未入清单的 GLB：${pruned} 个`);
  }

  console.log(`\n完成：本次新抓 ${downloaded} 个，清单共 ${list.length} 个，${(totalBytes / 1024 / 1024).toFixed(1)}MB`);
  console.log(`清单：${path.relative(ROOT, manifestPath)}`);
  if (failures.length) {
    console.log(`失败 ${failures.length} 个：${failures.map((item) => item.id).join(', ')}`);
    process.exitCode = 1;
  }
}

await main();
