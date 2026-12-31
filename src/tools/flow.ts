/**
 * 应用适配器工具（P3）
 *
 * 模型只需要说「让记事本写入这段文字」，不用自己拼 elementId/坐标/快捷键：
 *   computer_flow {op:'list'}                        看有哪些适配器与动作
 *   computer_flow {op:'describe', adapter, action}   看展开后的步骤（不执行）
 *   computer_flow {op:'run', adapter, action, params} 执行，逐步过策略与审计
 *
 * 适配器的 probe 不匹配时直接拒绝，避免把动作打到不相干的应用上。
 */
import type { DesktopControl } from '../desktop/desktopControl.js';
import { AdapterRegistry } from '../desktop/adapters.js';
import type { DesktopPolicy } from '../desktop/desktopPolicy.js';
import type { DesktopAudit } from '../desktop/audit.js';
import type { DesktopKillSwitch } from '../desktop/killSwitch.js';
import { executeOne, resolveTarget } from './computer.js';
import type { AgentTool, ToolContext } from './types.js';
import type { DesktopInteractionMode } from '../desktop/backends/types.js';
import { backgroundSafeFlowStep } from '../desktop/backgroundGuard.js';
import { BudgetExceeded, DesktopBudget, type BudgetLimits } from '../desktop/budget.js';

export interface FlowToolDeps {
  policy: DesktopPolicy;
  audit?: DesktopAudit;
  killSwitch?: DesktopKillSwitch;
  mode?: DesktopInteractionMode;
  budget?: Partial<BudgetLimits>;
}

/** 步骤之间的稳定等待：真实 UI 的反应时间，省掉它会在快捷键连发时丢键 */
const STEP_SETTLE_MS = 140;
/** 后台模式只跑 UIA 调用，界面响应快得多，等待缩短以减少占用 */
const BACKGROUND_SETTLE_MS = 60;

