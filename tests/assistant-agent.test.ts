import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_USAGE,
  parseAgentCommand,
  shouldAutoUpgrade,
  toAgentSteps,
  validateAgentPlan,
  type AgentStep,
} from '../src/desktop/assistant/delegate.js';

test('parseAgentCommand：识别 /agent 与 /super，任务原样保留', () => {
  assert.deepEqual(parseAgentCommand('/agent 建三个页面'), { task: '建三个页面' });
  assert.deepEqual(parseAgentCommand('/super  把首页改成暗色'), { task: '把首页改成暗色' });
  assert.deepEqual(parseAgentCommand('/AGENT 大小写不敏感'), { task: '大小写不敏感' });
});

test('parseAgentCommand：空任务与非命令返回预期值', () => {
  assert.deepEqual(parseAgentCommand('/agent'), { task: '' });
  assert.deepEqual(parseAgentCommand('/agent   '), { task: '' });
  assert.equal(parseAgentCommand('帮我建三个页面'), null);
  assert.equal(parseAgentCommand('/plan 建三个页面'), null);
  assert.equal(parseAgentCommand(''), null);
});

test('shouldAutoUpgrade：多交付物任务升级，日常小任务不升级', () => {
  const multi = '帮我把首页、详情页、设置页都改成暗色并跑一遍构建';
  assert.equal(shouldAutoUpgrade(multi), true);
  assert.equal(shouldAutoUpgrade('先建数据表，再写接口，最后补页面'), true);
  assert.equal(shouldAutoUpgrade('把这行报错修一下'), false);
  assert.equal(shouldAutoUpgrade('这个函数是什么'), false);
});

test('shouldAutoUpgrade：命令、计划、附件一律不升级', () => {
  assert.equal(shouldAutoUpgrade('/agent 建三个页面'), false);
  assert.equal(shouldAutoUpgrade('建首页并改设置页，然后跑构建验证', { planCommand: true }), false);
  assert.equal(shouldAutoUpgrade('建首页并改设置页，然后跑构建验证', { attachmentCount: 2 }), false);
});

test('validateAgentPlan：1~6 步且标题唯一才通过', () => {
  const ok = toAgentSteps([
    { title: '拆页面', instruction: '整理现有页面结构' },
    { title: '写首页', instruction: '实现首页与导航' },
  ]);
  assert.equal(validateAgentPlan(ok).ok, true);

  const tooMany: AgentStep[] = Array.from({ length: 7 }, (_, i) => ({
    id: `step-${i + 1}`,
    index: i + 1,
    title: `步骤 ${i + 1}`,
    instruction: '做点事',
    status: 'pending' as const,
  }));
  assert.equal(validateAgentPlan(tooMany).ok, false);

  const duplicate = toAgentSteps([
    { title: '写首页', instruction: 'a' },
    { title: '写首页', instruction: 'b' },
  ]);
  const dup = validateAgentPlan(duplicate);
  assert.equal(dup.ok, false);
  assert.match(dup.reason, /标题重复/);

  const empty = validateAgentPlan([]);
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /至少 1 个步骤/);
});

test('validateAgentPlan：空指令与超长指令被拒绝', () => {
  const blank = validateAgentPlan([
    { id: 'step-1', index: 1, title: '空指令', instruction: '   ', status: 'pending' },
  ]);
  assert.equal(blank.ok, false);

  const long = validateAgentPlan([
    { id: 'step-1', index: 1, title: '太长', instruction: 'x'.repeat(1300), status: 'pending' },
  ]);
  assert.equal(long.ok, false);
  assert.match(long.reason, /指令过长/);
});

test('toAgentSteps：补齐序号、状态与 role', () => {
  const steps = toAgentSteps([
    { title: ' 第一步 ', instruction: ' 做事 ', role: 'writer' },
    { title: '第二步', instruction: '再做' },
  ]);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].id, 'step-1');
  assert.equal(steps[0].index, 1);
  assert.equal(steps[0].title, '第一步');
  assert.equal(steps[0].instruction, '做事');
  assert.equal(steps[0].role, 'writer');
  assert.equal(steps[0].status, 'pending');
  assert.equal(steps[1].role, undefined);
});

test('AGENT_USAGE 提示包含用法与示例', () => {
  assert.match(AGENT_USAGE, /\/agent <任务描述>/);
  assert.match(AGENT_USAGE, /拆成若干步/);
});
