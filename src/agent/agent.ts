import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { chat, type ChatMessage, type TokenUsage } from '../llm.js';
import { schemas } from '../tools/index.js';
import { WRITE_TOOLS, firstLine, truncate, type AgentTool, type ToolContext } from '../tools/types.js';
import { c, type IO } from '../tui.js';
import { runVerification, type VerifyOptions } from './verify.js';

export interface AgentResult {
  ok: boolean;
  text: string;
  turns: number;
  toolCount: number;
  cancelled?: boolean;
  /** 本次各回合累加的 token（接口返回真实 usage，缺省为估算值） */
  usage?: TokenUsage;
}

/** 超过这个字符数的工具输出不再整段进上下文，改为落盘 + 摘要 */
const EXTERNALIZE_AT = 6000;
/** 外置后仍内联的头部长度：保留足够线索让模型判断要不要去读原文件 */
const EXTERNALIZE_KEEP = 1200;

/**
 * 工具输出外置：大输出写进 <root>/.trae/tool-output/，上下文里只留摘要与路径。
 * 模型需要细节时用 read_file 取，信息不丢，但每轮不必重复付这份 token。
 */
function externalizeOutput(output: string, maxOutput: number, toolName: string, root: string, readOnly: boolean): string {
  if (output.length <= EXTERNALIZE_AT) return truncate(output, maxOutput);
  if (readOnly || !root) return truncate(output, maxOutput);
  try {
    const dir = path.join(root, '.trae', 'tool-output');
    fs.mkdirSync(dir, { recursive: true });
    const safe = toolName.replace(/[^\w.-]+/g, '_');
    const file = path.join(dir, `${safe}-${Date.now()}.txt`);
    fs.writeFileSync(file, output, 'utf8');
    const head = output.slice(0, EXTERNALIZE_KEEP);
    const rel = path.relative(root, file).replace(/\\/g, '/');
    return [
      `【输出已外置】共 ${output.length} 字符，完整内容保存在 ${rel}`,
      `需要细节时用 read_file 读取该文件；以下是前 ${EXTERNALIZE_KEEP} 字符：`,
      '',
      head,
    ].join('\n');
  } catch {
    return truncate(output, maxOutput);
  }
}

function addUsage(total: TokenUsage, next: TokenUsage | undefined): TokenUsage {
  if (!next) return total;
  const merged: TokenUsage = {
    prompt: total.prompt + next.prompt,
    completion: total.completion + next.completion,
    total: total.total + next.total,
  };
  if (total.estimated || next.estimated) merged.estimated = true;
  const cached = (total.cached ?? 0) + (next.cached ?? 0);
  if (cached > 0) merged.cached = cached;
  return merged;
}

