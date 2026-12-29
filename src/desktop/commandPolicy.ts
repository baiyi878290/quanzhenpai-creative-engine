/**
 * 命令安全链：提案 → 审批 → 白名单 → 执行 → 撤销
 *
 * 与 TapNow 的 system 域对齐，但按单机场景简化：
 * 没有服务端账号，授权状态只存本地 dataDir()/command-policy。
 *
 * 关键设计：批准结果是**持久对象**，不是一次性布尔值，
 * 这样才能支持撤销、审计、以及无人值守时按白名单放行。
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { classifyCommand, commandKind, type CommandRiskLevel } from '../shared/commandRisk.js';

export type ApprovalScope = 'once' | 'exact' | 'kind';
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

export interface CommandProposal {
  id: string;
  command: string;
  cwd: string;
  reason: string;
  risk: CommandRiskLevel;
  riskLabel: string | null;
  kind: string;
  createdAt: number;
  source: 'agent' | 'ui';
  status: ProposalStatus;
  scope?: ApprovalScope;
  decidedAt?: number;
}

export interface CommandApproval {
  id: string;
  command: string;
  kind: string;
  scope: 'exact' | 'kind';
  createdAt: number;
  hits: number;
}

interface PolicySettings {
  automation: boolean;
  updatedAt: number;
}

export interface AuthorizeResult {
  allowed: boolean;
  via: 'auto' | 'allowlist' | 'proposal' | 'none';
  approvalId?: string;
}

const MAX_PROPOSALS = 200;
const PROPOSAL_TTL = 7 * 24 * 60 * 60 * 1000;

/** 先写临时文件再 rename，避免进程中断留下半个 JSON */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export class CommandPolicy {
  private readonly proposalsFile: string;
  private readonly approvalsFile: string;
  private readonly settingsFile: string;
  private readonly events = new EventEmitter();

  private proposals: CommandProposal[];
  private approvals: CommandApproval[];
  private settings: PolicySettings;

  constructor(private readonly dir: string) {
    this.proposalsFile = path.join(dir, 'proposals.json');
    this.approvalsFile = path.join(dir, 'approvals.json');
    this.settingsFile = path.join(dir, 'settings.json');
    this.proposals = readJson<CommandProposal[]>(this.proposalsFile, []);
    this.approvals = readJson<CommandApproval[]>(this.approvalsFile, []);
    this.settings = readJson<PolicySettings>(this.settingsFile, { automation: false, updatedAt: 0 });
    this.gc();
  }

  /* ── 提案 ── */

  propose(input: { command: string; cwd: string; reason?: string; source?: 'agent' | 'ui' }): CommandProposal {
    const command = input.command.trim();
    const risk = classifyCommand(command);
    const item: CommandProposal = {
      id: crypto.randomUUID(),
      command,
      cwd: input.cwd,
      reason: (input.reason ?? '').slice(0, 500),
      risk: risk.level,
      riskLabel: risk.label,
      kind: commandKind(command),
      createdAt: Date.now(),
      source: input.source ?? 'agent',
      status: 'pending',
    };

    // 已有等价未决提案时直接复用，避免 agent 重试把列表刷满
    const dup = this.proposals.find((p) => p.status === 'pending' && p.command === command);
    if (dup) return dup;

    this.proposals.unshift(item);
    this.trim();
    this.saveProposals();
    this.events.emit('changed');
    return item;
  }

  list(filter?: { status?: ProposalStatus }): CommandProposal[] {
    return filter?.status ? this.proposals.filter((p) => p.status === filter.status) : this.proposals;
  }

  get(id: string): CommandProposal | null {
    return this.proposals.find((p) => p.id === id) ?? null;
  }

  approve(id: string, scope: ApprovalScope): CommandProposal | null {
    const item = this.get(id);
    if (!item || item.status !== 'pending') return null;
    item.status = 'approved';
    item.scope = scope;
    item.decidedAt = Date.now();

    // once 只作用于本条提案；exact / kind 另建持久授权
    if (scope !== 'once') {
      this.approvals.unshift({
        id: crypto.randomUUID(),
        command: item.command,
        kind: item.kind,
        scope,
        createdAt: Date.now(),
        hits: 0,
      });
    }
    this.saveProposals();
    this.saveApprovals();
    this.events.emit('decided', item);
    this.events.emit('changed');
    return item;
  }

  reject(id: string): CommandProposal | null {
    const item = this.get(id);
    if (!item || item.status !== 'pending') return null;
    item.status = 'rejected';
    item.decidedAt = Date.now();
    this.saveProposals();
    this.events.emit('decided', item);
    this.events.emit('changed');
    return item;
  }

  /** 等待某条提案被批准/拒绝；超时返回 null */
  waitFor(id: string, timeoutMs = 120_000): Promise<CommandProposal | null> {
    const current = this.get(id);
    if (current && current.status !== 'pending') return Promise.resolve(current);

    return new Promise((resolve) => {
      const done = (item: CommandProposal) => {
        if (item.id !== id) return;
        cleanup();
        resolve(item);
      };
      const timer = setTimeout(() => {
        const item = this.get(id);
        if (item && item.status === 'pending') {
          item.status = 'expired';
          this.saveProposals();
          this.events.emit('changed');
        }
        cleanup();
        resolve(item?.status === 'expired' ? null : item);
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.events.off('decided', done);
      };
      this.events.on('decided', done);
    });
  }

  /* ── 授权判定 ── */

  authorize(input: { command: string; proposalId?: string }): AuthorizeResult {
    const command = input.command.trim();

    if (this.settings.automation) return { allowed: true, via: 'auto' };

    const exact = this.approvals.find((a) => a.scope === 'exact' && a.command === command);
    if (exact) {
      exact.hits += 1;
      this.saveApprovals();
      return { allowed: true, via: 'allowlist', approvalId: exact.id };
    }

    const kind = commandKind(command);
    const byKind = this.approvals.find((a) => a.scope === 'kind' && a.kind === kind);
    if (byKind) {
      byKind.hits += 1;
      this.saveApprovals();
      return { allowed: true, via: 'allowlist', approvalId: byKind.id };
    }

    if (input.proposalId) {
      const item = this.get(input.proposalId);
      if (item && item.status === 'approved' && item.command === command) {
        // once 授权用后即焚
        if (item.scope === 'once') {
          item.status = 'consumed';
          this.saveProposals();
          this.events.emit('changed');
        }
        return { allowed: true, via: 'proposal' };
      }
    }

    return { allowed: false, via: 'none' };
  }

  /* ── 白名单管理 ── */

  listApprovals(): CommandApproval[] {
    return this.approvals;
  }

  revoke(approvalId: string): boolean {
    const before = this.approvals.length;
    this.approvals = this.approvals.filter((a) => a.id !== approvalId);
    if (this.approvals.length === before) return false;
    this.saveApprovals();
    this.events.emit('changed');
    return true;
  }

  revokeAll(): void {
    this.approvals = [];
    this.saveApprovals();
    this.events.emit('changed');
  }

  /* ── 自动化档位 ── */

  setAutomation(enabled: boolean): PolicySettings {
    this.settings = { automation: Boolean(enabled), updatedAt: Date.now() };
    writeJsonAtomic(this.settingsFile, this.settings);
    this.events.emit('changed');
    return this.settings;
  }

  state(): { automation: boolean; proposals: CommandProposal[]; approvals: CommandApproval[] } {
    return {
      automation: this.settings.automation,
      proposals: this.proposals,
      approvals: this.approvals,
    };
  }

  onChange(listener: () => void): () => void {
    this.events.on('changed', listener);
    return () => this.events.off('changed', listener);
  }

  /* ── 内部 ── */

  private trim(): void {
    if (this.proposals.length > MAX_PROPOSALS) {
      this.proposals = this.proposals.slice(0, MAX_PROPOSALS);
    }
  }

  /** 清理过期提案：7 天前且非 pending */
  private gc(): void {
    const deadline = Date.now() - PROPOSAL_TTL;
    const kept = this.proposals.filter((p) => p.status === 'pending' || p.createdAt >= deadline);
    if (kept.length !== this.proposals.length) {
      this.proposals = kept;
      this.saveProposals();
    }
  }

  private saveProposals(): void {
    writeJsonAtomic(this.proposalsFile, this.proposals);
  }

  private saveApprovals(): void {
    writeJsonAtomic(this.approvalsFile, this.approvals);
  }
}