export function createFlowTools(control: DesktopControl, registry: AdapterRegistry, deps: FlowToolDeps): AgentTool[] {
  const mode: DesktopInteractionMode = deps.mode ?? control.interactionMode;
  const settleMs = mode === 'background' ? BACKGROUND_SETTLE_MS : STEP_SETTLE_MS;
  const tool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'computer_flow',
        description: [
          '用应用适配器执行高层动作，避免逐像素操作。',
          '先 list 看可用适配器与动作，再 describe 查看展开步骤，最后 run 执行。',
          'params 按适配器声明的参数名填，例如 write_text 需要 {"text":"..."}。',
          '适配器 probe 不匹配时会拒绝执行，此时改用 computer_observe + computer_act 手动操作。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            op: { type: 'string', description: 'list / describe / run' },
            adapter: { type: 'string', description: '适配器 id，如 notepad' },
            action: { type: 'string', description: '动作名，如 write_text' },
            params: { type: 'object', description: '动作参数，如 {"text":"你好"}' },
            hwnd: { type: 'number', description: '目标窗口句柄，省略则用前台窗口' },
          },
          required: ['op'],
        },
      },
    },
    risk: (args) => {
      const op = String((args as Record<string, unknown>)?.op ?? '');
      if (op === 'run') return '将按应用适配器执行界面动作（可能移动鼠标与输入文本）';
      return null;
    },
    run: async (args, ctx: ToolContext) => {
      const op = String(args.op ?? '');
      if (op === 'list') {
        const list = registry.list();
        const errors = registry.loadErrors();
        const lines = list.map((item) => `${item.id}（${item.name}）动作：${item.actions.join(', ')}  匹配进程：${(item.match.process ?? []).join('/') || '未声明'}`);
        if (errors.length) lines.push(`加载告警：${errors.join('；')}`);
        return lines.join('\n') || '没有可用的应用适配器';
      }

      const adapterId = String(args.adapter ?? '');
      const actionName = String(args.action ?? '');
      const adapter = registry.get(adapterId);
      if (!adapter) return `失败：没有适配器「${adapterId}」（可用：${registry.list().map((item) => item.id).join('、') || '无'}）`;
      const action = adapter.actions[actionName];
      if (!action) return `失败：适配器「${adapterId}」没有动作「${actionName}」（可用：${Object.keys(adapter.actions).join('、')}）`;

      const params = Object.fromEntries(
        Object.entries((args.params ?? {}) as Record<string, unknown>).map(([key, value]) => [key, String(value ?? '')]),
      );
      let steps;
      try {
        steps = AdapterRegistry.expandAll(action, params);
      } catch (err) {
        return `失败：${err instanceof Error ? err.message : String(err)}`;
      }

      if (op === 'describe') {
        return `适配器 ${adapterId}.${actionName}（${action.description}）展开为 ${steps.length} 步：\n${JSON.stringify(steps, null, 2)}`;
      }
      if (op !== 'run') return `失败：未知 op「${op}」，可用 list/describe/run`;

      const guarded = deps.killSwitch?.guard();
      if (guarded) return guarded;

      const hwnd = Number(args.hwnd ?? 0);
      const target = await resolveTarget(control, hwnd);
      // probe：标题/进程不匹配说明当前窗口不是这个应用，直接拒绝而不是盲跑
      const probeTitle = adapter.probe?.titleIncludes;
      if (probeTitle && !String(target.title ?? '').includes(probeTitle)) {
        return `失败：当前窗口「${target.title || '未知'}」不像 ${adapter.name}（要求标题包含「${probeTitle}」），已拒绝执行`;
      }
      const probeProcess = adapter.probe?.process ?? [];
      if (probeProcess.length) {
        const actual = String(target.process ?? '').toLowerCase().replace(/\.exe$/i, '');
        const wanted = probeProcess.map((item) => item.toLowerCase().replace(/\.exe$/i, ''));
        if (!wanted.includes(actual)) {
          return `失败：当前窗口「${target.title || '未知'}」不属于 ${adapter.name}（要求进程 ${wanted.join('/')}，实际 ${actual || '未知'}），已拒绝执行`;
        }
      }
      const windowArgs = hwnd > 0 ? { hwnd } : {};
      const budget = new DesktopBudget(deps.budget);
      const log: string[] = [`适配器 ${adapterId}.${actionName}：共 ${steps.length} 步`];
      for (let index = 0; index < steps.length; index += 1) {
        let step = steps[index];
        // 后台静默：依赖快捷键/真实点击的适配器在后台跑不了，执行前就说清楚
        const background = backgroundSafeFlowStep(String(step.type), mode);
        if (!background.allowed) {
          log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} 被拒绝：${background.reason}。建议：${background.suggestion}（已停止）`);
          return log.join('\n');
        }
        try {
          budget.spend('action');
        } catch (err) {
          return `失败：${err instanceof BudgetExceeded ? err.detail : String(err)}`;
        }
        // 按语义找元素：适配器只声明 role/name，elementId 在运行时解析（树每次渲染都会变）
        if (step.find && !step.elementId) {
          const located = await control.run('uia.find', {
            ...windowArgs,
            depth: 8,
            ...(step.find.role ? { type: step.find.role } : {}),
            ...(step.find.name ? { name: step.find.name } : {}),
            ...(step.find.automationId ? { automationId: step.find.automationId } : {}),
          });
          if (!located.ok) {
            log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} 找不到控件（role=${step.find.role ?? '*'} name=${step.find.name ?? '*'} auto=${step.find.automationId ?? '*'}）：${located.error || '未知原因'}（已停止）`);
            return log.join('\n');
          }
          step = { ...step, elementId: String(located.id) };
        }
        const decision = deps.policy.evaluate(step.type, { ...target, keys: step.keys });
        if (!decision.allowed) {
          deps.audit?.record({
            action: `flow.${adapterId}.${actionName}`, risk: decision.risk, decision: 'deny', ok: false,
            hwnd: target.hwnd, title: target.title, process: target.process, note: decision.reason,
          });
          log.push(`第 ${index + 1}/${steps.length} 步被拦截：${decision.reason}`);
          return log.join('\n');
        }
        const started = Date.now();
        // expect.changed 的快照必须在动作之前拍，动作之后拍就比不出差异了
        const before = step.expect?.changed
          ? await control.run('uia.observe', { ...windowArgs, depth: 6, diff: false })
          : null;
        const result = await executeOne(control, step as unknown as Record<string, any>, windowArgs);
        deps.killSwitch?.noteResult(result.ok);
        deps.audit?.record({
          action: `flow.${adapterId}.${actionName}.${step.type}`, risk: decision.risk, decision: 'allow',
          ok: result.ok, ms: Date.now() - started, hwnd: target.hwnd, title: target.title, process: target.process,
          ...(step.text ? { textLength: step.text.length } : {}),
        });
        if (!result.ok) {
          log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} 失败：${result.error || '未知原因'}（已停止）`);
          return log.join('\n');
        }
        // UI 需要时间响应上一步：连续发 ctrl+l → ctrl+a → 输入时，地址栏还没进编辑态就会丢键
        await new Promise((resolve) => setTimeout(resolve, settleMs));
        // 适配器声明的 expect 必须真正参与判定，否则「步骤都 ok 但界面没反应」会被当成成功
        if (step.expect?.changed) {
          await new Promise((resolve) => setTimeout(resolve, 240));
          const after = await control.run('uia.observe', { ...windowArgs, depth: 6, diff: true });
          const diff = (after.diff || {}) as { added?: string[]; removed?: string[]; changed?: string[] };
          const changed = (diff.added?.length ?? 0) + (diff.removed?.length ?? 0) + (diff.changed?.length ?? 0);
          if (!before?.ok) {
            log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} ok（动作前窗口不可观察，跳过变化校验）`);
            continue;
          }
          if (!after.ok || changed === 0) {
            log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} 后界面无变化（已停止）`);
            return log.join('\n');
          }
          log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} ok，已验证界面变化（${changed} 项）`);
          continue;
        }
        log.push(`第 ${index + 1}/${steps.length} 步 ${step.type} ok`);
      }
      return log.join('\n');
    },
  };
  return [tool];
}
