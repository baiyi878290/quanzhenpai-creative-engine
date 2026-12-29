import path from 'node:path';
import type { ProjectStore } from './store.js';

export interface Shot {
  no: number;
  scene: string;
  shotSize: string;
  camera: string;
  seconds: number;
  visual: string;
  dialogue: string;
  prompt: string;
  image: string;
}

export interface VideoItem {
  path: string;
  kind: 'image' | 'video';
  duration?: number;
  start?: number;
}

export interface VideoExportRequest {
  id: string;
  items: VideoItem[];
  size?: string;
  fps?: number;
  audio?: string;
  audioVolume?: number;
  audios?: { path: string; volume?: number }[];
  subtitle?: string;
  fade?: boolean;
}

export interface ActionHost {
  store: ProjectStore;
  log: (line: string) => void;
  aiJson: (req: { projectId?: string; system: string; prompt: string }) => Promise<{
    ok: boolean;
    data: unknown;
    error?: string;
  }>;
  generateImage: (req: { id: string; prompt: string; size?: string; model?: string }) => Promise<{
    ok: boolean;
    name?: string;
    path?: string;
    error?: string;
  }>;
  /** 图生图（带参考图），用于角色一致性复用 */
  editImage?: (req: { id: string; file: string; prompt: string; size?: string }) => Promise<{
    ok: boolean;
    name?: string;
    path?: string;
    error?: string;
  }>;
  exportVideo: (req: VideoExportRequest) => Promise<{ ok: boolean; path?: string; error?: string }>;
}

export interface ActionResult {
  ok: boolean;
  action: string;
  summary: string;
  data?: unknown;
  error?: string;
}

interface ActionOutput {
  summary: string;
  data?: unknown;
  undo?: () => void;
}

export interface ActionInfo {
  id: string;
  title: string;
  desc: string;
  example: Record<string, unknown>;
  mutating: boolean;
}

interface ActionDef extends ActionInfo {
  run: (args: Record<string, any>, host: ActionHost) => Promise<ActionOutput>;
}

const BOARD_SYSTEM = [
  '你是院线级影视的分镜师，负责把剧本拆成可执行的分镜表。',
  '只输出 JSON 数组，不要任何解释文字。数组每一项字段：',
  'no(镜号，从1递增)、scene(场次)、shotSize(景别：远景/全景/中景/近景/特写)、camera(机位与运动)、',
  'seconds(时长秒，1.5-4)、visual(画面描述：只写谁在哪做什么、光线、构图)、dialogue(台词或旁白，没有就空字符串)、',
  'prompt(用于生图的提示词：景别+主体+动作+环境+光线+镜头语言，不要情绪词)。',
].join('\n');

function normalizeShot(item: Record<string, any>, index: number): Shot {
  return {
    no: Number(item.no) || index + 1,
    scene: String(item.scene ?? ''),
    shotSize: String(item.shotSize ?? item.size ?? ''),
    camera: String(item.camera ?? ''),
    seconds: Math.min(20, Math.max(0.5, Number(item.seconds) || 2)),
    visual: String(item.visual ?? ''),
    dialogue: String(item.dialogue ?? ''),
    prompt: String(item.prompt ?? ''),
    image: String(item.image ?? ''),
  };
}

