/**
 * 模板/配方导入导出门禁（S5 / D2）
 *
 * 前 12 条跑 recipes.ts 的真实逻辑，重点覆盖验收要求的两条回滚路径：
 *   - 校验不过：一个字节都不写（write 调用次数为 0），已有内容原样保留；
 *   - 写盘失败：内存里的 store 回到导入前，错误原文透出。
 * 后 5 条是静态断言：通道、preload、设置页入口、落盘方式（临时文件改名）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRecipePackage,
  emptyRecipeStore,
  importRecipePackage,
  mergeRecipeStore,
  readCanvasRecipe,
  readPromptTemplate,
  recipeIssueText,
  RECIPE_LIMIT,
  validateRecipePackage,
} from '../src/desktop/recipes.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

const TEMPLATE = {
  id: 'tpl_hero',
  name: '主角定妆照',
  group: '角色与场景',
  desc: '同一角色的定妆照，用于后续一致性',
  prompt: '角色定妆照：{{角色}}，中性灰背景，柔和布光。',
  placeholders: ['角色'],
  suggestRatio: '16:9',
};

const RECIPE = {
  id: 'rcp_city_night',
  title: '城市夜景出图',
  kind: 'image',
  model: 'flux-pro',
  prompt: '雨夜霓虹街道，浅景深，电影感',
  ratio: '21:9',
  params: { steps: 30, sampler: 'dpmpp_2m' },
};

function pack(overrides = {}) {
  return { schema: 'qframe-recipes', version: 1, exportedAt: '2027-01-01T00:00:00.000Z', promptTemplates: [TEMPLATE], canvasRecipes: [RECIPE], ...overrides };
}

function fakeIO(initial = emptyRecipeStore()) {
  const state = { store: initial, writes: 0, fail: false };
  return {
    state,
    io: {
      read: () => state.store,
      write: (next) => {
        state.writes += 1;
        if (state.fail) throw new Error('磁盘只读');
        state.store = next;
      },
    },
  };
}

check('合法包：新增与覆盖计数正确，落盘一次', () => {
  const base = emptyRecipeStore();
  base.promptTemplates.push({ ...TEMPLATE, name: '旧名字' });
  const { state, io } = fakeIO(base);
  const result = importRecipePackage(io, pack());
  assert.equal(result.ok, true, result.error);
  assert.equal(result.added, 1, '配方是新增');
  assert.equal(result.replaced, 1, '同 id 模板被覆盖');
  assert.equal(state.writes, 1);
  assert.equal(state.store.promptTemplates[0].name, '主角定妆照');
  assert.equal(state.store.canvasRecipes.length, 1);
});

check('校验不过：一个字节都不写，原内容原样保留', () => {
  const base = emptyRecipeStore();
  base.canvasRecipes.push({ ...RECIPE });
  const { state, io } = fakeIO(base);
  const result = importRecipePackage(io, pack({ schema: 'other-format' }));
  assert.equal(result.ok, false);
  assert.equal(state.writes, 0, '校验不过时不应调用 write');
  assert.equal(state.store.canvasRecipes.length, 1);
  assert.match(result.error, /schema/);
});

check('版本不兼容：整包拒绝', () => {
  const { io } = fakeIO();
  const result = importRecipePackage(io, pack({ version: 99 }));
  assert.equal(result.ok, false);
  assert.match(result.error, /版本不兼容/);
});

check('单条缺字段：报出第几条哪个字段，整包拒绝', () => {
  const { state, io } = fakeIO();
  const result = importRecipePackage(io, pack({
    promptTemplates: [TEMPLATE, { ...TEMPLATE, id: 'tpl_ok_2', name: '第二套' }],
    canvasRecipes: [RECIPE, { ...RECIPE, id: 'rcp_bad', prompt: '   ' }],
  }));
  assert.equal(result.ok, false);
  assert.equal(state.writes, 0);
  assert.match(result.error, /第 2 条 prompt/, result.error);
});

check('id 含非法字符被拒（避免与内置 id 撞车）', () => {
  const read1 = readCanvasRecipe({ ...RECIPE, id: '../../etc/passwd' }, 0);
  assert.equal(read1.value, null);
  assert.match(read1.issues[0].message, /非法字符/);
  const read2 = readPromptTemplate({ ...TEMPLATE, id: 'x' }, 0);
  assert.equal(read2.value, null);
});

check('重复 id 被拒（同包里两个同名条目无法判断谁生效）', () => {
  const { io } = fakeIO();
  const result = importRecipePackage(io, pack({
    promptTemplates: [TEMPLATE, { ...TEMPLATE }],
  }));
  assert.equal(result.ok, false);
  assert.match(result.error, /id 重复/);
});

check('kind 只接受 image/video/audio', () => {
  const bad = readCanvasRecipe({ ...RECIPE, kind: 'audio-video' }, 0);
  assert.equal(bad.value, null);
  assert.match(bad.issues[0].message, /image \/ video \/ audio/);
});

check('写盘失败：store 回到导入前，错误原文透出（回滚）', () => {
  const base = emptyRecipeStore();
  const { state, io } = fakeIO(base);
  state.fail = true;
  const result = importRecipePackage(io, pack());
  assert.equal(result.ok, false);
  assert.equal(result.store.canvasRecipes.length, 0, '失败后不能用写了一半的结果');
  assert.equal(state.store.canvasRecipes.length, 0);
  assert.match(result.error, /磁盘只读/, '错误原文必须透出');
  assert.match(result.error, /已保留原配方/);
});

check('没有可导入条目时是 no-op，不写盘也不报错', () => {
  const { state, io } = fakeIO();
  const result = importRecipePackage(io, pack({ promptTemplates: [], canvasRecipes: [] }));
  assert.equal(result.ok, true);
  assert.equal(result.added, 0);
  assert.equal(state.writes, 0);
});

check(`单类条目超过上限 ${RECIPE_LIMIT} 条被拒`, () => {
  const many = Array.from({ length: RECIPE_LIMIT + 1 }, (_, index) => ({ ...RECIPE, id: `rcp_${index}` }));
  const checked = validateRecipePackage(pack({ canvasRecipes: many }));
  assert.equal(checked.ok, false);
  assert.ok(checked.issues.some((item) => /超过上限/.test(item.message)));
});

check('导出包带 schema/version/exportedAt，且与内存对象深拷贝隔离', () => {
  const store = emptyRecipeStore();
  store.canvasRecipes.push({ ...RECIPE });
  const pkg = buildRecipePackage(store, '2027-01-01T00:00:00.000Z');
  assert.equal(pkg.schema, 'qframe-recipes');
  assert.equal(pkg.version, 1);
  assert.equal(pkg.exportedAt, '2027-01-01T00:00:00.000Z');
  pkg.canvasRecipes[0].params.steps = 99;
  assert.equal(store.canvasRecipes[0].params.steps, 30, '导出物不能反向改内存');
});

check('问题汇总文本：前 5 条明细 + 剩余条数', () => {
  const issues = Array.from({ length: 8 }, (_, index) => ({ scope: 'canvasRecipes', index, field: 'prompt', message: '缺少提示词正文' }));
  const text = recipeIssueText(issues);
  assert.match(text, /第 1 条 prompt/);
  assert.match(text, /另有 3 处问题/);
  assert.equal(recipeIssueText([]), '');
});

check('mergeRecipeStore 不改入参（避免调用方数据被就地改掉）', () => {
  const base = emptyRecipeStore();
  base.promptTemplates.push({ ...TEMPLATE, name: '旧' });
  const incoming = { ...emptyRecipeStore(), promptTemplates: [{ ...TEMPLATE, name: '新' }] };
  const merged = mergeRecipeStore(base, incoming);
  assert.equal(base.promptTemplates[0].name, '旧');
  assert.equal(merged.store.promptTemplates[0].name, '新');
});

check('通道 recipes:list / recipes:export / recipes:import 已注册', () => {
  const channels = read('src/desktop/bridge/channels.ts');
  assert.match(channels, /recipesList: 'recipes:list'/);
  assert.match(channels, /recipesExport: 'recipes:export'/);
  assert.match(channels, /recipesImport: 'recipes:import'/);
});

check('preload 暴露 recipesList / recipesExport / recipesImport', () => {
  const preload = read('src/desktop/preload.ts');
  for (const name of ['recipesList', 'recipesExport', 'recipesImport']) {
    assert.match(preload, new RegExp(`${name}: \\(\\) => ipcRenderer\\.invoke\\(CH_IPC\\.${name}\\)`), `${name} 未暴露`);
  }
});

check('主进程：先校验后落盘，落盘走临时文件改名，读盘复用同一套校验', () => {
  const main = read('src/desktop/main.ts');
  assert.match(main, /importRecipePackage\(/);
  assert.match(main, /writeRecipeStoreTo\(file, store\)/);
  assert.match(main, /\.tmp`/, '应写临时文件再改名');
  assert.match(main, /fs\.renameSync\(tmp, file\)/);
  assert.match(main, /validateRecipePackage\(/, '读盘要复用校验，手工改坏的文件不该炸掉设置页');
});

check('设置页有导入/导出入口与状态位，失败文案说明"未改动任何配方"', () => {
  const html = read('src/desktop/renderer/studio.html');
  assert.match(html, /id="sRecipesImport"/);
  assert.match(html, /id="sRecipesExport"/);
  assert.match(html, /id="sRecipesStatus"/);
  const js = read('src/desktop/renderer/studio.js');
  assert.match(js, /async function runRecipeImport/);
  assert.match(js, /未改动任何配方/);
  assert.match(js, /void paintRecipes\(\)/);
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
