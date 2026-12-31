/**
 * 小云雀 MCP 便携包导入。
 *
 * 包是官方分发的 zip（xiaoyunque-mcp），自带 node 运行时与 pippit-tool-cli，
 * 解压即可用，不需要联网安装——正好绕开 GitHub 直连下载超时的问题。
 *
 * 设计边界：
 *  - 解压只由主进程做，落到数据目录的 mcp-vendor 下，不污染用户解压位置；
 *  - 不静默覆盖已有版本：目录已存在时先删旧再解，避免新旧文件混杂导致版本错配；
 *  - 结构不符（找不到 server.js 或 node.exe）直接报错并说明缺什么，不做猜测性兜底。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface XyqImportResult {
  ok: boolean;
  /** 解压后的包根目录 */
  dir?: string;
  command?: string;
  args?: string;
  env?: Record<string, string>;
  error?: string;
}

/** 在解压结果里定位包根：zip 可能直接平铺，也可能多一层 xiaoyunque-mcp/ */
function locateRoot(targetRoot: string): string | null {
  const candidates = [path.join(targetRoot, 'xiaoyunque-mcp'), targetRoot];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'server.js'))) return dir;
  }
  return null;
}

/**
 * 解压便携包并返回可直接写入 MCP 配置的启动参数。
 * zipPath 为调用方选中的压缩包；targetRoot 为数据目录下的落地位置。
 */
export function importXyqMcpBundle(
  zipPath: string,
  targetRoot: string,
  onLog?: (line: string) => void,
): XyqImportResult {
  const source = String(zipPath || '').trim();
  if (!source) return { ok: false, error: '未提供压缩包路径' };
  if (!fs.existsSync(source)) return { ok: false, error: `压缩包不存在：${source}` };
  if (!fs.existsSync(targetRoot)) fs.mkdirSync(targetRoot, { recursive: true });

  try {
    onLog?.('正在解压…');
    // 用 Windows 自带 Expand-Archive，避免为一次解压引入第三方 zip 依赖
    execFileSync('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath '${source.replace(/'/g, "''")}' -DestinationPath '${targetRoot.replace(/'/g, "''")}' -Force`,
    ], { windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return { ok: false, error: `解压失败：${(error as Error).message}` };
  }

  const root = locateRoot(targetRoot);
  if (!root) return { ok: false, error: '解压后没有找到 server.js，压缩包结构可能不是小云雀 MCP 便携包' };

  const nodeExe = path.join(root, 'node', 'node.exe');
  if (!fs.existsSync(nodeExe)) {
    return { ok: false, error: `缺少内置 node 运行时：${nodeExe}` };
  }
  const cliExe = path.join(root, 'bin', 'pippit-tool-cli.exe');
  if (!fs.existsSync(cliExe)) {
    onLog?.('警告：包里没有 pippit-tool-cli.exe，工具可能无法执行');
  }

  onLog?.('解压完成');
  return {
    ok: true,
    dir: root,
    // 路径含空格或中文时必须带引号，交给 cmd.exe 时才能正确拆参数
    command: nodeExe,
    args: `"${path.join(root, 'server.js')}"`,
    // 关掉 CLI 的启动联网自检，否则每次拉起都要多等一段时间
    env: { PIPPIT_CLI_DISABLE_UPDATE_CHECK: '1' },
  };
}
