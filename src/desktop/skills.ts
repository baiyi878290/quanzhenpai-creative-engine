import fs from 'node:fs';
import path from 'node:path';

export interface SkillMeta {
  id: string;
  name: string;
  desc: string;
  enabled: boolean;
  size: number;
  updatedAt: string;
}

export interface SkillDoc extends SkillMeta {
  body: string;
}

interface SkillFields {
  name: string;
  desc: string;
  enabled: boolean;
  body: string;
}

const FILE = 'SKILL.md';

function parse(text: string): SkillFields {
  const raw = text.replace(/^\uFEFF/, '');
  const hit = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!hit) return { name: '', desc: '', enabled: true, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of hit[1].split(/\r?\n/)) {
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (m) meta[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return {
    name: meta.name || '',
    desc: meta.desc || '',
    enabled: meta.enabled !== 'false',
    body: hit[2].trim(),
  };
}

function serialize(doc: SkillFields): string {
  return ['---', `name: ${doc.name}`, `desc: ${doc.desc}`, `enabled: ${doc.enabled ? 'true' : 'false'}`, '---', '', doc.body.trim(), ''].join('\n');
}

function slug(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || `skill-${Date.now().toString(36)}`;
}

/** 技能库：一个技能 = skills/<id>/SKILL.md，带 name/desc/enabled 头信息 */
export class SkillLibrary {
  constructor(public readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  private safeId(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`非法技能 id：${id}`);
    return id;
  }

  private file(id: string): string {
    return path.join(this.root, this.safeId(id), FILE);
  }

  list(): SkillMeta[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: SkillMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.root, entry.name, FILE);
      if (!fs.existsSync(file)) continue;
      try {
        const text = fs.readFileSync(file, 'utf8');
        const doc = parse(text);
        const stat = fs.statSync(file);
        out.push({
          id: entry.name,
          name: doc.name || entry.name,
          desc: doc.desc,
          enabled: doc.enabled,
          size: stat.size,
          updatedAt: new Date(stat.mtimeMs).toISOString(),
        });
      } catch {
        // 读不到就跳过
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  read(id: string): SkillDoc | null {
    const file = this.file(id);
    try {
      const doc = parse(fs.readFileSync(file, 'utf8'));
      const stat = fs.statSync(file);
      return {
        id,
        name: doc.name || id,
        desc: doc.desc,
        enabled: doc.enabled,
        size: stat.size,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        body: doc.body,
      };
    } catch {
      return null;
    }
  }

  save(input: { id?: string; name: string; desc?: string; body?: string; enabled?: boolean }): SkillDoc {
    const name = (input.name || '').trim() || '未命名技能';
    const id = this.safeId(input.id || slug(name));
    const dir = path.join(this.root, id);
    fs.mkdirSync(dir, { recursive: true });
    const next: SkillFields = {
      name,
      desc: (input.desc || '').trim(),
      enabled: input.enabled !== false,
      body: input.body || '',
    };
    fs.writeFileSync(path.join(dir, FILE), serialize(next), 'utf8');
    return this.read(id) as SkillDoc;
  }

  setEnabled(id: string, enabled: boolean): SkillDoc | null {
    const doc = this.read(id);
    if (!doc) return null;
    return this.save({ id, name: doc.name, desc: doc.desc, body: doc.body, enabled });
  }

  remove(id: string): boolean {
    const dir = path.join(this.root, this.safeId(id));
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** 从外部 .md 导入：文件名当 id，头部字段缺失就用文件名当技能名 */
  importFrom(file: string): SkillDoc {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const doc = parse(text);
    const base = path.basename(file).replace(/\.md$/i, '');
    return this.save({
      id: slug(base),
      name: doc.name || base,
      desc: doc.desc,
      body: doc.body || text.trim(),
      enabled: doc.enabled,
    });
  }

  /** 注入 Agent 上下文的文本：只取已启用的技能 */
  enabledText(limit = 6000): string {
    const parts: string[] = [];
    for (const meta of this.list()) {
      if (!meta.enabled) continue;
      const doc = this.read(meta.id);
      if (!doc || !doc.body.trim()) continue;
      parts.push(`## 技能：${doc.name}${doc.desc ? `（${doc.desc}）` : ''}\n${doc.body.trim()}`);
    }
    const text = parts.join('\n\n');
    return text.length > limit ? `${text.slice(0, limit)}\n…（技能内容过长已截断）` : text;
  }

  /** 首次使用时放一批内置技能，避免空页面 */
  seed(): void {
    let existing: string[] = [];
    try {
      existing = fs.readdirSync(this.root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      existing = [];
    }
    if (existing.length) return;
    const defaults: { id: string; name: string; desc: string; body: string }[] = [
      {
        id: 'delivery-4k',
        name: '院线交付规范',
        desc: '4K ProRes 422 HQ + 立体声，5.1 总线预留',
        body: [
          '- 母版：3840×2160 / 24fps / ProRes 422 HQ，色彩 Rec.709，音频 48kHz 24bit。',
          '- 混音：先出立体声 LoRo 母版；对白 -27LKFS 基准，整体响度 -24LKFS ±2，真峰值 ≤ -2dBTP。',
          '- 5.1 预留：时间线固定 6 条总线（L R C LFE Ls Rs），导出时下混为立体声，后续补 5.1 只换混音模板。',
          '- 交付清单：母版、字幕 SRT、静帧封面、项目时间线 JSON，全部落在项目 exports/ 目录。',
        ].join('\n'),
      },
      {
        id: 'board-discipline',
        name: '分镜拆解守则',
        desc: '景别阶梯、机位连戏、提示词可复用',
        body: [
          '- 每个镜头只写一个动作重心，时长 1.5–4 秒，超过就再切。',
          '- 相邻镜头景别至少差一档；同一场景机位不越轴，人物朝向保持一致。',
          '- 提示词结构：景别 + 主体 + 动作 + 环境 + 光线 + 镜头语言，禁止写情绪形容词。',
          '- 台词只保留可说出口的内容，旁白单独标注。',
        ].join('\n'),
      },
      {
        id: 'character-lock',
        name: '角色一致性',
        desc: '锚点图 + 固定描述段 + 参考图复用',
        body: [
          '- 主要角色先建锚点图，后续所有镜头都带上同一段外貌描述（脸型、发型、服装形制）。',
          '- 同一场景内不换装；跨场换装要记录在角色卡上。',
          '- 生图时优先用图生图或参考图，不要纯文生图重roll。',
        ].join('\n'),
      },
    ];
    for (const item of defaults) {
      this.save({ id: item.id, name: item.name, desc: item.desc, body: item.body, enabled: true });
    }
  }
}
