/**
 * 镜头质量机检：缺图 / 黑图 / 分辨率不足 / 时长越界。
 * 结果落 quality.json（供评审角色续写）与 quality.md（人读报告）。
 * 只依赖 PATH 中的 ffmpeg / ffprobe，不引入额外依赖。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Shot } from './actions.js';

export type IssueCode = 'missing' | 'black' | 'small' | 'duration' | 'llm';

export interface ShotIssue {
  no: number;
  code: IssueCode;
  detail: string;
}

export interface QualityReport {
  projectId: string;
  at: string;
  total: number;
  passed: number;
  issues: ShotIssue[];
  /** llm 评审状态：done=已完成 / failed=不可用（仅机检） */
  llm: 'done' | 'failed';
  retries: { no: number; attempt: number; fixed: boolean }[];
}

function run(command: string, args: string[], timeoutMs = 20000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    let output = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, output: String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

export function resolveShotImage(projectDir: string, image: string): string {
  if (!image) return '';
  if (image.startsWith('file:///')) {
    return decodeURIComponent(image.replace(/^file:\/\/\//, '')).replace(/\//g, path.sep);
  }
  return path.isAbsolute(image) ? image : path.join(projectDir, image);
}

async function probeSize(file: string): Promise<{ width: number; height: number } | null> {
  const res = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'json', file,
  ]);
  try {
    const parsed = JSON.parse(res.output) as { streams?: { width?: number; height?: number }[] };
    const stream = parsed.streams?.[0];
    if (!stream?.width || !stream?.height) return null;
    return { width: stream.width, height: stream.height };
  } catch {
    return null;
  }
}

async function isBlack(file: string): Promise<boolean> {
  const res = await run('ffmpeg', [
    '-loop', '1', '-t', '0.4', '-i', file,
    '-vf', 'blackdetect=d=0.1:pix_th=0.06', '-an', '-f', 'null', '-',
  ]);
  return /black_start/.test(res.output);
}

/** 逐镜机检；文件类问题只报一次，避免同一镜头刷多条同类 issue */
export async function machineCheck(projectDir: string, shots: Shot[]): Promise<ShotIssue[]> {
  const issues: ShotIssue[] = [];
  for (const shot of shots) {
    if (shot.seconds < 0.5 || shot.seconds > 20) {
      issues.push({ no: shot.no, code: 'duration', detail: `时长 ${shot.seconds}s 超出 0.5–20s` });
    }
    const file = resolveShotImage(projectDir, shot.image);
    if (!file || !fs.existsSync(file)) {
      issues.push({ no: shot.no, code: 'missing', detail: '没有成图或文件不存在' });
      continue;
    }
    const size = fs.statSync(file).size;
    if (size < 1024) {
      issues.push({ no: shot.no, code: 'missing', detail: `图片仅 ${size} 字节，疑似损坏` });
      continue;
    }
    if (await isBlack(file)) {
      issues.push({ no: shot.no, code: 'black', detail: '画面为全黑或近全黑' });
      continue;
    }
    const dims = await probeSize(file);
    if (!dims) {
      issues.push({ no: shot.no, code: 'missing', detail: '图片无法解码，疑似损坏' });
      continue;
    }
    if (dims.width < 640 || dims.height < 360) {
      issues.push({ no: shot.no, code: 'small', detail: `分辨率 ${dims.width}x${dims.height} 低于 640x360` });
    }
  }
  return issues;
}

export function passedShotNos(shots: Shot[], issues: ShotIssue[]): number[] {
  const bad = new Set(issues.map((item) => item.no));
  return shots.filter((shot) => !bad.has(shot.no)).map((shot) => shot.no);
}

export function reportMarkdown(report: QualityReport): string {
  const lines = [
    `# 质检报告（${report.at}）`,
    '',
    `镜头总数 ${report.total}，一次通过 ${report.passed}，问题 ${report.issues.length} 项；LLM 评审：${report.llm === 'done' ? '已完成' : '不可用（仅机检）'}。`,
    '',
    '## 问题清单',
  ];
  if (!report.issues.length) lines.push('- 无');
  for (const issue of report.issues) {
    lines.push(`- 镜 ${issue.no} · ${issue.code} · ${issue.detail}`);
  }
  lines.push('', '## 重拍记录');
  if (!report.retries.length) lines.push('- 无');
  for (const retry of report.retries) {
    lines.push(`- 镜 ${retry.no} · 第 ${retry.attempt} 轮 · ${retry.fixed ? '已修复' : '仍未通过'}`);
  }
  return lines.join('\n');
}

export function writeQualityFiles(projectDir: string, report: QualityReport): void {
  fs.writeFileSync(path.join(projectDir, 'quality.json'), JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(path.join(projectDir, 'quality.md'), reportMarkdown(report), 'utf8');
}

export function emptyReport(projectId: string, total: number): QualityReport {
  return { projectId, at: new Date().toISOString(), total, passed: total, issues: [], llm: 'failed', retries: [] };
}
