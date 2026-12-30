/**
 * 3D-BOX 双向请求桥（主进程）
 *
 * 主进程把 op 推给渲染层的 QFrame3D 执行，渲染层回传结果：
 *   main --send(request)--> renderer --send(reply)--> main
 *
 * 为什么是「推」而不是「拉」：执行指令要用当前画布节点与机位，这份数据只在页面里，
 * 主进程只认 op 与参数，不复制场景状态。
 *
 * 自动打开放在渲染层做：用户按 Esc 关窗只有页面知道，主进程若自己记账必然失真，
 * 所以这里只负责超时、未就绪与模型索引/落盘。
 */
import { ipcMain } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { Box3dStore } from './box3dStore.js';
import { CH_BOX3D } from './bridge/channels.js';
import { register, requireFields } from './bridge/router.js';

/** 单次请求上限：渲染层正常回传在毫秒级，8 秒还没回来说明页面已经不在 */
const TIMEOUT_MS = 8000;
/** GLB 落盘上限，超过直接拒绝，避免把主进程写盘拖死 */
const MAX_MODEL_BYTES = 120 * 1024 * 1024;
/** 单次读进渲染层加载的上限：base64 会翻 1.33 倍，再大就把 IPC 撑爆 */
const MAX_LOAD_BYTES = 24 * 1024 * 1024;
/** 高斯泼溅背景上限：40MB 的文件转 base64 已经 53MB，再大不适合走 IPC */
const MAX_SPLAT_BYTES = 40 * 1024 * 1024;

/** 读背景位文件：只认 .splat / .ply，超限与读失败都原文报错 */
function readSplatFile(file: string):
  | { ok: true; base64: string; name: string; format: string }
  | { ok: false; error: string } {
  if (!/\.(splat|ply)$/i.test(file)) return { ok: false, error: `只支持 .splat / .ply 背景文件：${file}` };
  try {
    const bytes = fs.statSync(file).size;
    if (bytes > MAX_SPLAT_BYTES) {
      return { ok: false, error: `背景文件有 ${Math.round(bytes / 1024 / 1024)}MB，超过上限 ${MAX_SPLAT_BYTES / 1024 / 1024}MB` };
    }
    return {
      ok: true,
      base64: fs.readFileSync(file).toString('base64'),
      name: path.basename(file),
      format: /\.ply$/i.test(file) ? 'ply' : 'splat',
    };
  } catch (err) {
    return { ok: false, error: `读背景文件失败：${(err as Error).message}` };
  }
}

export interface Box3dResult {
  ok: boolean;
  [key: string]: unknown;
}

export interface Box3dBridgeDeps {
  /** 把请求推给渲染层；窗口不存在或已销毁时返回 false */
  send: (channel: string, payload: unknown) => boolean;
  /** 用户可写模型目录（GLB 落盘位置） */
  userModelDir: () => string;
  /** 随包模型包目录（只读，未安装时目录不存在） */
  packDir: () => string;
  /** 用户数据根目录（3D-BOX 集合落在 <dataDir>/box3d/boxes.json） */
  dataDir: () => string;
}

interface Box3dModelEntry {
  id: string;
  name: string;
  file: string;
  kind: string;
  tags: string[];
  license: string;
  bytes: number;
  source: 'pack' | 'user';
}

/** 文件名清洗：只留单层文件名，去掉路径分隔与 Windows 非法字符 */
function safeModelName(input: string): string {
  const base = path.basename(String(input || '').trim()).replace(/[\\/:*?"<>|]+/g, '-').replace(/^\.+/, '');
  const stem = base.replace(/\.(glb|gltf)$/i, '').trim();
  return `${(stem || `model-${Date.now()}`).slice(0, 80)}.glb`;
}

/** 渲染层传来的 base64 可能是裸串，也可能带 data URL 前缀 */
function decodeBase64(input: string): Buffer {
  const body = String(input || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!body) throw new Error('模型内容为空');
  const buffer = Buffer.from(body, 'base64');
  if (!buffer.length) throw new Error('模型内容不是有效的 base64');
  return buffer;
}

function readPack(packDir: string): { version: string; models: Box3dModelEntry[] } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8')) as {
      version?: string;
      models?: Partial<Box3dModelEntry>[];
    };
    const models = (raw.models || [])
      .filter((item) => item && item.id && item.file)
      .map((item) => ({
        id: String(item.id),
        name: String(item.name || item.id),
        file: path.join(packDir, String(item.file)),
        kind: String(item.kind || 'prop'),
        tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
        license: String(item.license || ''),
        bytes: Number(item.bytes) || 0,
        source: 'pack' as const,
      }));
    return { version: String(raw.version || ''), models };
  } catch {
    // 没装模型包不是错误：如实返回未安装，由调用方决定提示
    return null;
  }
}

