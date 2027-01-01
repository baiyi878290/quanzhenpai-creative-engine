/**
 * 助手会话分享包（D4）
 *
 * 把「一个会话 + 它的上传附件」打成 zip：`session.json` + `manifest.json` + `attachments/**`。
 *
 * 三条约束（与画布分享包一致）：
 * - **只收会话上传目录内的文件**：跑出去引用的项目素材不打包，记进 `external` 如实回报；
 * - **导入不保留原 id/projectId**：跨机器 id 会撞车，projectId 大概率悬空；
 * - **纯逻辑**：读盘、存在性、目录遍历都靠调用方注入，门禁可直接跑。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssistantSession } from './types.js';

export const SESSION_SHARE_SCHEMA = 'qframe-assistant-session';
export const SESSION_SHARE_VERSION = 1;

export interface SessionAttachmentRef {
  id: string;
  name: string;
  kind: string;
  /** 磁盘绝对路径 */
  path: string;
}

export interface SessionShareFile {
  /** zip 内路径 */
  name: string;
  /** 磁盘绝对路径 */
  file: string;
  attachmentId: string;
}

export interface SessionShareExternal {
  id: string;
  name: string;
  path: string;
  reason: string;
}

export interface SessionShareManifest {
  schema: string;
  version: number;
  exportedAt: string;
  session: { id: string; title: string; createdAt: string; updatedAt: string; messages: number };
  files: Array<{ name: string; attachmentId: string; bytes: number }>;
  external: SessionShareExternal[];
}

/** 从会话里抽出附件引用：只看带 path 的附件（nodeId / pluginId 型指向别处，不打包） */
export function collectSessionAttachments(session: AssistantSession): SessionAttachmentRef[] {
  const out: SessionAttachmentRef[] = [];
  const seen = new Set<string>();
  (session.messages || []).forEach((message) => {
    (message.attachments || []).forEach((attachment) => {
      const file = typeof attachment.path === 'string' ? attachment.path.trim() : '';
      if (!file) return;
      if (seen.has(attachment.id)) return;
      seen.add(attachment.id);
      out.push({ id: attachment.id, name: attachment.name || path.basename(file), kind: attachment.kind || 'file', path: file });
    });
  });
  return out;
}

function insideDir(file: string, dir: string): boolean {
  const norm = (input: string) => path.posix.normalize(input.replace(/\\/g, '/')).replace(/\/+$/, '');
  const target = norm(file);
  const root = norm(dir);
  if (target === root) return false;
  return target.startsWith(`${root}/`);
}

/** 默认目录遍历：递归列文件（注入是为了门禁不依赖真实目录） */
function defaultWalk(dir: string, base = dir, out: string[] = []): string[] {
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) defaultWalk(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * 规划 zip 内文件。
 * - 文件型附件 → `attachments/<attachmentId><ext>`
 * - 目录型附件 → `attachments/<attachmentId>/<相对路径>`
 * - 不在上传目录内 / 文件不存在 → 进 external（不静默丢）
 */
export function planSessionFiles(input: {
  attachments: SessionAttachmentRef[];
  uploadDir: string;
  exists: (file: string) => boolean;
  walk?: (dir: string) => string[];
}): { files: SessionShareFile[]; external: SessionShareExternal[] } {
  const walk = input.walk || ((dir: string) => defaultWalk(dir));
  const files: SessionShareFile[] = [];
  const external: SessionShareExternal[] = [];
  input.attachments.forEach((attachment) => {
    const abs = path.resolve(attachment.path);
    if (!insideDir(abs, input.uploadDir)) {
      external.push({ id: attachment.id, name: attachment.name, path: attachment.path, reason: '不在会话上传目录内，未打包' });
      return;
    }
    if (!input.exists(abs)) {
      external.push({ id: attachment.id, name: attachment.name, path: attachment.path, reason: '文件不存在' });
      return;
    }
    if (attachment.kind === 'folder') {
      const rels = walk(abs);
      if (!rels.length) {
        external.push({ id: attachment.id, name: attachment.name, path: attachment.path, reason: '目录为空' });
        return;
      }
      rels.forEach((rel) => {
        files.push({
          name: `attachments/${attachment.id}/${rel}`,
          file: path.join(abs, rel),
          attachmentId: attachment.id,
        });
      });
      return;
    }
    const ext = path.extname(abs);
    files.push({ name: `attachments/${attachment.id}${ext}`, file: abs, attachmentId: attachment.id });
  });
  return { files, external };
}

export function buildSessionManifest(input: {
  session: AssistantSession;
  exportedAt: string;
  files: SessionShareFile[];
  external: SessionShareExternal[];
  bytesOf?: (file: string) => number;
}): SessionShareManifest {
  return {
    schema: SESSION_SHARE_SCHEMA,
    version: SESSION_SHARE_VERSION,
    exportedAt: input.exportedAt,
    session: {
      id: input.session.id,
      title: input.session.title,
      createdAt: input.session.createdAt,
      updatedAt: input.session.updatedAt,
      messages: (input.session.messages || []).length,
    },
    files: input.files.map((item) => ({
      name: item.name,
      attachmentId: item.attachmentId,
      bytes: input.bytesOf ? input.bytesOf(item.file) : 0,
    })),
    external: input.external.map((item) => ({ ...item })),
  };
}

/** 导入前先看形式上对不对，再谈解压 */
export function validateSessionManifest(raw: unknown): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!input) return { ok: false, issues: ['manifest 不是对象'] };
  if (String(input.schema || '') !== SESSION_SHARE_SCHEMA) issues.push(`schema 应为 ${SESSION_SHARE_SCHEMA}`);
  if (Number(input.version) !== SESSION_SHARE_VERSION) issues.push(`版本不兼容：需要 ${SESSION_SHARE_VERSION}`);
  const session = input.session as { id?: unknown; title?: unknown } | undefined;
  if (!session || typeof session.id !== 'string' || !session.id) issues.push('缺少 session.id');
  if (!Array.isArray(input.files)) issues.push('files 不是数组');
  if (!Array.isArray(input.external)) issues.push('external 不是数组');
  return { ok: issues.length === 0, issues };
}

/**
 * 导入侧改写：新会话 id、新消息 id、新时间戳，清空 projectId，附件指向新上传目录。
 * 未随包带走的附件（external）去掉 path——留着也只会指向别人的机器。
 */
export function remapSessionForImport(
  session: AssistantSession,
  input: {
    newId: string;
    uploadDir: string;
    /** attachmentId → zip 内文件名（例如 attachments/xxx.png） */
    layout: Map<string, string>;
    now: string;
  },
): AssistantSession {
  const copy = JSON.parse(JSON.stringify(session)) as AssistantSession;
  copy.id = input.newId;
  copy.createdAt = input.now;
  copy.updatedAt = input.now;
  copy.titleLocked = true;
  delete (copy as { projectId?: string }).projectId;
  copy.messages = (copy.messages || []).map((message) => {
    const next = { ...message, id: crypto.randomUUID() };
    delete (next as { runId?: string }).runId;
    next.attachments = (message.attachments || []).map((attachment) => {
      const zipped = input.layout.get(attachment.id);
      if (!zipped) {
        const rest = { ...attachment } as { path?: string };
        delete rest.path;
        return rest as typeof attachment;
      }
      const rel = zipped.replace(/^attachments\//, '');
      // 目录型附件保留目录层级；文件型直接落到上传目录下
      const dest = rel.includes('/') ? path.join(input.uploadDir, rel.split('/')[0]) : path.join(input.uploadDir, rel);
      return { ...attachment, path: dest };
    });
    return next;
  });
  return copy;
}
