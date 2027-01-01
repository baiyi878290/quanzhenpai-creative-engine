import { detectVerify, type VerifyPlan } from '../shared/projectKinds.js';
import { execCommand } from '../tools/shell.js';

export interface QzVerifyResult {
  ok: boolean;
  command: string;
  kind: string;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
}

const MAX_OUTPUT = 8000;

/** 面板上展示的验证命令：优先用户显式指定，否则按语言表探测 */
export function verifyPlanFor(root: string, override?: string | null): VerifyPlan | null {
  const custom = String(override ?? '').trim();
  if (custom) return { command: custom, kind: 'custom', label: '自定义命令' };
  return detectVerify(root);
}

export type VerifyPreflight = { ok: true; plan: VerifyPlan } | { ok: false; reason: string };

/**
 * 跑之前先自查两个前提，否则「验证通过」会是一句假话：
 *  - 队列里还有待审补丁：磁盘上还是旧代码，验证结果没有意义；
 *  - 探测不到命令：不猜。
 */
export function preflightVerify(root: string, pending: number, override?: string | null): VerifyPreflight {
  if (pending > 0) {
    return {
      ok: false,
      reason: `还有 ${pending} 个待审补丁没有处理：先接受或拒绝再验证，否则验证的是磁盘上的旧代码`,
    };
  }
  const plan = verifyPlanFor(root, override);
  if (!plan) {
    return { ok: false, reason: '没有探测到可用的验证命令：告诉我你的测试命令，或先在项目里补一个 test 脚本' };
  }
  return { ok: true, plan };
}

/** 跑一次验证命令；超时与失败都原样带回输出，不做美化 */
export async function runVerify(root: string, plan: VerifyPlan, timeoutMs = 300_000): Promise<QzVerifyResult> {
  const startedAt = Date.now();
  const res = await execCommand(root, plan.command, timeoutMs);
  return {
    ok: res.code === 0 && !res.timedOut,
    command: plan.command,
    kind: plan.kind,
    code: res.code,
    timedOut: res.timedOut,
    durationMs: Date.now() - startedAt,
    output: String(res.output ?? '').slice(0, MAX_OUTPUT),
  };
}

/**
 * 失败原文回灌给模型时用的提示词。
 * 单独抽出来是为了能在不联网的门禁里断言它确实带上了命令与原文。
 */
export function verifyRepairPrompt(result: QzVerifyResult): string {
  const reason = result.timedOut ? `执行超时（${result.command}）` : `exit=${result.code ?? 'null'}`;
  return [
    `验证命令 \`${result.command}\` 没有通过（${reason}）。输出如下：`,
    '```',
    result.output || '(无输出)',
    '```',
    '请定位根因并直接改代码把它修到通过，不要只解释原因。',
  ].join('\n');
}
