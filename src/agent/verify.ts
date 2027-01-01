import { execCommand } from '../tools/shell.js';
import { detectVerify } from '../shared/projectKinds.js';
import { c, type IO } from '../tui.js';

export interface VerifyOptions {
  command: string;
  /** 允许把失败结果交回模型重试的次数 */
  rounds: number;
}

/**
 * 自动探测验证命令：语言表在 shared/projectKinds，覆盖 node/python/go/rust/java/kotlin/
 * csharp/php/ruby/swift/dart/cpp/c/elixir/scala 共 15 种，按顺序取第一条可用的。
 * 认不出来就返回 null，宁可没有也不给错命令，由用户显式指定。
 */
export function detectVerifyCommand(root: string): string | null {
  return detectVerify(root)?.command ?? null;
}

export interface VerifyResult {
  ok: boolean;
  output: string;
}

/** 跑验证命令，返回是否通过以及输出（失败时原样喂回模型） */
export async function runVerification(
  root: string,
  command: string,
  io: IO,
  maxOutput: number,
): Promise<VerifyResult> {
  io.print(c.gray(`  ⚙ 验证：${command}`));
  const res = await execCommand(root, command, 300_000);
  const ok = res.code === 0;
  const output = res.output.slice(0, maxOutput);

  if (ok) {
    io.print(c.green('  ✓ 验证通过'));
  } else {
    const reason = res.timedOut ? '超时' : `exit=${res.code ?? 'null'}`;
    io.print(c.red(`  ✗ 验证失败（${reason}）`));
  }
  return { ok, output };
}
