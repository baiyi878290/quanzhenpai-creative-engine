/**
 * 推理运行时门禁（A5）
 *
 * 验证「onnxruntime-node 不在安装包里」之后仍然找得到运行时：
 * 解析顺序、绝对路径 require、缺包提示原文、缓存失效，以及四处使用点确实走统一入口。
 *
 * 关键取舍：生产代码默认用真实 `require('onnxruntime-node')`；门禁通过
 * `bundledLoader: () => null` 注入，才能确定性地测「发行版没有内置运行时」这条路径
 * （开发机上有 node_modules，不注入的话永远命中 bundled，测不到能力包分支）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ORT_MISSING_MESSAGE,
  configureOrtRuntime,
  loadOrt,
  ortPackCandidates,
  ortStatus,
  pickOrtPackDir,
  requireOrtFrom,
  resetOrt,
} from '../src/desktop/ortRuntime.ts';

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

const root = path.join(os.tmpdir(), `qf-ort-${Date.now()}`);
const dataDir = path.join(root, 'userData');
const packRoot = path.join(dataDir, 'models', 'ort', 'node_modules', 'onnxruntime-node');

/** 伪造一个「已安装 ort 能力包」的目录结构：包内保留 node_modules 层级 */
function stageStubPack() {
  fs.rmSync(path.join(dataDir, 'models', 'ort'), { recursive: true, force: true });
  fs.mkdirSync(path.join(packRoot, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(packRoot, 'package.json'),
    JSON.stringify({ name: 'onnxruntime-node', version: '0.0.0-stub', main: 'dist/index.js' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(packRoot, 'dist', 'index.js'),
    'module.exports = { InferenceSession: { create: async () => ({}) }, __stub: true };\n',
    'utf8',
  );
}

stageStubPack();

/* ── 缺包提示 ── */
check('缺包提示给的是体积 + 可执行路径，不是模块报错', () => {
  assert.match(ORT_MISSING_MESSAGE, /能力包/);
  assert.match(ORT_MISSING_MESSAGE, /294MB/);
  assert.match(ORT_MISSING_MESSAGE, /设置 → 存储与能力包/);
  assert.equal(/Cannot find module/.test(ORT_MISSING_MESSAGE), false);
});

check('未安装且无内置运行时：loadOrt 抛缺包提示原文', () => {
  configureOrtRuntime({ dataDir: path.join(root, 'empty'), bundledLoader: () => null });
  assert.throws(() => loadOrt(), (err) => {
    assert.equal(err.message, ORT_MISSING_MESSAGE);
    return true;
  });
});

/* ── 能力包解析 ── */
check('候选目录形如 <dataDir>/models/ort/node_modules/onnxruntime-node', () => {
  configureOrtRuntime({ dataDir, bundledLoader: () => null });
  const candidates = ortPackCandidates();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0], packRoot);
  assert.equal(candidates[0].includes(`models${path.sep}ort${path.sep}node_modules${path.sep}`), true, '必须保留 node_modules 层级');
});

check('pickOrtPackDir 取第一个存在的候选，全不存在返回 null', () => {
  assert.equal(pickOrtPackDir([path.join(root, 'nope'), packRoot]), packRoot);
  assert.equal(pickOrtPackDir([path.join(root, 'nope')]), null);
  assert.equal(pickOrtPackDir([]), null);
});

check('已安装能力包：loadOrt 用绝对路径 require 出运行时，来源标成 pack', () => {
  configureOrtRuntime({ dataDir, bundledLoader: () => null });
  const mod = loadOrt();
  assert.equal(mod.__stub, true, '应装载 stub 包而不是开发机上的真实依赖');
  assert.equal(ortStatus().source, 'pack');
  assert.equal(ortStatus().available, true);
});

check('resetOrt 清空缓存：删掉包目录后立刻回到缺包提示（不是继续用旧缓存）', () => {
  resetOrt();
  assert.equal(ortStatus().source, 'none');
  assert.equal(ortStatus().available, false);
  fs.rmSync(path.join(dataDir, 'models', 'ort'), { recursive: true, force: true });
  configureOrtRuntime({ dataDir, bundledLoader: () => null });
  assert.throws(() => loadOrt(), (err) => err.message === ORT_MISSING_MESSAGE);
  stageStubPack();
});

check('包目录存在但加载失败：原文带出目录与真实原因', () => {
  const broken = path.join(root, 'broken-pack');
  fs.mkdirSync(path.join(broken, 'node_modules', 'onnxruntime-node'), { recursive: true });
  // 没有 package.json / index.js：require 目录必然失败
  assert.throws(() => requireOrtFrom(path.join(broken, 'node_modules', 'onnxruntime-node')), (err) => {
    assert.match(err.message, /AI 推理运行时加载失败/);
    assert.equal(err.message.includes(path.join(broken, 'node_modules', 'onnxruntime-node')), true);
    return true;
  });
});

/* ── 静态：使用点与接线 ── */
const read = (rel) => fs.readFileSync(rel, 'utf8');
const USERS = ['src/desktop/matting.ts', 'src/desktop/pose.ts', 'src/desktop/upscaler.ts', 'src/desktop/videoSuperRes.ts'];
const mainSrc = read('src/desktop/main.ts');
const pkg = JSON.parse(read('package.json'));

check('四个使用点全部改走 loadOrt()，不再各自 require 原生模块', () => {
  for (const file of USERS) {
    const src = read(file);
    assert.match(src, /import \{ loadOrt, type OrtModule \} from '\.\/ortRuntime\.js';/, `${file} 应统一从 ortRuntime 取装载器`);
    assert.equal(/require\('onnxruntime-node'\)/.test(src), false, `${file} 仍在直接 require 原生模块`);
    assert.equal(/nodeRequire\('onnxruntime-node'\)/.test(src), false, `${file} 仍在用 nodeRequire`);
    assert.match(src, /function ort\(\): OrtModule \{\n  return loadOrt\(\);/, `${file} 的 ort() 应转发到 loadOrt`);
  }
});

check('主进程启动时注入解析根，装包成功后让缓存失效', () => {
  assert.match(mainSrc, /configureOrtRuntime\(\{ dataDir: dataDir\(\), resourcesPath: process\.resourcesPath, appPath: app\.getAppPath\(\) \}\);/);
  assert.match(mainSrc, /if \(pack\.id === 'ort'\) resetOrt\(\);/);
});

check('安装包不再带 onnxruntime-node（体积收益的唯一来源）', () => {
  assert.equal(JSON.stringify(pkg.build.files).includes('onnxruntime'), false);
  assert.equal(JSON.stringify(pkg.build.asarUnpack || []).includes('onnxruntime'), false);
});

check('解压统一走 unzip.ts（PATH 上的 GNU tar 读不了 zip）', () => {
  const unzip = read('src/desktop/unzip.ts');
  assert.match(unzip, /System32/);
  assert.match(unzip, /tar\.exe/);
  assert.match(mainSrc, /extractZip\(zip, target\)/, '能力包安装应走统一解压');
  const ipc = read('src/desktop/assistant/ipc.ts');
  assert.match(ipc, /extractZip\(zip, tmp\)/);
  assert.equal(/execFileSync\('tar'/.test(mainSrc + ipc), false, '不应再有裸 tar 调用');
});

fs.rmSync(root, { recursive: true, force: true });

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
