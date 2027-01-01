/**
 * 分享包门禁（S6 / D4）
 *
 * 12 条跑 share.ts 的真实逻辑：引用抽取、目录边界、缺失不静默、去重、manifest 结构与校验、文件名净化。
 * 3 条静态断言：IPC 通道与 preload、zip 内含 canvas.json + manifest.json、临时目录必清。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildShareManifest,
  collectShareRefs,
  planShareFiles,
  remapShareBoard,
  resolveShareRef,
  sanitizeShareName,
  validateShareManifest,
} from '../src/desktop/share.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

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

const PROJECT = 'D:/data/projects/p1';
const board = {
  nodes: [
    { id: 'n1', src: 'images/a.png', poster: 'images/a.png', frames: [{ src: 'frames/f1.jpg' }, 'frames/f2.jpg'] },
    { id: 'n2', src: 'https://example.com/x.png', cover: 'data:image/png;base64,AAA', audio: 'audio/v.wav' },
  ],
  edges: [{ from: 'n1', to: 'n2' }],
  groups: [],
};

const existsAll = () => true;

check('从画布抽出素材引用：字段、列表、去重、跳过 http 与 data URL', () => {
  const refs = collectShareRefs(board);
  const values = refs.map((item) => item.value).sort();
  assert.deepEqual(values, ['audio/v.wav', 'frames/f1.jpg', 'frames/f2.jpg', 'images/a.png']);
  assert.equal(refs.filter((item) => item.value === 'images/a.png').length, 1, '同文件多字段只收一次');
  assert.equal(refs.find((item) => item.value === 'images/a.png').source, 'field');
  assert.equal(refs.find((item) => item.value === 'frames/f2.jpg').source, 'list');
});

check('相对路径拼到项目目录下，zip 内统一 assets/ 前缀', () => {
  const refs = collectShareRefs(board);
  const planned = planShareFiles(refs, { projectDir: PROJECT, exists: existsAll });
  assert.equal(planned.missing.length, 0);
  const names = planned.files.map((item) => item.name).sort();
  assert.deepEqual(names, ['assets/audio/v.wav', 'assets/frames/f1.jpg', 'assets/frames/f2.jpg', 'assets/images/a.png']);
  assert.ok(planned.files.every((item) => item.file.startsWith('D:/data/projects/p1/')));
});

check('项目目录外的绝对路径不收，并说明原因（不许静默丢）', () => {
  const refs = collectShareRefs({ nodes: [{ id: 'n3', src: 'C:/Windows/System32/secret.png' }] });
  const planned = planShareFiles(refs, { projectDir: PROJECT, exists: existsAll });
  assert.equal(planned.files.length, 0);
  assert.equal(planned.missing.length, 1);
  assert.match(planned.missing[0].reason, /不在项目目录内/);
  assert.equal(planned.missing[0].nodeId, 'n3');
});

check('文件不存在时进 missing 而不是当成已打包', () => {
  const refs = collectShareRefs({ nodes: [{ id: 'n4', src: 'images/gone.png' }] });
  const planned = planShareFiles(refs, { projectDir: PROJECT, exists: () => false });
  assert.equal(planned.files.length, 0);
  assert.match(planned.missing[0].reason, /文件不存在/);
});

check('file:// 地址能解成磁盘路径', () => {
  const resolved = resolveShareRef('file:///D:/data/projects/p1/images/b%20c.png');
  assert.equal(resolved.path.replace(/\//g, '\\'), 'D:\\data\\projects\\p1\\images\\b c.png');
});

check('非素材扩展名不进分享包（日志/缓存不该被打进去）', () => {
  const refs = collectShareRefs({ nodes: [{ id: 'n5', src: 'logs/run.log', cover: 'tmp/cache.tmp', poster: 'images/ok.png' }] });
  assert.deepEqual(refs.map((item) => item.value), ['images/ok.png']);
});

check('空画布 / 非对象输入不炸，返回空引用', () => {
  assert.deepEqual(collectShareRefs(null), []);
  assert.deepEqual(collectShareRefs({}), []);
  assert.deepEqual(collectShareRefs({ nodes: 'oops' }), []);
});

check('文件名净化：去非法字符与控制符、截断、空值回退', () => {
  assert.equal(sanitizeShareName('a/b:c*d?"e"<f>|g'), 'a_b_c_d__e__f__g');
  assert.ok(sanitizeShareName('x'.repeat(120)).length <= 60);
  assert.equal(sanitizeShareName('   '), 'quanframe-share');
  assert.equal(sanitizeShareName('翻译\u0007任务'), '翻译_任务');
});

check('manifest 结构完整，缺失项原样保留供对方核对', () => {
  const refs = collectShareRefs({ nodes: [{ id: 'n6', src: 'images/gone.png' }] });
  const planned = planShareFiles(refs, { projectDir: PROJECT, exists: () => false });
  const manifest = buildShareManifest({
    projectId: 'p1',
    projectName: '测试项目',
    exportedAt: '2027-01-01T00:00:00.000Z',
    files: [],
    missing: planned.missing,
    counts: { nodes: 1, edges: 0, groups: 0 },
  });
  assert.equal(manifest.schema, 'qframe-share');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.project.id, 'p1');
  assert.equal(manifest.missing.length, 1);
  assert.equal(manifest.missing[0].field, 'src');
  assert.deepEqual(manifest.counts, { nodes: 1, edges: 0, groups: 0 });
});

check('manifest 校验：结构不对要报出来', () => {
  assert.equal(validateShareManifest({ schema: 'qframe-share', version: 1, project: { id: 'p1' }, files: [], missing: [] }).ok, true);
  const bad = validateShareManifest({ schema: 'other', version: 9, project: {}, files: 'x' });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.length >= 4, `实际 ${bad.issues.length} 条`);
  assert.equal(validateShareManifest(null).ok, false);
});

check('同一文件被多处引用只打包一次（zip 里不出现重复条目）', () => {
  const refs = collectShareRefs({ nodes: [
    { id: 'n7', src: 'images/a.png' },
    { id: 'n8', src: 'images/a.png' },
    { id: 'n9', poster: 'images/a.png' },
  ] });
  const planned = planShareFiles(refs, { projectDir: PROJECT, exists: existsAll });
  assert.equal(planned.files.length, 1);
});

check('通道与 preload 暴露 shareExport / shareInspect', () => {
  const channels = read('src/desktop/bridge/channels.ts');
  assert.ok(channels.includes("shareExport: 'share:export'"));
  assert.ok(channels.includes("shareInspect: 'share:inspect'"));
  const preload = read('src/desktop/preload.ts');
  assert.match(preload, /shareExport: \(id: string\) => ipcRenderer\.invoke\(CH_IPC\.shareExport/);
  assert.match(preload, /shareInspect: /);
});

check('主进程：zip 内含 canvas.json + manifest.json，且临时目录在 finally 清理', () => {
  const main = read('src/desktop/main.ts');
  assert.match(main, /collectShareRefs\(board\)/);
  assert.match(main, /planShareFiles\(refs/);
  assert.match(main, /name: 'canvas\.json'/);
  assert.match(main, /name: 'manifest\.json'/);
  assert.match(main, /mkdtempSync\(path\.join\(os\.tmpdir\(\), 'qf-share-'\)\)/);
  assert.match(main, /finally \{\s*fs\.rmSync\(tmpDir, \{ recursive: true, force: true \}\);/);
});

check('画布导出面板接了分享包入口：用 projectId() 取当前项目，缺素材要明说', () => {
  const html = read('src/desktop/renderer/studio.html');
  assert.match(html, /id="cvShareBoard"/);
  const canvas = read('src/desktop/renderer/canvas.js');
  assert.match(canvas, /\$\('cvShareBoard'\)\.onclick/);
  assert.match(canvas, /api\.shareExport\(id\)/);
  assert.match(canvas, /const id = projectId\(\);/, '必须走 projectId() 取当前项目，不能自己猜');
  assert.match(canvas, /个素材没打进去/, '缺失素材必须明确告知用户');
  assert.match(canvas, /console\.warn\('\[分享包\] 缺失素材'/, '缺失明细要留痕');
});

check('share.ts 是纯逻辑（不直接读盘）', () => {
  const src = read('src/desktop/share.ts');
  assert.ok(!/from 'node:fs'|require\('fs'\)/.test(src), '不应直接读盘');
  assert.ok(!/electron/.test(src), '不应依赖 electron');
});

/* ── 导入侧：引用改写（D4） ── */
const IMPORT_FILES = [
  { name: 'assets/images/a.png' },
  { name: 'assets/frames/f1.jpg' },
  { name: 'canvas.json' },
  { name: 'manifest.json' },
];

