/**
 * 团队工作台门禁（纯 Node，不启窗口）
 *
 * 覆盖两层：
 * 1) 数据层 TeamStore：默认值、坏数据归一、原子写、成员/任务/产物/消息的增删与截断；
 * 2) 视觉与外壳静态约束：规范文档齐备、team.css 不写裸色值、用到的令牌都有定义、
 *    team.html 的 id 与 team.js 引用的 id 完全对得上（防止渲染层点到不存在的节点）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASSISTANT_MEMBER_ID,
  MAX_MESSAGES,
  MAX_SPEC,
  TeamStore,
  defaultTeamState,
  normalizeTeamState,
} from '../src/quanzai/team.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-team-gate-'));
let seed = 0;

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

function freshDir() {
  const dir = path.join(TMP, `d${++seed}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function storeOf(dir = freshDir()) {
  return new TeamStore(dir);
}

const memberIds = (state) => state.members.map((m) => m.id);
const assistantCount = (state) => state.members.filter((m) => m.id === ASSISTANT_MEMBER_ID).length;

// ── 默认值 ──
check('默认团队名 / owner / plan 与截图一致', () => {
  const state = defaultTeamState();
  assert.equal(state.name, '白的团队');
  assert.equal(state.owner, '白一');
  assert.equal(state.plan, 'Pro+');
});

check('默认成员只有团队助理且在线', () => {
  const state = defaultTeamState();
  assert.equal(state.members.length, 1);
  assert.equal(state.members[0].id, ASSISTANT_MEMBER_ID);
  assert.equal(state.members[0].online, true);
});

check('默认带两条开场白，且引导卡片未跳过', () => {
  const state = defaultTeamState();
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages.every((m) => m.role === 'assistant'), true);
  assert.equal(state.repoCardSkipped, false);
  assert.equal(state.pinned, true);
});

// ── 归一化 ──
check('归一化：null / 字符串等非法输入回退默认', () => {
  assert.equal(normalizeTeamState(null).name, '白的团队');
  assert.equal(normalizeTeamState('乱码').owner, '白一');
  assert.equal(normalizeTeamState(undefined).plan, 'Pro+');
});

check('归一化：任务 status 非法一律回落 todo', () => {
  const state = normalizeTeamState({
    tasks: [{ id: 't1', title: '写文档', status: 'blocked' }],
  });
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].status, 'todo');
});

check('归一化：伪造或重复的团队助理被丢弃，只保留一个', () => {
  const state = normalizeTeamState({
    members: [
      { id: ASSISTANT_MEMBER_ID, name: '假助理' },
      { id: 'ag1', name: '前端工程师' },
      { id: 'ag1', name: '重复 id' },
      { id: '', name: '没有 id' },
    ],
  });
  assert.equal(assistantCount(state), 1);
  assert.equal(state.members[0].name, '团队助理');
  assert.deepEqual(memberIds(state), [ASSISTANT_MEMBER_ID, 'ag1']);
});

check('归一化：仓库只有 path 时自动补 name', () => {
  const state = normalizeTeamState({ repo: { path: path.join('C:', 'work', 'demo') } });
  assert.equal(state.repo.name, 'demo');
});

check('归一化：spec 超过上限被截断', () => {
  const state = normalizeTeamState({ spec: 'a'.repeat(MAX_SPEC + 500) });
  assert.equal(state.spec.length, MAX_SPEC);
});

check('归一化：消息超过上限只保留最后 300 条', () => {
  const messages = Array.from({ length: MAX_MESSAGES + 40 }, (_, i) => ({ role: 'user', text: `第 ${i} 条` }));
  const state = normalizeTeamState({ messages });
  assert.equal(state.messages.length, MAX_MESSAGES);
  assert.equal(state.messages[state.messages.length - 1].text, `第 ${MAX_MESSAGES + 39} 条`);
});

check('归一化：消息全空时回退到开场白，界面不会白屏', () => {
  const state = normalizeTeamState({ messages: [{ role: 'user', text: '   ' }] });
  assert.equal(state.messages.length, 2);
});

// ── 落盘 ──
check('store：没有文件时读出默认值', () => {
  const state = storeOf().read();
  assert.equal(state.name, '白的团队');
});

check('store：文件损坏时读出默认值且不抛错', () => {
  const dir = freshDir();
  fs.writeFileSync(path.join(dir, 'team.json'), '{ 坏掉的 json', 'utf8');
  const state = new TeamStore(dir).read();
  assert.equal(state.owner, '白一');
});

check('store：save 原子写到 team.json，不留 .tmp', () => {
  const dir = freshDir();
  const store = new TeamStore(dir);
  store.save({ name: '前端小队' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8')).name, '前端小队');
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

check('store：save 会刷新 updatedAt', () => {
  const store = storeOf();
  const before = store.read().updatedAt;
  const after = store.save({ name: '前端小队' }).updatedAt;
  assert.ok(after >= before, `${before} -> ${after}`);
});

check('store：addMember 落盘后能再读回来', () => {
  const dir = freshDir();
  new TeamStore(dir).addMember('后端工程师');
  const state = new TeamStore(dir).read();
  assert.equal(state.members.length, 2);
  assert.equal(state.members[1].name, '后端工程师');
  assert.equal(state.members[1].role, 'Agent');
});

check('store：addMember 空名字回落「未命名 Agent」', () => {
  const state = storeOf().addMember('   ');
  assert.equal(state.members[1].name, '未命名 Agent');
});

check('store：removeMember 删不掉团队助理', () => {
  const state = storeOf().removeMember(ASSISTANT_MEMBER_ID);
  assert.equal(assistantCount(state), 1);
});

check('store：removeMember 能删普通成员', () => {
  const store = storeOf();
  const created = store.addMember('测试 Agent');
  const target = created.members[1].id;
  const state = store.removeMember(target);
  assert.equal(state.members.length, 1);
});

check('store：addTask 插到最前且状态为 todo', () => {
  const store = storeOf();
  store.addTask('第一个任务');
  const state = store.addTask('第二个任务');
  assert.equal(state.tasks.length, 2);
  assert.equal(state.tasks[0].title, '第二个任务');
  assert.equal(state.tasks[0].status, 'todo');
});

check('store：addArtifact 记录类型', () => {
  const state = storeOf().addArtifact('接口说明.md', 'doc');
  assert.equal(state.artifacts[0].name, '接口说明.md');
  assert.equal(state.artifacts[0].kind, 'doc');
});

check('store：appendMessage 带 id 与时间戳', () => {
  const state = storeOf().appendMessage({ role: 'user', text: '帮我组个队' });
  const last = state.messages[state.messages.length - 1];
  assert.equal(last.text, '帮我组个队');
  assert.equal(last.role, 'user');
  assert.ok(last.id.startsWith('m'));
  assert.ok(!Number.isNaN(new Date(last.at).getTime()));
});

check('store：appendMessage 超出上限时丢掉最老的', () => {
  const store = storeOf();
  store.save({ messages: Array.from({ length: MAX_MESSAGES }, (_, i) => ({ role: 'user', text: `旧 ${i}` })) });
  const state = store.appendMessage({ role: 'assistant', text: '新的一条' });
  assert.equal(state.messages.length, MAX_MESSAGES);
  assert.equal(state.messages[0].text, '旧 1');
});

// ── 视觉规范与静态约束 ──
const cssPath = path.join(ROOT, 'src/desktop/renderer/team.css');
const tokensPath = path.join(ROOT, 'src/desktop/renderer/team.tokens.css');
const htmlPath = path.join(ROOT, 'src/desktop/renderer/team.html');
const jsPath = path.join(ROOT, 'src/desktop/renderer/team.js');
const specPath = path.join(ROOT, 'docs/visual-spec.md');

const css = fs.readFileSync(cssPath, 'utf8');
const tokens = fs.readFileSync(tokensPath, 'utf8');
const html = fs.readFileSync(htmlPath, 'utf8');
const js = fs.readFileSync(jsPath, 'utf8');

check('视觉规范文档存在且九个章节齐备', () => {
  const doc = fs.readFileSync(specPath, 'utf8');
  const sections = ['## 1. 色彩', '## 2. 圆角', '## 3. 字号与行高', '## 4. 间距', '## 5. 阴影', '## 6. 动效', '## 7. 布局', '## 8. 组件规则', '## 9. 禁用项'];
  for (const section of sections) assert.ok(doc.includes(section), `缺少章节 ${section}`);
});

check('team.css 不写裸色值（#hex / rgb / hsl 一律禁止）', () => {
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, '发现 16 进制色值');
  assert.equal(/\brgba?\(/.test(css), false, '发现 rgb/rgba');
  assert.equal(/\bhsla?\(/.test(css), false, '发现 hsl/hsla');
});

check('team.css 引用的每个 CSS 变量都在 team.tokens.css 有定义', () => {
  const defined = new Set([...tokens.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
  const missing = [...used].filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `未定义：${missing.join(', ')}`);
  assert.ok(used.size >= 20, `令牌引用过少：${used.size}`);
});

check('team.html 只加载本地样式与脚本，没有内联脚本', () => {
  assert.ok(html.includes('href="team.tokens.css"'), '缺少 tokens 样式');
  assert.ok(html.includes('href="team.css"'), '缺少主样式');
  assert.ok(html.includes('src="team-renderer.js"'), '缺少渲染脚本');
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, '发现内联脚本');
  assert.equal(/\sstyle="/.test(html), false, '发现内联 style');
});

check('team.html 的 CSP 只允许 self', () => {
  const csp = (html.match(/http-equiv="Content-Security-Policy"\s*\n?\s*content="([^"]+)"/) || [])[1] || '';
  assert.ok(csp.includes("script-src 'self'"), csp);
  assert.ok(csp.includes("style-src 'self'"), csp);
});

check('team.js 引用的元素 id 全部存在于 team.html', () => {
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const jsIds = new Set([
    ...[...js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]),
    ...[...js.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]),
  ]);
  // 能力配置面板的两个输入框是渲染层动态创建的，不在静态 HTML 里
  const dynamic = new Set(['tCapModel', 'tCapTemp']);
  const missing = [...jsIds].filter((id) => !htmlIds.has(id) && !dynamic.has(id));
  assert.deepEqual(missing, [], `HTML 里没有：${missing.join(', ')}`);
  assert.ok(jsIds.size >= 25, `引用的 id 过少：${jsIds.size}`);
});

check('team.js 不写内联 style、不用 window.prompt（Electron 已移除）', () => {
  assert.equal(/\.style\./.test(js), false, '发现 .style. 直接改样式');
  assert.equal(/window\.prompt|window\.confirm|window\.alert/.test(js), false, '发现 window.prompt/confirm/alert');
});

fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