function localPath(value: string): string {
  if (!value) return '';
  if (!value.startsWith('file:///')) return value;
  return decodeURIComponent(value.replace(/^file:\/\/\//, '')).replace(/\//g, path.sep);
}

function readShots(host: ActionHost, projectId: string): Shot[] {
  const raw = host.store.readText(projectId, 'board.json');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((item, index) => normalizeShot(item as Record<string, any>, index)) : [];
  } catch {
    return [];
  }
}

function writeShots(host: ActionHost, projectId: string, shots: Shot[]): void {
  host.store.writeText(projectId, 'board.json', JSON.stringify(shots, null, 2));
}

/** 角色锚点：镜头描述里出现角色名就拼上锚点描述，并取该角色的参考图做复用 */
function anchorsFor(host: ActionHost, projectId: string, text: string): { text: string; image: string } {
  const raw = host.store.readText(projectId, 'library.json');
  if (!raw) return { text: '', image: '' };
  try {
    const list = JSON.parse(raw) as { type?: string; name?: string; anchor?: string; image?: string }[];
    if (!Array.isArray(list)) return { text: '', image: '' };
    const picked = list.filter((it) => it.type === 'character' && it.name && it.anchor && text.includes(it.name));
    const withImage = picked.find((it) => it.image);
    return {
      text: picked.map((it) => `${it.name}：${it.anchor}`).join('；'),
      image: withImage && withImage.image ? withImage.image : '',
    };
  } catch {
    return { text: '', image: '' };
  }
}

/* ── 时间线读写：给 Agent 动作用的最小结构 ── */
interface TimelineDoc {
  tracks: { id: string; kind?: string; clips: Record<string, any>[] }[];
  [key: string]: unknown;
}

function readTimeline(host: ActionHost, projectId: string): TimelineDoc {
  const raw = host.store.readText(projectId, 'timeline.json');
  if (!raw) throw new Error('还没有时间线，先跑 timeline.build 或「按分镜重排」');
  let doc: TimelineDoc;
  try {
    doc = JSON.parse(raw) as TimelineDoc;
  } catch {
    throw new Error('timeline.json 解析失败');
  }
  if (!doc || !Array.isArray(doc.tracks)) throw new Error('timeline.json 结构不对');
  return doc;
}

function writeTimeline(host: ActionHost, projectId: string, doc: TimelineDoc): void {
  host.store.writeText(projectId, 'timeline.json', JSON.stringify(doc, null, 2));
}

function v1Sorted(doc: TimelineDoc): Record<string, any>[] {
  const track = doc.tracks.find((item) => item.id === 'V1');
  if (!track) throw new Error('时间线里没有 V1 轨道');
  if (!Array.isArray(track.clips)) track.clips = [];
  return [...track.clips].sort((a, b) => Number(a.start) - Number(b.start));
}

function pickClip(clips: Record<string, any>[], shot?: number): Record<string, any> {
  if (!clips.length) throw new Error('V1 上没有片段');
  const wanted = Number(shot) || 0;
  if (!wanted) throw new Error('要说清楚是第几镜，例如「给第2镜加叠化」');
  const hit = clips.find((clip) => Number(clip.shot) === wanted) || clips[wanted - 1];
  if (!hit) throw new Error(`V1 上找不到第 ${wanted} 个镜头`);
  return hit;
}

function requireProject(args: Record<string, any>): string {
  const id = String(args.projectId || '').trim();
  if (!id) throw new Error('缺少 projectId，先用 project.list 查项目 id');
  return id;
}

const DEFINITIONS: ActionDef[] = [
  {
    id: 'project.list',
    title: '列出项目',
    desc: '返回所有项目的 id、名称、更新时间',
    example: {},
    mutating: false,
    run: async (_args, host) => {
      const rows = host.store.list().map((m) => ({ id: m.id, name: m.name, mode: m.mode, updatedAt: m.updatedAt }));
      return { summary: `共 ${rows.length} 个项目`, data: rows };
    },
  },
  {
    id: 'project.create',
    title: '新建项目',
    desc: '建一个项目文件夹（project.json + assets/）',
    example: { name: '新项目', mode: '院线短片' },
    mutating: true,
    run: async (args, host) => {
      const meta = host.store.create(String(args.name || '未命名项目'), String(args.mode || '国内流量剧'));
      host.log(`已建项目 ${meta.name}（${meta.id}）`);
      return { summary: `已建项目 ${meta.name}`, data: meta };
    },
  },
  {
    id: 'script.write',
    title: '写入剧本',
    desc: '把剧本正文写到项目的 script.md',
    example: { projectId: '', text: '第一场 日 内 …' },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const text = String(args.text || '');
      if (!text.trim()) throw new Error('剧本内容为空');
      const previous = host.store.readText(projectId, 'script.md');
      host.store.writeText(projectId, 'script.md', text);
      host.log(`剧本已写入 ${text.length} 字`);
      return {
        summary: `剧本已写入（${text.length} 字）`,
        undo: () => host.store.writeText(projectId, 'script.md', previous ?? ''),
      };
    },
  },
  {
    id: 'board.split',
    title: 'AI 拆分镜',
    desc: '读 script.md，用对话模型拆成分镜表存到 board.json',
    example: { projectId: '', instruction: '按 3 分钟内短片节奏拆' },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const script = host.store.readText(projectId, 'script.md') || '';
      if (!script.trim()) throw new Error('项目里还没有 script.md，先写入剧本');
      const previous = host.store.readText(projectId, 'board.json');
      host.log('正在拆分镜…');
      const res = await host.aiJson({
        projectId,
        system: BOARD_SYSTEM,
        prompt: [
          args.instruction ? `拆解要求：${String(args.instruction)}` : '',
          '剧本如下：',
          script.slice(0, 9000),
        ]
          .filter(Boolean)
          .join('\n'),
      });
      const data = res.data as any;
      const list = Array.isArray(data) ? data : data && Array.isArray(data.shots) ? data.shots : null;
      if (!list) throw new Error(res.error || '模型没有返回镜头数组');
      const shots = (list as Record<string, any>[]).map((item, index) => normalizeShot(item, index));
      writeShots(host, projectId, shots);
      const total = shots.reduce((sum, s) => sum + s.seconds, 0);
      host.log(`拆出 ${shots.length} 个镜头，总时长约 ${total.toFixed(1)} 秒`);
      return {
        summary: `已拆出 ${shots.length} 个镜头（约 ${total.toFixed(1)} 秒）`,
        data: { count: shots.length, seconds: Number(total.toFixed(1)) },
        undo: () => host.store.writeText(projectId, 'board.json', previous ?? '[]'),
      };
    },
  },
  {
    id: 'board.read',
    title: '读取分镜',
    desc: '返回当前分镜表',
    example: { projectId: '' },
    mutating: false,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const shots = readShots(host, projectId);
      return { summary: `${shots.length} 个镜头`, data: shots };
    },
  },
  {
    id: 'board.images',
    title: '逐镜生图',
    desc: '给还没有成图的镜头批量出图（默认最多 4 镜）',
    example: { projectId: '', limit: 4, size: '1280x720' },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const limit = Math.min(24, Math.max(1, Number(args.limit) || 4));
      const size = String(args.size || '1280x720');
      const shots = readShots(host, projectId);
      const todo = shots.filter((s) => !s.image && (s.prompt || s.visual));
      if (!todo.length) throw new Error('没有待生图的镜头（可能都已出图或缺提示词）');
      let done = 0;
      let failed = 0;
      for (const shot of todo.slice(0, limit)) {
        const base = String(shot.prompt || shot.visual).trim();
        const anchor = anchorsFor(host, projectId, `${shot.visual} ${shot.prompt} ${shot.dialogue}`);
        const prompt = anchor.text ? `${anchor.text}。${base}` : base;
        host.log(`镜 ${shot.no} 生图${anchor.image ? '（复用角色参考图）' : ''}…`);
        const res =
          anchor.image && host.editImage
            ? await host.editImage({ id: projectId, file: localPath(anchor.image), prompt, size })
            : await host.generateImage({ id: projectId, prompt, size });
        if (res.ok && res.path) {
          shot.image = res.path;
          done++;
          writeShots(host, projectId, shots);
        } else {
          failed++;
          host.log(`镜 ${shot.no} 失败：${res.error || '未知错误'}`);
        }
      }
      return { summary: `出图 ${done} 张${failed ? `，失败 ${failed} 张` : ''}`, data: { done, failed } };
    },
  },
  {
    id: 'board.shotImage',
    title: '单镜生图/重拍',
    desc: '为指定镜号生成或重拍图片，可附修正说明（质检不合格重拍用）',
    example: { projectId: '', no: 1, fix: '避免全黑画面' },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const no = Number(args.no);
      const size = String(args.size || '1280x720');
      const shots = readShots(host, projectId);
      const shot = shots.find((s) => s.no === no);
      if (!shot) throw new Error(`没有镜号 ${no}`);
      const base = String(shot.prompt || shot.visual).trim();
      if (!base) throw new Error(`镜 ${no} 缺少提示词`);
      const fix = String(args.fix || '').trim();
      const anchor = anchorsFor(host, projectId, `${shot.visual} ${shot.prompt} ${shot.dialogue}`);
      const prompt = `${anchor.text ? `${anchor.text}。` : ''}${base}${fix ? `。需修正：${fix}` : ''}`;
      host.log(`镜 ${no} ${shot.image ? '重拍' : '生图'}${fix ? '（带修正）' : ''}…`);
      const res =
        anchor.image && host.editImage
          ? await host.editImage({ id: projectId, file: localPath(anchor.image), prompt, size })
          : await host.generateImage({ id: projectId, prompt, size });
      if (!res.ok || !res.path) throw new Error(res.error || '生图失败');
      shot.image = res.path;
      writeShots(host, projectId, shots);
      return { summary: `镜 ${no} 已成图`, data: { no, path: res.path } };
    },
  },
  {
    id: 'timeline.build',
    title: '建时间线',
    desc: '按分镜表生成 timeline.json（V1 画面轨 + A1/A2 声音轨）',
    example: { projectId: '', fps: 24, size: '3840x2160' },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const fps = Number(args.fps) || 24;
      const size = String(args.size || '3840x2160');
      const shots = readShots(host, projectId);
      if (!shots.length) throw new Error('没有分镜，先拆分镜');
      const clips: Record<string, unknown>[] = [];
      let cursor = 0;
      for (const shot of shots) {
        clips.push({
          shot: shot.no,
          start: Number(cursor.toFixed(2)),
          duration: shot.seconds,
          name: shot.no + ' ' + (shot.shotSize || ''),
          // 存 file:/// 地址，渲染层能直接预览；导出时再转本机路径
          path: shot.image,
        });
        cursor += shot.seconds;
      }
      const timeline = {
        version: 'otio-lite-1',
        updatedAt: new Date().toISOString(),
        fps,
        size,
        audioLayout: 'stereo',
        reservedLayout: '5.1',
        duration: Number(cursor.toFixed(2)),
        tracks: [
          { id: 'V1', kind: 'video', clips },
          { id: 'A1', kind: 'audio', role: 'dialogue', clips: [] },
          { id: 'A2', kind: 'audio', role: 'music', clips: [] },
          { id: 'A3', kind: 'audio', role: 'ambience', clips: [] },
        ],
      };
      const previous = host.store.readText(projectId, 'timeline.json');
      host.store.writeText(projectId, 'timeline.json', JSON.stringify(timeline, null, 2));
      host.log(`时间线已生成：${clips.length} 段 / ${timeline.duration} 秒`);
      return {
        summary: `时间线 ${clips.length} 段，${timeline.duration} 秒`,
        data: { clips: clips.length, duration: timeline.duration },
        undo: () => host.store.writeText(projectId, 'timeline.json', previous ?? '{}'),
      };
    },
  },
  {
    id: 'timeline.get',
    title: '读取时间线',
    desc: '返回 timeline.json 的轨道与片段',
    example: { projectId: '' },
    mutating: false,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const doc = readTimeline(host, projectId);
      return { summary: `${doc.tracks.length} 条轨道`, data: doc };
    },
  },
  {
    id: 'timeline.addTransition',
    title: '加转场',
    desc: '给指定镜头加转场（dissolve/fadeblack/wipeleft/wiperight），该镜及其后片段自动左移形成重叠',
    example: { projectId: '', shot: 2, type: 'dissolve', duration: 0.5 },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const doc = readTimeline(host, projectId);
      const clips = v1Sorted(doc);
      const clip = pickClip(clips, Number(args.shot));
      const index = clips.indexOf(clip);
      if (index <= 0) throw new Error('第一个镜头前面没有画面可衔接');
      const prev = clips[index - 1];
      const wanted = Number(args.duration) || 0.5;
      const room = Number(clip.start) - Number(prev.start) - 0.2;
      const duration = Math.round(Math.max(0, Math.min(wanted, room)) * 10) / 10;
      if (duration < 0.1) throw new Error('两个镜头贴太紧，先把后一个片段往后挪一点');
      clip.transition = { type: String(args.type || 'dissolve'), duration };
      for (let i = index; i < clips.length; i += 1) {
        clips[i].start = Math.max(0, Math.round((Number(clips[i].start) - duration) * 10) / 10);
      }
      writeTimeline(host, projectId, doc);
      return { summary: `已给第 ${args.shot} 镜加转场 ${duration} 秒`, data: { duration } };
    },
  },
  {
    id: 'timeline.moveClip',
    title: '移动镜头',
    desc: '把指定镜头移动到某个时间点（秒）',
    example: { projectId: '', shot: 2, start: 5 },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const doc = readTimeline(host, projectId);
      const clip = pickClip(v1Sorted(doc), Number(args.shot));
      const start = Number(args.start);
      if (!Number.isFinite(start) || start < 0) throw new Error('要给一个合法的起点秒数');
      clip.start = Math.round(start * 10) / 10;
      writeTimeline(host, projectId, doc);
      return { summary: `第 ${args.shot} 镜已移到 ${clip.start} 秒` };
    },
  },
  {
    id: 'timeline.setClipDuration',
    title: '改镜头时长',
    desc: '修改指定镜头的时长（秒）',
    example: { projectId: '', shot: 3, duration: 2.5 },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const doc = readTimeline(host, projectId);
      const clip = pickClip(v1Sorted(doc), Number(args.shot));
      const duration = Number(args.duration);
      if (!Number.isFinite(duration) || duration < 0.2) throw new Error('时长至少 0.2 秒');
      clip.duration = Math.round(Math.min(60, duration) * 10) / 10;
      writeTimeline(host, projectId, doc);
      return { summary: `第 ${args.shot} 镜时长改为 ${clip.duration} 秒` };
    },
  },
  {
    id: 'timeline.addSubtitle',
    title: '加字幕',
    desc: '在 S1 字幕轨加一条字幕',
    example: { projectId: '', text: '夜色渐深', start: 3, duration: 2 },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const doc = readTimeline(host, projectId);
      let track = doc.tracks.find((item) => item.id === 'S1');
      if (!track) {
        track = { id: 'S1', kind: 'text', clips: [] };
        doc.tracks.push(track);
      }
      if (!Array.isArray(track.clips)) track.clips = [];
      const text = String(args.text || '').trim() || '新字幕';
      track.clips.push({
        name: text,
        path: '',
        kind: 'text',
        start: Math.max(0, Number(args.start) || 0),
        duration: Math.max(0.4, Number(args.duration) || 2),
        volume: 1,
      });
      writeTimeline(host, projectId, doc);
      return { summary: `已加字幕「${text}」` };
    },
  },
  {
    id: 'export.video',
    title: '导出成片',
    desc: '按分镜成图导出 MP4（可带字幕与配音混音）',
    example: { projectId: '', size: '1920x1080', fps: 24, fade: true },
    mutating: true,
    run: async (args, host) => {
      const projectId = requireProject(args);
      const shots = readShots(host, projectId).filter((s) => s.image);
      if (!shots.length) throw new Error('还没有成图，先跑 board.images');
      const items: VideoItem[] = shots.map((s) => ({
        path: localPath(s.image),
        kind: 'image',
        duration: s.seconds,
      }));
      host.log(`开始导出 ${items.length} 个镜头…`);
      const res = await host.exportVideo({
        id: projectId,
        items,
        size: String(args.size || '1920x1080'),
        fps: Number(args.fps) || 24,
        fade: args.fade !== false,
        audio: args.audio ? localPath(String(args.audio)) : undefined,
        subtitle: args.subtitle ? localPath(String(args.subtitle)) : undefined,
      });
      if (!res.ok) throw new Error(res.error || '导出失败');
      host.log('导出完成：' + res.path);
      return { summary: '成片已导出', data: { path: res.path } };
    },
  },
];

