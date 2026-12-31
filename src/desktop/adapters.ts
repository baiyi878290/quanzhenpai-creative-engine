/**
 * 应用适配器
 *
 * 把「打开某个软件做某件事」从一串像素操作收敛成一个语义动作：
 *   computer_flow run {adapter:'notepad', action:'write_text', params:{text:'...'}}
 *
 * 适配器是 JSON（不引入 YAML 依赖），放在仓库 adapters/ 下，启动时扫描加载。
 * 每条动作声明 steps（可含 {{param}} 占位符）与可选 probe（版本/窗口探测）；
 * probe 不匹配时该适配器被标记为不可用，调用方应回退到通用电脑操作，而不是盲跑。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface AdapterStep {
  /** 与 computer_act 的 action.type 一致：click/type/key/scroll/focus/... */
  type: string;
  elementId?: string;
  /** 按语义找元素：优先 role+name，找不到时由调用方决定是否降级为坐标 */
  find?: { role?: string; name?: string; automationId?: string };
  x?: number;
  y?: number;
  text?: string;
  keys?: string;
  value?: string;
  delta?: number;
  duration?: number;
  toX?: number;
  toY?: number;
  expect?: { changed?: boolean };
}

export interface AdapterAction {
  description: string;
  params?: string[];
  steps: AdapterStep[];
}

export interface Adapter {
  id: string;
  name: string;
  /** 进程名匹配（大小写不敏感，可省 .exe） */
  match: { process?: string[]; titleIncludes?: string };
  /**
   * 执行前的归属探测：声明的条件必须同时满足，否则 flow 拒绝执行。
   * 标题探测只适合标题里带固定词的软件（记事本）；资源管理器的标题是「当前文件夹名」，
   * 用标题探测等于永远不匹配，这类软件应声明 process。
   */
  probe?: { titleIncludes?: string; process?: string[]; minNodes?: number };
  actions: Record<string, AdapterAction>;
}

export class AdapterRegistry {
  private adapters = new Map<string, Adapter>();
  private errors: string[] = [];

  constructor(private readonly dir: string) {}

  load(): void {
    this.adapters.clear();
    this.errors = [];
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json'));
    } catch (err) {
      this.errors.push(`适配器目录不可读：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as Adapter;
        if (!raw.id || !raw.actions) throw new Error('缺少 id 或 actions');
        this.adapters.set(raw.id, raw);
      } catch (err) {
        this.errors.push(`${file}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  list(): { id: string; name: string; actions: string[]; match: Adapter['match'] }[] {
    return [...this.adapters.values()].map((item) => ({
      id: item.id,
      name: item.name,
      actions: Object.keys(item.actions),
      match: item.match,
    }));
  }

  get(id: string): Adapter | null {
    return this.adapters.get(id) ?? null;
  }

  /** 按进程名/标题反查适配器，供「前台是哪个应用」这类判断 */
  matchTarget(process: string, title: string): Adapter | null {
    const normalized = String(process).toLowerCase().replace(/\.exe$/i, '');
    for (const adapter of this.adapters.values()) {
      const processes = (adapter.match.process ?? []).map((item) => item.toLowerCase().replace(/\.exe$/i, ''));
      if (processes.includes(normalized)) return adapter;
      if (adapter.match.titleIncludes && title.toLowerCase().includes(adapter.match.titleIncludes.toLowerCase())) return adapter;
    }
    return null;
  }

  loadErrors(): string[] {
    return [...this.errors];
  }

  /** 展开 step 里的 {{param}} 占位符；缺参数直接报错，避免把 {{text}} 打进窗口 */
  static expand(step: AdapterStep, params: Record<string, string>): AdapterStep {
    const fill = (value: string): string =>
      value.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
        if (!(key in params)) throw new Error(`缺少参数 {{${key}}}`);
        return params[key];
      });
    const next: AdapterStep = { ...step };
    if (next.text !== undefined) next.text = fill(next.text);
    if (next.value !== undefined) next.value = fill(next.value);
    if (next.keys !== undefined) next.keys = fill(next.keys);
    if (next.elementId !== undefined) next.elementId = fill(next.elementId);
    return next;
  }

  static expandAll(action: AdapterAction, params: Record<string, string>): AdapterStep[] {
    const missing = (action.params ?? []).filter((key) => !(key in params));
    if (missing.length) throw new Error(`缺少必填参数：${missing.join('、')}`);
    return action.steps.map((step) => AdapterRegistry.expand(step, params));
  }
}
