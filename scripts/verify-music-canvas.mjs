/**
 * 画布内音乐生成（M3-1）验证：走本机 ComfyUI 工作流，产物直接落成音频节点。
 *
 * 这里验证的是"入口接线 + 通道存在 + 复用既有 ComfyUI 链路"；
 * 真正的出音乐需要本机在跑 ComfyUI 且已备好音乐工作流，脚本会探测并如实报告，不伪造成功。
 *
 * 用法：node scripts/verify-music-canvas.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const canvas = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'studio.html'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'preload.ts'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'main.ts'), 'utf8');

check('画布已实现音乐生成入口', /async function runCanvasMusicMake\(/.test(canvas));
check('画布复用 ComfyUI 运行接口', /api\.comfyRun\(\{ projectId: projectId\(\), workflow: workflow\.text, prompt \}\)/.test(canvas));
// 2027-01-02 修正：b1148a5 把画布音乐生成重构成 addAudioNodeFromPath + qfPrefs 存储，
// 原断言仍按 localStorage 与 src: item.path 的字面写法匹配，从那天起一直误报失败。
// 现在按行为断言：选过的工作流要落本地（qfPrefs 或 localStorage 均可），产物要落成音频节点。
check('首次需选工作流并本地记住', /api\.pickComfyWorkflow\(\)/.test(canvas)
  && /(?:qfPrefs\.set\('cv\.musicWorkflow'|localStorage\.setItem\('cv\.musicWorkflow')/.test(canvas));
check('结果落成音频节点', /addAudioNodeFromPath\(\s*item\.path/.test(canvas)
  && /function addAudioNodeFromPath\([\s\S]{0,240}?type: 'audio'/.test(canvas));
check('失败回写后端原文', /ComfyUI 音乐生成失败|未返回文件路径/.test(canvas));
check('面板存在输入与按钮', /id="vdMusicPrompt"/.test(html) && /id="vdRunMusicMake"/.test(html));
check('preload 暴露 comfyRun / pickComfyWorkflow', /comfyRun:/.test(preload) && /pickComfyWorkflow:/.test(preload));
check('主进程注册 ComfyUI 通道', /CH_IPC\.comfyRun/.test(main) && /CH_IPC\.comfyPickWorkflow/.test(main));

// 探测本机 ComfyUI 是否在线（不在线不算失败，如实报告）
let comfy = 'unreachable';
try {
  const res = await fetch('http://127.0.0.1:8188/system_stats', { signal: AbortSignal.timeout(2500) });
  comfy = res.ok ? 'online' : `http-${res.status}`;
} catch {
  comfy = 'unreachable';
}
console.log(`INFO  本机 ComfyUI 状态：${comfy}${comfy === 'online' ? '（可端到端出音乐，需自行选择音乐工作流）' : '（未启动时按钮会提示先启动 ComfyUI / 选工作流）'}`);

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
