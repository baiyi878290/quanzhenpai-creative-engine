/**
 * ONNX Runtime 加载入口（A5）
 *
 * 背景：`onnxruntime-node` 解压后 294MB，已从安装包 `build.files` / `asarUnpack` 中移出，
 * 改为按现有能力包体系安装到 `userData/models/ort`。抠像 / 超分 / 姿态三处推理都要能
 * 在这个前提下拿到运行时，并且**缺包时给用户看得懂的提示**，而不是 `Cannot find module` 堆栈。
 *
 * 解析顺序（固定，门禁按此断言）：
 *   1) 常规解析：开发态 / 仍内置运行时的发行版，`require('onnxruntime-node')` 直接命中；
 *   2) 能力包：`userData/models/ort/node_modules/onnxruntime-node`（保留 node_modules 层级，
 *      否则包内 `require('onnxruntime-common')` 会解析失败）。
 *
 * 类型仍来自本地 devDependency：`import type` 在构建时被擦除，不会变成运行时依赖。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { packDir } from './modelPacks.js';

/**
 * 原生模块装载器：CJS 打包环境（发行版）直接用 require；
 * ESM 环境（tsx / 单测）没有 require，退到 createRequire——否则门禁一加载就 ReferenceError。
 */
const nodeRequire: NodeRequire = typeof require === 'function'
  ? require
  : (createRequire(path.join(process.cwd(), 'index.js')) as NodeRequire);

export type OrtModule = typeof import('onnxruntime-node');

export type OrtSource = 'bundled' | 'pack' | 'none';

interface OrtRoots {
  dataDir: string;
  resourcesPath?: string;
  appPath?: string;
  /**
   * 内置依赖的装载器。生产不传——默认走真实 `require('onnxruntime-node')`；
   * 门禁传 `() => null` 才能确定性地测「发行版没有内置运行时」这条路径。
   */
  bundledLoader?: () => OrtModule | null;
}

let roots: OrtRoots | null = null;
let ortCache: OrtModule | null = null;
let ortSource: OrtSource = 'none';

/** 由主进程在启动时注入数据目录；同时清空缓存，避免数据目录切换后仍指向旧路径 */
export function configureOrtRuntime(input: OrtRoots): void {
  roots = { ...input };
  ortCache = null;
  ortSource = 'none';
}

/** 能力包内的运行时目录候选（只认已安装包，顺序固定） */
export function ortPackCandidates(): string[] {
  if (!roots) return [];
  return [path.join(packDir(roots.dataDir, 'ort'), 'node_modules', 'onnxruntime-node')];
}

/** 缺包时的提示：给出体积与可执行路径，不让用户对着模块报错猜 */
export const ORT_MISSING_MESSAGE = '缺少能力包「AI 推理运行时」（约 294MB）：请在 设置 → 存储与能力包 中下载安装后重试';

/** 取第一个真实存在的候选目录；都不存在返回 null（不猜路径） */
export function pickOrtPackDir(candidates: string[], exists: (file: string) => boolean = fs.existsSync): string | null {
  for (const dir of candidates) {
    if (dir && exists(dir)) return dir;
  }
  return null;
}

/** 从指定目录 require 运行时；失败时把原因原文带出来，便于定位 .node 二进制缺失 */
export function requireOrtFrom(dir: string): OrtModule {
  try {
    return nodeRequire(dir) as OrtModule;
  } catch (err) {
    throw new Error(`AI 推理运行时加载失败（${dir}）：${err instanceof Error ? err.message : String(err)}`);
  }
}

function loadBundled(): OrtModule | null {
  if (roots && roots.bundledLoader) return roots.bundledLoader();
  try {
    return nodeRequire('onnxruntime-node') as OrtModule;
  } catch {
    return null;
  }
}

export function loadOrt(): OrtModule {
  if (ortCache) return ortCache;
  const bundled = loadBundled();
  if (bundled) {
    ortCache = bundled;
    ortSource = 'bundled';
    return ortCache;
  }
  const dir = pickOrtPackDir(ortPackCandidates());
  if (!dir) throw new Error(ORT_MISSING_MESSAGE);
  ortCache = requireOrtFrom(dir);
  ortSource = 'pack';
  return ortCache;
}

/** 能力包安装完成后必须调用：否则空缓存会一直挡住新装好的运行时，直到重启 */
export function resetOrt(): void {
  ortCache = null;
  ortSource = 'none';
}

export function ortStatus(): { available: boolean; source: OrtSource; candidates: string[] } {
  return { available: Boolean(ortCache), source: ortSource, candidates: ortPackCandidates() };
}
