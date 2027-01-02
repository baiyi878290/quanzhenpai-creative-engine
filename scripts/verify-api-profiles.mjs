/**
 * 自定义云端模型接口门禁（多模型档案 / 端点归一 / 请求体兼容 / 调用记录）
 *
 * 为什么要有这个门禁：这次修的三类 bug 都属于「界面上看着对、真实链路是另一回事」——
 *   1) 地址被拼两次 → 404；2) 界面填的 path 根本没被用；3) 记录压根没落盘。
 * 所以断言必须打在真实函数上（splitEndpoint / resolveChatEndpoint / chat / recordApiCall），
 * 不看界面、不看注释。
 *
 * 跑法：npm run verify:api-profiles
 * 退出码：0 = 全通过；1 = 有失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  blankProfile,
  collapseChatPath,
  normalizeApiProfiles,
  pickProfileFor,
  profileForSave,
  resolveChatEndpoint,
  splitEndpoint,
} from '../src/desktop/apiProfiles.ts';
import {
  apiCallLogDir,
  clearApiCalls,
  configureApiCallLog,
  pruneApiCalls,
  readApiCalls,
  recordApiCall,
} from '../src/desktop/apiCallLog.ts';
import { normalizeApiConfigs } from '../src/desktop/apiConfig.ts';
import { chat, setLlmFetch } from '../src/llm.ts';

const results = [];
const checks = [];
/** 只登记，统一在文件末尾按顺序执行：有异步断言（真实驱动 chat()），必须串行 await */
const check = (name, fn) => {
  checks.push({ name, fn });
};
const assert = (cond, message) => {
  if (!cond) throw new Error(message || '断言失败');
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-api-profiles-'));
configureApiCallLog(tmpRoot);

const YULIAPI = 'https://ai.yuliapi.com/v1/chat/completions';

/* ── A. 端点归一（5） ── */

check('A1 粘贴完整接入地址自动拆成 baseUrl + path', () => {
  const got = splitEndpoint({ baseUrl: YULIAPI });
  assert(got.baseUrl === 'https://ai.yuliapi.com/v1', `baseUrl=${got.baseUrl}`);
  assert(got.path === '/chat/completions', `path=${got.path}`);
  return `${got.baseUrl} + ${got.path}`;
});

check('A2 只填 base 且带尾斜杠时补默认路径', () => {
  const got = splitEndpoint({ baseUrl: 'https://ai.yuliapi.com/v1/' });
  assert(got.baseUrl === 'https://ai.yuliapi.com/v1', `baseUrl=${got.baseUrl}`);
  assert(got.path === '/chat/completions', `path=${got.path}`);
  return got.baseUrl + got.path;
});

check('A3 拆分幂等：对结果再拆一次不变化', () => {
  const once = splitEndpoint({ baseUrl: YULIAPI });
  const twice = splitEndpoint(once);
  assert(JSON.stringify(once) === JSON.stringify(twice), `${JSON.stringify(once)} vs ${JSON.stringify(twice)}`);
  return '幂等';
});

check('A4 resolveChatEndpoint 不会把 /chat/completions 拼两次', () => {
  const url = resolveChatEndpoint({ baseUrl: YULIAPI, path: '/chat/completions' });
  assert(url === YULIAPI, `实际=${url}`);
  assert(!url.includes('/chat/completions/chat/completions'), '出现双拼');
  return url;
});

check('A5 已被拼坏的历史地址能折叠回去 + 无前导斜杠的 path 自动补', () => {
  const fixed = collapseChatPath('https://x.test/v1/chat/completions/chat/completions');
  assert(fixed === 'https://x.test/v1/chat/completions', `实际=${fixed}`);
  const got = splitEndpoint({ baseUrl: 'https://x.test/v1', path: 'chat/completions' });
  assert(got.path === '/chat/completions', `path=${got.path}`);
  return fixed;
});

/* ── B. 档案存储（5） ── */

check('B1 白名单收敛：多余字段不会带进档案', () => {
  const list = normalizeApiProfiles([
    { id: 'p1', name: 'A', baseUrl: 'https://a.test/v1', model: 'm1', purposes: ['chat'], enabled: true, secretExtra: 'x' },
  ]);
  assert(list.length === 1, '档案数不对');
  assert(!('secretExtra' in list[0]), '多余字段被保留');
  return '已收敛';
});

check('B2 重复 id 只保留第一条', () => {
  const list = normalizeApiProfiles([
    { id: 'dup', name: 'first', baseUrl: 'https://a.test/v1' },
    { id: 'dup', name: 'second', baseUrl: 'https://b.test/v1' },
  ]);
  assert(list.length === 1 && list[0].name === 'first', `实际=${JSON.stringify(list.map((i) => i.name))}`);
  return '去重';
});

check('B3 未声明用途时默认按对话使用', () => {
  const list = normalizeApiProfiles([{ id: 'p2', name: 'B', baseUrl: 'https://b.test/v1' }]);
  assert(list[0].purposes.includes('chat'), `purposes=${JSON.stringify(list[0].purposes)}`);
  return 'chat';
});

check('B4 两条档案共存，互不覆盖（含各自的模型与密钥）', () => {
  const list = normalizeApiProfiles([
    profileForSave({ id: 'a', name: 'yuliapi', baseUrl: 'https://ai.yuliapi.com/v1', model: 'gpt-6.1-terra', apiKey: 'k1', purposes: ['chat'], enabled: true }),
    profileForSave({ id: 'b', name: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'k2', purposes: ['storyboard'], enabled: true }),
  ]);
  assert(list.length === 2, `档案数=${list.length}`);
  assert(list[0].model === 'gpt-6.1-terra' && list[1].model === 'deepseek-chat', '模型串了');
  assert(list[0].apiKey === 'k1' && list[1].apiKey === 'k2', '密钥串了');
  return '2 条独立';
});

check('B5 按用途取到正确档案（对话 / 分镜 / 看图）', () => {
  const list = normalizeApiProfiles([
    profileForSave({ id: 'c', name: 'chat', baseUrl: 'https://c.test/v1', model: 'm-chat', purposes: ['chat'], enabled: true }),
    profileForSave({ id: 's', name: 'board', baseUrl: 'https://s.test/v1', model: 'm-board', purposes: ['storyboard'], enabled: true }),
    profileForSave({ id: 'v', name: 'vision', baseUrl: 'https://v.test/v1', model: 'm-vision', purposes: ['vision'], enabled: true }),
  ]);
  assert(pickProfileFor(list, 'chat')?.model === 'm-chat', 'chat 取错');
  assert(pickProfileFor(list, 'storyboard')?.model === 'm-board', 'storyboard 取错');
  assert(pickProfileFor(list, 'vision')?.model === 'm-vision', 'vision 取错');
  return '三条各就各位';
});

/* ── C. 请求体兼容（3）：直接驱动真实 chat()，用假 fetch 抓请求体 ── */

const baseCfg = {
  apiKey: 'sk-test',
  baseUrl: 'https://ai.yuliapi.com/v1',
  model: 'gpt-6.1-terra',
  workspace: tmpRoot,
  maxTurns: 1,
  concurrency: 1,
  approval: 'auto',
  maxOutput: 1024,
  temperature: 0.7,
  verifyCommand: null,
  repairRounds: 0,
};

const okJson = (text = 'pong', usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }) => ({
  ok: true,
  status: 200,
  headers: { get: (key) => (String(key).toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => ({ choices: [{ message: { content: text } }], usage }),
  text: async () => '',
});

check('C1 minimal 模式只发 model/messages/temperature', async () => {
  let body = null;
  setLlmFetch(async (_url, init) => {
    body = JSON.parse(init.body);
    return okJson();
  });
  await chat({ ...baseCfg, compat: 'minimal', chatEndpoint: YULIAPI }, [{ role: 'user', content: 'hi' }], [], 'gpt-6.1-terra');
  const keys = Object.keys(body).sort();
  assert(!('stream_options' in body), '不应带 stream_options');
  assert(!('tools' in body), '不应带 tools');
  assert(!('reasoning_effort' in body), '不应带 reasoning_effort');
  assert(body.model === 'gpt-6.1-terra' && Array.isArray(body.messages), '核心字段缺失');
  return keys.join(',');
});

check('C2 openai 模式保留 tools/tool_choice', async () => {
  let body = null;
  setLlmFetch(async (_url, init) => {
    body = JSON.parse(init.body);
    return okJson();
  });
  const tools = [{ type: 'function', function: { name: 'noop', description: 'x', parameters: { type: 'object', properties: {} } } }];
  await chat({ ...baseCfg, chatEndpoint: YULIAPI }, [{ role: 'user', content: 'hi' }], tools, 'gpt-6.1-terra');
  assert(Array.isArray(body.tools) && body.tool_choice === 'auto', 'tools 未随请求发出');
  return 'tools=1';
});

check('C3 400 unknown-param 自动降档重试一次，第二次不带扩展字段', async () => {
  let calls = 0;
  let second = null;
  setLlmFetch(async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    if (calls === 1) {
      return {
        ok: false,
        status: 400,
        headers: { get: () => 'application/json' },
        json: async () => ({}),
        text: async () => '{"error":"unknown parameter: temperature"}',
      };
    }
    second = body;
    return okJson();
  });
  const res = await chat({ ...baseCfg, chatEndpoint: YULIAPI }, [{ role: 'user', content: 'hi' }], [], 'gpt-6.1-terra');
  assert(calls === 2, `调用次数=${calls}`);
  assert(second && !('temperature' in second), '第二次仍带 temperature');
  assert(res.text === 'pong', '降档后没有拿到结果');
  return '重试 1 次';
});

/* ── D. 调用记录（6） ── */

const today = new Date().toISOString().slice(0, 10);

check('D1 成功调用落一条 ok=true 的记录（含模型与 usage）', () => {
  const recs = readApiCalls({ limit: 20 });
  const hit = recs.find((r) => r.ok && r.model === 'gpt-6.1-terra');
  assert(hit, '没有找到成功记录');
  assert(hit.usage && hit.usage.total === 5, `usage=${JSON.stringify(hit.usage)}`);
  assert(hit.host === 'ai.yuliapi.com', `host=${hit.host}`);
  return `${hit.status} · ${hit.ms}ms`;
});

check('D2 失败调用落一条 ok=false 且带状态码与摘要', async () => {
  setLlmFetch(async () => ({
    ok: false,
    status: 401,
    headers: { get: () => 'application/json' },
    json: async () => ({}),
    text: async () => '{"error":"invalid api key"}',
  }));
  let threw = false;
  try {
    await chat({ ...baseCfg, chatEndpoint: YULIAPI }, [{ role: 'user', content: 'hi' }], [], 'gpt-6.1-terra');
  } catch {
    threw = true;
  }
  assert(threw, '401 应当抛错');
  const bad = readApiCalls({ limit: 20 }).find((r) => !r.ok && r.status === 401);
  assert(bad, '没有找到失败记录');
  assert(bad.errorBrief && bad.errorBrief.includes('invalid api key'), `errorBrief=${bad.errorBrief}`);
  return '401 已记录';
});

check('D3 记录里绝不出现密钥与消息正文', () => {
  const file = path.join(apiCallLogDir(), `${today}.ndjson`);
  const raw = fs.readFileSync(file, 'utf8');
  assert(!raw.includes('sk-test'), '文件里出现了 apiKey');
  assert(!raw.includes('"messages"'), '文件里出现了 messages');
  assert(!raw.includes('authorization'), '文件里出现了鉴权头');
  return `${(raw.length / 1024).toFixed(1)}KB 无敏感字段`;
});

check('D4 按天分文件落盘', () => {
  const files = fs.readdirSync(apiCallLogDir()).filter((name) => name.endsWith('.ndjson'));
  assert(files.includes(`${today}.ndjson`), `目录里=${files.join(',')}`);
  return files.join(',');
});

check('D5 30 天前的记录会被清理，近期文件保留', () => {
  const old = new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(apiCallLogDir(), `${old}.ndjson`), '{"at":"x","ok":true}\n', 'utf8');
  const removed = pruneApiCalls();
  assert(removed >= 1, `未清理，removed=${removed}`);
  assert(!fs.existsSync(path.join(apiCallLogDir(), `${old}.ndjson`)), '旧文件仍在');
  assert(fs.existsSync(path.join(apiCallLogDir(), `${today}.ndjson`)), '今天的文件被误删');
  return `清理 ${removed} 份`;
});

