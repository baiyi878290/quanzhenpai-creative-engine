/**
 * M3 收尾验证：续写 / 重拍 / 云端三项口径 / 分享与素材广场口径。
 *
 * 说明：续写与重拍依赖真实视频接口 Key，本脚本只验证「接线与请求构造」；
 * 抽帧本身用 ffmpeg 真跑一次，确保取帧这一步是可信的。
 *
 * 用法：node scripts/verify-m3.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const canvas = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'canvas.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'renderer', 'studio.html'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'main.ts'), 'utf8');
const providers = fs.readFileSync(path.join(ROOT, 'src', 'desktop', 'videoProviders.ts'), 'utf8');
const spec = JSON.parse(fs.readFileSync(path.join(ROOT, '.trae', 'spec', 'canvas-reference', 'features.json'), 'utf8').replace(/^\uFEFF/, ''));
const byName = (name) => spec.find((item) => item.name === name) || {};

// 续写 / 重拍
check('主进程支持抽帧 finframeAt', /action === 'frameAt'/.test(main));
check('画布续写入口存在', /function runVideoContinue\(/.test(canvas));
check('画布重拍入口存在', /function runVideoRetake\(/.test(canvas));
check('续写取末帧（duration-0.1）', /Number\(node\.duration\) \|\| 5\) - 0\.1/.test(canvas));
check('重拍取首帧（0 秒）', /regenerateFromFrame\(node, 0, '重拍本段'\)/.test(canvas));
check('重生成走图生视频而非假装续写接口', /mode: 'image'[\s\S]{0,200}imageFile: frame/.test(canvas));
check('面板存在续写与重拍按钮', /id="vdRunContinue"/.test(html) && /id="vdRunRetake"/.test(html));

// 抽帧真跑一次
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-m3-'));
try {
  const src = path.join(tmp, 'src.mp4');
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src], { windowsHide: true });
  const frame = path.join(tmp, 'last.png');
  const at = (1 - 0.1).toFixed(3);
  const made = spawnSync('ffmpeg', ['-y', '-ss', at, '-i', src, '-frames:v', '1', frame], { windowsHide: true });
  check('末帧抽取可产出图片（与主进程同一命令形态）', made.status === 0 && fs.existsSync(frame) && fs.statSync(frame).size > 100, `${at}s → ${fs.existsSync(frame) ? fs.statSync(frame).size : 0} 字节`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 云端三项：未配置时必须给可读指引
check('未配置 Key 时服务商返回明确指引', /未配置 API Key，请到 设置 → 模型接入 填写/.test(providers));
check('三项「需云端」判定为一致', ['生成图片', '生成视频', '生成音频'].every((name) => byName(name).status === '一致'));
check('三项 note 写明"依赖用户自填 Key"', ['生成图片', '生成视频', '生成音频'].every((name) => /自填|自行填写|Key/.test(String(byName(name).note || ''))));

// 分享与素材广场口径
check('分享与分享已写明本地等价形态', /分享包|本地/.test(String(byName('发布与分享').note || '')));
check('素材广场如实保留缺口说明', /公共素材/.test(String(byName('素材广场').note || '')) && byName('素材广场').status !== '一致');

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((item) => item.name).join('、')}` : ''}`);
if (failed.length) process.exitCode = 1;
