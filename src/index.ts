import process from 'node:process';
import { loadConfig, type CliFlags } from './config.js';
import { Approval } from './safety.js';
import { toolsFor } from './tools/index.js';
import { loadPack } from './pack/loader.js';
import { c, createIO } from './tui.js';
import { runAgent } from './agent/agent.js';
import { runOrchestrated } from './agent/orchestrator.js';
import { detectVerifyCommand } from './agent/verify.js';
import { buildRepoMap } from './context/repoMap.js';
import type { ToolContext } from './tools/types.js';

const VERSION = '0.1.0';
const BOOL_FLAGS = new Set(['yes', 'single', 'help', 'readonly', 'version', 'no-verify']);

function parseArgs(argv: string[]): { flags: Record<string, string | boolean>; task: string } {
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (BOOL_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }

  return { flags, task: rest.join(' ').trim() };
}

function asString(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function printHelp(): void {
  console.log(`全帧引擎 QuanFrame ${VERSION} — 多 Agent 编排的编码 Agent

用法：
  mcodex                       进入交互式会话
  mcodex "修复登录页的报错"      直接执行一个任务

选项：
  --model <name>       模型名，默认取 AGENT_MODEL
  --workspace <dir>    工作区根目录，默认当前目录
  --max-turns <n>      单个 Agent 最大轮次，默认 20
  --parallel <n>       子 Agent 并发数，默认 1（串行，最安全）
  --single             不走多 Agent 编排，只跑单个 Agent
  --verify <cmd>       指定验证命令，Agent 改完后自动跑，失败自动交回模型修复
  --no-verify          关闭自动验证（默认从 package.json 的 test 脚本自动探测）
  --repair-rounds <n>  验证失败后的最大修复轮次，默认 2
  --pack <dir>         挂载剧组专家包（含 .codebuddy-plugin/plugin.json 的目录）
  --yes                自动批准所有工具操作
  --readonly           只读模式，禁止一切修改
  --help / --version

环境变量：
  AGENT_API_KEY / AGENT_BASE_URL / AGENT_MODEL
  AGENT_APPROVAL=ask|auto|readonly
  AGENT_MAX_OUTPUT / AGENT_MAX_TURNS / AGENT_PARALLEL / AGENT_TEMPERATURE`);
}

async function main(): Promise<void> {
  const { flags, task } = parseArgs(process.argv.slice(2));

  if (flags.help) {
    printHelp();
    return;
  }
  if (flags.version) {
    console.log(VERSION);
    return;
  }

  const cli: CliFlags = {
    model: asString(flags.model),
    workspace: asString(flags.workspace),
    maxturns: asString(flags['max-turns']),
    parallel: asString(flags.parallel),
    approval: asString(flags.approval),
    yes: Boolean(flags.yes),
    readonly: Boolean(flags.readonly),
  };

  const cfg = loadConfig(cli);
  const io = createIO();

  // 验证命令优先级：--no-verify > --verify > 环境变量 > package.json 自动探测
  const explicitVerify = asString(flags.verify) ?? process.env.AGENT_VERIFY ?? null;
  if (flags['no-verify']) {
    cfg.verifyCommand = null;
  } else if (explicitVerify && explicitVerify !== 'off') {
    cfg.verifyCommand = explicitVerify;
  } else if (explicitVerify === 'off') {
    cfg.verifyCommand = null;
  } else {
    cfg.verifyCommand = detectVerifyCommand(cfg.workspace);
  }
  cfg.repairRounds = Math.min(
    5,
    Math.max(0, Number(asString(flags['repair-rounds']) ?? process.env.AGENT_REPAIR_ROUNDS ?? 2) || 0),
  );

  if (!cfg.apiKey) {
    io.print(c.red('缺少 API Key。请设置环境变量 AGENT_API_KEY，或在当前目录创建 .env（参考 .env.example）。'));
    io.close();
    return;
  }

  const approval = new Approval(cfg.approval, io.ask);

  // 挂载剧组专家包（可选）
  const packDir = asString(flags.pack) ?? process.env.AGENT_PACK ?? null;
  const pack = packDir ? loadPack(packDir) : null;
  if (packDir && !pack) {
    io.print(c.red(`专家包加载失败：${packDir}（未找到 .codebuddy-plugin/plugin.json）`));
  }
  const tools = toolsFor(pack);

  const ctx: ToolContext = {
    root: cfg.workspace,
    approval,
    readOnly: cfg.approval === 'readonly',
    maxOutput: cfg.maxOutput,
    pack,
  };

  const repoMap = buildRepoMap(cfg.workspace);

  io.print(
    `${c.bold(c.magenta('全帧引擎'))} ${c.dim(VERSION)}  ${c.dim('model=')}${cfg.model}  ` +
      `${c.dim('dir=')}${cfg.workspace}  ${c.dim('approval=')}${cfg.approval}  ` +
      `${c.dim('parallel=')}${cfg.concurrency}  ` +
      `${c.dim('verify=')}${cfg.verifyCommand ?? 'off'}`,
  );

  const verify = cfg.verifyCommand ? { command: cfg.verifyCommand, rounds: cfg.repairRounds } : null;

  if (pack) {
    io.print(c.dim(`pack=${pack.displayName} v${pack.version}（${pack.roles.length} 个角色，可用 list_roles 查看）`));
  }

  const runOnce = async (input: string): Promise<void> => {
    try {
      if (flags.single) {
        const res = await runAgent({
          cfg,
          io,
          ctx,
          tools,
          role: '编码 Agent',
          task: input,
          repoMap,
          verify,
        });
        io.print(res.ok ? c.green(`\n  ✓ 完成（${res.turns} 轮 / ${res.toolCount} 次工具调用）`) : c.red(`\n  ✗ ${res.text}`));
      } else {
        await runOrchestrated({ cfg, io, ctx, tools, repoMap, task: input, verify });
      }
    } catch (err) {
      io.print(c.red(`\n执行失败：${(err as Error).message}`));
    }
  };

  if (task) {
    await runOnce(task);
    io.close();
    return;
  }

  io.print(c.dim('输入任务开始，/help 查看帮助，exit 退出。'));
  for (;;) {
    const input = (await io.ask(c.bold('\n› '))).trim();
    if (!input) continue;
    if (input === 'exit' || input === 'quit' || input === ':q') break;
    if (input === '/help') {
      printHelp();
      continue;
    }
    await runOnce(input);
  }
  io.close();
}

main().catch((err) => {
  console.error(`\n致命错误：${(err as Error).stack ?? err}`);
  process.exit(1);
});
