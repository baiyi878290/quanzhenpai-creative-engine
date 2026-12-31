import fs from 'node:fs';
import path from 'node:path';
import { readRoleBody, resolvePackPath, roleSummary, type Pack } from '../pack/loader.js';
import { execCommand } from './shell.js';
import type { AgentTool, ToolContext } from './types.js';

const KNOWLEDGE_DIRS = ['references', 'checklists', 'agents'];
export const ALLOWED_SCRIPTS = new Set([
  'qc_assert.py',
  'calc_cost.py',
  'check_consistency.py',
  'check_golden.py',
  'check_translation.py',
  'assert_shot.py',
  'evaluate_project.py',
  'measure_shots.py',
]);

function needPack(ctx: ToolContext): Pack {
  if (!ctx.pack) throw new Error('当前未挂载剧组资产包，请用 --pack <目录> 指定。');
  return ctx.pack;
}

export const listRolesTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'list_roles',
      description: '列出剧组全部角色（id / 花名 / 职责）。派活前先查，用返回的 id 调 load_role。',
      parameters: { type: 'object', properties: {} },
    },
  },
  async run(_args, ctx) {
    const pack = needPack(ctx);
    return `${pack.displayName} v${pack.version}，共 ${pack.roles.length} 个角色：\n${roleSummary(pack)}`;
  },
};

export const loadRoleTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'load_role',
      description: '读取某个角色的完整定义（职责、标准、产出格式、禁止事项）。',
      parameters: {
        type: 'object',
        properties: { role_id: { type: 'string', description: '角色 id，如 head-writer' } },
        required: ['role_id'],
      },
    },
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    const id = String(args.role_id ?? '');
    const body = readRoleBody(pack, id, 8000);
    if (!body) {
      const known = pack.roles.slice(0, 10).map((r) => r.id).join(', ');
      return `没有该角色：${id}。可用示例：${known} …（完整列表用 list_roles）`;
    }
    return body;
  },
};

export const readKnowledgeTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'read_knowledge',
      description:
        '读取专家包内的规范文件（references/、checklists/、agents/ 下）。大文件请用 offset/limit 分段读。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对包根目录的路径，如 references/hard-rules.md' },
          offset: { type: 'number', description: '起始行，从 0 开始' },
          limit: { type: 'number', description: '读取行数，默认 200，最大 600' },
        },
        required: ['path'],
      },
    },
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    const rel = String(args.path ?? '').replace(/\\/g, '/');
    if (!KNOWLEDGE_DIRS.some((d) => rel.startsWith(`${d}/`))) {
      return `只能读取 ${KNOWLEDGE_DIRS.join(' / ')} 下的文件。`;
    }
    const abs = resolvePackPath(pack, rel);
    if (!fs.existsSync(abs)) return `文件不存在：${rel}`;

    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const offset = Math.max(0, Number(args.offset ?? 0) || 0);
    const limit = Math.min(600, Math.max(1, Number(args.limit ?? 200) || 200));
    const body = lines
      .slice(offset, offset + limit)
      .map((line, i) => `${offset + i + 1}\t${line}`)
      .join('\n');
    const more =
      offset + limit < lines.length ? `\n...(共 ${lines.length} 行，可 offset=${offset + limit} 继续读)` : '';
    return body + more;
  },
};

export const searchKnowledgeTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description: '在专家包的知识库里按关键词检索，返回 文件:行号:内容，用于定位该查哪份规范。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '关键词或正则' },
          scope: { type: 'string', description: '限定目录，默认 references' },
        },
        required: ['keyword'],
      },
    },
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    const keyword = String(args.keyword ?? '').trim();
    if (!keyword) return '缺少 keyword。';
    const scope = String(args.scope ?? 'references').replace(/\\/g, '/');
    const start = resolvePackPath(pack, scope);
    if (!fs.existsSync(start)) return `目录不存在：${scope}`;

    let regex: RegExp;
    try {
      regex = new RegExp(keyword, 'i');
    } catch {
      return '关键词不是合法正则。';
    }

    const hits: string[] = [];
    let scanned = 0;
    const walk = (dir: string): void => {
      if (hits.length >= 40 || scanned >= 800) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (hits.length >= 40 || scanned >= 800) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.md')) continue;
        scanned++;
        let text: string;
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 40; i++) {
          if (regex.test(lines[i])) {
            const rel = path.relative(pack.root, full).split(path.sep).join('/');
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
          }
        }
      }
    };
    walk(start);

    if (hits.length === 0) return `未在 ${scope} 找到 "${keyword}"（已扫描 ${scanned} 个文件）。`;
    return hits.join('\n') + (hits.length >= 40 ? '\n...(已截断，请缩小关键词)' : '');
  },
};

