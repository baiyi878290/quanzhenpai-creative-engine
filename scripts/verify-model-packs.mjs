/**
 * 能力包门禁（S1）：验证「模型不在安装包里」这件事真的成立，
 * 并且下载/校验/缺包提示的每条分支都按预期工作。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildCandidates,
  downloadPackZip,
  isPackInstalled,
  loadPackRegistry,
  missingPackReason,
  packDir,
  packStates,
  resolveAsset,
} from '../src/desktop/modelPacks.ts';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

const root = path.join(os.tmpdir(), `qf-packs-${Date.now()}`);
const dataDir = path.join(root, 'userData');
const manifest = path.join(process.cwd(), 'assets', 'model-packs.json');
const packs = loadPackRegistry(manifest);

check('清单能读出三个能力包，字段齐全', () => {
  assert.equal(packs.length, 3);
  for (const pack of packs) {
    assert.ok(pack.id && pack.title && pack.file && pack.url);
    assert.equal(typeof pack.sizeMB, 'number');
  }
  assert.deepEqual(packs.map((p) => p.id).sort(), ['asr', 'models', 'ort']);
});

check('ort 包登记了 node_modules 层级入口（否则包内依赖解析不到）', () => {
  const ort = packs.find((p) => p.id === 'ort');
  assert.ok(ort, '清单里应有 ort 包');
  assert.equal(ort.entry, 'node_modules/onnxruntime-node/dist/index.js');
  assert.equal(ort.url.endsWith('qf-pack-ort-1.0.0.zip'), true);
  assert.equal(ort.sizeMB, 294);
});

check('未安装时 isPackInstalled 为 false，且状态里带目标目录', () => {
  const states = packStates(dataDir, packs);
  assert.equal(states.every((s) => s.installed === false), true);
  assert.equal(states[0].dir, path.join(dataDir, 'models', states[0].id));
});

check('入口存在且非空才算已安装（空目录不算）', () => {
  const target = packDir(dataDir, 'asr');
  fs.mkdirSync(path.join(target, 'faster-whisper-small'), { recursive: true });
  assert.equal(isPackInstalled(dataDir, packs.find((p) => p.id === 'asr')), false, '空目录不该算已安装');
  fs.writeFileSync(path.join(target, 'faster-whisper-small', 'model.bin'), 'x');
  assert.equal(isPackInstalled(dataDir, packs.find((p) => p.id === 'asr')), true);
});

check('resolveAsset 取第一个真实存在的候选，全不存在时返回 null', () => {
  const a = path.join(root, 'nope-a');
  const b = path.join(root, 'exists-b');
  fs.mkdirSync(b, { recursive: true });
  assert.equal(resolveAsset([a, b]), b);
  assert.equal(resolveAsset([a, path.join(root, 'nope-c')]), null);
  assert.equal(resolveAsset([null, undefined, b]), b);
});

check('解析顺序是 已安装包 → 打包内置 → 开发目录', () => {
  const candidates = buildCandidates({
    dataDir,
    packId: 'asr',
    entry: 'faster-whisper-small',
    resourcesPath: '/res',
    appPath: '/app',
    legacySubdir: 'asr',
  });
  assert.deepEqual(candidates, [
    path.join(dataDir, 'models', 'asr', 'faster-whisper-small'),
    path.join('/res', 'asr'),
    path.join('/app', 'assets', 'asr'),
  ]);
});

check('缺包提示是给人看的，且包含包名与体积', () => {
  const text = missingPackReason(packs.find((p) => p.id === 'models'), '三维资产');
  assert.match(text, /三维与道具资产/);
  assert.match(text, /482MB/);
  assert.match(text, /设置 → 存储/);
});

/* ── 下载与校验分支 ── */
const fakePack = {
  id: 'demo',
  title: '演示包',
  provides: '',
  version: '1.0.0',
  entry: '.',
  file: 'demo.zip',
  sha256: '',
  sizeMB: 1,
  url: 'https://example.invalid/demo.zip',
};

