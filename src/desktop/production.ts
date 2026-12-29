/**
 * 一键制片作业内核：编剧/分镜/评审子 Agent 在同一条作业里协同，
 * 专家团、知识库、Skills、常驻 MCP 由 main 注入的工具表全程可用。
 *
 * 长上下文用共享作业文件承载：production.json 记录阶段、产物指针、各角色结论，
 * 角色只接收摘要与召回经验，全文靠 read_file / search_knowledge 按需读取。
 * 无 LLM 时各角色阶段降级为确定性管线（fallback），保证离线也能出片。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ActionBus, ActionHost, Shot } from './actions.js';
import { emptyReport, machineCheck, writeQualityFiles, type QualityReport, type ShotIssue } from './quality.js';
import {
  goldenSamples,
  learnStats,
  mineCandidates,
  recall,
  recallText,
  recordGolden,
  recordRun,
} from './experience.js';
import type { SkillLibrary } from './skills.js';

export type ProduceStage =
  | 'script' | 'board' | 'images' | 'quality' | 'retry' | 'timeline' | 'export' | 'learn'
  | 'done' | 'error' | 'cancelled';

export interface ProduceProgress {
  projectId: string;
  stage: ProduceStage | 'log';
  current: number;
  total: number;
  message: string;
  role?: string;
}

export interface RoleAgentRequest {
  stage: 'script' | 'board' | 'quality';
  roleId: string;
  roleName: string;
  task: string;
  recalled: number;
}

export interface ProductionDeps {
  bus: ActionBus;
  host: ActionHost;
  dataRoot: string;
  skills: SkillLibrary;
  roles: { id: string; name: string; profession: string }[];
  /** 有可用 LLM 时由 main 注入；缺省时角色阶段全部走 fallback */
  runRoleAgent?: (req: RoleAgentRequest) => Promise<{ ok: boolean; summary: string }>;
  onProgress: (progress: ProduceProgress) => void;
  shouldCancel: () => boolean;
}

export interface ProduceOptions {
  projectId: string;
  script?: string;
  instruction?: string;
  size?: string;
  fps?: number;
  maxRetries?: number;
}

interface RoleRecord {
  stage: string;
  roleId: string;
  roleName: string;
  mode: 'agent' | 'fallback';
  recalled: number;
  summary: string;
}

interface ProductionState {
  id: string;
  stage: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  artifacts: Record<string, string>;
  roles: RoleRecord[];
  retries: { no: number; attempt: number; fixed: boolean }[];
  learn?: { candidates: number; golden: number; runs: number };
}

