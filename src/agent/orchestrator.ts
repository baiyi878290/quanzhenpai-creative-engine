import type { Config } from '../config.js';
import { chat } from '../llm.js';
import { runAgent } from './agent.js';
import { runVerification, type VerifyOptions } from './verify.js';
import { readRoleBody, type Pack } from '../pack/loader.js';
import type { AgentTool, ToolContext } from '../tools/types.js';
import { c, type IO } from '../tui.js';

interface SubTask {
  title: string;
  instruction: string;
  /** 挂载专家包时，子任务指定的执行角色 id */
  role?: string;
}

const MAX_SUBTASKS = 6;

/** 用一次纯文本调用把任务拆成子任务，避免模型在规划阶段误调工具 */
export async function planTask(
  cfg: Config,
  io: IO,
  task: string,
  repoMap: string,
  pack?: Pack | null,
): Promise<SubTask[]> {
  const roleBlock = pack
    ? [
        '',
        `可用角色（id / 花名 / 职责）：`,
        pack.roles.map((r) => `${r.id}\t${r.name}\t${r.profession}`).join('\n'),
        '',
        '为每个子任务指定最对口的 role（必须是上面列表里的 id）；实在没有合适角色就填空字符串。',
      ].join('\n')
    : '';

  const prompt = [
    '你是任务规划器。把下面的任务拆成可以独立执行的子任务。',
    '要求：',
    '- **最小必要拆分**：能一步做完就只给一步。只在子任务之间确实有先后依赖、或产物完全不同时才拆。',
    '- 每个子任务必须产出一个别人没产出的东西；不要拆出"先分析再分析""先看再确认"这类重复步骤。',
    '- 不要拆分验证类步骤：全部子任务结束后，系统会自动运行验证命令，拆出来只会重复执行。',
    '- 改动不超过 3 个文件的任务，最多 2 步；纯粹询问/说明类任务只给 1 步。',
    '- 每个子任务只负责一件事，边界清晰，避免重叠修改同一个文件。',
    '- 子任务按执行顺序排列，总数在 1~6 之间。',
    '- 只输出 JSON，不要任何解释文字或代码块标记，格式：',
    pack
      ? '{"subtasks":[{"title":"简短标题","instruction":"交给执行 Agent 的具体指令，包含产出物与验收标准","role":"角色id"}]}'
      : '{"subtasks":[{"title":"简短标题","instruction":"交给执行 Agent 的具体指令，包含要改哪些文件、验收标准"}]}',
    roleBlock,
    '',
    `任务：${task}`,
    '',
    '仓库结构：',
    repoMap.slice(0, 4000),
  ].join('\n');

  try {
    const res = await chat(cfg, [{ role: 'user', content: prompt }]);
    const text = res.text;
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('未返回 JSON');

    const parsed = JSON.parse(text.slice(start, end + 1)) as { subtasks?: unknown };
    const raw = Array.isArray(parsed.subtasks) ? parsed.subtasks : [];
    const subtasks = raw
      .filter((s): s is SubTask => {
        if (!s || typeof s !== 'object') return false;
        const item = s as Record<string, unknown>;
        return typeof item.title === 'string' && typeof item.instruction === 'string';
      })
      .slice(0, MAX_SUBTASKS)
      .map((s) => {
        const id = typeof s.role === 'string' ? s.role.trim() : '';
        return pack && id && pack.roles.some((r) => r.id === id) ? { ...s, role: id } : s;
      });

    // 标题去重：规划器偶尔会给出换词重复的步骤
    const seen = new Set<string>();
    const deduped = subtasks.filter((s) => {
      const key = s.title.replace(/[\s\p{P}]/gu, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // 已配置验证命令时，去掉模型自己拆出来的收尾验证步骤（编排队尾会统一跑）
    const verifyLike = /(重新|再)?(运行|执行|跑|复检|验证|确认)[^\n]{0,12}(测试|test|通过|全绿)/i;
    const trimmed = cfg.verifyCommand ? deduped.filter((s) => !verifyLike.test(s.title)) : deduped;
    const finalList = trimmed.length > 0 ? trimmed : deduped;

    if (finalList.length === 0) throw new Error('子任务列表为空');
    return finalList;
  } catch (err) {
    io.print(c.yellow(`  规划失败（${(err as Error).message}），退化为单任务执行`));
    return [{ title: '执行任务', instruction: task }];
  }
}

async function runPool<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

export interface OrchestrateOptions {
  cfg: Config;
  io: IO;
  ctx: ToolContext;
  tools: AgentTool[];
  repoMap: string;
  task: string;
  verify?: VerifyOptions | null;
}

/** 编排主流程：规划 → 串行/并行子 Agent → 汇总 */
export async function runOrchestrated(o: OrchestrateOptions): Promise<string> {
  const { cfg, io } = o;

  io.print(c.gray('  规划中…'));
  const subtasks = await planTask(cfg, io, o.task, o.repoMap, o.ctx.pack);

  io.print(c.bold(`\n  计划（${subtasks.length} 步，并发 ${cfg.concurrency}）`));
  subtasks.forEach((s, i) => {
    const roleName = s.role ? o.ctx.pack?.roles.find((r) => r.id === s.role)?.name : null;
    io.print(`  ${c.cyan(`${i + 1}.`)} ${s.title}${roleName ? c.dim(`  —— ${roleName}`) : ''}`);
  });

  const results: Array<{ title: string; text: string }> = new Array(subtasks.length);
  const parallel = cfg.concurrency > 1;

  const execOne = async (subtask: SubTask, index: number, priorSummary: string) => {
    const pack = o.ctx.pack;
    const roleMeta = subtask.role ? pack?.roles.find((r) => r.id === subtask.role) : undefined;
    const roleDoc = pack && subtask.role ? readRoleBody(pack, subtask.role, 6000) : null;

    io.print(
      `\n${c.bold(c.blue(`▌ 子 Agent ${index + 1}/${subtasks.length}`))} ${c.bold(subtask.title)}` +
        (roleMeta ? c.dim(`  [${roleMeta.name}·${roleMeta.profession}]`) : ''),
    );

    const roleBlock = roleDoc
      ? `【你担任】${roleMeta?.name ?? subtask.role}（${roleMeta?.profession ?? ''}），必须按下面的角色定义工作：\n${roleDoc}\n`
      : '';

    const task = parallel
      ? `${roleBlock}\n总目标：${o.task}\n\n你负责的子任务：${subtask.title}\n${subtask.instruction}`
      : `${roleBlock}\n总目标：${o.task}\n\n已完成部分：\n${priorSummary || '(无)'}\n\n你负责的子任务：${subtask.title}\n${subtask.instruction}`;

    const res = await runAgent({
      cfg,
      io,
      ctx: o.ctx,
      tools: o.tools,
      role: roleMeta ? `${roleMeta.name}（${roleMeta.profession}）` : `子 Agent「${subtask.title}」`,
      task,
      repoMap: o.repoMap,
      verify: null,
    });
    results[index] = { title: subtask.title, text: res.text };
    io.print(res.ok ? c.green(`  ✓ 完成（${res.toolCount} 次工具调用）`) : c.red('  ✗ 未完成'));
  };

  if (parallel) {
    await runPool(subtasks, cfg.concurrency, (subtask, index) => execOne(subtask, index, ''));
  } else {
    let prior = '';
    for (let i = 0; i < subtasks.length; i++) {
      await execOne(subtasks[i], i, prior);
      prior = results
        .slice(0, i + 1)
        .map((r) => `- ${r.title}：${r.text.slice(0, 300)}`)
        .join('\n');
    }
  }

  // 子任务全部完成后统一验证，失败则派一个修复 Agent 带着报错继续改
  let verifyNote = '';
  if (o.verify && !o.ctx.readOnly) {
    let round = 0;
    for (;;) {
      const check = await runVerification(o.ctx.root, o.verify.command, io, cfg.maxOutput);
      if (check.ok) {
        verifyNote = `\n验证命令 \`${o.verify.command}\` 已通过。`;
        break;
      }
      if (round >= o.verify.rounds) {
        verifyNote = `\n验证命令 \`${o.verify.command}\` 仍未通过，遗留问题如下：\n${check.output.slice(0, 1500)}`;
        break;
      }
      round++;
      io.print(c.bold(c.yellow(`\n▌ 修复 Agent（第 ${round}/${o.verify.rounds} 轮）`)));
      const res = await runAgent({
        cfg,
        io,
        ctx: o.ctx,
        tools: o.tools,
        role: '修复 Agent',
        task: [
          `总目标：${o.task}`,
          '',
          `验证命令 \`${o.verify.command}\` 失败，输出：`,
          '```',
          check.output.slice(0, 4000),
          '```',
          '请定位根因并直接改代码修掉；只改必要的部分，不要回退别人已完成的修改。',
        ].join('\n'),
        repoMap: o.repoMap,
        verify: null,
      });
      io.print(res.ok ? c.green('  ✓ 修复轮结束') : c.red('  ✗ 修复轮未完成'));
    }
  }

  const report = results
    .map((r, i) => `### ${i + 1}. ${r.title}\n${r.text}`)
    .join('\n\n');

  io.print(c.gray('\n  汇总中…'));
  try {
    const summary = await chat(cfg, [
      {
        role: 'system',
        content: '你是技术负责人。基于各子 Agent 的执行报告，向用户汇报最终结果：做了什么、验证情况、遗留风险。用中文，简洁，不超过 15 行。',
      },
      { role: 'user', content: `总目标：${o.task}\n\n子任务报告：\n${report}${verifyNote}` },
    ]);
    io.print(`\n${c.bold(c.green('══ 最终结果 ══'))}\n${summary.text}`);
    return summary.text;
  } catch (err) {
    io.print(c.red(`  汇总失败：${(err as Error).message}`));
    return report;
  }
}