export const listInstinctsTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'list_instincts',
      description:
        '列出各岗位的本能响应规则（触发场景 / 首产物 / 优先级 / 拒绝条件）。接活前先判断该由谁主责，再用 load_role 读该岗完整定义。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选：按触发词或岗位名过滤，如「分镜」「调色」' },
          priority: { type: 'string', description: '可选：只列某个优先级，P0 / P1 / P2 / P3' },
        },
      },
    },
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    if (!pack.instincts.length) {
      return '该专家包没有本能矩阵（references/instinct-matrix.md 缺失或格式不符），只能退回用 list_roles。';
    }
    const keyword = String(args.keyword ?? '').trim();
    const priority = String(args.priority ?? '').trim().toUpperCase();
    const rows = pack.instincts.filter((item) => {
      if (priority && item.priority !== priority) return false;
      if (!keyword) return true;
      return [item.id, item.name, item.trigger, item.first].some((value) => value.includes(keyword));
    });
    if (!rows.length) {
      return `没有匹配的岗位（keyword=${keyword || '空'}，priority=${priority || '全部'}）。`;
    }
    const body = rows
      .map((r) => `${r.id}\t${r.name}\t${r.priority}\t触发:${r.trigger}\t首产物:${r.first}\t拒绝:${r.refuse}`)
      .join('\n');
    return `${pack.displayName} v${pack.version} 本能矩阵 ${rows.length}/${pack.instincts.length} 条：\n${body}`;
  },
};

export const listEngineCapabilitiesTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'list_engine_capabilities',
      description:
        '列出引擎能力索引（能力名 / 对应工具 / 主责岗位 / 调用前置 / 失败退回）。用户说的是一件"引擎动作"（导出成片、批量生图、建时间线）而不是一个专业问题时，先查这里，确认该动哪个工具、缺什么条件不能动。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选：按能力名、触发词或工具名过滤，如「导出」「生图」「timeline」' },
          role_id: { type: 'string', description: '可选：只看某岗位主责的能力，如 editing-director' },
        },
      },
    },
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    const caps = pack.engineCapabilities ?? [];
    if (!caps.length) {
      return '该专家包没有引擎能力索引（references/engine-capability-index.md 缺失或格式不符），只能退回用 list_roles / list_instincts。';
    }
    const keyword = String(args.keyword ?? '').trim();
    const roleId = String(args.role_id ?? '').trim();
    const rows = caps.filter((item) => {
      if (roleId && item.roleId !== roleId) return false;
      if (!keyword) return true;
      return [item.id, item.name, ...item.triggers, ...item.tools].some((value) => value.includes(keyword));
    });
    if (!rows.length) {
      return `没有匹配的引擎能力（keyword=${keyword || '空'}，role=${roleId || '全部'}）。`;
    }
    const body = rows
      .map((r) => `${r.id}\t${r.name}\t工具:${r.tools.join('/') || '—'}\t主责:${r.roleId || '—'}\t前置:${r.precheck}\t退回:${r.fallback}`)
      .join('\n');
    return `${pack.displayName} v${pack.version} 引擎能力 ${rows.length}/${caps.length} 条：\n${body}`;
  },
};

export const runPackScriptTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'run_pack_script',
      description:
        '执行专家包自带脚本：qc_assert.py（质检断言）、calc_cost.py（成本估算）、check_consistency.py（口径校验）等。返回退出码与输出。',
      parameters: {
        type: 'object',
        properties: {
          script: { type: 'string', description: '脚本文件名，如 qc_assert.py' },
          args: { type: 'string', description: '命令行参数，如 --segments 3 --duration 18' },
        },
        required: ['script'],
      },
    },
  },
  risk(args) {
    return `运行剧组脚本 ${args.script}`;
  },
  async run(args, ctx) {
    const pack = needPack(ctx);
    const script = String(args.script ?? '');
    if (!ALLOWED_SCRIPTS.has(script)) {
      return `不允许执行该脚本。可用：${[...ALLOWED_SCRIPTS].join(', ')}`;
    }
    const file = path.join(pack.root, 'scripts', script);
    if (!fs.existsSync(file)) return `脚本不存在：scripts/${script}`;
    const extra = String(args.args ?? '').trim();
    const command = `python "${file}"${extra ? ` ${extra}` : ''}`;
    const res = await execCommand(pack.root, command, 180_000);
    if (res.timedOut) return `脚本超时。\n${res.output}`;
    return `exit=${res.code ?? 'null'}\n${res.output}`;
  },
};
