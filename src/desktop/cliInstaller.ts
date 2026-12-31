/**
 * 小云雀 CLI（@pippit-dev/cli）的探测、安装校验与命令执行。
 *
 * 为什么单独一个模块：
 *  - 安装与运行都要 spawn 外部进程，属主进程职责，渲染层只该拿到状态与输出流；
 *  - 版本锁定不写进 package.json：它是全局工具，装进 node_modules 会和用户的全局安装
 *    形成双份版本，正是「版本冲突」的来源。这里用 state.json 记录 + 运行时漂移告警。
 *
 * 设计边界：
 *  - 安装命令固定为官方指令 `npx --yes @pippit-dev/cli@latest install`，不自行拼别的参数；
 *  - 未安装时执行命令自动回退 npx（首次会慢，之后走 npm 缓存）；
 *  - 所有子进程都有超时与输出上限，取消时杀进程树，不留下僵尸进程。
 *
 * @example
 * import { initCliInstaller, cliStatus, installCli, runCli } from './cliInstaller.js';
 *
 * initCliInstaller(dataDir());
 * const before = await cliStatus();            // { found: false, via: 'npx', ... }
 * await installCli((line) => console.log(line)); // 流式安装日志
 * const result = await runCli('--version');    // { code: 0, stdout: '1.0.58', ... }
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSpawnSpec, tokenizeArgs } from './mcpSession.js';
import { commandAvailable, detectLocalTools } from './localTools.js';

/** 官方包名；bin 名由 `npm view @pippit-dev/cli bin` 确认为 pippit-tool-cli */
const CLI_PACKAGE = '@pippit-dev/cli';
const INSTALL_TIMEOUT_MS = 180_000;
const RUN_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 15_000;
/** 单次执行的输出上限：CLI 可能刷进度条，不设上限会把内存吃光 */
const OUTPUT_LIMIT = 2 * 1024 * 1024;

/**
 * 找到 CLI 的途径。
 * path = PATH/where 或 npm 全局目录；其余标记具体安装位置（仅用于展示与排障）。
 * npx = 磁盘上没找到，运行时会回退 npx。
 */
export type CliVia = 'path' | 'npx' | 'program-files' | 'fnm' | 'nvm';

export interface CliStatus {
  /** 磁盘上是否有可执行文件；false 时运行会回退 npx */
  found: boolean;
  path: string;
  via: CliVia;
  /** 实测版本号，取不到为空串 */
  version: string;
  /** state.json 里记录的安装版本 */
  expected: string;
  /** 实测版本与记录版本不一致时置 true，只告警不阻断 */
  drift: boolean;
}

export interface RunCliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** 输出触达上限被截断 */
  truncated: boolean;
  command: string;
}

interface CliState {
  version?: string;
  installedAt?: string;
  path?: string;
}

let stateFile = '';

/** 由主进程在启动时注入数据目录；未注入时跳过 state 读写，不影响执行 */
export function initCliInstaller(dataDir: string): void {
  stateFile = dataDir ? path.join(dataDir, 'cli', 'state.json') : '';
}

function readState(): CliState {
  if (!stateFile) return {};
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8')) as CliState;
  } catch {
    return {};
  }
}

function writeState(next: CliState): void {
  if (!stateFile) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // 记录失败不影响 CLI 本身可用，静默跳过
  }
}

/** CLI 与 npx 在 Windows 上都是 .cmd 包装 */
const CLI_BIN = 'pippit-tool-cli.cmd';
const NPX_BIN = 'npx.cmd';

/** CLI 与 npx 都不可用时的统一提示：不把 spawn ENOENT 这种技术细节抛给用户 */
const NO_CLI_MESSAGE =
  '未检测到小云雀 CLI，也没有找到可用的 npx：请在本机安装 Node.js，或在「设置 → 接入」里点「安装小云雀 CLI」后重启应用';

function fileExists(file: string): boolean {
  if (!file) return false;
  try {
    return fs.existsSync(file);
  } catch {
    // 权限受限或盘符已断开的路径按「不存在」处理
    return false;
  }
}

