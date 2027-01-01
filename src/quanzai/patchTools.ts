import path from 'node:path';
import { applyPatch, type PatchVfs } from '../shared/applyPatch.js';
import type { AgentTool } from '../tools/types.js';
import { diffStat, type PatchEntry, type PatchQueue } from './patchQueue.js';

/** 这些工具原本会直接落盘，必须改成「入队待审」 */
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'create_file', 'apply_patch']);

type EditResult = { ok: true; content: string } | { ok: false; error: string };

/** 与 edit_file 原语义对齐：old_string 必须命中，多条命中需显式 replace_all */
export function applyEdit(before: string, oldStr: string, newStr: string, replaceAll: boolean): EditResult {
  if (!oldStr) return { ok: false, error: 'old_string 不能为空。' };
  const first = before.indexOf(oldStr);
  if (first < 0) return { ok: false, error: '未找到要替换的原文（old_string 必须与文件内容完全一致，含缩进）。' };
  if (!replaceAll) {
    const second = before.indexOf(oldStr, first + oldStr.length);
    if (second >= 0) {
      return { ok: false, error: '原文在文件中出现多次，不唯一；请提供更长的上下文，或设置 replace_all。' };
    }
    return { ok: true, content: `${before.slice(0, first)}${newStr}${before.slice(first + oldStr.length)}` };
  }
  return { ok: true, content: before.split(oldStr).join(newStr) };
}

function receipt(entry: PatchEntry): string {
  const stat = diffStat(entry.diff);
  return `已暂存补丁 ${entry.id}：${entry.relPath}（+${stat.added} -${stat.removed}）。文件尚未落盘，等用户在右侧补丁面板点「接受」后才写入。`;
}

/**
 * 把写入类工具换成入队版本：schema 保持不变，模型看到的协议完全一致，
 * 区别只在于「执行」变成「暂存」——这是全崽先审后写的基础。
 *
 * apply_patch 是多文件操作，先在内存 overlay 上跑完整段补丁，
 * 只有每一段都成功才统一入队，避免「前两个文件暂存了、第三个文件语法错」的半截状态。
 */
export function withPatchQueue(tools: AgentTool[], queue: PatchQueue): AgentTool[] {
  return tools.map((tool) => {
    const name = tool.schema.function.name;
    if (!WRITE_TOOLS.has(name)) return tool;

    return {
      schema: tool.schema,
      risk: tool.risk,
      async run(args, ctx): Promise<string> {
        if (name === 'apply_patch') return stagePatch(String(args.patch ?? ''), queue);

        const rel = String(args.path ?? '').trim();
        if (!rel) return '缺少目标文件路径参数，未暂存任何修改。';
        const abs = path.resolve(ctx.root, rel);
        const known = queue.contentOf(abs);

        if (name === 'edit_file') {
          const edited = applyEdit(
            known ?? '',
            String(args.old_string ?? ''),
            String(args.new_string ?? ''),
            Boolean(args.replace_all),
          );
          if (!edited.ok) return edited.error;
          return receipt(queue.stageWrite(abs, edited.content));
        }

        const content = args.content;
        if (typeof content !== 'string') return '缺少写入内容参数，未暂存任何修改。';
        return receipt(queue.stageWrite(abs, content));
      },
    };
  });
}

/** 先把整段补丁在 overlay 上跑完，全部成功后才写进队列 */
function stagePatch(text: string, queue: PatchQueue): string {
  if (!text.trim()) return '补丁内容为空，未暂存任何修改。';
  const overlay = new Map<string, string | null>();
  const vfs: PatchVfs = {
    read: (abs) => (overlay.has(abs) ? (overlay.get(abs) ?? null) : queue.contentOf(abs)),
    write: (abs, content) => {
      overlay.set(abs, content);
    },
    remove: (abs) => {
      overlay.set(abs, null);
    },
  };

  const result = applyPatch(text, vfs, (rel) => queue.resolveTarget(rel));
  if (!result.ok) return `${result.error}\n未暂存任何修改（整段补丁是原子的）。`;

  const lines: string[] = [];
  for (const [abs, content] of overlay) {
    const entry = content === null ? queue.stageDelete(abs) : queue.stageWrite(abs, content);
    lines.push(receipt(entry));
  }
  if (!lines.length) return '补丁里没有产生任何文件变化。';
  return lines.join('\n');
}

