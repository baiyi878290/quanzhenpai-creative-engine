import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_ASSISTANT_SETTINGS,
  MAX_EVENTS_PER_MESSAGE,
  MAX_TOOL_OUTPUT_CHARS,
  THINKING_PRESETS,
} from '../src/desktop/assistant/config.js';
import { AssistantStore } from '../src/desktop/assistant/store.js';
import type { AssistantRunEvent } from '../src/desktop/assistant/types.js';

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-assistant-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function assistantPaths(root: string) {
  const base = path.join(root, 'assistant');
  return {
    base,
    settings: path.join(base, 'settings.json'),
    sessions: path.join(base, 'sessions'),
    index: path.join(base, 'sessions', 'index.json'),
    uploads: path.join(base, 'uploads'),
  };
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

test('默认设置与五档思考映射符合协议', () => {
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.version, 1);
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.activeSessionId, '');
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.model, 'auto');
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.thinking, 'default');
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.permission, 'manual');
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.contextBudget, 120000);
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.compactThreshold, 0.8);
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.recentMessages, 12);
  assert.equal(DEFAULT_ASSISTANT_SETTINGS.panelWidth, 420);
  assert.deepEqual(DEFAULT_ASSISTANT_SETTINGS.autoGenerate, { image: false, video: false, audio: false, script: false });
  assert.deepEqual(DEFAULT_ASSISTANT_SETTINGS.notifications, { system: true, sound: true });

  assert.deepEqual(Object.keys(THINKING_PRESETS), ['default', 'low', 'medium', 'high', 'extreme']);
  assert.equal(THINKING_PRESETS.default.reasoningEffort, undefined);
  assert.equal(THINKING_PRESETS.default.maxTurns, 20);
  assert.equal(THINKING_PRESETS.low.reasoningEffort, 'low');
  assert.equal(THINKING_PRESETS.low.maxTurns, 10);
  assert.equal(THINKING_PRESETS.medium.reasoningEffort, 'medium');
  assert.equal(THINKING_PRESETS.medium.maxTurns, 20);
  assert.equal(THINKING_PRESETS.high.reasoningEffort, 'high');
  assert.equal(THINKING_PRESETS.high.maxTurns, 35);
  assert.equal(THINKING_PRESETS.extreme.reasoningEffort, 'high');
  assert.equal(THINKING_PRESETS.extreme.maxTurns, 50);
});

test('创建、追加、重启读取、搜索、重命名和删除形成完整生命周期', (t) => {
  const root = makeRoot(t);
  const store = new AssistantStore(root);
  const first = store.create({ projectId: 'project-a' });
  assert.equal(first.projectId, 'project-a');
  assert.equal(first.title, '新对话');
  assert.deepEqual(first.messages, []);

  const content = '给第2镜加叠化123456789012345678901234567890搜索';
  const user = store.appendMessage(first.id, {
    role: 'user',
    content,
    attachments: [{ id: 'attachment-1', kind: 'node', name: '第2镜', nodeId: 'node-2' }],
  });
  assert.ok(user);
  assert.equal(store.get(first.id)?.title, Array.from(content).slice(0, 30).join(''));

  const assistant = store.appendMessage(first.id, {
    role: 'assistant',
    content: '处理中',
    status: 'running',
    runId: 'run-1',
    model: 'model-a',
  });
  assert.ok(assistant);
  const updated = store.updateMessage(first.id, assistant.id, { content: '已添加叠化', status: 'done' });
  assert.equal(updated?.content, '已添加叠化');
  assert.equal(updated?.status, 'done');

  const reopened = new AssistantStore(root);
  assert.equal(reopened.get(first.id)?.messages[0]?.content, content);
  assert.equal(reopened.get(first.id)?.messages[0]?.attachments[0]?.nodeId, 'node-2');
  assert.equal(reopened.get(first.id)?.messages[1]?.content, '已添加叠化');
  assert.equal(reopened.list('搜索').length, 1);
  assert.equal(reopened.list('PROJECT-A').length, 1);
  assert.equal(reopened.list('不存在的词').length, 0);

  store.rename(first.id, '时间线调整');
  assert.equal(reopened.get(first.id)?.title, '时间线调整');
  store.appendMessage(first.id, { role: 'user', content: '后续消息不能覆盖手工标题' });
  assert.equal(reopened.get(first.id)?.title, '时间线调整');

  const second = store.create({ projectId: 'project-b' });
  assert.equal(store.remove(first.id), true);
  assert.equal(reopened.get(first.id), null);
  assert.equal(reopened.get(second.id)?.projectId, 'project-b');
  assert.equal(store.remove(first.id), false);
});

