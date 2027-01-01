/**
 * 全崽 P3 门禁（纯 Node，不起窗口）
 *
 * 覆盖 P3 的四个工作包：
 *  - 多模型路由：规划/编码/审查四条路由必须可复现（矩阵验收项）；
 *  - 编排交接：三阶段用各自的模型，阶段之间靠显式文本交接，事件顺序可断言；
 *  - 插件命令：清单校验与「只填不发」的语义；
 *  - 原生能力：文件监听（真 fs）与通知判定规则。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setLlmFetch } from '../src/llm.ts';
import { notifyBody, shouldNotify } from '../src/quanzai/notify.ts';
import { PatchQueue } from '../src/quanzai/patchQueue.ts';
import { validateManifest } from '../src/quanzai/plugins/manifest.ts';
import {
  codeStage,
  diffBundle,
  parseReview,
  planStage,
  resolveAllRoles,
  resolveRoleModel,
  reviewStage,
} from '../src/quanzai/router.ts';
import { QzRuntime } from '../src/quanzai/runtime.ts';
import { QzSessionStore } from '../src/quanzai/sessions.ts';
import { publicSettings, readQzSettings, writeQzSettings } from '../src/quanzai/settings.ts';
import { createWorkspaceWatcher, isIgnoredPath } from '../src/quanzai/watcher.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qz-p3-gate-'));
let seed = 0;

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

function tmpDir(tag = 'd') {
  const dir = path.join(TMP, `${tag}${++seed}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ═══ 1. 多模型路由 ═══
console.log('\n── 多模型路由 ──');

await check('路由 1：三个角色都不配 → 全部用主模型', () => {
  const roles = resolveAllRoles(undefined, 'main-model');
  assert.deepEqual(roles, { plan: 'main-model', code: 'main-model', review: 'main-model' });
});

await check('路由 2：只配规划 → 只有规划换模型，编码/审查仍用主模型', () => {
  const roles = resolveAllRoles({ plan: 'planner-x' }, 'main-model');
  assert.equal(roles.plan, 'planner-x');
  assert.equal(roles.code, 'main-model');
  assert.equal(roles.review, 'main-model');
});

await check('路由 3：只配编码 → 只有编码换模型', () => {
  const roles = resolveAllRoles({ code: 'coder-x' }, 'main-model');
  assert.equal(roles.plan, 'main-model');
  assert.equal(roles.code, 'coder-x');
  assert.equal(roles.review, 'main-model');
});

await check('路由 4：三个都配 → 各自生效（矩阵验收）', () => {
  const roles = resolveAllRoles({ plan: 'p', code: 'c', review: 'r' }, 'main-model');
  assert.deepEqual(roles, { plan: 'p', code: 'c', review: 'r' });
  // 再确认逐个解析也一致，避免两条路径算出不同结果
  assert.equal(resolveRoleModel({ plan: 'p', code: 'c', review: 'r' }, 'main-model', 'review'), 'r');
});

await check('路由：空白 / 空格串视为未配置，回落到主模型', () => {
  assert.equal(resolveRoleModel({ plan: '   ' }, 'main-model', 'plan'), 'main-model');
  assert.equal(resolveRoleModel({ plan: '' }, 'main-model', 'plan'), 'main-model');
  assert.equal(resolveRoleModel({}, 'main-model', 'plan'), 'main-model');
});

// ═══ 2. 阶段任务文本 ═══
console.log('\n── 阶段任务文本 ──');

await check('规划阶段：明确禁止改文件与调工具，并给出输出格式', () => {
  const stage = planStage('给 time.ts 加时区', { plan: 'p' }, 'main');
  assert.equal(stage.stage, 'plan');
  assert.equal(stage.model, 'p');
  assert.ok(stage.task.includes('不要修改任何文件'), stage.task);
  assert.ok(stage.task.includes('不要调用工具'), stage.task);
  assert.ok(stage.task.includes('目标：'), stage.task);
  assert.ok(stage.task.includes('给 time.ts 加时区'), stage.task);
});

await check('编码阶段：把规划原文带进任务（交接可复现）', () => {
  const stage = codeStage('给 time.ts 加时区', '目标：支持时区\n1. 引入 Intl', { code: 'c' }, 'main');
  assert.equal(stage.model, 'c');
  assert.ok(stage.task.includes('目标：支持时区'), stage.task);
  assert.ok(stage.task.includes('1. 引入 Intl'), stage.task);
});

await check('编码阶段：规划为空时如实说明，不假装有计划', () => {
  const stage = codeStage('任务', '   ', {}, 'main');
  assert.ok(stage.task.includes('没有给出可用计划'), stage.task);
  assert.equal(stage.model, 'main');
});

await check('审查阶段：带 diff 与结论格式要求', () => {
  const stage = reviewStage('任务', [{ relPath: 'a.ts', kind: 'update', diff: '-old\n+new' }], { review: 'r' }, 'main');
  assert.equal(stage.model, 'r');
  assert.ok(stage.task.includes('a.ts'), stage.task);
  assert.ok(stage.task.includes('-old'), stage.task);
  assert.ok(stage.task.includes('结论：通过'), stage.task);
  assert.ok(stage.task.includes('不要改代码'), stage.task);
});

await check('审查阶段：没有改动时明确说「没有暂存任何代码改动」', () => {
  const stage = reviewStage('任务', [], {}, 'main');
  assert.ok(stage.task.includes('没有暂存任何代码改动'), stage.task);
});

await check('diffBundle：按文件分块并带中文动作标签', () => {
  const bundle = diffBundle([
    { relPath: 'a.ts', kind: 'update', diff: '-1\n+2' },
    { relPath: 'b.ts', kind: 'create', diff: '+x' },
  ]);
  assert.ok(bundle.includes('修改 a.ts'), bundle);
  assert.ok(bundle.includes('新增 b.ts'), bundle);
});

await check('diffBundle：过长时截断并标注', () => {
  const bundle = diffBundle([{ relPath: 'a.ts', kind: 'update', diff: 'x'.repeat(20000) }]);
  assert.ok(bundle.length < 8000, String(bundle.length));
  assert.ok(bundle.includes('已截断'), bundle.slice(-40));
});

await check('审查结论：认「结论：通过」', () => {
  assert.equal(parseReview('结论：通过\n要点：没问题').verdict, 'pass');
});

await check('审查结论：认「结论：需修改」', () => {
  const verdict = parseReview('结论：需修改\n1. 少了边界处理');
  assert.equal(verdict.verdict, 'fail');
  assert.ok(verdict.reason.includes('修改'), verdict.reason);
});

await check('审查结论：认不出来时是 unknown，绝不默认通过', () => {
  const verdict = parseReview('看起来还行吧，我觉得可以。');
  assert.equal(verdict.verdict, 'unknown');
  assert.ok(verdict.reason.includes('没有给出明确结论'), verdict.reason);
});

// ═══ 3. 编排端到端（注入假模型）═══
console.log('\n── 编排端到端 ──');

const MODELS = { plan: 'planner-x', code: 'coder-x', review: 'reviewer-x' };

/** 造一个假模型：按请求体里的 model 返回不同内容，并记录请求 */
function fakeLlm(options = {}) {
  const calls = [];
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), model: body.model, messages: body.messages || [] });
    const reply =
      body.model === MODELS.plan
        ? '目标：支持时区\n1. 改 formatTime\n2. 补用例\n风险：无'
        : body.model === MODELS.code
          ? '已按计划改完 formatTime。'
          : '结论：通过\n要点：改动符合计划。';
    if (options.failOn && body.model === options.failOn) {
      return { ok: false, status: 500, headers: { get: () => 'application/json' }, json: async () => ({ error: 'boom' }), text: async () => 'boom' };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { role: 'assistant', content: reply } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      text: async () => reply,
    };
  };
  return { impl, calls };
}

