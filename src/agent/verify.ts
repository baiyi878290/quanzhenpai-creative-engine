import fs from 'node:fs';
import path from 'node:path';
import { execCommand } from '../tools/shell.js';
import { c, type IO } from '../tui.js';

export interface VerifyOptions {
  command: string;
  /** 允许把失败结果交回模型重试的次数 */
  rounds: number;
}

/** 自动探测验证命令：目前只认 package.json 里的 test 脚本 */
export function detectVerifyCommand(root: string): string | null {
  const pkgPath = path.join(root, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    if (pkg.scripts?.test) return 'npm test';
  } catch {
    // 不是 node 项目，交给用户显式指定 --verify
  }
  return null;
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
