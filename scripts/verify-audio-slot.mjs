/**
 * 云端音乐 / 音效生成门禁：配置层（music 槽位与预设）+ 逻辑层（三分支取址、错误原文透传）。
 * 全部走本地 mock 服务，不需要真机窗口与真实密钥。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API_SLOTS, PROVIDER_PRESETS, defaultApiConfigs, normalizeApiConfigs } from '../src/desktop/apiConfig.ts';
import { generateAudio, AUDIO_NOT_CONFIGURED } from '../src/desktop/audioProviders.ts';

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const token = Date.now().toString(36);
const outDir = path.join(os.tmpdir(), `qframe-audio-${token}`);
let lastBody = null;
let lastAuth = '';

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    // 只记录 POST 的鉴权头：产物下载的 GET 不带鉴权，会覆盖掉要断言的值
    if (req.method === 'POST') lastAuth = String(req.headers.authorization || '');
    if (req.method === 'POST' && req.url === '/v1/audio/generations') {
      lastBody = raw ? JSON.parse(raw) : null;
      const url = `http://127.0.0.1:${server.address().port}/out/a.mp3`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ url }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/bad') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad model' } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/custom') {
      const url = `http://127.0.0.1:${server.address().port}/out/b.wav`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ audio_url: url }] }));
      return;
    }
    if (req.method === 'GET' && (req.url === '/out/a.mp3' || req.url === '/out/b.wav')) {
      res.writeHead(200, { 'Content-Type': req.url.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg' });
      res.end(Buffer.from('QFRAME-AUDIO-MOCK-BYTES'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const cfg = (patch) => ({ ...defaultApiConfigs().music, enabled: true, apiKey: 'k-test', ...patch });

try {
  /* ── 配置层 ── */
  const defaults = defaultApiConfigs().music;
  check(
    'music 槽位默认关闭且路径为 /audio/generations',
    Boolean(defaults) && defaults.enabled === false && defaults.path === '/audio/generations' && defaults.model === '',
    `path=${defaults && defaults.path} model=${defaults && (defaults.model || '空')}`,
  );
  const normalized = normalizeApiConfigs({ music: { model: 'my-model', apiKey: 'sk-x', unknown: 1 } }).music;
  check(
    'normalize 保留 model / apiKey 并忽略未知字段',
    normalized.model === 'my-model' && normalized.apiKey === 'sk-x' && normalized.unknown === undefined,
    `model=${normalized.model} key=${normalized.apiKey || '空'}`,
  );
  const musicSlot = API_SLOTS.find((item) => item.slot === 'music');
  check('设置页槽位列表含 music', Boolean(musicSlot), musicSlot ? musicSlot.title : '缺失');
  const musicPresets = PROVIDER_PRESETS.filter((item) => item.kind === 'music');
  check(
    'music 三档预设齐全且都不预置模型名',
    musicPresets.length === 3 && musicPresets.every((item) => Array.isArray(item.models) && item.models.length === 0),
    musicPresets.map((item) => item.id).join(' / '),
  );

  /* ── 逻辑层：未配置 ── */
  const notConfigured = await generateAudio(defaultApiConfigs().music, { prompt: '轻柔钢琴' }, { outDir });
  check(
    '未配置时给出明确说明而不是静默失败',
    notConfigured.ok === false && String(notConfigured.error).includes('未配置'),
    String(notConfigured.error).slice(0, 40),
  );
  check('未配置文案与常量一致', notConfigured.error === AUDIO_NOT_CONFIGURED && AUDIO_NOT_CONFIGURED.includes('ComfyUI'));

  /* ── 逻辑层：openai 分支 ── */
  const ok = await generateAudio(
    cfg({ baseUrl: base + '/v1', path: '/audio/generations', model: 'mock-model' }),
    { prompt: '轻快电子乐', seconds: 30 },
    { outDir },
  );
  const savedBytes = ok.raw && fs.existsSync(ok.raw) ? fs.statSync(ok.raw).size : 0;
  check('openai 分支取到 url 并落盘', ok.ok === true && savedBytes > 0, `${ok.path || ok.error} ${savedBytes}B`);
  check('请求体带上了配置的模型与提示词', lastBody && lastBody.model === 'mock-model' && lastBody.prompt === '轻快电子乐', JSON.stringify(lastBody));
  check('鉴权头按配置注入', lastAuth === 'Bearer k-test', lastAuth || '缺失');

  /* ── 逻辑层：错误原文透传 ── */
  const bad = await generateAudio(cfg({ baseUrl: base + '/v1', path: '/bad' }), { prompt: 'x' }, { outDir });
  check(
    '接口报错时原文透传（含状态码与服务端消息）',
    bad.ok === false && String(bad.error).includes('400') && String(bad.error).includes('bad model'),
    String(bad.error).slice(0, 60),
  );

  /* ── 逻辑层：custom 响应路径 ── */
  const custom = await generateAudio(
    cfg({ baseUrl: base + '/v1', path: '/custom', extra: JSON.stringify({ provider: 'custom', responsePath: 'data.0.audio_url' }) }),
    { prompt: '悬疑氛围' },
    { outDir },
  );
  const customBytes = custom.raw && fs.existsSync(custom.raw) ? fs.statSync(custom.raw).size : 0;
  check('custom 分支按 responsePath 取址成功', custom.ok === true && customBytes > 0, `${custom.path || custom.error}`);

  /* ── 逻辑层：ark 分支（直接返回音频地址时不再轮询） ── */
  const ark = await generateAudio(
    cfg({ baseUrl: base + '/v1', path: '/custom', extra: JSON.stringify({ provider: 'ark' }) }),
    { prompt: '史诗管弦' },
    { outDir },
  );
  check('ark 分支在响应里已含音频地址时直接采用', ark.ok === true, `${ark.path || ark.error}`);
} finally {
  server.close();
}

console.log(`\n${failed === 0 ? `全部通过：PASS ${passed} / FAIL ${failed}` : `存在失败：PASS ${passed} / FAIL ${failed}`}`);
process.exitCode = failed === 0 ? 0 : 1;
