/**
 * 能力包上传（发布链最后一步）：把 release/packs/*.zip 传到 GitHub Release。
 *
 * 用法：
 *   npm run packs:upload -- --dry-run      # 只做本地校验，不联网（门禁用这个）
 *   npm run packs:upload                   # 真上传，需要 GH_TOKEN 或已 gh auth login
 *   npm run packs:upload -- --only=asr     # 只传一个包
 *
 * 设计取向：宁可不传，也不传一个和清单对不上的包。
 * 上传前会重新计算 zip 的 sha256，与 assets/model-packs.json 不一致就中止。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const onlyArg = args.find((item) => item.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length) : '';

const manifestFile = 'assets/model-packs.json';
const packRoot = path.join('release', 'packs');

if (!fs.existsSync(manifestFile)) {
  console.error(`找不到 ${manifestFile}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
if (packs.length === 0) {
  console.error('清单里没有能力包');
  process.exit(1);
}

/** 从下载地址里取 Release tag：.../releases/download/<tag>/<file> */
function tagOf(pack) {
  const match = String(pack.url || '').match(/\/releases\/download\/([^/]+)\//);
  return match ? match[1] : '';
}

/** 从下载地址里取仓库：https://github.com/<owner>/<repo>/releases/... */
function repoOf(pack) {
  const match = String(pack.url || '').match(/github\.com\/([^/]+\/[^/]+)\//);
  return match ? match[1] : '';
}

const API = 'https://api.github.com';

function apiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'qf-pack-upload',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/** 拿 Release（没有就建）。直接走 REST：gh CLI 在没有 OAuth 登录时会误报缺 workflow scope */
async function ensureRelease(repo, tag, pack, token, sha256) {
  const headers = apiHeaders(token);
  const found = await fetch(`${API}/repos/${repo}/releases/tags/${tag}`, { headers });
  if (found.ok) return await found.json();
  if (found.status !== 404) throw new Error(`查询 Release 失败：HTTP ${found.status} ${(await found.text()).slice(0, 300)}`);
  const created = await fetch(`${API}/repos/${repo}/releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: 'main',
      name: `能力包 ${tag}`,
      body: `${pack.title || pack.id} 能力包。sha256: ${sha256}\n\n由 scripts/upload-packs.mjs 上传。`,
    }),
  });
  if (!created.ok) throw new Error(`创建 Release 失败：HTTP ${created.status} ${(await created.text()).slice(0, 300)}`);
  return await created.json();
}

/** 流式上传资产：452MB 的包整块读进内存会顶到 1GB+，所以用文件流 */
async function uploadAsset(release, file, token) {
  const name = path.basename(file);
  const url = `${String(release.upload_url).replace('{?name,label}', '')}?name=${encodeURIComponent(name)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      ...apiHeaders(token),
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fs.statSync(file).size),
    },
    body: Readable.toWeb(fs.createReadStream(file)),
    duplex: 'half',
  });
  if (!response.ok) throw new Error(`上传资产失败：HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  return await response.json();
}

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
let failed = 0;
let done = 0;

for (const pack of packs) {
  if (only && pack.id !== only) continue;
  const file = path.join(packRoot, pack.file);
  const label = `${pack.id}（${pack.file}）`;

  if (!fs.existsSync(file)) {
    console.error(`✗ ${label}：产物不存在，先跑 npm run pack:models`);
    failed += 1;
    continue;
  }
  const sizeMB = (fs.statSync(file).size / 1048576).toFixed(1);
  const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!pack.sha256) {
    console.error(`✗ ${label}：清单里 sha256 为空，先跑 npm run pack:models 回填`);
    failed += 1;
    continue;
  }
  if (sha256 !== pack.sha256) {
    console.error(`✗ ${label}：sha256 与清单不一致（文件 ${sha256.slice(0, 12)}… / 清单 ${pack.sha256.slice(0, 12)}…），拒绝上传`);
    failed += 1;
    continue;
  }
  const tag = tagOf(pack);
  if (!tag) {
    console.error(`✗ ${label}：无法从 url 解析 Release tag`);
    failed += 1;
    continue;
  }
  console.log(`✓ ${label} ${sizeMB}MB sha256=${sha256.slice(0, 16)}… → Release ${tag}`);

  if (dryRun) {
    done += 1;
    continue;
  }
  if (!token) {
    console.error('✗ 缺少 GH_TOKEN / GITHUB_TOKEN：无法上传（先 export GH_TOKEN=… 或 gh auth login）');
    failed += 1;
    continue;
  }
  try {
    const repo = repoOf(pack);
    if (!repo) throw new Error('无法从 url 解析 GitHub 仓库');
    const release = await ensureRelease(repo, tag, pack, token, sha256);
    console.log(`  Release ${tag} 就绪（id ${release.id}），开始上传…`);
    const asset = await uploadAsset(release, file, token);
    console.log(`✓ 已上传 ${pack.file}（资产 ${asset.id}，${(asset.size / 1048576).toFixed(1)}MB）`);
    done += 1;
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    console.error(`✗ 上传失败 ${label}：${detail.split('\n').slice(0, 3).join(' ')}`);
    failed += 1;
  }
}

console.log(`\n${dryRun ? '[dry-run] ' : ''}完成 ${done} 个，失败 ${failed} 个`);
process.exit(failed > 0 ? 1 : 0);