/** 指令总线：动作注册 + 日志 + 一步撤销 */
export class ActionBus {
  private undoStack: { label: string; undo: () => void }[] = [];

  list(): ActionInfo[] {
    return DEFINITIONS.map((d) => ({
      id: d.id,
      title: d.title,
      desc: d.desc,
      example: d.example,
      mutating: d.mutating,
    }));
  }

  async run(action: string, args: Record<string, any>, host: ActionHost): Promise<ActionResult> {
    const def = DEFINITIONS.find((d) => d.id === action);
    if (!def) return { ok: false, action, summary: '未知动作', error: `没有动作 ${action}` };
    host.log(`▶ ${def.id} ${JSON.stringify(args || {})}`);
    try {
      const out = await def.run(args || {}, host);
      if (out.undo) {
        this.undoStack.push({ label: def.title, undo: out.undo });
        if (this.undoStack.length > 20) this.undoStack.shift();
      }
      host.log(`✓ ${out.summary}`);
      return { ok: true, action, summary: out.summary, data: out.data };
    } catch (err) {
      const message = (err as Error).message || String(err);
      host.log(`✕ ${message}`);
      return { ok: false, action, summary: '执行失败', error: message };
    }
  }

  undo(): ActionResult {
    const last = this.undoStack.pop();
    if (!last) return { ok: false, action: 'undo', summary: '没有可撤销的步骤' };
    try {
      last.undo();
      return { ok: true, action: 'undo', summary: `已撤销：${last.label}` };
    } catch (err) {
      return { ok: false, action: 'undo', summary: '撤销失败', error: (err as Error).message };
    }
  }

  undoCount(): number {
    return this.undoStack.length;
  }
}

export function actionIds(): string[] {
  return DEFINITIONS.map((d) => d.id);
}

export function mutatingActions(): Set<string> {
  return new Set(DEFINITIONS.filter((d) => d.mutating).map((d) => d.id));
}