check('导入：已经是相对路径的引用原样保留，不算改写', () => {
  const board = { nodes: [{ id: 'n1', src: 'images/a.png' }] };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(mapped.rewritten, 0);
  assert.deepEqual(mapped.unresolved, []);
  assert.equal(mapped.board.nodes[0].src, 'images/a.png');
});

check('导入：file:// 绝对路径改写回相对路径', () => {
  const board = { nodes: [{ id: 'n1', src: 'file:///F:/data/projects/p9/assets/images/a.png' }] };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(mapped.rewritten, 1);
  assert.equal(mapped.board.nodes[0].src, 'images/a.png');
  assert.deepEqual(mapped.unresolved, []);
});

check('导入：Windows 反斜杠绝对路径也能改写', () => {
  const board = { nodes: [{ id: 'n1', poster: 'F:\\data\\projects\\p9\\assets\\frames\\f1.jpg' }] };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(mapped.board.nodes[0].poster, 'frames/f1.jpg');
});

check('导入：后缀匹配取最长的一条，不被短路径抢先', () => {
  const files = [{ name: 'assets/b/a.png' }, { name: 'assets/a.png' }];
  const mapped = remapShareBoard({ nodes: [{ id: 'n1', src: 'D:/p/assets/b/a.png' }] }, files);
  assert.equal(mapped.board.nodes[0].src, 'b/a.png');
});

