/**
 * 会话分享包门禁（D4）
 *
 * 验证「一个会话 + 它的附件」能被安全地打包与还原：
 * 只收上传目录内的文件、带不走的进 external、导入换新 id 且清空 projectId。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  buildSessionManifest,
  collectSessionAttachments,
  planSessionFiles,
  remapSessionForImport,
  validateSessionManifest,
} from '../src/desktop/assistant/sessionShare.ts';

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

const read = (rel) => fs.readFileSync(rel, 'utf8');
const UPLOAD = 'D:/data/assistant/uploads/s1';

function makeSession(attachments) {
  return {
    id: 's1',
    title: '导出测试',
    projectId: 'p1',
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T01:00:00.000Z',
    summary: '摘要',
    messages: [
      {
        id: 'm1',
        role: 'user',
        content: '看看这张图',
        status: 'done',
        createdAt: '2026-12-31T00:00:00.000Z',
        attachments,
        events: [],
      },
    ],
  };
}

const ATTACHMENTS = [
  { id: 'a1', kind: 'file', name: '图.png', path: `${UPLOAD}/图-a1.png` },
  { id: 'a2', kind: 'folder', name: '素材夹', path: `${UPLOAD}/a2` },
  { id: 'a3', kind: 'asset', name: '项目素材', path: 'D:/data/projects/p1/assets/x.png' },
  { id: 'a4', kind: 'file', name: '丢了.png', path: `${UPLOAD}/gone.png` },
];

/* ── 收集与规划 ── */
check('只收集带 path 的附件，按 id 去重', () => {
  const session = makeSession([
    { id: 'a1', kind: 'file', name: 'x', path: `${UPLOAD}/x.png` },
    { id: 'a1', kind: 'file', name: 'x', path: `${UPLOAD}/x.png` },
    { id: 'a9', kind: 'node', name: '画布节点' },
    { id: 'a8', kind: 'file', name: '空路径', path: '   ' },
  ]);
  const refs = collectSessionAttachments(session);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].id, 'a1');
});

check('上传目录外的附件不打包，进 external 并说明原因', () => {
  const planned = planSessionFiles({
    attachments: [ATTACHMENTS[2]],
    uploadDir: UPLOAD,
    exists: () => true,
  });
  assert.equal(planned.files.length, 0);
  assert.equal(planned.external.length, 1);
  assert.match(planned.external[0].reason, /不在会话上传目录内/);
});

check('文件不存在的附件进 external，而不是当成已打包', () => {
  const planned = planSessionFiles({
    attachments: [ATTACHMENTS[3]],
    uploadDir: UPLOAD,
    exists: () => false,
  });
  assert.equal(planned.files.length, 0);
  assert.match(planned.external[0].reason, /不存在/);
});

check('文件型附件落成 attachments/<id><ext>，目录型按相对路径展开', () => {
  const planned = planSessionFiles({
    attachments: [ATTACHMENTS[0], ATTACHMENTS[1]],
    uploadDir: UPLOAD,
    exists: () => true,
    walk: () => ['a.png', 'sub/b.png'],
  });
  const names = planned.files.map((item) => item.name).sort();
  assert.deepEqual(names, ['attachments/a1.png', 'attachments/a2/a.png', 'attachments/a2/sub/b.png']);
  assert.equal(planned.external.length, 0);
});

check('目录型附件为空目录时进 external，不产出空条目', () => {
  const planned = planSessionFiles({
    attachments: [ATTACHMENTS[1]],
    uploadDir: UPLOAD,
    exists: () => true,
    walk: () => [],
  });
  assert.equal(planned.files.length, 0);
  assert.match(planned.external[0].reason, /目录为空/);
});

/* ── manifest ── */
check('manifest 结构完整：schema/版本/会话摘要/字节数', () => {
  const planned = planSessionFiles({
    attachments: [ATTACHMENTS[0]],
    uploadDir: UPLOAD,
    exists: () => true,
  });
  const manifest = buildSessionManifest({
    session: makeSession([ATTACHMENTS[0]]),
    exportedAt: '2026-12-31T02:00:00.000Z',
    files: planned.files,
    external: planned.external,
    bytesOf: () => 1234,
  });
  assert.equal(manifest.schema, 'qframe-assistant-session');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.session.id, 's1');
  assert.equal(manifest.session.messages, 1);
  assert.equal(manifest.files.length, 1);
  assert.equal(manifest.files[0].bytes, 1234);
  assert.equal(manifest.files[0].attachmentId, 'a1');
});

check('manifest 校验：结构不对逐条报出，null 也不放过', () => {
  assert.equal(validateSessionManifest({
    schema: 'qframe-assistant-session',
    version: 1,
    session: { id: 's1' },
    files: [],
    external: [],
  }).ok, true);
  const bad = validateSessionManifest({ schema: 'x', version: 9, session: {}, files: 'no' });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.length >= 4, `实际 ${bad.issues.length} 条`);
  assert.equal(validateSessionManifest(null).ok, false);
});

