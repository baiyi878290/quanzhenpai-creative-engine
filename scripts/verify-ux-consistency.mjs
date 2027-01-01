#!/usr/bin/env node
/**
 * 全站交互一致性门禁（静态）
 *
 * 这套优化把「空态 / 加载 / 失败重试 / 按钮忙碌态 / toast 分级」收口到 window.qfUi，
 * 后续任何页面如果绕过公共层、或用回 prompt/alert，都会让体验重新分裂，
 * 所以这里做静态扫描：不追求覆盖率百分比，只守住几条会被用户直接感知的底线。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'desktop', 'renderer');
const read = (name) => fs.readFileSync(path.join(RENDERER, name), 'utf8');

const html = read('studio.html');
const studio = read('studio.js');
const assistant = read('assistant.js');
const canvas = read('canvas.js');
const all = { studio, assistant, canvas };

const count = (src, token) => (src.match(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;

const results = [];
const check = (name, pass, detail) => results.push({ name, pass, detail });

/* 1) 禁止阻塞式文本输入 / 提示弹窗：全站统一走就地输入与 toast。
      confirm 仍保留在删除类操作上（桌面端二次确认可接受），只统计不判失败。 */
const nativeDialogs = [];
for (const [file, src] of Object.entries(all)) {
  for (const m of src.matchAll(/window\.(prompt|alert)\s*\(/g)) {
    const line = src.slice(0, m.index).split('\n').length;
    nativeDialogs.push(`${file}:${line} ${m[1]}`);
  }
}
const confirmCount = count(studio, 'window.confirm(') + count(assistant, 'window.confirm(') + count(canvas, 'window.confirm(');
check('无阻塞式输入/提示弹窗（prompt/alert）', nativeDialogs.length === 0, nativeDialogs.slice(0, 6).join('; '));
console.log(`INFO  window.confirm 仍用于删除确认：${confirmCount} 处`);

/* 2) 公共层必须真的被用起来：数量为底线，避免「写了工厂没人调」 */
const usage = {
  empty: count(studio, 'ui.empty(') + count(assistant, 'ui.empty(') + count(canvas, 'ui.empty('),
  error: count(studio, 'ui.error(') + count(assistant, 'ui.error(') + count(canvas, 'ui.error('),
  busy: count(studio, 'ui.busy(') + count(assistant, 'ui.busy(') + count(canvas, 'ui.busy('),
  loading: count(studio, 'ui.loading(') + count(assistant, 'ui.loading(') + count(canvas, 'ui.loading('),
};
check('ui.empty 覆盖列表页空态（≥12 处）', usage.empty >= 12, `实际 ${usage.empty}`);
check('ui.error 覆盖失败重试（≥6 处）', usage.error >= 6, `实际 ${usage.error}`);
check('ui.busy 覆盖异步按钮（≥8 处）', usage.busy >= 8, `实际 ${usage.busy}`);
check('ui.loading 用于加载态（≥3 处）', usage.loading >= 3, `实际 ${usage.loading}`);

/* 3) 路由完整性：侧栏每一条（settings 是弹层，不是页面）都要有对应页面容器 */
const declared = [...html.matchAll(/class="nav-item"\s+data-page="([a-z0-9-]+)"/g)].map((m) => m[1]);
const pageIds = new Set([...html.matchAll(/id="page-([a-z0-9-]+)"/g)].map((m) => m[1]));
const missingPage = declared.filter((page) => page !== 'settings' && !pageIds.has(page));
check('侧栏条目都有对应页面容器', missingPage.length === 0, missingPage.join(','));

/* 4) 设置面板：导航项、面板容器、生效说明三者一一对应。
     生效说明是每页区块内的 <div class="settings-effect" data-settings-effect>，
     所以按 data-settings-page 切开 HTML 后逐段检查，而不是按属性值匹配。 */
const navTargets = [...html.matchAll(/data-settings-target="([a-z0-9-]+)"/g)].map((m) => m[1]);
const chunks = html.split(/data-settings-page="/).slice(1);
const pageHasEffect = new Map();
for (const chunk of chunks) {
  const name = chunk.slice(0, chunk.indexOf('"'));
  pageHasEffect.set(name, /class="settings-effect"/.test(chunk));
}
const orphan = navTargets.filter((page) => !pageHasEffect.has(page));
const noEffect = navTargets.filter((page) => pageHasEffect.get(page) !== true);
check('设置子页都有对应面板容器', orphan.length === 0, orphan.join(','));
check('设置子页都有生效方式说明', noEffect.length === 0, noEffect.join(','));

/* 5) 画布性能红线不能被回退：裁剪与 contain 决策是实测出来的 */
check('画布视口裁剪仍在位', /function applyCull\(/.test(canvas), '缺少 applyCull');
check('节点容器保留 contain:layout style', /\.cv-node\{contain:layout style\}/.test(html), '缺少 contain 规则');
check('未引入 paint containment', !/\.cv-node\{[^}]*contain:[^}]*paint/.test(html), '发现 paint containment');

const failed = results.filter((item) => !item.pass);
for (const item of results) {
  console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  · ${item.detail || '未命中'}`}`);
}
console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`);
process.exit(failed.length ? 1 : 0);
