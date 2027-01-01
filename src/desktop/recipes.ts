/**
 * 模板 / 配方导入导出（D2）
 *
 * 两类用户产物：
 * - 提示词模板（promptTemplates）：与内置 PROMPT_TEMPLATES 同结构，用户改过的版本按 id 覆盖内置；
 * - 画布生成配方（canvasRecipes）：类型 + 模型 + 提示词 + 比例 + 附加参数，一键回到某个生成设置。
 *
 * 校验链对齐能力包（model-packs）：**先全量校验，再落盘**；任一条不合法就整包拒绝，
 * 磁盘上已有内容一个字都不动（回滚语义），并如实回报"第几条、哪个字段、错在哪"。
 *
 * 本模块不碰 electron / fs：读写由调用方注入，因此失败回滚可以在门禁里直接复现。
 */
import { errorText } from './errors.js';

export const RECIPE_SCHEMA = 'qframe-recipes';
export const RECIPE_VERSION = 1;
export const RECIPE_LIMIT = 200;

export type RecipeKind = 'image' | 'video' | 'audio';
const KINDS: RecipeKind[] = ['image', 'video', 'audio'];

export interface CustomPromptTemplate {
  id: string;
  name: string;
  group: string;
  desc: string;
  prompt: string;
  placeholders: string[];
  suggestRatio: string;
}

export interface CanvasRecipe {
  id: string;
  title: string;
  kind: RecipeKind;
  model: string;
  prompt: string;
  ratio: string;
  params: Record<string, string | number>;
}

export interface RecipeStore {
  version: number;
  promptTemplates: CustomPromptTemplate[];
  canvasRecipes: CanvasRecipe[];
}

export interface RecipePackage extends RecipeStore {
  schema: string;
  exportedAt: string;
}

export type IssueScope = 'package' | 'promptTemplates' | 'canvasRecipes';

export interface RecipeIssue {
  scope: IssueScope;
  /** 条目下标；包级问题为 -1 */
  index: number;
  field: string;
  message: string;
}

export function emptyRecipeStore(): RecipeStore {
  return { version: RECIPE_VERSION, promptTemplates: [], canvasRecipes: [] };
}

const ID_RE = /^[A-Za-z0-9_-]{2,40}$/;

function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 单个模板：字段缺失只报错不纠正，避免把"用户漏了 prompt"静默变成空模板 */
export function readPromptTemplate(raw: unknown, index: number): { value: CustomPromptTemplate | null; issues: RecipeIssue[] } {
  const issues: RecipeIssue[] = [];
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!input) {
    return { value: null, issues: [{ scope: 'promptTemplates', index, field: '-', message: '不是一个对象' }] };
  }
  const id = str(input.id, 40);
  if (!ID_RE.test(id)) issues.push({ scope: 'promptTemplates', index, field: 'id', message: '缺 id 或含非法字符（只允许字母数字下划线短横，2–40 位）' });
  const name = str(input.name, 60);
  if (!name) issues.push({ scope: 'promptTemplates', index, field: 'name', message: '缺少名称' });
  const prompt = str(input.prompt, 8000);
  if (!prompt) issues.push({ scope: 'promptTemplates', index, field: 'prompt', message: '缺少提示词正文' });
  if (issues.length) return { value: null, issues };
  return {
    value: {
      id,
      name,
      group: str(input.group, 40) || '自定义',
      desc: str(input.desc, 200),
      prompt,
      placeholders: asArray(input.placeholders).map((item) => str(item, 40)).filter(Boolean).slice(0, 20),
      suggestRatio: str(input.suggestRatio, 16),
    },
    issues,
  };
}

export function readCanvasRecipe(raw: unknown, index: number): { value: CanvasRecipe | null; issues: RecipeIssue[] } {
  const issues: RecipeIssue[] = [];
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!input) {
    return { value: null, issues: [{ scope: 'canvasRecipes', index, field: '-', message: '不是一个对象' }] };
  }
  const id = str(input.id, 40);
  if (!ID_RE.test(id)) issues.push({ scope: 'canvasRecipes', index, field: 'id', message: '缺 id 或含非法字符（只允许字母数字下划线短横，2–40 位）' });
  const title = str(input.title, 60);
  if (!title) issues.push({ scope: 'canvasRecipes', index, field: 'title', message: '缺少标题' });
  const kind = str(input.kind, 12) as RecipeKind;
  if (!KINDS.includes(kind)) issues.push({ scope: 'canvasRecipes', index, field: 'kind', message: `类型只能是 ${KINDS.join(' / ')}` });
  const prompt = str(input.prompt, 8000);
  if (!prompt) issues.push({ scope: 'canvasRecipes', index, field: 'prompt', message: '缺少提示词正文' });
  const params: Record<string, string | number> = {};
  if (input.params && typeof input.params === 'object' && !Array.isArray(input.params)) {
    for (const [key, value] of Object.entries(input.params as Record<string, unknown>).slice(0, 20)) {
      const name = str(key, 24);
      if (!name) continue;
      if (typeof value === 'number' && Number.isFinite(value)) params[name] = value;
      else if (typeof value === 'string') params[name] = value.slice(0, 500);
    }
  }
  if (issues.length) return { value: null, issues };
  return {
    value: { id, title, kind, model: str(input.model, 80), prompt, ratio: str(input.ratio, 16), params },
    issues,
  };
}