check('D6 clearApiCalls 清空全部记录', () => {
  const removed = clearApiCalls();
  assert(removed >= 1, `removed=${removed}`);
  assert(readApiCalls({ limit: 10 }).length === 0, '清空后仍能读到记录');
  return `删除 ${removed} 份`;
});

/* ── E. 迁移与兼容（3） ── */

check('E1 旧 llm 槽位里被存成完整地址的配置读出来已规整', () => {
  const configs = normalizeApiConfigs({ llm: { baseUrl: YULIAPI, path: '', enabled: true } });
  assert(configs.llm.baseUrl === 'https://ai.yuliapi.com/v1', `baseUrl=${configs.llm.baseUrl}`);
  assert(configs.llm.path === '/chat/completions', `path=${configs.llm.path}`);
  return `${configs.llm.baseUrl}${configs.llm.path}`;
});

check('E2 没有档案时按用途取不到（调用方应回落旧配置而不是报错）', () => {
  assert(pickProfileFor([], 'chat') === null, '空列表不应命中');
  const disabled = normalizeApiProfiles([blankProfile({ baseUrl: 'https://x.test/v1', enabled: false })]);
  assert(pickProfileFor(disabled, 'chat') === null, '未启用的档案不应命中');
  return '回落旧配置';
});

check('E3 其他槽位（图片/视频）配置不受本次改动影响', () => {
  const configs = normalizeApiConfigs({
    image: { baseUrl: 'https://api.siliconflow.cn/v1', path: '/images/generations', model: 'Kolors', enabled: true },
    llm: { baseUrl: 'https://a.test/v1', path: '/chat/completions' },
  });
  assert(configs.image.baseUrl === 'https://api.siliconflow.cn/v1', '图片 baseUrl 被改了');
  assert(configs.image.path === '/images/generations', '图片路径被改了');
  assert(configs.image.model === 'Kolors', '图片模型被改了');
  return '图片槽位原样';
});

/* ── 收尾：按登记顺序串行执行（异步断言要 await，否则失败会被吞掉） ── */

for (const item of checks) {
  try {
    const detail = await item.fn();
    results.push({ name: item.name, ok: true, detail });
    console.log(`PASS  ${item.name}${detail ? `  ${detail}` : ''}`);
  } catch (err) {
    results.push({ name: item.name, ok: false, detail: err.message });
    console.log(`FAIL  ${item.name}  ${err.message}`);
  }
}

setLlmFetch(fetch);
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch {
  // 临时目录清理失败不影响结论
}

const passed = results.filter((item) => item.ok).length;
const total = results.length;
console.log('');
console.log(`${passed}/${total} 通过`);
if (passed !== total) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