await checkAsync('sha256 为空时拒绝下载，且一次网络都不发', async () => {
  let called = 0;
  const result = await downloadPackZip(fakePack, path.join(root, 'demo.zip'), async () => {
    called += 1;
    return new Response('x');
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /尚未产出校验值/);
  assert.equal(called, 0);
});

const body = Buffer.from('能力包内容');
const digest = createHash('sha256').update(body).digest('hex');

await checkAsync('非 2xx 原文透传（HTTP 404）', async () => {
  const result = await downloadPackZip(
    { ...fakePack, sha256: digest },
    path.join(root, 'demo.zip'),
    async () => new Response('not found', { status: 404 }),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /HTTP 404/);
});

await checkAsync('校验不符时不落盘，并给出期望/实际对比', async () => {
  const dest = path.join(root, 'bad.zip');
  const result = await downloadPackZip({ ...fakePack, sha256: 'f'.repeat(64) }, dest, async () => new Response(body));
  assert.equal(result.ok, false);
  assert.match(result.error, /校验不通过/);
  assert.equal(fs.existsSync(dest), false);
});

await checkAsync('下载过程按块回报进度；拿不到总长时 total 必须是 null（不编造百分比）', async () => {
  const withLength = [];
  const ok1 = await downloadPackZip(
    { ...fakePack, sha256: digest },
    path.join(root, 'progress-a.zip'),
    async () => new Response(body, { headers: { 'content-length': String(body.byteLength) } }),
    (info) => withLength.push(info),
  );
  assert.equal(ok1.ok, true);
  assert.ok(withLength.length >= 1, '应至少回报一次进度');
  assert.equal(withLength.at(-1).received, body.byteLength);
  assert.equal(withLength.at(-1).total, body.byteLength, '有 content-length 时应回报总长');
  let monotonic = true;
  withLength.forEach((info, index) => {
    if (index > 0 && info.received < withLength[index - 1].received) monotonic = false;
  });
  assert.equal(monotonic, true, '已下载字节数应单调递增');

  const noLength = [];
  const ok2 = await downloadPackZip(
    { ...fakePack, sha256: digest },
    path.join(root, 'progress-b.zip'),
    async () => new Response(body),
    (info) => noLength.push(info),
  );
  assert.equal(ok2.ok, true);
  assert.equal(noLength.at(-1).total, null, '没有总长时必须给 null，不能假装 100%');
});

await checkAsync('校验一致时落盘并回报字节数', async () => {
  const dest = path.join(root, 'good.zip');
  const result = await downloadPackZip({ ...fakePack, sha256: digest }, dest, async () => new Response(body));
  assert.equal(result.ok, true);
  assert.equal(result.bytes, body.byteLength);
  assert.equal(fs.statSync(dest).size, body.byteLength);
});

/* ── 静态：模型确实没被打进安装包 ── */
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const extra = JSON.stringify(pkg.build.extraResources);
const mainSrc = fs.readFileSync('src/desktop/main.ts', 'utf8');
const channelsSrc = fs.readFileSync('src/desktop/bridge/channels.ts', 'utf8');
const preloadSrc = fs.readFileSync('src/desktop/preload.ts', 'utf8');

check('安装包不再内置 assets/models 与 assets/asr', () => {
  assert.equal(extra.includes('assets/models'), false, 'extraResources 仍包含 assets/models');
  assert.equal(extra.includes('assets/asr'), false, 'extraResources 仍包含 assets/asr');
  assert.equal(extra.includes('model-packs.json'), true, '应改为只内置能力包清单');
});

check('安装包不再内置 onnxruntime-node（A5：改走 ort 能力包）', () => {
  const files = JSON.stringify(pkg.build.files);
  assert.equal(files.includes('onnxruntime'), false, 'build.files 仍包含 onnxruntime');
  assert.equal(JSON.stringify(pkg.build.asarUnpack || []).includes('onnxruntime'), false, 'asarUnpack 仍包含 onnxruntime');
  assert.equal(pkg.dependencies && pkg.dependencies['onnxruntime-node'], undefined, '不应留在 dependencies');
  assert.equal(pkg.devDependencies['onnxruntime-node'], '^1.31.1', '应留在 devDependencies 供本地开发与类型检查');
});

check('能力包安装成功后会让 ort 解析缓存失效', () => {
  assert.match(mainSrc, /if \(pack\.id === 'ort'\) resetOrt\(\);/);
  assert.match(mainSrc, /configureOrtRuntime\(\{/);
});

check('主进程用能力包优先的解析链，asr 与 models 都走同一套', () => {
  assert.match(mainSrc, /buildCandidates\(\{[\s\S]{0,200}packId: 'models'/);
  assert.match(mainSrc, /buildCandidates\(\{[\s\S]{0,200}packId: 'asr'/);
  assert.match(mainSrc, /resolveAsset\(/);
});

check('通道与 preload 已接上 packs:list / packs:install', () => {
  assert.match(channelsSrc, /packsList: 'packs:list'/);
  assert.match(channelsSrc, /packsInstall: 'packs:install'/);
  assert.match(preloadSrc, /packsList: \(\) => ipcRenderer\.invoke\(CH_IPC\.packsList\)/);
});

/* ── 静态：设置页 UI 与打包脚本 ── */
const htmlSrc = fs.readFileSync('src/desktop/renderer/studio.html', 'utf8');
const studioSrc = fs.readFileSync('src/desktop/renderer/studio.js', 'utf8');
const packScript = fs.readFileSync('scripts/pack-models.mjs', 'utf8');

check('设置页新增「存储与能力包」入口与面板容器', () => {
  assert.match(htmlSrc, /data-settings-target="packs"/);
  assert.match(htmlSrc, /data-settings-page="packs"/);
  assert.match(htmlSrc, /id="sPacksList"/);
  assert.match(htmlSrc, /id="sPacksRefresh"/);
});

check('能力包面板：安装失败显示后端原文，成功后刷新状态', () => {
  assert.match(studioSrc, /async function paintPacks\(/);
  assert.match(studioSrc, /api\.packsInstall\(pack\.id\)/);
  assert.match(studioSrc, /安装失败：/);
  assert.match(studioSrc, /await paintPacks\(\)/);
  assert.match(studioSrc, /void paintPacks\(\);/);
});

check('packs:models 脚本：用系统内置压缩，不引第三方库，且不改模型文件', () => {
  assert.match(packScript, /Compress-Archive -Path/);
  assert.equal(/archiver|adm-zip|jszip/.test(packScript), false, '不应引入第三方压缩库');
  assert.equal(/unlinkSync\(source|rmSync\(source/.test(packScript), false, '不应删除源模型文件');
  assert.match(packScript, /pack\.sha256 = sha256/);
});

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