function readShots(host: ActionHost, projectId: string): Shot[] {
  try {
    const parsed = JSON.parse(host.store.readText(projectId, 'board.json') || '[]') as Shot[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function runProduction(deps: ProductionDeps, opts: ProduceOptions) {
  const { bus, host } = deps;
  const projectId = opts.projectId;
  const projectDir = host.store.dir(projectId);
  const maxRetries = Math.max(0, opts.maxRetries ?? 2);
  const stateFile = path.join(projectDir, 'production.json');
  const state: ProductionState = {
    id: `produce-${Date.now()}`,
    stage: 'script',
    status: 'running',
    artifacts: {},
    roles: [],
    retries: [],
  };
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
  const emit = (stage: ProduceStage, message: string, current = 0, total = 0, role?: string) => {
    state.stage = stage;
    save();
    deps.onProgress({ projectId, stage, current, total, message, role });
  };
  const cancelledError = () => {
    const err = new Error('制片已取消') as Error & { cancelled?: boolean };
    err.cancelled = true;
    return err;
  };
  const checkCancel = () => {
    if (deps.shouldCancel()) {
      state.status = 'cancelled';
      save();
      throw cancelledError();
    }
  };
  const runAction = async (action: string, args: Record<string, unknown>) => {
    const res = await bus.run(action, args, host);
    if (!res.ok) throw new Error(res.error || res.summary);
    return res;
  };
  const pickRole = (keywords: string[]) =>
    deps.roles.find((role) => keywords.some((word) => role.name.includes(word) || role.profession.includes(word))) || null;

  /** 角色阶段：优先 LLM 子 Agent，失败/无 LLM 时降级为确定性管线 */
  const runRole = async (
    stage: 'script' | 'board' | 'quality',
    keywords: string[],
    task: string,
    fallback: () => Promise<void>,
  ) => {
    const role = pickRole(keywords);
    const hits = recall(deps.dataRoot, { roleId: role?.id || 'general', tags: [opts.instruction || '', '制片'], limit: 3 });
    const experience = recallText(hits);
    const fullTask = experience ? `${task}\n\n【历史经验（曾踩过的坑与成功修正）】\n${experience}` : task;
    if (deps.runRoleAgent) {
      try {
        const res = await deps.runRoleAgent({
          stage,
          roleId: role?.id || '',
          roleName: role?.name || '',
          task: fullTask,
          recalled: hits.length,
        });
        state.roles.push({
          stage,
          roleId: role?.id || '',
          roleName: role?.name || '',
          mode: res.ok ? 'agent' : 'fallback',
          recalled: hits.length,
          summary: res.summary.slice(0, 200),
        });
        save();
        if (res.ok) return;
      } catch (err) {
        state.roles.push({
          stage,
          roleId: role?.id || '',
          roleName: role?.name || '',
          mode: 'fallback',
          recalled: hits.length,
          summary: `角色执行异常：${(err as Error).message}`.slice(0, 200),
        });
        save();
      }
    } else {
      state.roles.push({
        stage,
        roleId: role?.id || '',
        roleName: role?.name || '',
        mode: 'fallback',
        recalled: hits.length,
        summary: '无可用 LLM，走确定性管线',
      });
      save();
    }
    await fallback();
  };

  try {
    /* 1. 剧本 */
    checkCancel();
    emit('script', '准备剧本…');
    const existingScript = (host.store.readText(projectId, 'script.md') || '').trim();
    if (existingScript) {
      emit('script', '已有剧本，跳过');
    } else if (opts.script && opts.script.trim()) {
      await runAction('script.write', { projectId, text: opts.script.trim() });
    } else {
      await runRole('script', ['编剧', '剧本'], [
        `请为项目 ${projectId} 创作一份可直接分镜的中文短剧剧本。`,
        opts.instruction ? `创意要求：${opts.instruction}` : '题材自拟，3 分钟内，8 个镜头以内。',
        '先 search_knowledge 了解剧组规范，再用 studio_action 的 script.write 把剧本写入项目（projectId 见上）。',
      ].filter(Boolean).join('\n'), async () => {
        throw new Error('没有剧本：请提供剧本正文，或配置可用的 LLM 让编剧角色自动生成');
      });
    }
    const scriptText = (host.store.readText(projectId, 'script.md') || '').trim();
    if (!scriptText) throw new Error('剧本为空，无法继续');
    state.artifacts.script = 'script.md';
    save();

    /* 2. 分镜 */
    checkCancel();
    emit('board', '拆分镜…');
    let shots = readShots(host, projectId);
    if (!shots.length) {
      const samples = goldenSamples(projectDir, 2);
      const instruction = [
        opts.instruction || '',
        samples.length ? `参考以下一次通过的镜头提示词风格：\n${samples.join('\n')}` : '',
      ].filter(Boolean).join('\n');
      await runRole('board', ['分镜'], [
        `请把项目 ${projectId} 的 script.md 拆成分镜表。`,
        '用 read_file 读取剧本，再用 studio_action 的 board.split 完成拆解（projectId 见上）。',
        instruction ? `拆解要求：${instruction}` : '',
      ].filter(Boolean).join('\n'), async () => {
        await runAction('board.split', { projectId, instruction });
      });
      shots = readShots(host, projectId);
    } else {
      emit('board', `已有 ${shots.length} 个分镜，跳过`);
    }
    if (!shots.length) throw new Error('分镜为空，无法继续');
    state.artifacts.board = 'board.json';
    save();

    /* 3. 逐镜生图（确定性管线） */
    checkCancel();
    emit('images', '逐镜生图…', 0, shots.length);
    for (let round = 0; round < 6; round += 1) {
      const todo = readShots(host, projectId).filter((s) => !s.image && (s.prompt || s.visual));
      if (!todo.length) break;
      checkCancel();
      try {
        await runAction('board.images', { projectId, limit: 24, size: opts.size || '1280x720' });
      } catch {
        break; // 没有可生图镜头或全部失败，进入质检定位
      }
      const remaining = readShots(host, projectId).filter((s) => !s.image && (s.prompt || s.visual)).length;
      if (remaining >= todo.length) break; // 两轮无进展
      emit('images', `生图进行中，剩余 ${remaining} 镜`, shots.length - remaining, shots.length);
    }
    shots = readShots(host, projectId);

    /* 4. 质检：机检 + 评审角色 */
    checkCancel();
    emit('quality', '机检与评审…', 0, shots.length);
    const report: QualityReport = emptyReport(projectId, shots.length);
    report.issues = await machineCheck(projectDir, shots);
    writeQualityFiles(projectDir, report);
    await runRole('quality', ['评审', '质检', '审片'], [
      `请评审项目 ${projectId} 的分镜质量。`,
      '用 read_file 读取 quality.json（机检结果）、board.json（分镜）与 script.md（剧本）。',
      '重点看：画面描述是否与剧本一致、提示词是否可执行、时长节奏是否合理。',
      '把结论用 write_file 写到项目 llm-review.json，格式为数组 [{"no":镜号,"issues":["问题描述"]}]，没有问题的镜头不要列入；全部合格就写空数组 []。',
    ].filter(Boolean).join('\n'), async () => { /* 无 LLM 时仅机检 */ });
    try {
      const review = JSON.parse(host.store.readText(projectId, 'llm-review.json') || '[]') as { no: number; issues?: string[] }[];
      if (Array.isArray(review)) {
        for (const item of review) {
          for (const detail of item.issues || []) {
            report.issues.push({ no: Number(item.no), code: 'llm', detail: String(detail) });
          }
        }
        report.llm = 'done';
      }
    } catch {
      report.llm = 'failed';
    }
    const badNos = () => [...new Set(report.issues.map((issue) => issue.no))];
    report.passed = shots.length - badNos().length;
    writeQualityFiles(projectDir, report);
    state.artifacts.quality = 'quality.json';

    /* 5. 自动重拍 */
    const fixByNo = new Map<number, string>();
    for (const issue of report.issues) {
      fixByNo.set(issue.no, [...(fixByNo.get(issue.no) ? [fixByNo.get(issue.no)] : []), issue.detail].join('；'));
    }
    for (let round = 1; round <= maxRetries && badNos().length; round += 1) {
      checkCancel();
      const targets = badNos();
      emit('retry', `第 ${round} 轮重拍 ${targets.length} 镜`, 0, targets.length);
      for (const no of targets) {
        const shot = readShots(host, projectId).find((s) => s.no === no);
        if (!shot || !(shot.prompt || shot.visual)) continue;
        const fix = fixByNo.get(no) || '按剧本重拍';
        try {
          await runAction('board.shotImage', { projectId, no, fix, size: opts.size || '1280x720' });
        } catch {
          /* 重拍失败保留原图，下一轮再试 */
        }
        state.retries.push({ no, attempt: round, fixed: false });
        save();
      }
      // 重拍后只复查机检项；LLM 意见保留下次人工复评
      const machineIssues = await machineCheck(projectDir, readShots(host, projectId));
      const machineBad = new Set(machineIssues.map((issue) => issue.no));
      for (const retry of state.retries) {
        if (retry.attempt === round && !machineBad.has(retry.no)) retry.fixed = true;
      }
      report.issues = [...machineIssues, ...report.issues.filter((issue) => issue.code === 'llm')];
      report.passed = shots.length - badNos().length;
      report.retries = state.retries;
      writeQualityFiles(projectDir, report);
      if (!machineBad.size && !report.issues.some((issue) => issue.code === 'llm')) break;
    }
    report.retries = state.retries;
    writeQualityFiles(projectDir, report);
    shots = readShots(host, projectId);
    const failedNos = new Set(badNos());

    /* 6. 时间线与导出 */
    checkCancel();
    emit('timeline', '建时间线…');
    await runAction('timeline.build', { projectId, fps: opts.fps || 24 });
    const usable = shots.filter((shot) => shot.image && !failedNos.has(shot.no));
    if (!usable.length) throw new Error('所有镜头均未通过质检，无法导出');
    emit('export', `导出 ${usable.length} 个镜头…`, 0, usable.length);
    const exported = await host.exportVideo({
      id: projectId,
      items: usable.map((shot) => ({ path: shot.image, kind: 'image', duration: shot.seconds })),
      size: '1920x1080',
      fps: opts.fps || 24,
      fade: true,
    });
    if (!exported.ok || !exported.path) throw new Error(exported.error || '导出失败');
    state.artifacts.video = exported.path;
    save();

    /* 7. 学习沉淀：经验、候选技能、黄金样本 */
    emit('learn', '沉淀经验…');
    const retriedNos = new Set(state.retries.map((retry) => retry.no));
    recordRun(deps.dataRoot, {
      at: new Date().toISOString(),
      projectId,
      roleId: 'production',
      tags: [opts.instruction || '未指定题材', '制片'],
      issues: [...new Set(report.issues.map((issue) => issue.code))],
      fixes: [...fixByNo.values()],
      fixed: failedNos.size === 0,
      metrics: {
        shots: shots.length,
        firstPassRate: shots.length ? Number(((shots.length - retriedNos.size) / shots.length).toFixed(3)) : 1,
        retries: state.retries.length,
      },
    });
    const candidates = mineCandidates(deps.dataRoot, deps.skills);
    const golden = recordGolden(projectDir, usable, retriedNos);
    state.learn = { candidates: candidates.length, golden, runs: learnStats(deps.dataRoot, deps.skills).runs };
    state.status = 'done';
    state.stage = 'done';
    save();
    emit('done', `完成：${exported.path}`);
    return {
      ok: true,
      projectId,
      video: exported.path,
      report: { total: report.total, passed: report.passed, issues: report.issues, llm: report.llm },
      shots: shots.map((shot) => ({ no: shot.no, image: shot.image, failed: failedNos.has(shot.no) })),
      learn: state.learn,
      state,
    };
  } catch (err) {
    const cancelled = Boolean((err as Error & { cancelled?: boolean }).cancelled);
    state.status = cancelled ? 'cancelled' : 'error';
    state.stage = cancelled ? 'cancelled' : 'error';
    save();
    emit(cancelled ? 'cancelled' : 'error', (err as Error).message);
    throw err;
  }
}