function listUserModels(userDir: string): Box3dModelEntry[] {
  try {
    return fs
      .readdirSync(userDir, { withFileTypes: true })
      .filter((item) => item.isFile() && /\.(glb|gltf)$/i.test(item.name))
      .map((item) => {
        const file = path.join(userDir, item.name);
        return {
          id: `user:${item.name}`,
          name: item.name.replace(/\.(glb|gltf)$/i, ''),
          file,
          kind: 'user',
          tags: [],
          license: '用户模型',
          bytes: fs.statSync(file).size,
          source: 'user' as const,
        };
      });
  } catch {
    return [];
  }
}

export class Box3dBridge {
  private seq = 0;

  private readonly pending = new Map<number, { resolve: (result: Box3dResult) => void; timer: NodeJS.Timeout }>();

  /** 3D-BOX 集合：数据在主进程，不进渲染层的请求往返 */
  private readonly store: Box3dStore;

  constructor(private readonly deps: Box3dBridgeDeps) {
    this.store = new Box3dStore(deps.dataDir());
  }

  /** 注册回传监听与三个 invoke 通道；重复注册由 router 直接抛错 */
  install(): void {
    ipcMain.on(CH_BOX3D.reply, (_event, payload: { id?: number; result?: Box3dResult }) => {
      const id = Number(payload?.id);
      const waiter = this.pending.get(id);
      // 未知 id 直接丢弃：渲染层重载后可能回传上一个页面的请求，不能影响当前等待
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      const result = payload?.result;
      waiter.resolve(result && typeof result === 'object' ? result : { ok: false, error: '3D-BOX 回传内容为空' });
    });
    register(CH_BOX3D.models, (_event, payload: { query?: string }) => this.models(payload?.query));
    register(CH_BOX3D.readModel, (_event, payload: { id?: string }) => this.readModel(String(payload?.id || '')));
    register(CH_BOX3D.saveModel, (_event, payload: { name?: string; base64?: string }) => this.saveModel(payload));
    register(CH_BOX3D.box, (_event, payload: { op?: string; params?: Record<string, unknown> }) =>
      this.handleBoxOp(String(payload?.op || ''), payload?.params || {}),
    );
  }

  /**
   * 3D-BOX 集合操作：只动主进程里的 boxes.json，与渲染层无关。
   * request 与 CH_BOX3D.box 两条入口共用这一处，避免两套语义。
   */
  private handleBoxOp(op: string, params: Record<string, unknown> = {}): Box3dResult {
    // 工具层用 boxId，渲染层习惯用 id，两种都认
    const id = String(params.boxId ?? params.id ?? '');
    switch (op) {
      case 'box.list':
        return this.store.list();
      case 'box.create':
        return this.store.create(
          typeof params.name === 'string' ? params.name : undefined,
          typeof params.preset === 'string' ? params.preset : undefined,
        );
      case 'box.rename':
        return this.store.rename(id, typeof params.name === 'string' ? params.name : '');
      case 'box.remove':
        return this.store.remove(id);
      case 'box.set':
        return this.store.setActive(id);
      default:
        return { ok: false, error: `未知的 3D-BOX 集合操作：${op || '（空）'}` };
    }
  }