export type AgentEvent =
  | { type: 'delta'; at: string; text: string }
  | { type: 'tool.started'; at: string; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool.finished'; at: string; callId: string; ok: boolean; output: string; durationMs: number }
  | { type: 'notice'; at: string; level: 'info' | 'warning' | 'error'; text: string };

export interface AgentOptions {
  cfg: Config;
  io: IO;
  ctx: ToolContext;
  tools: AgentTool[];
  role: string;
  task: string;
  repoMap: string;
  /** 技能库注入的指令文本（已启用技能） */
  skills?: string;
  /** 传 null 表示这一层不负责验证（由上层编排统一验证） */
  verify?: VerifyOptions | null;
  /** 每个回合结束时的回调，供本地诊断记录可回放的轨迹 */
  onTurn?: (record: { turn: number; text: string; toolCalls: string[] }) => void;
  /** 每个回合的 token 用量（真实或估算），上层据此记账 */
  onUsage?: (usage: TokenUsage) => void;
  /** 会话历史插在当前任务之前，调用方负责过滤旧工具调用 */
  history?: ChatMessage[];
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}

/**
 * 系统提示词按「前缀稳定性」排列：静态通用规则 → 工具清单 → 技能/专家团 → 动态会话信息。
 * 服务商的前缀缓存（DeepSeek/OpenAI 自动缓存、Anthropic cache_control）按最长公共前缀命中，
 * 所以会话级的可变内容（角色名、工作区根目录、仓库地图）必须放在最后，前面的内容逐轮保持一致。
 */
function systemPrompt(o: AgentOptions): string {
  const items = o.tools.map((t) => `- ${t.schema.function.name}: ${t.schema.function.description}`);
  return [
    '工作原则：',
    '1. 先看清楚再动手：用 list_dir / search / read_file 确认现状，不要臆测文件内容。',
    '2. 修改用 edit_file 做精确替换，只有新建文件才用 write_file，避免覆盖他人改动。',
    '3. 每次只做一小步，做完用 run_shell 跑测试或检查命令验证结果。',
    '4. 全部路径都相对工作区根目录，不要使用绝对路径或 .. 越界。',
    '5. 任务完成后直接给出简短结论（改了什么、验证结果），不要输出大段代码。',
    '6. 面向用户的文字用简体中文：工具参数里的英文动作 id、字段名要换成中文业务名来说明（例如说「查项目列表」而不是 project.list），代码、路径、命令照原样保留。',
    o.verify ? '7. 完成的标准是验证命令通过；报错要真正改代码修掉，不要只解释原因。' : '',
    o.ctx.readOnly ? '8. 当前是只读模式：禁止写文件和执行修改类命令，只做分析。' : '',
    '',
    o.tools.some((t) => t.schema.function.name === 'studio_action')
      ? [
          '要真正产出内容（新建项目、写剧本、拆分镜、生图、建时间线、导出成片），必须用 studio_action 执行，',
          '不要只用文字描述步骤；动作失败时读错误信息再换参数重试一次。',
          '',
        ].join('\n')
      : '',
    o.ctx.pack
      ? [
          `本机挂载了剧组专家团《${o.ctx.pack.displayName}》v${o.ctx.pack.version}，共 ${o.ctx.pack.roles.length} 个角色。`,
          '涉及影视/短剧的专业产出：先用 list_roles 找到对口角色，用 load_role 读它的职责与产出标准；',
          '需要具体规范时用 search_knowledge 定位、read_knowledge 精读，不要凭印象编造行业标准。',
          '',
        ].join('\n')
      : '',
    '可用工具：',
    items.join('\n'),
    '',
    o.skills ? ['已启用技能（必须遵守）：', o.skills, ''].join('\n') : '',
    '—— 本次会话 ——',
    `你是 ${o.role}，在一个本地代码仓库里工作。工作区根目录：${o.ctx.root}`,
    '',
    '仓库结构（可能被截断）：',
    o.repoMap || '(空仓库)',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function summarizeCall(args: Record<string, any>): string {
  const json = JSON.stringify(args);
  if (json === '{}') return '';
  return json.length > 160 ? `${json.slice(0, 160)}…` : json;
}

function indent(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `  ${line}`)
    .join('\n');
}

/** 单个 Agent 的 ReAct 循环：模型 → 工具 → 结果回填 → 直到不再调用工具 */
export async function runAgent(o: AgentOptions): Promise<AgentResult> {
  const signal = o.signal ?? o.ctx.signal;
  const toolContext: ToolContext = signal ? { ...o.ctx, signal } : o.ctx;
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(o) },
    ...(o.history ?? []),
    { role: 'user', content: o.task },
  ];

  let turns = 0;
  let toolCount = 0;
  let repairs = 0;
  let lastText = '';
  let usageTotal: TokenUsage = { prompt: 0, completion: 0, total: 0 };
  const cancelled = (): AgentResult => ({ ok: false, text: '已取消。', turns, toolCount, cancelled: true, usage: usageTotal });

  while (turns < o.cfg.maxTurns) {
    if (signal?.aborted) return cancelled();
    turns++;

    let result;
    try {
      result = await chat(o.cfg, messages, schemas(o.tools), o.cfg.model, {
        onDelta: o.onEvent
          ? (text) => o.onEvent?.({ type: 'delta', at: new Date().toISOString(), text })
          : undefined,
        signal,
        onNotice: o.onEvent
          ? (text) => o.onEvent?.({ type: 'notice', at: new Date().toISOString(), level: 'warning', text })
          : undefined,
      });
    } catch (err) {
      if (signal?.aborted || (err as Error).name === 'AbortError') return cancelled();
      return { ok: false, text: `模型调用失败：${(err as Error).message}`, turns, toolCount, usage: usageTotal };
    }

    if (signal?.aborted) return cancelled();
    if (result.usage) {
      usageTotal = addUsage(usageTotal, result.usage);
      o.onUsage?.(result.usage);
    }
    if (result.text) o.io.print(c.gray(indent(result.text)));
    messages.push(result.message);
    o.onTurn?.({ turn: turns, text: result.text || '', toolCalls: result.toolCalls.map((call) => call.name) });

    if (result.toolCalls.length === 0) {
      lastText = result.text || '(无输出)';
      if (!o.verify || o.ctx.readOnly) {
        return { ok: true, text: lastText, turns, toolCount, usage: usageTotal };
      }

      if (signal?.aborted) return cancelled();
      const check = await runVerification(o.ctx.root, o.verify.command, o.io, o.cfg.maxOutput);
      if (signal?.aborted) return cancelled();
      if (check.ok) return { ok: true, text: lastText, turns, toolCount, usage: usageTotal };

      if (repairs >= o.verify.rounds) {
        return {
          ok: false,
          text: `验证命令仍未通过（已修复 ${repairs} 轮）：\n${check.output}`,
          turns,
          toolCount,
          usage: usageTotal,
        };
      }

      repairs++;
      o.io.print(c.yellow(`  ↻ 把失败结果交回模型修复（第 ${repairs}/${o.verify.rounds} 轮）`));
      messages.push({
        role: 'user',
        content: [
          `验证命令 \`${o.verify.command}\` 未通过，输出如下：`,
          '```',
          check.output.slice(0, 4000),
          '```',
          '请定位根因并直接修改代码后结束，不要只做解释。',
        ].join('\n'),
      });
      continue;
    }

    for (const call of result.toolCalls) {
      if (signal?.aborted) return cancelled();
      toolCount++;
      const startedAt = Date.now();
      o.io.print(`${c.cyan('  ⏺')} ${c.bold(call.name)} ${c.dim(summarizeCall(call.args))}`);
      o.onEvent?.({
        type: 'tool.started',
        at: new Date().toISOString(),
        callId: call.id,
        name: call.name,
        args: call.args,
      });

      const tool = o.tools.find((t) => t.schema.function.name === call.name);
      let output: string;
      let toolOk = false;

      if (!tool) {
        output = `未知工具：${call.name}`;
      } else if (o.ctx.readOnly && WRITE_TOOLS.has(call.name)) {
        output = '当前为只读模式，禁止修改文件或执行命令。';
      } else {
        try {
          const risk = tool.risk?.(call.args) ?? null;
          // 提案闸门只接管 run_shell；其它工具（含 MCP 工具）仍走原来的确认流程
          const gateHandles = Boolean(o.ctx.commandGate) && call.name === 'run_shell';
          if (risk && !gateHandles && !(await o.ctx.approval.confirm(risk, call.name))) {
            o.io.print(c.yellow('  ✕ 已拒绝'));
            output = '用户拒绝了该操作，请换一种方案或先说明原因。';
          } else {
            output = await tool.run(call.args, toolContext);
            toolOk = true;
          }
        } catch (err) {
          output = `工具执行出错：${(err as Error).message}`;
        }
      }

      if (signal?.aborted) {
        o.onEvent?.({
          type: 'notice',
          at: new Date().toISOString(),
          level: 'warning',
          text: '已请求取消，将在当前工具返回后停止。',
        });
      }
      o.onEvent?.({
        type: 'tool.finished',
        at: new Date().toISOString(),
        callId: call.id,
        ok: toolOk,
        output,
        durationMs: Date.now() - startedAt,
      });
      o.io.print(c.dim(`    ↳ ${firstLine(output).slice(0, 160)}`));
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: externalizeOutput(output, o.cfg.maxOutput, call.name, o.ctx.root, Boolean(o.ctx.readOnly)),
      });
      if (signal?.aborted) return cancelled();
    }
  }

  return { ok: false, text: '已达最大轮次上限，任务可能未完成。', turns, toolCount, usage: usageTotal };
}
