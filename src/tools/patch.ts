import fs from 'node:fs';
import path from 'node:path';
import { resolveInRoot } from '../safety.js';
import { applyPatch, createJournal, patchReceipt, type PatchVfs } from '../shared/applyPatch.js';
import { truncate, type AgentTool } from './types.js';

const diskVfs: PatchVfs = {
  read: (abs) => {
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  },
  write: (abs, content) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  },
  remove: (abs) => {
    fs.rmSync(abs, { force: true });
  },
};

/**
 * 一次增删改多个文件的结构化补丁工具。
 *
 * 只按补丁里的路径逐个落盘，全程记账：任何一个文件失败就把已经写过的全部还原，
 * 磁盘回到调用前——不会留下「改了一半」的仓库。
 *
 * 注意：这个工具没有进 CORE_TOOLS，全崽通过 runtime 单独注入，
 * 避免改变全帧引擎既有 Agent 的工具清单。
 */
export const applyPatchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'apply_patch',
      description:
        '用一段统一补丁同时增删改多个文件。格式：*** Begin Patch 开头，' +
        '每个文件一段 *** Add File: 路径 / *** Update File: 路径 / *** Delete File: 路径，' +
        '新增行以 + 开头、删除行以 - 开头、未改动的上下文行以空格开头，最后 *** End Patch。' +
        '路径相对工作区根目录。任一段匹配不上会整体失败并回滚，不会留下半改状态。',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: '完整补丁文本' },
        },
        required: ['patch'],
      },
    },
  },
  risk(args) {
    const text = String(args.patch ?? '');
    const files = text.split('\n').filter((line) => /^\*\*\* (Add|Update|Delete) File: /.test(line)).length;
    return `应用补丁（${files} 个文件）`;
  },
  async run(args, ctx) {
    if (ctx.readOnly) return '只读模式：不允许应用补丁。';
    const text = String(args.patch ?? '');
    if (!text.trim()) return '补丁内容为空。';

    const journal = createJournal(diskVfs);
    const result = applyPatch(text, journal.vfs, (rel) => resolveInRoot(ctx.root, rel, 'rw'));
    if (!result.ok) {
      const reverted = journal.rollback();
      const tail = reverted.length ? `\n已回滚 ${reverted.length} 个文件，磁盘保持操作前的状态。` : '';
      return `${result.error}${tail}`;
    }
    journal.commit();
    return truncate(patchReceipt(result.results), ctx.maxOutput);
  },
};
