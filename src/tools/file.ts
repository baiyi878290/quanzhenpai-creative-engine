/**
 * 文件操作工具（带写前快照与回滚）
 *
 * 破坏性操作（删除/移动/重命名/覆盖复制）都会先把目标复制到备份目录并记 manifest，
 * 之后可以用 runId 整体回滚。作用域限制在 ctx.root 内，不允许跨出工作区。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FileRollback } from '../desktop/rollback.js';
import type { DesktopAudit } from '../desktop/audit.js';
import type { AgentTool, ToolContext } from './types.js';

function inside(root: string, target: string): boolean {
  const resolved = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return resolved === normalizedRoot || resolved.startsWith(`${normalizedRoot}${path.sep}`);
}

function newRunId(): string {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function createFileTools(rollback: FileRollback, audit?: DesktopAudit): AgentTool[] {
  const tool: AgentTool = {
    schema: {
      type: 'function',
      function: {
        name: 'computer_file',
        description: [
          '在工作区内做文件操作：move / copy / rename / delete / mkdir / rollback / backups。',
          'delete、move、rename 与覆盖复制之前会自动快照到备份目录，返回 runId。',
          '需要撤销时调用 op=rollback 并传 runId；op=backups 可查看有哪些可回滚的运行。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            op: { type: 'string', description: 'move / copy / rename / delete / mkdir / rollback / backups' },
            from: { type: 'string', description: '源路径（move/copy/rename/delete/mkdir 的目标）' },
            to: { type: 'string', description: '目标路径（move/copy/rename 需要）' },
            runId: { type: 'string', description: 'rollback 时使用的运行 id' },
          },
          required: ['op'],
        },
      },
    },
    risk: (args) => {
      const op = String((args as Record<string, unknown>)?.op ?? '');
      if (op === 'delete') return '将删除文件或目录（会先做快照，可用 runId 回滚）';
      if (op === 'move' || op === 'rename') return '将移动或重命名文件（会先做快照）';
      if (op === 'copy') return '将复制文件（覆盖已有文件时先做快照）';
      if (op === 'rollback') return '将按备份还原此前被删除/移动的文件';
      return null;
    },
    run: async (args, ctx: ToolContext) => {
      const op = String(args.op ?? '');
      const root = path.resolve(ctx.root ?? process.cwd());

      if (op === 'backups') {
        const runs = rollback.list();
        return runs.length ? runs.slice(-20).join('\n') : '没有可回滚的运行';
      }

      if (op === 'rollback') {
        const runId = String(args.runId ?? '');
        if (!runId) return '失败：rollback 需要 runId';
        const outcome = rollback.rollback(runId);
        audit?.record({ action: 'file.rollback', ok: outcome.ok, note: runId });
        return `${outcome.ok ? '回滚完成' : '回滚部分失败'}：\n${outcome.steps.join('\n')}`;
      }

      const from = String(args.from ?? '');
      if (!from) return '失败：需要 from';
      const source = path.resolve(root, from);
      if (!inside(root, source)) return `失败：${from} 不在工作区 ${root} 内`;
      const runId = newRunId();

      if (op === 'mkdir') {
        fs.mkdirSync(source, { recursive: true });
        rollback.append(runId, { op: 'mkdir', from: source, ts: new Date().toISOString() });
        audit?.record({ action: 'file.mkdir', ok: true, note: source, runId });
        return `已创建目录 ${source}（runId ${runId}）`;
      }

      if (!fs.existsSync(source)) return `失败：${from} 不存在`;

      if (op === 'delete') {
        const snapshot = rollback.backup(runId, source);
        rollback.append(runId, { op: 'delete', from: source, backup: snapshot.backup, isDir: snapshot.isDir, ts: new Date().toISOString() });
        fs.rmSync(source, { recursive: true, force: true });
        audit?.record({ action: 'file.delete', ok: true, note: source, runId });
        return `已删除 ${source}，快照在 ${runId}（可用 op=rollback 还原）`;
      }

      const to = String(args.to ?? '');
      if (!to) return `失败：${op} 需要 to`;
      const destination = path.resolve(root, to);
      if (!inside(root, destination)) return `失败：${to} 不在工作区 ${root} 内`;

      if (op === 'copy') {
        if (fs.existsSync(destination)) {
          const snapshot = rollback.backup(runId, destination);
          rollback.append(runId, { op: 'copy', from: destination, backup: snapshot.backup, isDir: snapshot.isDir, ts: new Date().toISOString() });
        }
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.cpSync(source, destination, { recursive: true });
        audit?.record({ action: 'file.copy', ok: true, note: `${source} → ${destination}`, runId });
        return `已复制到 ${destination}（runId ${runId}）`;
      }

      if (op === 'move' || op === 'rename') {
        const snapshot = rollback.backup(runId, source);
        rollback.append(runId, { op: op as 'move' | 'rename', from: source, to: destination, backup: snapshot.backup, isDir: snapshot.isDir, ts: new Date().toISOString() });
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.renameSync(source, destination);
        audit?.record({ action: `file.${op}`, ok: true, note: `${source} → ${destination}`, runId });
        return `已${op === 'move' ? '移动' : '重命名'}到 ${destination}（runId ${runId}）`;
      }

      return `失败：未知 op「${op}」`;
    },
  };
  return [tool];
}