function makeRuntime(opts = {}) {
  const root = tmpDir('orch');
  const sessions = new QzSessionStore(path.join(root, 'sessions'));
  const queue = new PatchQueue(root);
  const events = [];
  const session = sessions.create({ title: 'gate', workspace: root });
  const runtime = new QzRuntime({
    llm: { baseUrl: 'https://fake.local/v1', apiKey: 'sk-x', model: 'main-model', temperature: 0.2 },
    root,
    queue,
    sessions,
    emit: (event) => events.push(event),
    roles: MODELS,
    ...opts,
  });
  return { root, sessions, queue, events, session, runtime };
}

function waitForDone(events, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const done = events.find((event) => event.type === 'done');
      if (done) {
        clearInterval(timer);
        resolve(done);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`等 done 超时，已收到 ${events.map((e) => e.type).join(',')}`));
      }
    }, 50);
  });
}

await check('编排：三个阶段的请求分别用了规划 / 编码 / 审查模型', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '给 time.ts 加时区', { orchestrated: true });
  const done = await waitForDone(ctx.events);
  assert.equal(done.ok, true, done.error);
  assert.deepEqual(fake.calls.map((call) => call.model), [MODELS.plan, MODELS.code, MODELS.review]);
});

await check('编排：规划阶段的任务确实要求「只做规划」', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  await waitForDone(ctx.events);
  const planCall = fake.calls[0];
  const prompt = JSON.stringify(planCall.messages);
  assert.ok(prompt.includes('只做规划'), prompt.slice(0, 300));
});