test('设置保存做深层默认值合并并持久化活动会话', (t) => {
  const root = makeRoot(t);
  const paths = assistantPaths(root);
  fs.mkdirSync(paths.base, { recursive: true });
  fs.writeFileSync(paths.settings, JSON.stringify({ model: 'legacy-model', autoGenerate: { image: true } }), 'utf8');

  const store = new AssistantStore(root);
  const legacy = store.getSettings();
  assert.equal(legacy.model, 'legacy-model');
  assert.equal(legacy.autoGenerate.image, true);
  assert.equal(legacy.autoGenerate.video, false);
  assert.equal(legacy.notifications.system, true);
  assert.equal(legacy.contextBudget, 120000);

  store.saveSettings({
    panelWidth: 555,
    autoGenerate: { audio: true },
    notifications: { sound: false },
  });
  const session = store.create();
  store.setActiveSession(session.id);

  const reopened = new AssistantStore(root);
  const settings = reopened.getSettings();
  assert.equal(settings.model, 'legacy-model');
  assert.equal(settings.panelWidth, 555);
  assert.deepEqual(settings.autoGenerate, { image: true, video: false, audio: true, script: false });
  assert.deepEqual(settings.notifications, { system: true, sound: false });
  assert.equal(settings.activeSessionId, session.id);
  reopened.setActiveSession('');
  assert.equal(reopened.getSettings().activeSessionId, '');
});

test('工具输出保留首尾且不超过8000字符，每条消息最多200个事件', (t) => {
  const root = makeRoot(t);
  const store = new AssistantStore(root);
  const session = store.create();
  const output = `${'A'.repeat(5000)}${'B'.repeat(5000)}${'Z'.repeat(100)}`;
  const message = store.appendMessage(session.id, {
    role: 'assistant',
    content: '',
    events: [{ type: 'tool.finished', at: new Date().toISOString(), callId: 'call-1', ok: true, output, durationMs: 12 }],
  });
  assert.ok(message);
  const savedOutput = message.events[0]?.type === 'tool.finished' ? message.events[0].output : '';
  assert.ok(savedOutput.length <= MAX_TOOL_OUTPUT_CHARS);
  assert.ok(savedOutput.startsWith('A'.repeat(100)));
  assert.ok(savedOutput.endsWith('Z'.repeat(100)));
  assert.match(savedOutput, /截断/);

  const events: AssistantRunEvent[] = Array.from({ length: MAX_EVENTS_PER_MESSAGE + 5 }, (_, index) => ({
    type: 'notice',
    at: new Date().toISOString(),
    level: 'info',
    text: `notice-${index}`,
  }));
  const updated = store.updateMessage(session.id, message.id, { events });
  assert.equal(updated?.events.length, MAX_EVENTS_PER_MESSAGE);
  assert.equal(updated?.events[0]?.type, 'notice');
  if (updated?.events[0]?.type === 'notice') assert.equal(updated.events[0].text, 'notice-0');

  const reopened = new AssistantStore(root).get(session.id);
  assert.equal(reopened?.messages[0]?.events.length, MAX_EVENTS_PER_MESSAGE);
});

