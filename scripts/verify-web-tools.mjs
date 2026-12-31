/**
 * 联网工具门禁：web_search / web_fetch
 *
 * 覆盖点：
 * 1. 工具已注册进 CORE_TOOLS，且两个都是只读工具（不进 WRITE_TOOLS）；
 * 2. web_fetch 抓 HTML：标题、实体解码、脚本样式被剔除、块级标签转换行；
 * 3. web_fetch 抓 JSON：原样返回，不被当 HTML 洗掉；
 * 4. web_fetch 拒绝 file: 协议、非 2xx 明确报错、maxChars 截断有提示；
 * 5. links=true 时返回绝对链接且去重；
 * 6. 检索配置读写：保存/读回/脱敏、有 Key 才切换到付费服务商、未知服务商被拒；
 * 7. web_search 空关键词报错；真实联网检索是外部依赖，失败只记 SKIP，不算回归。
 *
 * 用法：npx tsx scripts/verify-web-tools.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_TOOLS, WRITE_TOOLS } from '../src/tools/index.js';
import { webFetchTool, webSearchTool } from '../src/tools/web.js';
import {
  effectiveWebProvider,
  readWebSearchConfig,
  saveWebSearchConfig,
} from '../src/desktop/webSearch.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const skip = (name, detail = '') => console.log(`SKIP  ${name}${detail ? `  ${detail}` : ''}`);

const ctx = (extra = {}) => ({
  root: process.cwd(),
  approval: { mode: 'auto' },
  readOnly: true,
  maxOutput: 20000,
  ...extra,
});

const PAGE = `<!doctype html><html><head><title>测试 &amp; 页面</title>
<style>.x{color:red}</style><script>var leak = '脚本内容不该出现';</script></head>
<body><h1>标题一</h1><p>第一段 &lt;保留&gt; 文本</p>
<a href="/next">下一页</a><a href="/next">重复链接</a>
<a href="https://example.com/doc">外部文档</a>
<script>console.log('再来一段脚本')</script></body></html>`;

async function main() {
  const server = http.createServer((req, res) => {
    if (req.url === '/doc') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    if (req.url === '/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, list: [1, 2, 3] }));
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><head><title>长文</title></head><body>${'长'.repeat(4000)}</body></html>`);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const names = CORE_TOOLS.map((tool) => tool.schema.function.name);
    check('web_search / web_fetch 已注册进 CORE_TOOLS',
      names.includes('web_search') && names.includes('web_fetch'), names.join(','));
    check('两个联网工具都是只读工具（不进 WRITE_TOOLS）',
      !WRITE_TOOLS.has('web_search') && !WRITE_TOOLS.has('web_fetch'));

    const doc = await webFetchTool.run({ url: `${base}/doc` }, ctx());
    check('web_fetch 提取到页面标题并解码实体',
      doc.includes('标题：测试 & 页面'), doc.split('\n')[0]);
    check('web_fetch 剔除脚本与样式内容',
      !doc.includes('脚本内容不该出现') && !doc.includes('color:red'));
    check('web_fetch 保留正文与实体解码',
      doc.includes('第一段 <保留> 文本') && doc.includes('标题一'));
    check('web_fetch 返回最终 URL 与状态', doc.includes(`URL：${base}/doc`) && doc.includes('状态：200'),
      doc.split('\n')[2]);

    const withLinks = await webFetchTool.run({ url: `${base}/doc`, links: true }, ctx());
    const linkLines = withLinks.split('\n').filter((line) => line.startsWith('- '));
    check('links=true 返回绝对链接且去重',
      linkLines.some((line) => line.includes(`127.0.0.1`) && line.includes('/next'))
      && linkLines.some((line) => line.includes('https://example.com/doc'))
      && linkLines.filter((line) => line.includes('/next')).length === 1,
      `${linkLines.length} 条`);

    const json = await webFetchTool.run({ url: `${base}/data` }, ctx());
    check('JSON 响应原样返回（不被当 HTML 洗掉）',
      json.includes('"ok":true') && json.includes('[1,2,3]'));

    const big = await webFetchTool.run({ url: `${base}/big`, maxChars: 800 }, ctx());
    check('maxChars 生效并提示截断',
      big.includes('正文已截断') && big.split('--- 正文 ---')[1].trim().length < 1000,
      `正文 ${big.split('--- 正文 ---')[1].trim().length} 字符`);

    let protocolError = '';
    try {
      await webFetchTool.run({ url: 'file:///C:/Windows/win.ini' }, ctx());
    } catch (error) {
      protocolError = error.message;
    }
    check('web_fetch 拒绝 file: 协议', protocolError.includes('只支持 http/https'), protocolError);

    let statusError = '';
    try {
      await webFetchTool.run({ url: `${base}/missing` }, ctx());
    } catch (error) {
      statusError = error.message;
    }
    check('web_fetch 非 2xx 明确报错', statusError.includes('HTTP 404'), statusError);

    let emptyQuery = '';
    try {
      await webSearchTool.run({ query: '  ' }, ctx());
    } catch (error) {
      emptyQuery = error.message;
    }
    check('web_search 空关键词直接报错', emptyQuery.includes('query 不能为空'), emptyQuery);

    // 配置读写：临时目录，不碰真实配置
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'websearch-'));
    const saved = saveWebSearchConfig(tempDir, { provider: 'tavily', apiKey: 'tvly-abcdef123456' });
    const reloaded = readWebSearchConfig(tempDir);
    check('检索配置保存并脱敏回显',
      saved.ok && saved.key === 'tvly····3456' && reloaded.provider === 'tavily'
      && reloaded.apiKey === 'tvly-abcdef123456' && saved.status.includes('生效：Tavily'),
      `${saved.key} / ${saved.status}`);
    const fallback = saveWebSearchConfig(tempDir, { provider: 'brave', apiKey: '', clearKey: true });
    check('付费服务商但没有 Key 时回退免 Key 引擎',
      fallback.provider === 'bing' && effectiveWebProvider(readWebSearchConfig(tempDir)) === 'bing',
      fallback.status);
    const bad = saveWebSearchConfig(tempDir, { provider: 'not-exist' });
    check('未知服务商被拒绝', bad.ok === false && bad.error.includes('未知服务商'), bad.error);
    const keep = saveWebSearchConfig(tempDir, { provider: 'tavily', apiKey: 'tvly-keep' });
    const keep2 = saveWebSearchConfig(tempDir, { provider: 'tavily', apiKey: '' });
    check('apiKey 留空表示不修改既有 Key',
      keep.ok && keep2.ok && readWebSearchConfig(tempDir).apiKey === 'tvly-keep',
      keep2.status);
    fs.rmSync(tempDir, { recursive: true, force: true });

    // 真实联网检索：外部依赖，失败只记 SKIP
    try {
      const live = await webSearchTool.run({ query: 'Node.js fetch API', count: 3 }, ctx({ maxOutput: 4000 }));
      check('真实联网检索可用（免 Key 引擎）', live.includes('http') && /引擎：(bing|duckduckgo)/.test(live), live.split('\n')[0]);
    } catch (error) {
      skip('真实联网检索可用（免 Key 引擎）', `外部网络不可用：${String(error.message).slice(0, 80)}`);
    }
  } finally {
    server.close();
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