await check('编排：编码阶段拿到了规划原文（交接可复现）', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  await waitForDone(ctx.events);
  const codePrompt = JSON.stringify(fake.calls[1].messages);
  assert.ok(codePrompt.includes('改 formatTime'), codePrompt.slice(0, 500));
});

await check('编排：审查阶段看到了编码阶段的产出说明', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  await waitForDone(ctx.events);
  const reviewPrompt = JSON.stringify(fake.calls[2].messages);
  assert.ok(reviewPrompt.includes('已按计划改完'), reviewPrompt.slice(0, 500));
});

await check('编排：事件顺序为 plan → code → review → done', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  await waitForDone(ctx.events);
  const sequence = ctx.events.filter((event) => event.type === 'stage' || event.type === 'done').map((event) => `${event.type}:${event.stage || ''}:${event.status || ''}`);
  assert.deepEqual(sequence, [
    'stage:plan:start',
    'stage:plan:done',
    'stage:code:start',
    'stage:code:done',
    'stage:review:start',
    'stage:review:done',
    'done::',
  ]);
});

await check('编排：规划阶段失败就不再进入编码（只打规划模型）', async () => {
  const fake = fakeLlm({ failOn: MODELS.plan });
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  const done = await waitForDone(ctx.events);
  assert.equal(done.ok, false);
  // 失败重试由 agent 自己决定，次数不写死；这里只断言没有跨阶段：
  // 编码/审查模型一次都不该被调用
  assert.ok(
    fake.calls.every((call) => call.model === MODELS.plan),
    `跨阶段了：${fake.calls.map((call) => call.model).join(',')}`,
  );
});

await check('编排：审查要求修改时 done.ok=false 且说明原因', async () => {
  const fake = fakeLlm();
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    const content = body.model === MODELS.review ? '结论：需修改\n1. 少了边界处理' : '目标：X\n1. 做 Y\n风险：无';
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }),
      text: async () => content,
    };
  };
  setLlmFetch(impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  const done = await waitForDone(ctx.events);
  assert.equal(done.ok, false);
  assert.ok(String(done.error).includes('审查要求修改'), String(done.error));
  assert.equal(fake.calls.length, 0);
});

await check('编排：审查没给明确结论时提醒但不误判失败', async () => {
  setLlmFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const content = body.model === MODELS.review ? '看起来没问题。' : '目标：X\n1. 做 Y\n风险：无';
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }),
      text: async () => content,
    };
  });
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  const done = await waitForDone(ctx.events);
  assert.equal(done.ok, true);
  const warned = ctx.events.find((event) => event.type === 'notice' && event.level === 'warning');
  assert.ok(warned, '没有给出「结论不明确」的提醒');
});