  /**
   * 发一条 op 并等回传。
   * 窗口不在、超时、渲染层异常都折算成 { ok:false, error }，不向调用方抛错，
   * 这样助手工具层只按 ok 分支，不做二段错误处理。
   */
  async request(op: string, params: Record<string, unknown> = {}, timeoutMs = TIMEOUT_MS): Promise<Box3dResult> {
    if (!op || typeof op !== 'string') return { ok: false, error: '缺少 3D 操作名' };
    // box.* 管的是主进程里的集合，不需要渲染层，先拦下来免得白等 8 秒超时
    if (op.startsWith('box.')) return this.handleBoxOp(op, params);
    // 背景位要的是本地文件字节，渲染层读不了盘：这里读好再带上 base64
    let payload = params;
    if (op === 'splat.load' && typeof params.file === 'string' && params.file.trim()) {
      const prepared = readSplatFile(params.file.trim());
      if (!prepared.ok) return prepared;
      payload = { ...params, ...prepared };
    }
    const id = ++this.seq;
    if (!this.deps.send(CH_BOX3D.request, { id, op, params: payload })) {
      return { ok: false, error: '3D-BOX 未就绪' };
    }
    return new Promise<Box3dResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: `3D-BOX 未在 ${Math.round(timeoutMs / 1000)} 秒内响应（${op}）` });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
    });
  }

  /** 模型索引：随包模型包 + 用户落盘的 GLB，可按关键词过滤 */
  models(query?: string): Box3dResult {
    const packDir = this.deps.packDir();
    const userDir = this.deps.userModelDir();
    const pack = readPack(packDir);
    const user = listUserModels(userDir);
    const all = [...(pack ? pack.models : []), ...user];
    const keyword = String(query || '').trim().toLowerCase();
    const models = keyword
      ? all.filter((item) => `${item.id} ${item.name} ${item.tags.join(' ')}`.toLowerCase().includes(keyword))
      : all;
    return {
      ok: true,
      packDir,
      userDir,
      installed: Boolean(pack),
      version: pack ? pack.version : '',
      // count 是过滤后的条数，total 才是全部——检索时两者不同，别让调用方误判
      count: models.length,
      total: all.length,
      models,
      note: pack ? '' : '模型包尚未安装（assets/models/manifest.json 不存在），当前只有用户模型',
    };
  }

  /**
   * 读模型字节给渲染层加载：按 id 在「模型包 + 用户模型」里定位，超限直接拒绝，
   * 避免把几百 MB 的包塞进 IPC。
   */
  readModel(id: string): Box3dResult {
    if (!id) throw new Error('缺少模型 id');
    const found = (this.models().models as Box3dModelEntry[]).find((item) => item.id === id);
    if (!found) throw new Error(`模型库里没有 id ${id}（先用 model.list 查可用 id）`);
    const bytes = fs.statSync(found.file).size;
    if (bytes > MAX_LOAD_BYTES) {
      throw new Error(`模型 ${found.name} 有 ${Math.round(bytes / 1024 / 1024)}MB，超过单次加载上限 ${MAX_LOAD_BYTES / 1024 / 1024}MB`);
    }
    return {
      ok: true,
      id: found.id,
      name: found.name,
      kind: found.kind,
      bytes,
      base64: fs.readFileSync(found.file).toString('base64'),
    };
  }

  /** GLB 落盘：只接受带 glTF 头的二进制，写临时文件后改名，避免半截文件 */
  saveModel(payload: { name?: string; base64?: string }): Box3dResult {
    const raw = requireFields(payload, ['base64']);
    const buffer = decodeBase64(String(raw.base64));
    if (buffer.length > MAX_MODEL_BYTES) {
      throw new Error(`模型超过 ${Math.round(MAX_MODEL_BYTES / 1024 / 1024)}MB，未写入`);
    }
    if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'glTF') {
      throw new Error('不是有效的 GLB 文件（缺少 glTF 头）');
    }
    const dir = this.deps.userModelDir();
    fs.mkdirSync(dir, { recursive: true });
    const name = safeModelName(String(raw.name || ''));
    const file = path.join(dir, name);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, file);
    return { ok: true, name, file, bytes: buffer.length };
  }
}
