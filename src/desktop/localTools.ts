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
      if (!entry.isDirectory() || !namePattern.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      let files: string[];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const hit = files.find((file) => exePattern.test(file)) || '';
      if (hit) return path.join(dir, hit);
      // 有些安装包把主程序放到一层版本目录里
      for (const sub of files) {
        if (!/^app-|^v?\d/i.test(sub)) continue;
        const subDir = path.join(dir, sub);
        let subFiles: string[];
        try {
          subFiles = fs.readdirSync(subDir);
        } catch {
          continue;
        }
        const inner = subFiles.find((file) => exePattern.test(file));
        if (inner) return path.join(subDir, inner);
      }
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

/** 用 where 查命令，取第一条命中的可执行文件 */
function whereCommand(command: string): string {
  try {
    const out = execFileSync('where', [command], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const first = String(out || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return resolveExecutable(first || '');
  } catch {
    return '';
  }
}

function installRoots(): string[] {
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  const roots = [
    local && path.join(local, 'Programs'),
    local,
    roaming,
    process.env.ProgramFiles || '',
    process.env['ProgramFiles(x86)'] || '',
  ];
  return roots.filter(Boolean);
}

export function detectLocalTools(): LocalToolProbe[] {
  const pnpmBin = path.join(process.env.USERPROFILE || '', '.trae-cn', 'sdks', 'versions', 'node', 'current', 'pippit-tool-cli.cmd');
  const xyq = whereCommand('pippit-tool-cli') || (fs.existsSync(pnpmBin) ? pnpmBin : '');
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
      hint: xyq ? '已就绪' : '未找到 pippit-tool-cli，请先安装小云雀 CLI',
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