/** 目录名自然序比较：v22.9.0 要排在 v22.10.0 之前，纯字符串排序会反过来 */
function naturalCompare(a: string, b: string): number {
  const sa = a.match(/\d+|\D+/g) || [];
  const sb = b.match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.max(sa.length, sb.length); i += 1) {
    const x = sa[i] ?? '';
    const y = sb[i] ?? '';
    if (/^\d/.test(x) && /^\d/.test(y)) {
      const diff = Number(x) - Number(y);
      if (diff) return diff;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** 版本化目录（v22.23.0 这类）按目录名倒序，视为从新到旧 */
function versionDirsDesc(root: string): string[] {
  if (!root) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && /^v?\d/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => naturalCompare(b, a));
}

/**
 * fnm / nvm-windows 的 Node 安装目录（新版本在前）。
 * 这两个版本管理器把全局 bin（含 pippit-tool-cli.cmd、npx.cmd）放在版本目录里，
 * 而应用进程的 PATH 往往不含它们——实测漏掉这里就会落到 spawn npx ENOENT。
 */
function versionedNodeDirs(): Array<{ dir: string; via: 'fnm' | 'nvm' }> {
  const roaming = process.env.APPDATA || '';
  const home = process.env.USERPROFILE || '';
  const out: Array<{ dir: string; via: 'fnm' | 'nvm' }> = [];
  const fnmRoot = roaming ? path.join(roaming, 'fnm', 'node-versions') : '';
  for (const name of versionDirsDesc(fnmRoot)) {
    out.push({ dir: path.join(fnmRoot, name, 'installation'), via: 'fnm' });
  }
  const nvmRoots = [
    roaming ? path.join(roaming, 'nvm') : '',
    home ? path.join(home, 'AppData', 'Roaming', 'nvm') : '',
  ];
  for (const root of nvmRoots) {
    for (const name of versionDirsDesc(root)) {
      out.push({ dir: path.join(root, name), via: 'nvm' });
    }
  }
  return out;
}

/** 除 detectLocalTools 之外再补的已知落点：PATH 里没有 node 时这些是唯一能找到 CLI 的地方 */
function extraCliCandidates(): Array<{ path: string; via: CliVia }> {
  const roaming = process.env.APPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  const out: Array<{ path: string; via: CliVia }> = [];
  const push = (file: string, via: CliVia) => {
    if (file) out.push({ path: file, via });
  };
  push(roaming ? path.join(roaming, 'npm', CLI_BIN) : '', 'path');
  push(programFiles ? path.join(programFiles, 'nodejs', CLI_BIN) : '', 'program-files');
  push(programFilesX86 ? path.join(programFilesX86, 'nodejs', CLI_BIN) : '', 'program-files');
  for (const { dir, via } of versionedNodeDirs()) push(path.join(dir, CLI_BIN), via);
  return out;
}

/** 从本地工具探测里取小云雀条目，保证「显示的状态」与「实际执行的目标」同源 */
function probe(): { path: string; via: CliVia } {
  const found = detectLocalTools().find((tool) => tool.id === 'xiaoyunque');
  if (found?.path) return { path: found.path, via: 'path' };
  // 原有候选优先，扩展落点只在它们都没命中时才用
  const extra = extraCliCandidates().find((candidate) => fileExists(candidate.path));
  if (extra) return { path: extra.path, via: extra.via };
  return { path: '', via: 'npx' };
}

/**
 * 解析 npx 的绝对路径。
 * PATH 里没有 npm 目录时直接 spawn('npx') 必然 ENOENT，所以优先给绝对路径；
 * 磁盘上确实找不到且 PATH 里也没有 npx 时返回空串，由调用方给出可读提示而不是制造一次失败。
 */
export function resolveNpx(): string {
  // 非 Windows 下 npx 是 PATH 里的无扩展名脚本，交给系统解析即可
  if (process.platform !== 'win32') return 'npx';
  const roaming = process.env.APPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  const candidates = [
    roaming ? path.join(roaming, 'npm', NPX_BIN) : '',
    programFiles ? path.join(programFiles, 'nodejs', NPX_BIN) : '',
    programFilesX86 ? path.join(programFilesX86, 'nodejs', NPX_BIN) : '',
    ...versionedNodeDirs().map(({ dir }) => path.join(dir, NPX_BIN)),
  ].filter(Boolean);
  const hit = candidates.find((candidate) => fileExists(candidate));
  if (hit) return hit;
  // 装在别的目录但确实进了 PATH：交给 cmd 解析，仍比空手 spawn 稳
  return commandAvailable('npx') ? 'npx' : '';
}

interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

/** 执行一条外部命令：统一超时、输出上限、取消与进程树清理 */
function execute(command: string, args: string[], options: ExecOptions = {}): Promise<RunCliResult> {
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
  const spec = resolveSpawnSpec(command, args);
  return new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (code: number, extraError = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (extraError) stderr += (stderr ? '\n' : '') + extraError;
      resolve({ code, stdout, stderr, truncated, command: `${command} ${args.join(' ')}`.trim() });
    };

    const killTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          // npx 会再拉子进程，只杀父进程会留下孤儿，必须按进程树杀
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill();
        }
      } catch {
        // 进程已退出
      }
    };

    timer = setTimeout(() => {
      killTree();
      finish(-1, `执行超时（${Math.round(timeoutMs / 1000)}s），已终止`);
    }, timeoutMs);

    const append = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      const text = chunk.toString('utf8');
      if (stdout.length + stderr.length >= OUTPUT_LIMIT) {
        truncated = true;
        return;
      }
      if (stream === 'stdout') stdout += text;
      else stderr += text;
      options.onOutput?.(text, stream);
    };

    child.stdout?.on('data', (chunk: Buffer) => append(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => append(chunk, 'stderr'));
    child.on('error', (err) => {
      const message = err.message || String(err);
      // ENOENT 是「找不到可执行文件」，对用户毫无意义，换成能照做的说法，原始信息留作括号补充
      if (/ENOENT/i.test(message)) {
        finish(
          -1,
          `无法启动外部命令「${command}」：本机可能没有安装 Node.js，或该命令不在 PATH 中（${message}）`,
        );
        return;
      }
      finish(-1, message);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));

    if (options.signal) {
      if (options.signal.aborted) {
        killTree();
        finish(-1, '已取消');
        return;
      }
      options.signal.addEventListener('abort', () => {
        killTree();
        finish(-1, '已取消');
      }, { once: true });
    }
  });
}