/* ── 导入改写 ── */
check('导入：换新会话 id、清空 projectId、重写时间戳与消息 id', () => {
  const next = remapSessionForImport(makeSession([]), {
    newId: 'new-1',
    uploadDir: 'D:/data/assistant/uploads/new-1',
    layout: new Map(),
    now: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(next.id, 'new-1');
  assert.equal(next.projectId, undefined);
  assert.equal(next.createdAt, '2027-01-01T00:00:00.000Z');
  assert.equal(next.updatedAt, '2027-01-01T00:00:00.000Z');
  assert.notEqual(next.messages[0].id, 'm1');
  assert.equal(next.titleLocked, true);
});

check('导入：随包带来的附件指向新上传目录（文件与目录两种）', () => {
  const layout = new Map([
    ['a1', 'attachments/a1.png'],
    ['a2', 'attachments/a2/a.png'],
  ]);
  const next = remapSessionForImport(makeSession([ATTACHMENTS[0], ATTACHMENTS[1]]), {
    newId: 'new-2',
    uploadDir: 'D:/data/assistant/uploads/new-2',
    layout,
    now: '2027-01-01T00:00:00.000Z',
  });
  const [first, second] = next.messages[0].attachments;
  assert.equal(first.path.replace(/\\/g, '/'), 'D:/data/assistant/uploads/new-2/a1.png');
  assert.equal(second.path.replace(/\\/g, '/'), 'D:/data/assistant/uploads/new-2/a2');
});

check('导入：没随包带来的附件去掉 path，不留别人机器上的死路径', () => {
  const next = remapSessionForImport(makeSession([ATTACHMENTS[2]]), {
    newId: 'new-3',
    uploadDir: 'D:/data/assistant/uploads/new-3',
    layout: new Map(),
    now: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(next.messages[0].attachments[0].path, undefined);
  assert.equal(next.messages[0].attachments[0].name, '项目素材');
});

/* ── 静态接线 ── */
check('store.adopt 存在，且 id 仍要过 safeId 边界检查', () => {
  const src = read('src/desktop/assistant/store.ts');
  assert.match(src, /adopt\(session: AssistantSession\): AssistantSession \{/);
  assert.match(src, /const id = this\.safeId\(String\(session && session\.id\)\);/);
});

check('通道 / preload / IPC 已接上会话导出与导入', () => {
  const channels = read('src/desktop/bridge/channels.ts');
  assert.ok(channels.includes("exportSession: 'mcodex:assistant:export-session'"));
  assert.ok(channels.includes("importSession: 'mcodex:assistant:import-session'"));
  const preload = read('src/desktop/preload.ts');
  assert.match(preload, /exportSession: \(id: string\) => ipcRenderer\.invoke\(CH_ASSISTANT\.exportSession/);
  assert.match(preload, /importSession: \(\) => ipcRenderer\.invoke\(CH_ASSISTANT\.importSession\)/);
  const ipc = read('src/desktop/assistant/ipc.ts');
  assert.match(ipc, /register\(CH_ASSISTANT\.exportSession/);
  assert.match(ipc, /register\(CH_ASSISTANT\.importSession/);
});

check('导出 zip 内含 session.json + manifest.json，临时目录在 finally 清理', () => {
  const ipc = read('src/desktop/assistant/ipc.ts');
  assert.match(ipc, /name: 'session\.json'/);
  assert.match(ipc, /name: 'manifest\.json'/);
  assert.match(ipc, /mkdtempSync\(path\.join\(os\.tmpdir\(\), 'qf-session-share-'\)\)/);
  assert.match(ipc, /finally \{\s*fs\.rmSync\(tmp, \{ recursive: true, force: true \}\);/);
});

check('导入失败会回滚刚建的会话，且上传目录被显式授权', () => {
  const ipc = read('src/desktop/assistant/ipc.ts');
  assert.match(ipc, /deps\.authorizeUpload\(uploadDir\)/);
  assert.match(ipc, /deps\.store\.remove\(createdId\)/);
  assert.match(ipc, /validateSessionManifest\(manifestRaw\)/);
});

check('UI：会话列表有导出动作，历史面板有导入入口', () => {
  const html = read('src/desktop/renderer/studio.html');
  assert.match(html, /id="assistantImportSession"/);
  const js = read('src/desktop/renderer/assistant.js');
  assert.match(js, /dataset\.historyAction = 'export'/);
  assert.match(js, /async function exportSession\(id\)/);
  assert.match(js, /async function importSession\(\)/);
  assert.match(js, /\$\('assistantImportSession'\)\?\.addEventListener/);
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
