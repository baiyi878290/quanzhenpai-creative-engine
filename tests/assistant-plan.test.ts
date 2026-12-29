import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  extractPlanMarkdown,
  isInsidePlanDirectory,
  NO_PLAN_MARK,
  parsePlanCommand,
  PLAN_SECTIONS,
  planDirectory,
  planDocumentPath,
  planExecutePrompt,
  planRepairPrompt,
  planSlug,
  readPlanDocument,
  SCOPE_CHANGE_MARK,
  validatePlanDocument,
  writePlanDocument,
} from '../src/desktop/assistant/plan.js';

const FULL_PLAN = [
  '# 计划',
  '## 仓库研究',
  '阅读了 runtime.ts 与 types.ts，确认消息事件模型。',
  '## 涉及文件与模块',
  '- src/desktop/assistant/plan.ts',
  '## 实施步骤',
  '1. 新增 plan.ts',
  '## 依赖与注意事项',
  '依赖现有 store。',
  '## 验证',
  '运行 npx tsx --test tests/assistant-plan.test.ts',
  '## 风险',
  '计划写入越界。',
].join('\n');

function workspace(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcodex-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('/plan 只在消息开头识别', () => {
  assert.deepEqual(parsePlanCommand('/plan 做一件事'), { matched: true, request: '做一件事' });
  assert.deepEqual(parsePlanCommand('  /PLAN   修 bug '), { matched: true, request: '修 bug' });
  assert.deepEqual(parsePlanCommand('/plan'), { matched: true, request: '' });
  assert.equal(parsePlanCommand('说明一下 /plan 的用法'), null);
  assert.equal(parsePlanCommand('/planx 需求'), null);
  assert.equal(parsePlanCommand('普通消息'), null);
});

test('多行需求完整保留', () => {
  const parsed = parsePlanCommand('/plan 第一行\n第二行');
  assert.ok(parsed);
  assert.equal(parsed.request, '第一行\n第二行');
});

test('文件名：中文保留、非法字符剔除、超长截断、空回退', () => {
  assert.equal(planSlug('把 计划/模式 集成!'), '把-计划模式-集成');
  assert.equal(planSlug(''), 'plan');
  assert.equal(planSlug('!!!'), 'plan');
  assert.ok(planSlug('这是一个非常非常长的需求描述用于测试截断行为是否正确').length <= 24);
});

test('计划路径：落在项目 .trae/documents 且重名追加序号', () => {
  const root = workspace(test);
  const first = planDocumentPath(root, '集成计划', () => false);
  assert.equal(first, path.join(planDirectory(root), '集成计划_plan.md'));
  const taken = new Set([first]);
  const second = planDocumentPath(root, '集成计划', (candidate) => taken.has(candidate));
  assert.equal(second, path.join(planDirectory(root), '集成计划-2_plan.md'));
});

test('六段校验：齐全通过、缺段与空段报错、英文标题兼容', () => {
  const ok = validatePlanDocument(FULL_PLAN);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);
  assert.deepEqual(Object.keys(ok.sections).sort(), [...PLAN_SECTIONS].sort());

  const missing = validatePlanDocument('## 仓库研究\n有内容\n## 实施步骤\n1. 做');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['涉及文件与模块', '依赖与注意事项', '验证', '风险']);

  const empty = validatePlanDocument(FULL_PLAN.replace('依赖现有 store。', ''));
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing, ['依赖与注意事项']);

  const english = [
    '## Repository Research', '读过代码',
    '## Files and Modules', 'plan.ts',
    '## Implementation Steps', '1. 写代码',
    '## Dependencies and Considerations', 'store',
    '## Validation', 'npm test',
    '## Risks', '越界',
  ].join('\n');
  assert.equal(validatePlanDocument(english).ok, true);
});

test('计划正文提取：剥离代码围栏与前置说明', () => {
  const fenced = `说明如下：\n\n\`\`\`markdown\n${FULL_PLAN}\n\`\`\`\n`;
  assert.ok(extractPlanMarkdown(fenced).startsWith('## 仓库研究'));
  assert.ok(extractPlanMarkdown(`前言\n${FULL_PLAN}`).startsWith('## 仓库研究'));
});

test('落盘：原子写入并补尾换行，越界路径被拒绝', () => {
  const root = workspace(test);
  const target = planDocumentPath(root, '集成计划', () => false);
  writePlanDocument(root, target, FULL_PLAN);
  const written = fs.readFileSync(target, 'utf8');
  assert.ok(written.startsWith('# 计划'));
  assert.ok(written.endsWith('\n'));

  assert.throws(() => writePlanDocument(root, path.join(root, 'evil_plan.md'), FULL_PLAN), /\.trae\/documents/);
  assert.throws(() => writePlanDocument(root, path.join(root, '..', 'evil_plan.md'), FULL_PLAN), /\.trae\/documents/);
});

test('越界判断与读取防护', () => {
  const root = workspace(test);
  const inside = planDocumentPath(root, '集成计划', () => false);
  assert.equal(isInsidePlanDirectory(root, inside), true);
  assert.equal(isInsidePlanDirectory(root, path.join(root, 'plan.md')), false);
  writePlanDocument(root, inside, FULL_PLAN);
  assert.match(String(readPlanDocument(root, inside)), /## 仓库研究/);
  assert.equal(readPlanDocument(root, path.join(root, 'plan.md')), null);
});

test('提示词包含固定标记与六段要求', () => {
  const repair = planRepairPrompt(['验证', '风险']);
  assert.match(repair, /验证/);
  assert.match(repair, /风险/);

  const execute = planExecutePrompt('/tmp/demo_plan.md', '摘要内容');
  assert.match(execute, /\/tmp\/demo_plan\.md/);
  assert.match(execute, /摘要内容/);
  assert.ok(execute.includes(SCOPE_CHANGE_MARK));
  assert.equal(typeof NO_PLAN_MARK, 'string');
});