await check('编排：会话里落下了审查结论，会话历史可回看', async () => {
  setLlmFetch(fakeLlm().impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务', { orchestrated: true });
  await waitForDone(ctx.events);
  const session = ctx.sessions.get(ctx.session.id);
  const last = session.messages[session.messages.length - 1];
  assert.equal(last.role, 'assistant');
  assert.ok(last.text.includes('结论：通过'), last.text);
});

await check('编排：单阶段模式仍然只发一次请求（不误触发编排）', async () => {
  const fake = fakeLlm();
  setLlmFetch(fake.impl);
  const ctx = makeRuntime();
  ctx.runtime.send(ctx.session.id, '任务');
  await waitForDone(ctx.events);
  assert.equal(fake.calls.length, 1, `实际 ${fake.calls.length} 次`);
  assert.equal(fake.calls[0].model, 'main-model');
});

// ═══ 4. 通知判定 ═══
console.log('\n── 通知判定 ──');

await check('通知：开关关着时失败也不弹', () => {
  assert.equal(shouldNotify(false, { ok: false, durationMs: 120000 }), false);
});

await check('通知：失败要弹（短任务也弹）', () => {
  assert.equal(shouldNotify(true, { ok: false, durationMs: 1000 }), true);
});

await check('通知：成功且很快不打扰，成功但很慢才提醒', () => {
  assert.equal(shouldNotify(true, { ok: true, durationMs: 44000 }), false);
  assert.equal(shouldNotify(true, { ok: true, durationMs: 45000 }), true);
});

await check('通知正文：失败带原因、成功带耗时', () => {
  assert.ok(notifyBody({ ok: false, durationMs: 61000 }, '模型超时').includes('模型超时'));
  assert.ok(notifyBody({ ok: true, durationMs: 61000 }).includes('61 秒'));
});

// ═══ 5. 文件监听 ═══
console.log('\n── 文件监听 ──');

await check('监听过滤：依赖目录、构建产物、隐藏文件都算噪声', () => {
  assert.equal(isIgnoredPath('node_modules/x/index.js'), true);
  assert.equal(isIgnoredPath('dist-quanzai/main.cjs'), true);
  assert.equal(isIgnoredPath('.git/HEAD'), true);
  assert.equal(isIgnoredPath('src/app.ts'), false);
});

await check('监听：真实写入会触发回调，且能拿到相对路径', async () => {
  const root = tmpDir('watch');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const seen = [];
  const watcher = createWorkspaceWatcher(root, (paths) => seen.push(...paths), { debounceMs: 80 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !seen.some((item) => String(item).includes('a.ts'))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(seen.some((item) => String(item).includes('a.ts')), `没收到变更：${JSON.stringify(seen)}`);
  } finally {
    watcher.close();
  }
});

await check('监听：被忽略目录里的写入不会触发回调', async () => {
  const root = tmpDir('watch-ignore');
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  const seen = [];
  const watcher = createWorkspaceWatcher(root, (paths) => seen.push(...paths), { debounceMs: 80 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(root, 'node_modules', 'x', 'i.js'), 'module.exports=1;\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.deepEqual(seen.filter((item) => String(item).includes('node_modules')), []);
  } finally {
    watcher.close();
  }
});

// ═══ 6. 插件命令 ═══
console.log('\n── 插件命令 ──');

const BASE_PLUGIN = {
  schema: 'qz-plugin/1',
  id: 'cmd-demo',
  name: '命令示例',
  version: '0.1.0',
  capabilities: { commands: [{ id: 'review_pr', title: '审查改动', prompt: '请把这些改动按安全风险过一遍' }] },
  permissions: { fs: 'none', shell: false, net: [] },
};

await check('插件命令：合法命令通过校验，且不需要 main 入口', () => {
  const checked = validateManifest(BASE_PLUGIN);
  assert.equal(checked.ok, true, checked.errors.join('；'));
  assert.equal(checked.manifest.capabilities.commands.length, 1);
  assert.equal(checked.manifest.capabilities.commands[0].id, 'review_pr');
});

await check('插件命令：id 非法 / 重复都被拒', () => {
  const bad = validateManifest({ ...BASE_PLUGIN, capabilities: { commands: [{ id: 'Bad ID', title: 't', prompt: 'p' }] } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.join('；').includes('id'), bad.errors.join('；'));
  const dup = validateManifest({
    ...BASE_PLUGIN,
    capabilities: { commands: [{ id: 'a', title: 't1', prompt: 'p1' }, { id: 'a', title: 't2', prompt: 'p2' }] },
  });
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.join('；').includes('重复'), dup.errors.join('；'));
});

await check('插件命令：缺 title / 缺 prompt 被拒', () => {
  const checked = validateManifest({ ...BASE_PLUGIN, capabilities: { commands: [{ id: 'x', title: '', prompt: '' }] } });
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.join('；').includes('title'), checked.errors.join('；'));
  assert.ok(checked.errors.join('；').includes('prompt'), checked.errors.join('；'));
});

await check('插件命令：超过 20 条被拒', () => {
  const commands = Array.from({ length: 21 }, (_, i) => ({ id: `c${i}`, title: `t${i}`, prompt: `p${i}` }));
  const checked = validateManifest({ ...BASE_PLUGIN, capabilities: { commands } });
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.join('；').includes('20'), checked.errors.join('；'));
});

await check('插件命令：与工具可以共存，tools 仍然要求 main', () => {
  const both = validateManifest({
    ...BASE_PLUGIN,
    capabilities: {
      ...BASE_PLUGIN.capabilities,
      tools: [{ name: 'demo_tool', description: 'd', parameters: { type: 'object' } }],
    },
  });
  assert.equal(both.ok, false);
  assert.ok(both.errors.join('；').includes('main'), both.errors.join('；'));
});

// ═══ 7. 设置持久化 ═══
console.log('\n── 设置持久化 ──');

await check('设置：roles 坏值归一化为空串', () => {
  const dir = tmpDir('set-roles');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ llm: {}, roles: { plan: 1, code: ' coder ', review: null } }), 'utf8');
  const settings = readQzSettings(dir);
  assert.equal(settings.roles.plan, '');
  assert.equal(settings.roles.code, 'coder');
  assert.equal(settings.roles.review, '');
});