test('会话与设置写入使用临时文件 rename，且不残留半份 JSON', (t) => {
  const root = makeRoot(t);
  const paths = assistantPaths(root);
  const store = new AssistantStore(root);
  const session = store.create();
  const originalRename = fs.renameSync;
  let sessionRenames = 0;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(to)) === `${session.id}.json` && String(from).includes('.tmp')) sessionRenames += 1;
    return originalRename(from, to);
  }) as typeof fs.renameSync;
  try {
    store.appendMessage(session.id, { role: 'user', content: '原子保存' });
    store.saveSettings({ panelWidth: 480 });
  } finally {
    fs.renameSync = originalRename;
  }

  assert.ok(sessionRenames > 0);
  const saved = JSON.parse(fs.readFileSync(path.join(paths.sessions, `${session.id}.json`), 'utf8'));
  assert.equal(saved.messages[0].content, '原子保存');
  assert.equal(fs.readdirSync(paths.sessions).some((name) => name.includes('.tmp')), false);
  assert.equal(fs.readdirSync(paths.base).some((name) => name.includes('.tmp')), false);
});

test('损坏的设置、索引和会话 JSON 被隔离，设置恢复默认且索引可重建', (t) => {
  const root = makeRoot(t);
  const paths = assistantPaths(root);
  const store = new AssistantStore(root);
  fs.mkdirSync(paths.base, { recursive: true });
  fs.writeFileSync(paths.settings, '{broken', 'utf8');

  assert.deepEqual(store.getSettings(), DEFAULT_ASSISTANT_SETTINGS);
  assert.ok(fs.readdirSync(paths.base).some((name) => name.startsWith('settings.json.corrupt-')));
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(paths.settings, 'utf8')));

  const session = store.create();
  fs.writeFileSync(paths.index, '{broken index', 'utf8');
  assert.equal(store.list()[0]?.id, session.id);
  assert.ok(fs.readdirSync(paths.sessions).some((name) => name.startsWith('index.json.corrupt-')));
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(paths.index, 'utf8')));

  fs.writeFileSync(path.join(paths.sessions, `${session.id}.json`), '{broken session', 'utf8');
  assert.equal(store.get(session.id), null);
  assert.equal(store.list().some((item) => item.id === session.id), false);
  assert.ok(fs.readdirSync(paths.sessions).some((name) => name.startsWith(`${session.id}.json.corrupt-`)));
});

test('uploads 按会话隔离，删除不碰其它会话或 root 外内容，路径不可逃逸', (t) => {
  const root = makeRoot(t);
  const paths = assistantPaths(root);
  const store = new AssistantStore(root);
  const removed = store.create();
  const kept = store.create();
  const removedUploads = store.uploadDir(removed.id);
  const keptUploads = store.uploadDir(kept.id);
  assertInside(root, removedUploads);
  assertInside(root, keptUploads);
  assert.notEqual(removedUploads, keptUploads);

  const removedFile = path.join(removedUploads, 'removed.txt');
  const keptFile = path.join(keptUploads, 'kept.txt');
  const unrelatedFile = path.join(root, 'unrelated.txt');
  fs.writeFileSync(removedFile, 'remove me', 'utf8');
  fs.writeFileSync(keptFile, 'keep me', 'utf8');
  fs.writeFileSync(unrelatedFile, 'keep me too', 'utf8');

  store.setActiveSession(removed.id);
  assert.equal(store.remove(removed.id), true);
  assert.equal(fs.existsSync(path.join(paths.sessions, `${removed.id}.json`)), false);
  assert.equal(fs.existsSync(removedUploads), false);
  assert.equal(fs.readFileSync(keptFile, 'utf8'), 'keep me');
  assert.equal(fs.readFileSync(unrelatedFile, 'utf8'), 'keep me too');
  assert.equal(store.getSettings().activeSessionId, '');
  assert.ok(store.get(kept.id));

  assert.throws(() => store.get('../escape'), /非法会话 id/);
  assert.throws(() => store.uploadDir('../../escape'), /非法会话 id/);
  assert.throws(() => store.rename('..\\escape', 'bad'), /非法会话 id/);
});