/** 包级校验：版本/结构不对直接整包拒绝；条目级问题逐条报出，同样不落盘 */
export function validateRecipePackage(raw: unknown): { ok: boolean; store: RecipeStore; issues: RecipeIssue[] } {
  const store = emptyRecipeStore();
  const issues: RecipeIssue[] = [];
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!input) {
    return { ok: false, store, issues: [{ scope: 'package', index: -1, field: '-', message: '文件内容不是 JSON 对象' }] };
  }
  if (str(input.schema, 40) !== RECIPE_SCHEMA) {
    issues.push({ scope: 'package', index: -1, field: 'schema', message: `不是配方包（schema 应为 ${RECIPE_SCHEMA}）` });
  }
  if (Number(input.version) !== RECIPE_VERSION) {
    issues.push({ scope: 'package', index: -1, field: 'version', message: `版本不兼容：需要 ${RECIPE_VERSION}，实际 ${String(input.version)}` });
  }
  const templates = asArray(input.promptTemplates);
  const recipes = asArray(input.canvasRecipes);
  if (templates.length > RECIPE_LIMIT) {
    issues.push({ scope: 'package', index: -1, field: 'promptTemplates', message: `模板数量超过上限 ${RECIPE_LIMIT}` });
  }
  if (recipes.length > RECIPE_LIMIT) {
    issues.push({ scope: 'package', index: -1, field: 'canvasRecipes', message: `配方数量超过上限 ${RECIPE_LIMIT}` });
  }
  if (issues.length) return { ok: false, store, issues };
  templates.forEach((item, index) => {
    const read = readPromptTemplate(item, index);
    issues.push(...read.issues);
    if (read.value) store.promptTemplates.push(read.value);
  });
  recipes.forEach((item, index) => {
    const read = readCanvasRecipe(item, index);
    issues.push(...read.issues);
    if (read.value) store.canvasRecipes.push(read.value);
  });
  const dupIds = new Set<string>();
  const seen = new Set<string>();
  store.promptTemplates.forEach((item) => {
    if (seen.has(item.id)) dupIds.add(item.id);
    seen.add(item.id);
  });
  store.canvasRecipes.forEach((item) => {
    if (seen.has(item.id)) dupIds.add(item.id);
    seen.add(item.id);
  });
  dupIds.forEach((id) => issues.push({ scope: 'package', index: -1, field: 'id', message: `id 重复：${id}` }));
  return { ok: issues.length === 0, store, issues };
}

/** 导出包：把当前用户配方包成可分享的 JSON（不含内置模板，内置由程序提供） */
export function buildRecipePackage(store: RecipeStore, now: string): RecipePackage {
  return {
    schema: RECIPE_SCHEMA,
    version: RECIPE_VERSION,
    exportedAt: now,
    promptTemplates: store.promptTemplates.map((item) => ({ ...item, placeholders: [...item.placeholders] })),
    canvasRecipes: store.canvasRecipes.map((item) => ({ ...item, params: { ...item.params } })),
  };
}

/** 导入合并：同 id 覆盖，新 id 追加；返回本次新增/覆盖条数，便于如实汇报 */
export function mergeRecipeStore(base: RecipeStore, incoming: RecipeStore): { store: RecipeStore; added: number; replaced: number } {
  const merge = <T extends { id: string }>(current: T[], next: T[]) => {
    const list = current.map((item) => ({ ...item }));
    let added = 0;
    let replaced = 0;
    next.forEach((item) => {
      const at = list.findIndex((exist) => exist.id === item.id);
      if (at >= 0) {
        list[at] = { ...item };
        replaced += 1;
      } else {
        list.push({ ...item });
        added += 1;
      }
    });
    return { list: list.slice(0, RECIPE_LIMIT), added, replaced };
  };
  const templates = merge(base.promptTemplates, incoming.promptTemplates);
  const recipes = merge(base.canvasRecipes, incoming.canvasRecipes);
  return {
    store: {
      version: RECIPE_VERSION,
      promptTemplates: templates.list as CustomPromptTemplate[],
      canvasRecipes: recipes.list as CanvasRecipe[],
    },
    added: templates.added + recipes.added,
    replaced: templates.replaced + recipes.replaced,
  };
}

export function recipeIssueText(issues: RecipeIssue[]): string {
  if (!issues.length) return '';
  const head = issues
    .slice(0, 5)
    .map((item) => (item.index >= 0 ? `第 ${item.index + 1} 条 ${item.field}：${item.message}` : `${item.field}：${item.message}`))
    .join('；');
  return issues.length > 5 ? `${head}；另有 ${issues.length - 5} 处问题` : head;
}

export interface RecipeIO {
  read(): RecipeStore;
  write(store: RecipeStore): void;
}

export interface RecipeImportResult {
  ok: boolean;
  store: RecipeStore;
  issues: RecipeIssue[];
  added: number;
  replaced: number;
  error?: string;
}

/**
 * 导入执行：校验不过 = 一个字节都不写；写盘失败 = 保留原内容并回报原文。
 * 两种失败都不会留下"写了一半"的文件（write 由调用方保证原子落盘）。
 */
export function importRecipePackage(io: RecipeIO, raw: unknown): RecipeImportResult {
  const base = io.read();
  const checked = validateRecipePackage(raw);
  if (!checked.ok) {
    return { ok: false, store: base, issues: checked.issues, added: 0, replaced: 0, error: recipeIssueText(checked.issues) };
  }
  const merged = mergeRecipeStore(base, checked.store);
  if (!merged.added && !merged.replaced) {
    return { ok: true, store: base, issues: [], added: 0, replaced: 0 };
  }
  try {
    io.write(merged.store);
  } catch (err) {
    return { ok: false, store: base, issues: [], added: 0, replaced: 0, error: `写入失败，已保留原配方：${errorText(err)}` };
  }
  return { ok: true, store: merged.store, issues: [], added: merged.added, replaced: merged.replaced };
}