check('导入：匹配不上的引用保留原值并计入 unresolved（不猜路径）', () => {
  const board = { nodes: [{ id: 'n1', src: 'file:///F:/elsewhere/missing.png' }] };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(mapped.rewritten, 0);
  assert.equal(mapped.board.nodes[0].src, 'file:///F:/elsewhere/missing.png');
  assert.deepEqual(mapped.unresolved, ['file:///F:/elsewhere/missing.png']);
});

check('导入：不改动调用方传进来的 board（返回深拷贝）', () => {
  const board = { nodes: [{ id: 'n1', src: 'file:///F:/p/assets/images/a.png' }] };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(board.nodes[0].src, 'file:///F:/p/assets/images/a.png', '原对象必须保持不变');
  assert.notEqual(mapped.board, board);
});

check('导入：列表字段里的字符串与 {src} 两种写法都能改写', () => {
  const board = {
    nodes: [
      { id: 'n1', frames: ['file:///F:/p/assets/frames/f1.jpg', { src: 'F:/p/assets/images/a.png' }] },
    ],
  };
  const mapped = remapShareBoard(board, IMPORT_FILES);
  assert.equal(mapped.board.nodes[0].frames[0], 'frames/f1.jpg');
  assert.equal(mapped.board.nodes[0].frames[1].src, 'images/a.png');
  assert.equal(mapped.rewritten, 2);
});

check('导入通道与主进程处理器已接上，且失败会回滚半成品项目', () => {
  const channels = read('src/desktop/bridge/channels.ts');
  assert.ok(channels.includes("shareImport: 'share:import'"));
  const preload = read('src/desktop/preload.ts');
  assert.match(preload, /shareImport: \(\) => ipcRenderer\.invoke\(CH_IPC\.shareImport\)/);
  const main = read('src/desktop/main.ts');
  assert.match(main, /ipcMain\.handle\(CH_IPC\.shareImport/);
  assert.match(main, /validateShareManifest\(manifestRaw\)/);
  assert.match(main, /remapShareBoard\(board, files\)/);
  assert.match(main, /store\(\)\.remove\(createdId\)/, '建项目之后失败必须回滚');
  assert.match(main, /finally \{\s*fs\.rmSync\(tmp, \{ recursive: true, force: true \}\);/);
});

check('导入入口在导出面板旁边，且未解析引用要提示', () => {
  const html = read('src/desktop/renderer/studio.html');
  assert.match(html, /id="cvShareImport"/);
  const canvas = read('src/desktop/renderer/canvas.js');
  assert.match(canvas, /\$\('cvShareImport'\)\.onclick/);
  assert.match(canvas, /api\.shareImport\(\)/);
  assert.match(canvas, /没能对上/, '未解析引用必须告知用户');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