await check('设置：notify 默认关，写入后可读回', () => {
  const dir = tmpDir('set-notify');
  assert.equal(readQzSettings(dir).notify, false);
  writeQzSettings(dir, { notify: true });
  assert.equal(readQzSettings(dir).notify, true);
  writeQzSettings(dir, { notify: false });
  assert.equal(readQzSettings(dir).notify, false);
});

await check('设置：只改 llm 不会抹掉 roles 与 notify', () => {
  const dir = tmpDir('set-keep');
  writeQzSettings(dir, { roles: { plan: 'p' }, notify: true });
  writeQzSettings(dir, { llm: { model: 'new-model' } });
  const settings = readQzSettings(dir);
  assert.equal(settings.roles.plan, 'p');
  assert.equal(settings.notify, true);
  assert.equal(settings.llm.model, 'new-model');
});

await check('设置：publicSettings 带出 roles 与 notify，但不泄露 apiKey', () => {
  const dir = tmpDir('set-public');
  writeQzSettings(dir, { llm: { apiKey: 'sk-secret-123456' }, roles: { review: 'r' }, notify: true });
  const published = publicSettings(readQzSettings(dir));
  assert.equal(published.roles.review, 'r');
  assert.equal(published.notify, true);
  assert.equal(published.hasKey, true);
  assert.equal('apiKey' in published.llm, false, 'publicSettings 不能把 apiKey 带出去');
  assert.ok(!JSON.stringify(published).includes('sk-secret-123456'), '打码后仍出现了明文 key');
  assert.ok(published.apiKeyMasked.length > 0);
});

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // 清理失败不影响结论
}

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exit(1);
