import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 本机工具探测
 *
 * 只读扫描常见安装位置，找出小云雀 CLI、libTV 与 TapNow 的可执行入口。
 * 不启动进程、不写入配置；接入动作由用户在界面上显式触发。
 */
export interface LocalToolProbe {
  id: 'xiaoyunque' | 'libtv' | 'tapnow';
  name: string;
  /** 找到的入口路径；空串表示未找到 */
  path: string;
  args: string;
  /** 未找到时给用户的可操作提示 */
  hint: string;
  /** 找到方式：path = 磁盘上的可执行文件；npx = 未安装，运行时用 npx 兜底 */
  via?: 'path' | 'npx';
}

/** 更新器、安装器目录里的 exe 不是应用本体，扫到也不能用 */
const SKIP_DIR = /(updat|install|pending|setup|crash|temp|cache|report)/i;
const SKIP_EXE = /(uninstall|updat|setup|install|crash|helper|report|redist|debug)/i;
/** 版本化目录：v / v1 / app-1.2 / 12.0 这类命名 */
const VERSION_SEG = /^(v$|v\d|app-|version|\d)/i;

interface ExeHit {
  file: string;
  /** 位于版本化子目录里，通常是真正的主程序；根目录那份多为升级器外壳 */
  versioned: boolean;
}

function collectExes(dir: string, exePattern: RegExp, depth: number, versioned: boolean, out: ExeHit[]): void {
  if (depth < 0) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile()) {
      if (exePattern.test(entry.name) && !SKIP_EXE.test(entry.name)) {
        out.push({ file: path.join(dir, entry.name), versioned });
      }
      continue;
    }
    if (!entry.isDirectory() || SKIP_DIR.test(entry.name)) continue;
    collectExes(path.join(dir, entry.name), exePattern, depth - 1, versioned || VERSION_SEG.test(entry.name), out);
  }
}

/** 在候选根目录下找名字匹配的文件夹，再取其内的可执行文件 */
function findExeIn(roots: string[], namePattern: RegExp, exePattern: RegExp): string {
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !namePattern.test(entry.name) || SKIP_DIR.test(entry.name)) continue;
      const hits: ExeHit[] = [];
      collectExes(path.join(root, entry.name), exePattern, 3, false, hits);
      if (!hits.length) continue;
      return (hits.find((hit) => hit.versioned) || hits[0]).file;
    }
  }
  return '';
}

/** where 命中的可能是不带扩展名的 sh 版 shim，补成 Windows 能直接执行的 .cmd/.exe */
function resolveExecutable(hit: string): string {
  if (!hit || path.extname(hit)) return hit;
  for (const ext of ['.cmd', '.exe', '.bat']) {
    const candidate = hit + ext;
    if (fs.existsSync(candidate)) return candidate;
  }
  return hit;
}

/** 命令是否可执行（供 MCP 预设标注依赖可用性） */
export function commandAvailable(command: string): boolean {
  return Boolean(whereCommand(command));
}

/** 用 where 查命令，取第一条命中的可执行文件 */
function whereCommand(command: string): string {
  try {
    // where 查不到时会往 stderr 打 "INFO: Could not find files..."，对用户是噪音，吞掉
    const out = execFileSync('where', [command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = String(out || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return resolveExecutable(first || '');
  } catch {
    return '';
  }
}

/** 本机存在的盘符根（C:–Z:），用来覆盖装在非系统盘的软件 */
function driveRoots(): string[] {
  const out: string[] = [];
  for (let code = 67; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(root)) out.push(root);
    } catch {
      // 光驱/断开的网络盘可能访问失败，跳过
    }
  }
  return out;
}

function installRoots(): string[] {
  const user = path.basename(process.env.USERPROFILE || '');
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  const roots = [
    local && path.join(local, 'Programs'),
    local,
    roaming,
    process.env.ProgramFiles || '',
    process.env['ProgramFiles(x86)'] || '',
  ];
  // 软件不一定装在系统盘：其他盘的 Program Files 与用户 AppData 也要扫
  for (const drive of driveRoots()) {
    roots.push(path.join(drive, 'Program Files'), path.join(drive, 'Program Files (x86)'));
    if (user) {
      roots.push(
        path.join(drive, 'Users', user, 'AppData', 'Local', 'Programs'),
        path.join(drive, 'Users', user, 'AppData', 'Local'),
        path.join(drive, 'Users', user, 'AppData', 'Roaming'),
      );
    }
    roots.push(drive);
  }
  return Array.from(new Set(roots.filter(Boolean)));
}

export function detectLocalTools(): LocalToolProbe[] {
  // 官方安装走 npx @pippit-dev/cli@latest install，落点通常是 npm 全局 bin；
  // 只认 where 与 trae 目录会漏掉它，所以这里按优先级把已知位置都试一遍
  const xyqCandidates = [
    whereCommand('pippit-tool-cli'),
    whereCommand('pippit'),
    path.join(process.env.APPDATA || '', 'npm', 'pippit-tool-cli.cmd'),
    path.join(process.env.USERPROFILE || '', '.trae-cn', 'sdks', 'versions', 'node', 'current', 'pippit-tool-cli.cmd'),
  ].filter(Boolean);
  const xyq = xyqCandidates.find((candidate) => fs.existsSync(candidate)) || '';
  const roots = installRoots();
  const libtv = findExeIn(roots, /^libtv/i, /^libtv.*\.exe$/i);
  const tapnow = findExeIn(roots, /^tapnow/i, /^tapnow.*\.exe$/i);

  return [
    {
      id: 'xiaoyunque',
      name: '小云雀',
      path: xyq,
      // {{input}} 会被拆成一整行参数，助手下发的任意子命令都能直接透传
      args: '{{input}}',
      // 没装时也给出可执行的下一步：主进程会用 npx 兜底运行，或由用户点「安装 CLI」
      via: xyq ? 'path' : 'npx',
      hint: xyq ? '已就绪' : '未找到 pippit-tool-cli，可运行 npx @pippit-dev/cli@latest install，或点「安装 CLI」',
    },
    {
      id: 'libtv',
      name: 'libTV',
      path: libtv,
      args: '{{input}}',
      hint: libtv ? '已就绪（启动与传参级）' : '未找到 LibTV.exe，可在「扩展接入」里手动填写可执行文件路径',
    },
    {
      id: 'tapnow',
      name: 'TapNow',
      path: tapnow,
      args: '{{input}}',
      hint: tapnow ? '已就绪（启动与传参级）' : '未找到 TapNow.exe，可在「扩展接入」里手动填写可执行文件路径',
    },
  ];
}
