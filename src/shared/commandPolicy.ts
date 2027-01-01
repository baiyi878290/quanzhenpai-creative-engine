/**
 * 命令白名单（全崽专用）
 *
 * 边界先写清楚，避免被当成「沙箱」：
 *  - 它挡的是**明显危险**的命令（删盘、改远端、外网下载执行、写盘重定向、命令替换），
 *    以及不在白名单里的首词；
 *  - 它**不承诺**对抗刻意混淆（例如把路径拼成变量再执行）。真正的系统级隔离在后续阶段做，
 *    在那之前不要把这里当成安全边界，只当成一道默认拒绝的闸门。
 *
 * 判定顺序：危险模式 → 命令替换/重定向 → 拆段 → 每段首词必须命中白名单。
 */

export type RiskKind = 'delete' | 'remote' | 'download' | 'redirect' | 'subshell' | 'unknown';

const DANGER_RULES: Array<{ re: RegExp; kind: RiskKind; reason: string }> = [
  { re: /\brm\s+-[a-z]*[rf]/i, kind: 'delete', reason: '递归或强制删除' },
  { re: /\b(del|erase|rmdir|rd)\b[^\n]*\/(s|q)/i, kind: 'delete', reason: 'Windows 递归删除' },
  { re: /\bmkfs(\.\w+)?\b|\bdd\s+if=/i, kind: 'delete', reason: '格式化或裸写设备' },
  { re: /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--|rebase|filter-branch)\b/i, kind: 'remote', reason: '改写远端或丢弃本地改动' },
  { re: /\b(npm|pnpm|yarn)\s+(publish|unpublish)\b/i, kind: 'remote', reason: '发布包到远端' },
  { re: /\b(curl|wget|iwr|Invoke-WebRequest|Invoke-Expression|scp|ssh|nc|telnet)\b/i, kind: 'download', reason: '外网下载或远程执行' },
  { re: /\b(shutdown|reboot|taskkill|Stop-Process|killall|pkill)\b/i, kind: 'delete', reason: '关机或杀进程' },
  { re: /\b(node|python|python3|py|perl|ruby|php|deno|bun)\b[^\n]*\s-[ecp]\b/i, kind: 'subshell', reason: '内联执行代码（可绕过文件审批直接写盘）' },
  { re: /:\s*\(\s*\)\s*\{/, kind: 'subshell', reason: 'fork 炸弹特征' },
];

const SHELL_WRITE = /(^|[^0-9])>>?|<\(|\$\(|`/;

/** 去掉单引号片段再判重定向：单引号里的 > 或 () 不会真的生效，没必要误杀 */
function stripSingleQuoted(text: string): string {
  return text.replace(/'[^']*'/g, "''");
}

/** 白名单首词：只读查看、检索、git 只读子命令、以及各语言的项目工具链 */
const ALLOW_FIRST = new Set([
  // 只读 / 查看
  'ls', 'dir', 'pwd', 'cd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'where', 'which',
  'get-childitem', 'get-content', 'test-path', 'sort', 'uniq', 'stat', 'tree', 'du', 'df',
  // 检索
  'rg', 'grep', 'find', 'fd', 'ag',
  // 项目工具链（跑测试/构建/类型检查用）
  'node', 'npm', 'pnpm', 'yarn', 'npx', 'tsc', 'tsx', 'esbuild', 'vite',
  'python', 'python3', 'py', 'pytest', 'pip', 'pip3', 'tox', 'poetry',
  'go', 'gofmt', 'cargo', 'rustc', 'rustup',
  'mvn', 'gradle', 'gradlew', 'gradlew.bat', 'java', 'javac', 'kotlinc',
  'dotnet', 'nuget', 'msbuild',
  'php', 'composer', 'ruby', 'bundle', 'rake', 'gem',
  'swift', 'swiftc', 'dart', 'flutter', 'mix', 'elixir', 'sbt', 'scala',
  'make', 'cmake', 'ctest', 'gcc', 'g++', 'clang', 'clang++', 'ninja',
  // 版本与诊断
  'git',
]);

/** git 只允许只读子命令，写操作必须在白名单外显式放开 */
const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'branch', 'remote', 'rev-parse', 'ls-files', 'blame', 'describe']);

export interface CommandPolicyOptions {
  /** 追加允许的首词（项目自有工具） */
  extraAllow?: string[];
  /** 允许写盘重定向，默认 false */
  allowRedirection?: boolean;
}

export interface PolicyDecision {
  allow: boolean;
  reason: string;
  /** 拆分后的每一段命令，便于定位是哪一段被拒 */
  segments: string[];
}

/** 按 `;` `|` `&&` `||` 拆段，引号内的分隔符不算 */
export function splitSegments(command: string): string[] {
  const text = String(command ?? '');
  const out: string[] = [];
  let buf = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '&' && text[i + 1] === '&') {
      out.push(buf);
      buf = '';
      i++;
      continue;
    }
    if (ch === '|' && text[i + 1] === '|') {
      out.push(buf);
      buf = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|') {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out.map((item) => item.trim()).filter(Boolean);
}

function firstWord(segment: string): string {
  const match = /^[^\s]+/.exec(segment.trim());
  if (!match) return '';
  return match[0].replace(/^["']|["']$/g, '').toLowerCase();
}

/** 判定一条命令能否执行；宁可错杀，也不要放过删库类命令 */
export function checkCommand(command: string, opts: CommandPolicyOptions = {}): PolicyDecision {
  const text = String(command ?? '').trim();
  const segments = splitSegments(text);
  if (!text) return { allow: false, reason: '命令为空', segments };

  for (const rule of DANGER_RULES) {
    if (rule.re.test(text)) return { allow: false, reason: `命中危险模式：${rule.reason}`, segments };
  }

  if (!opts.allowRedirection && SHELL_WRITE.test(stripSingleQuoted(text))) {
    return { allow: false, reason: '不允许重定向、管道写盘或命令替换（会造成绕过审批的写入）', segments };
  }

  const extra = new Set((opts.extraAllow ?? []).map((word) => word.toLowerCase()));
  for (const segment of segments) {
    const word = firstWord(segment);
    if (!word) return { allow: false, reason: '存在空命令段', segments };
    if (!ALLOW_FIRST.has(word) && !extra.has(word)) {
      return { allow: false, reason: `不在白名单里的命令：${word}`, segments };
    }
    if (word === 'git') {
      const sub = (segment.split(/\s+/)[1] ?? '').toLowerCase();
      if (!GIT_READ_ONLY.has(sub)) {
        return { allow: false, reason: `git ${sub || '(无子命令)'} 不属于只读子命令`, segments };
      }
    }
  }

  return { allow: true, reason: '全部命令段都在白名单内', segments };
}

/** 拼给模型看的提示：被拒时告诉它可以用什么，别一直撞墙 */
export function policyHint(): string {
  return [
    '当前环境的 shell 走白名单：只允许查看类命令（ls/cat/grep/rg…）、只读 git 子命令',
    '（status/diff/log/show…），以及项目工具链（npm test、pytest、go test、cargo test、mvn/gradle、',
    'dotnet test、bundle exec rspec…）。写文件请用 write_file / edit_file / apply_patch，',
    '不要用 > 重定向。',
  ].join('');
}