/**
 * 当前 CLI 状态。
 * 已找到可执行文件时顺手取一次 `--version`；未找到则不跑 npx（首次会很慢，状态查询不该卡住界面）。
 */
export async function cliStatus(): Promise<CliStatus> {
  const { path: binPath, via } = probe();
  const state = readState();
  const expected = String(state.version || '');
  if (!binPath) {
    return { found: false, path: '', via: 'npx', version: '', expected, drift: false };
  }
  const probeResult = await execute(binPath, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS });
  const version = probeResult.code === 0 ? probeResult.stdout.trim().split(/\r?\n/)[0].trim() : '';
  return {
    found: true,
    path: binPath,
    via,
    version,
    expected,
    drift: Boolean(version && expected && version !== expected),
  };
}

/**
 * 执行官方安装指令并记录版本。
 * 失败时把 stderr 尾部作为 Error.message 抛出，便于界面直接展示。
 */
export async function installCli(
  onLog?: (line: string) => void,
  signal?: AbortSignal,
): Promise<CliStatus> {
  const npx = resolveNpx();
  if (!npx) {
    throw new Error(
      '未检测到可用的 npx：请先在本机安装 Node.js，再点「安装小云雀 CLI」；若已安装，请重启应用让它读到最新的 PATH',
    );
  }
  const result = await execute(npx, ['--yes', `${CLI_PACKAGE}@latest`, 'install'], {
    timeoutMs: INSTALL_TIMEOUT_MS,
    signal,
    onOutput: (chunk) => onLog?.(chunk.replace(/\r/g, '')),
  });
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-6).join(' / ');
    throw new Error(`小云雀 CLI 安装失败（退出码 ${result.code}）${tail ? `：${tail}` : ''}`);
  }
  const status = await cliStatus();
  if (status.found) {
    writeState({ version: status.version, installedAt: new Date().toISOString(), path: status.path });
  }
  return { ...status, expected: status.version || status.expected };
}

/** 允许从画布节点直接执行的命令：默认只放小云雀系与常见媒体工具，避免变成任意命令执行入口 */
const ALLOWED_COMMANDS = ['pippit-tool-cli', 'pippit', 'npx', 'ffmpeg'];

function isAllowed(command: string): boolean {
  const base = path.basename(command).toLowerCase().replace(/\.(cmd|bat|exe)$/, '');
  return ALLOWED_COMMANDS.includes(base);
}

/**
 * 执行小云雀 CLI 子命令。
 * 未安装时回退 `npx --yes @pippit-dev/cli@latest <args>`，首次会慢（要下载包），之后走缓存。
 * options.command 为空表示走小云雀 CLI；显式指定时必须在白名单内。
 */
export async function runCli(
  argsString: string,
  options: {
    command?: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  } = {},
): Promise<RunCliResult> {
  const args = tokenizeArgs(String(argsString || ''));
  const explicit = String(options.command || '').trim();
  if (explicit && !isAllowed(explicit)) {
    return {
      code: -1,
      stdout: '',
      stderr: `命令不在白名单内：${explicit}（允许：${ALLOWED_COMMANDS.join(' / ')}）`,
      truncated: false,
      command: explicit,
    };
  }
  if (explicit) {
    return execute(explicit, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onOutput: (chunk) => options.onOutput?.(chunk),
    });
  }
  const { path: binPath } = probe();
  if (binPath) {
    return execute(binPath, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onOutput: (chunk) => options.onOutput?.(chunk),
    });
  }
  // 未安装时回退 npx：必须用解析到的绝对路径，PATH 里没有 node 时裸 'npx' 会 spawn ENOENT
  const npx = resolveNpx();
  if (!npx) {
    return { code: -1, stdout: '', stderr: NO_CLI_MESSAGE, truncated: false, command: '' };
  }
  return execute(npx, ['--yes', `${CLI_PACKAGE}@latest`, ...args], {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onOutput: (chunk) => options.onOutput?.(chunk),
  });
}
