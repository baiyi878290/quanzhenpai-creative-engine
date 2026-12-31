/**
 * 预设缩略图门禁：缺少 AI 缩略图时必须退回本地回退层，而不是显示「素材缺失」。
 * 这些都是对 canvas.js 源码的静态断言（渲染层无 DOM 环境，静态约束 + verify:canvas 回归一起兜）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.join(process.cwd(), 'src/desktop/renderer/canvas.js'), 'utf8');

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

function block(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`找不到片段起点：${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error(`找不到片段终点：${endMarker}`);
  return source.slice(start, end);
}

const attachBlock = block('function attachPresetThumbImage', 'function createPresetThumbnail');
const paintBlock = block('function paintVideoPresetThumb', 'function videoModelList');
const errorHandlerBlock = block("document.addEventListener('error'", 'cv-media-missing');
const generateBlock = block('async function generatePresetThumbnails', 'updatePresetGenerateButton');

check('预设缩略图的 img 被标记为自带回退', () => {
  assert.match(attachBlock, /img\.dataset\.presetThumb = '1'/);
});
check('全局媒体错误处理遇到预设缩略图直接放行，不插「素材缺失」占位', () => {
  assert.match(errorHandlerBlock, /el\.dataset\.presetThumb === '1'.*return/);
});
check('判断顺序：预设缩略图先被跳过，早于 missingApplied 去重', () => {
  const presetIndex = errorHandlerBlock.indexOf("presetThumb === '1'");
  const appliedIndex = errorHandlerBlock.indexOf("missingApplied === '1'");
  assert.ok(presetIndex > -1 && appliedIndex > -1 && presetIndex < appliedIndex);
});
check('风格/节奏/相机 有渐变回退底色', () => {
  assert.match(paintBlock, /thumb\.style\.background = presetGradient/);
});
check('配色用程序化色板、构图用程序化网格，不依赖图片文件', () => {
  assert.match(paintBlock, /cv-vid-tab-palette/);
  assert.match(paintBlock, /cv-vid-tab-diagram/);
});
check('5 个预设选项卡齐全（风格/配色/构图/节奏/相机）', () => {
  const categories = source.match(/key: '(style|color|comp|rhythm|camera)'/g) || [];
  assert.ok(categories.length >= 5, `实际匹配 ${categories.length} 个分类`);
});
check('视频卡片上有补齐缩略图的入口，且复用了批量生成函数', () => {
  assert.match(source, /cv-vid-thumb-fix/);
  assert.match(source, /void generatePresetThumbnails\(\)\.then\(\(\) => updateTabs\(\)\)/);
});
check('未配图片 Key 时给出可执行提示，而不是静默失败', () => {
  assert.match(generateBlock, /请先在设置 → 模型接入中配置图片 Key/);
  assert.match(generateBlock, /hasImageKey\(\)/);
});
check('「素材缺失」占位仍然保留给真实素材节点（没有被整体删掉）', () => {
  assert.match(source, /cv-media-missing/);
  assert.match(source, /素材缺失：\$\{name\}/);
});

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
