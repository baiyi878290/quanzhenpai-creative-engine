/**
 * 语言 / 项目类型探测
 *
 * 全崽与全帧引擎共用这一张表：少一个地方维护，就少一次「两边判断不一致」。
 * 每个语言给三类信息：
 *  - markers：命中任一即认为属于该语言（普通文件名、`*.ext` 后缀、目录名都支持）
 *  - verify：该语言下最通用的验证命令（拿不准就返回 null，宁可没有也不给错命令）
 *  - label：中文名，UI 上直接显示
 *
 * 判断顺序即 LANGUAGES 顺序：越靠前的语言越「主」，验证命令按这个顺序取第一条。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface DetectContext {
  root: string;
  has(rel: string): boolean;
  text(rel: string): string | null;
}

export interface LanguageSpec {
  kind: string;
  label: string;
  markers: string[];
  verify?: (ctx: DetectContext) => string | null;
}

/** Node 项目里 npm 脚本的读取口径统一走这里，避免各处重复解析 package.json */
function npmScript(ctx: DetectContext, name: string): string | null {
  const raw = ctx.text('package.json');
  if (!raw) return null;
  try {
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    const value = pkg.scripts?.[name];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function gradleCommand(ctx: DetectContext): string {
  const wrapper = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  return ctx.has(process.platform === 'win32' ? 'gradlew.bat' : 'gradlew') ? `${wrapper} test` : 'gradle test';
}

export const LANGUAGES: LanguageSpec[] = [
  {
    kind: 'node',
    label: 'Node / 前端',
    markers: ['package.json'],
    verify: (ctx) => (npmScript(ctx, 'test') ? 'npm test' : null),
  },
  {
    kind: 'python',
    label: 'Python',
    markers: ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'],
    verify: (ctx) => {
      const pyproject = ctx.text('pyproject.toml') ?? '';
      const looksPytest =
        ctx.has('pytest.ini') ||
        ctx.has('conftest.py') ||
        ctx.has('tox.ini') ||
        ctx.has('tests') ||
        pyproject.includes('[tool.pytest');
      return looksPytest ? 'pytest -q' : null;
    },
  },
  {
    kind: 'go',
    label: 'Go',
    markers: ['go.mod'],
    verify: () => 'go test ./...',
  },
  {
    kind: 'rust',
    label: 'Rust',
    markers: ['Cargo.toml'],
    verify: () => 'cargo test',
  },
  {
    kind: 'java',
    label: 'Java',
    markers: ['pom.xml', 'build.gradle'],
    verify: (ctx) => (ctx.has('pom.xml') ? 'mvn -q test' : gradleCommand(ctx)),
  },
  {
    kind: 'kotlin',
    label: 'Kotlin',
    markers: ['build.gradle.kts'],
    verify: (ctx) => gradleCommand(ctx),
  },
  {
    kind: 'csharp',
    label: 'C# / .NET',
    markers: ['*.csproj', '*.sln'],
    verify: () => 'dotnet test',
  },
  {
    kind: 'php',
    label: 'PHP',
    markers: ['composer.json'],
    verify: (ctx) => {
      if (ctx.has('vendor/bin/phpunit')) return 'vendor/bin/phpunit';
      const raw = ctx.text('composer.json') ?? '';
      return /"test"\s*:/.test(raw) ? 'composer test' : null;
    },
  },
  {
    kind: 'ruby',
    label: 'Ruby',
    markers: ['Gemfile'],
    verify: (ctx) => (ctx.has('spec') ? 'bundle exec rspec' : ctx.has('Rakefile') ? 'rake test' : null),
  },
  {
    kind: 'swift',
    label: 'Swift',
    markers: ['Package.swift'],
    verify: () => 'swift test',
  },
  {
    kind: 'dart',
    label: 'Dart / Flutter',
    markers: ['pubspec.yaml'],
    verify: (ctx) => ((ctx.text('pubspec.yaml') ?? '').includes('flutter:') ? 'flutter test' : 'dart test'),
  },
  {
    kind: 'cpp',
    label: 'C++',
    markers: ['CMakeLists.txt'],
    verify: (ctx) => (ctx.has(path.join('build', 'CMakeCache.txt')) ? 'ctest --output-on-failure' : null),
  },
  {
    kind: 'c',
    label: 'C',
    markers: ['Makefile'],
    verify: (ctx) => (/^test\s*:/m.test(ctx.text('Makefile') ?? '') ? 'make test' : null),
  },
  {
    kind: 'elixir',
    label: 'Elixir',
    markers: ['mix.exs'],
    verify: () => 'mix test',
  },
  {
    kind: 'scala',
    label: 'Scala',
    markers: ['build.sbt'],
    verify: () => 'sbt test',
  },
];

/** 建一个带缓存的探测上下文：一次探测里同一个目录只读一次 */
export function createDetectContext(root: string): DetectContext {
  const dirCache = new Map<string, string[]>();
  const textCache = new Map<string, string | null>();

  const entries = (dir: string): string[] => {
    const hit = dirCache.get(dir);
    if (hit) return hit;
    let list: string[] = [];
    try {
      list = fs.readdirSync(dir);
    } catch {
      list = [];
    }
    dirCache.set(dir, list);
    return list;
  };

  const hasFileOrDir = (abs: string): boolean => {
    try {
      return fs.statSync(abs).isFile() || fs.statSync(abs).isDirectory();
    } catch {
      return false;
    }
  };

  const has = (rel: string): boolean => {
    const normalized = rel.split('\\').join('/');
    if (normalized.startsWith('*.')) {
      const suffix = normalized.slice(1);
      // 带通配符的标记（如 *.csproj）在根目录与两层子目录里找，够覆盖常规工程布局
      const walk = (dir: string, depth: number): boolean => {
        if (depth < 0) return false;
        const names = entries(dir);
        if (names.some((name) => name.toLowerCase().endsWith(suffix.toLowerCase()))) return true;
        for (const name of names) {
          if (name.startsWith('.') || name === 'node_modules' || name === 'bin' || name === 'obj') continue;
          const child = path.join(dir, name);
          try {
            if (!fs.statSync(child).isDirectory()) continue;
          } catch {
            continue;
          }
          if (walk(child, depth - 1)) return true;
        }
        return false;
      };
      return walk(root, 2);
    }
    return hasFileOrDir(path.join(root, normalized));
  };

  const text = (rel: string): string | null => {
    if (textCache.has(rel)) return textCache.get(rel) ?? null;
    let value: string | null = null;
    try {
      value = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      value = null;
    }
    textCache.set(rel, value);
    return value;
  };

  return { root, has, text };
}

/** 返回命中的语言 kind，按 LANGUAGES 顺序去重 */
export function detectKinds(root: string, ctx: DetectContext = createDetectContext(root)): string[] {
  const kinds: string[] = [];
  for (const lang of LANGUAGES) {
    if (lang.markers.some((marker) => ctx.has(marker)) && !kinds.includes(lang.kind)) kinds.push(lang.kind);
  }
  return kinds;
}

export interface VerifyPlan {
  command: string;
  kind: string;
  label: string;
}

/** 按语言顺序找第一条可用的验证命令；找不到返回 null（不猜） */
export function detectVerify(root: string, ctx: DetectContext = createDetectContext(root)): VerifyPlan | null {
  for (const lang of LANGUAGES) {
    if (!lang.markers.some((marker) => ctx.has(marker))) continue;
    if (!lang.verify) continue;
    const command = lang.verify(ctx);
    if (command) return { command, kind: lang.kind, label: lang.label };
  }
  return null;
}

/** kind → 中文名，UI 展示用 */
export function labelOf(kind: string): string {
  return LANGUAGES.find((lang) => lang.kind === kind)?.label ?? kind;
}
