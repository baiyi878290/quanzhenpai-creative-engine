/**
 * 把从安装包移出的模型目录打成能力包 zip，并回填 sha256 到 assets/model-packs.json。
 *
 * 用法：npm run pack:models
 * 产物：release/packs/<file>（可直接上传到 GitHub Release）
 *
 * 刻意不引第三方压缩库：Windows 10+ 自带 bsdtar，`tar -a` 按扩展名产出 zip。
 * 过程中不改 assets 目录里的任何模型文件，只读取。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const SOURCES = [
  { id: 'models', dir: 'assets/models' },
  { id: 'asr', dir: 'assets/asr' },
];

/** ort 包不是模型目录：它要保留 node_modules 层级，否则包内 require('onnxruntime-common') 会解析失败 */
const ORT_PACKAGES = ['onnxruntime-node', 'onnxruntime-common'];
const ORT_STAGE = path.join('release', 'packs', '.stage-ort');

/**
 * 把两个 npm 包复制到 `node_modules/` 暂存目录，返回可作为压缩根的真实路径。
 * 直接压 `node_modules/onnxruntime-node/*` 会把包内容摊到 zip 根，丢掉层级。
 */
function stageOrtSource() {
  fs.rmSync(ORT_STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(ORT_STAGE, 'node_modules'), { recursive: true });
  for (const name of ORT_PACKAGES) {
    const from = path.join('node_modules', name);
    if (!fs.existsSync(from)) throw new Error(`缺少 ${from}（先 npm install）`);
    fs.cpSync(from, path.join(ORT_STAGE, 'node_modules', name), { recursive: true });
  }
  return ORT_STAGE;
}

const manifestFile = 'assets/model-packs.json';
const outDir = path.join('release', 'packs');
// --only=ort 只打一个包：单个包重打时不必把 400MB+ 的模型包也重压一遍
const onlyArg = process.argv.find((item) => item.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length) : '';
fs.mkdirSync(outDir, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
let changed = 0;

for (const pack of packs) {
  if (only && pack.id !== only) {
    console.log(`跳过 ${pack.id}：--only=${only}`);
    continue;
  }
  let sourceDir = '';
  if (pack.id === 'ort') {
    try {
      sourceDir = stageOrtSource();
    } catch (err) {
      console.error(`打包失败 ${pack.id}：${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
      continue;
    }
  } else {
    const source = SOURCES.find((item) => item.id === pack.id);
    if (!source) {
      console.log(`跳过 ${pack.id}：没有对应的源目录规则`);
      continue;
    }
    if (!fs.existsSync(source.dir)) {
      console.log(`跳过 ${pack.id}：源目录 ${source.dir} 不存在（模型已移出？）`);
      continue;
    }
    sourceDir = source.dir;
  }
  const zip = path.join(outDir, pack.file);
  if (fs.existsSync(zip)) fs.unlinkSync(zip);
  // Windows 自带 tar 是 bsdtar，实测无法产出 zip（Invalid archive format），
  // 改用系统内置的 Compress-Archive（.NET），仍然不引第三方依赖。
  try {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${sourceDir}\\*' -DestinationPath '${path.resolve(zip)}' -CompressionLevel Optimal -Force`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch (err) {
    const detail = err && err.stderr ? String(err.stderr).trim() : String(err && err.message ? err.message : err);
    console.error(`打包失败 ${pack.id}：${detail.split('\n')[0]}`);
    process.exitCode = 1;
    continue;
  } finally {
    if (pack.id === 'ort') fs.rmSync(ORT_STAGE, { recursive: true, force: true });
  }
  const buffer = fs.readFileSync(zip);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  pack.sha256 = sha256;
  changed += 1;
  console.log(`${pack.id}: ${zip}  ${(buffer.byteLength / 1048576).toFixed(1)}MB  sha256=${sha256.slice(0, 16)}…`);
}

manifest._note = '能力包清单。sha256 由 npm run pack:models 生成后回填；为空表示尚未产出可下载的包。';
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`\n已回填 ${changed} 个包的 sha256 → ${manifestFile}`);
if (changed === 0) {
  console.log('提示：没有任何包被打包成功，请查看上面的失败原因（源目录或压缩工具问题）。');
}
