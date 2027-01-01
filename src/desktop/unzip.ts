/**
 * zip 解压（唯一入口）
 *
 * 为什么不能直接写 `tar`：Git Bash / MSYS 的 PATH 里 `tar` 是 GNU tar，
 * 读 zip 会报 `This does not look like a tar archive`（已实测）；
 * Windows 10+ 自带的 `%SystemRoot%\System32\tar.exe` 是 bsdtar，能正常读 zip。
 * 所以这里优先用绝对路径的系统 bsdtar，拿不到才退回 PATH 上的 `tar`。
 *
 * 仍然不引第三方解压库：一个解压动作不值得加依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function extractZip(zip: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const systemTar = path.join(systemRoot, 'System32', 'tar.exe');
  const bin = process.platform === 'win32' && fs.existsSync(systemTar) ? systemTar : 'tar';
  try {
    execFileSync(bin, ['-xf', zip, '-C', destDir], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? String(stderr).trim().split('\n')[0] : err instanceof Error ? err.message : String(err);
    throw new Error(`解压失败（${bin}）：${detail || '未知原因'}`);
  }
}
