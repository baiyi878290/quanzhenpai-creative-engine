import { marked } from 'marked';
import DOMPurify from 'dompurify';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const panel = $('agentPanel');
  if (!panel) return;

  const api = window.studio && window.studio.assistant;
  const host = window.mcodexAssistantHost || {};
  const query = new URLSearchParams(window.location.search);
  const detached = query.get('assistant') === 'detached';
  // 浮窗品牌名跟随「设置 → 桌面精灵」的名字，读不到时用默认 全崽
  let personaName = '全崽';

  function syncBrand() {
    const name = $('assistantBrandName');
    if (name) name.textContent = personaName;
    const brand = $('assistantBrand');
    if (brand) brand.setAttribute('aria-label', personaName);
  }
  const DEFAULT_SETTINGS = {
    version: 1,
    activeSessionId: '',
    model: 'auto',
    thinking: 'default',
    permission: 'manual',
    contextBudget: 120000,
    compactThreshold: 0.8,
    recentMessages: 12,
    panelWidth: 420,
    browserVisible: false,
    autoGenerate: { image: false, video: false, audio: false, script: false },
    budgetReminder: true,
    budgetThreshold: 1000,
    keepAwake: true,
    notifications: { system: true, sound: true },
  };
  const KIND_LABELS = {
    file: '文件', folder: '文件夹', asset: '素材', node: '节点', plugin: '插件', director: '3D-BOX',
  };
  const ROLE_LABELS = { user: '你', assistant: 'AI 助手', system: '系统' };
  const STATUS_LABELS = { done: '', running: '运行中', cancelled: '已取消', error: '失败' };
  const PLAN_PHASE_LABELS = {
    understand: '调研中',
    drafting: '起草中',
    'awaiting-approval': '等待批准',
    executing: '执行中',
    done: '已完成',
    cancelled: '已取消',
    error: '失败',
    skipped: '已跳过',
  };
  const SLASH_COMMANDS = [
    { id: 'plan', kind: 'command', name: '/plan', detail: '只读调研 → 生成计划 → 批准后执行', insert: '/plan ' },
    { id: 'agent', kind: 'command', name: '/agent', detail: '多智能体编排：拆任务、排先后、跟进每步进度', insert: '/agent ' },
    { id: 'new', kind: 'command', name: '/new', detail: '新建一个会话', action: 'new' },
    { id: 'model', kind: 'command', name: '/model', detail: '切换当前模型', action: 'model' },
    { id: 'stop', kind: 'command', name: '/stop', detail: '停止当前生成', action: 'stop' },
    { id: 'help', kind: 'command', name: '/help', detail: '显示全部命令', action: 'help' },
  ];
  const state = {
    sessions: [],
    active: null,
    settings: normalizeSettings(DEFAULT_SETTINGS),
    models: [],
    plugins: [],
    attachments: [],
    running: null,
    cancelling: false,
    selectionToken: 0,
    refreshToken: 0,
    refreshTimer: null,
    legacyMessageId: '',
    mention: { mode: 'mention', start: -1, items: [], filtered: [], index: 0, request: 0 },
    ask: null,
    planDocs: {},
    plan: { approvalId: '', messageId: '', submitted: {} },
    agent: { approvalId: '', messageId: '', submitted: {} },
    apiError: '',
    /** 能力自检结果（C2）：null 表示「判断不出来」，此时一律不提示缺失，也不在工具层拦截 */
    capabilities: { llm: '', model: '', mcp: null, image: null, video: null, audio: null, loaded: false },
    /** 工具折叠状态只在会话内记忆（C3）：键为「消息 id:调用 id」，不落盘 */
    toolOpen: new Map(),
    /** 历史会话就地重命名中的会话 id（C4） */
    renaming: '',
    /** 删除二次确认（C4）：不弹窗，靠按钮文案切换 + 4 秒超时复位 */
    pendingDelete: { id: '', timer: null },
    /** 空态示例问题（C6），按当前项目状态异步算一次 */
    examples: [],
  };

  function errorText(error) {
    return error && error.message ? error.message : String(error || '未知错误');
  }

  /** kind 交给宿主的 qfUi 分级：失败类走 4 秒 + 可关闭，成功/提示走默认时长 */
  function toast(text, kind) {
    if (typeof host.toast === 'function') {
      host.toast(String(text), kind);
      return;
    }
    if (window.qfUi && typeof window.qfUi.toast === 'function') {
      window.qfUi.toast(String(text), kind);
      return;
    }
    const el = $('toast');
    if (!el) return;
    el.textContent = String(text);
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 1800);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function normalizeSettings(raw) {
    const source = raw && raw.settings ? raw.settings : raw && raw.data && !Array.isArray(raw.data) ? raw.data : raw || {};
    return {
      ...DEFAULT_SETTINGS,
      ...source,
      autoGenerate: { ...DEFAULT_SETTINGS.autoGenerate, ...(source.autoGenerate || {}) },
      notifications: { ...DEFAULT_SETTINGS.notifications, ...(source.notifications || {}) },
    };
  }

  function normalizeMessage(raw, index) {
    const source = raw || {};
    const role = ['user', 'assistant', 'system'].includes(source.role) ? source.role : 'system';
    return {
      ...source,
      id: String(source.id || `message-${Date.now()}-${index}`),
      role,
      content: String(source.content || ''),
      status: ['done', 'running', 'cancelled', 'error'].includes(source.status) ? source.status : 'done',
      createdAt: source.createdAt || new Date().toISOString(),
      attachments: Array.isArray(source.attachments) ? source.attachments : [],
      events: Array.isArray(source.events) ? source.events : [],
    };
  }

  /**
   * 以**服务端 running 为准**推断本轮是否真的在跑
   *
   * 主进程的 runtime.status() 知道 active 里到底有没有这一轮；会话里的消息只是历史快照。
   * 渲染层重载、窗口刷新、主进程异常退出之后，磁盘上会留下 status:'running' **且带 runId**
   * 的 assistant 消息，而那次运行早已结束——此前只判断「有没有 runId」，
   * 于是这类残留永远回收不掉：按钮卡在「停止」，按 Enter 发不出去，
   * 点「停止」主进程又回「当前会话没有运行中的任务」。
   *
   * 所以：服务端说没在跑，就把残留就地收敛成 error，绝不留悬空的运行态。
   */
  function applyServerRunning(session) {
    if (!session) return null;
    const pending = (session.messages || []).filter(
      (message) => message.role === 'assistant' && message.status === 'running',
    );
    if (session.running !== true) {
      for (const message of pending) {
        message.status = 'error';
        if (!String(message.content || '').trim()) {
          message.content = '本次运行已中断，未返回内容。可以直接重新发送。';
        }
      }
      return null;
    }
    const running = [...pending].reverse().find((message) => message.runId);
    return running ? { sessionId: session.id, runId: running.runId } : null;
  }

  function sessionFromResult(result) {
    if (!result) return null;
    const candidates = [result.session, result.data && result.data.session, result.data, result];
    for (const candidate of candidates) {
      if (!candidate || !candidate.id || !Array.isArray(candidate.messages)) continue;
      return {
        ...candidate,
        id: String(candidate.id),
        title: String(candidate.title || '新会话'),
        summary: String(candidate.summary || ''),
        messages: candidate.messages.map(normalizeMessage),
      };
    }
    return null;
  }

  /** 会话首条用户消息：搜索要能按「首条消息」命中，而摘要列表里默认不带消息正文 */
  function firstUserText(session) {
    const messages = Array.isArray(session && session.messages) ? session.messages : [];
    const first = messages.find((message) => message && message.role === 'user' && String(message.content || '').trim());
    return first ? String(first.content).slice(0, 200) : '';
  }

  function sessionHaystack(session) {
    return `${session.title || ''} ${session.summary || ''} ${session.projectId || ''} ${session.firstMessage || firstUserText(session)}`
      .toLocaleLowerCase();
  }

  function sessionSummaries(result) {
    const list = Array.isArray(result) ? result : result && Array.isArray(result.sessions) ? result.sessions : result && Array.isArray(result.data) ? result.data : [];
    return list.filter((item) => item && item.id).map((item) => ({
      ...item,
      id: String(item.id),
      title: String(item.title || '新会话'),
      summary: String(item.summary || ''),
      firstMessage: firstUserText(item),
    }));
  }

  function assertOk(result) {
    if (result && result.ok === false) throw new Error(result.error || result.message || '助手操作失败');
    return result;
  }

  async function call(name, ...args) {
    if (!api || typeof api[name] !== 'function') {
      throw new Error(`助手 API 未就绪：window.studio.assistant.${name}，请更新并重启桌面端`);
    }
    return assertOk(await api[name](...args));
  }

  function currentProject() {
    return typeof host.getCurrentProject === 'function' ? host.getCurrentProject() : null;
  }

  function currentProjectId() {
    const project = currentProject();
    return project && project.id ? String(project.id) : '';
  }

  function setStatus(text, kind = '') {
    const el = $('assistantStatus');
    el.textContent = text;
    el.className = `assistant-status${kind ? ` ${kind}` : ''}`;
  }

  function reportError(error, inline = false) {
    const message = errorText(error);
    setStatus('助手不可用', 'error');
    toast(message);
    if (inline) {
      state.apiError = message;
      renderMessages();
    }
  }

  function safeExternalUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  }

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = safeExternalUrl(node.getAttribute('href'));
      if (href) {
        node.setAttribute('href', href);
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
      } else {
        node.removeAttribute('href');
        node.removeAttribute('target');
        node.removeAttribute('rel');
      }
    }
    if (node.tagName === 'IMG') {
      const src = safeExternalUrl(node.getAttribute('src'));
      if (src) node.setAttribute('src', src);
      else node.removeAttribute('src');
    }
  });

  function markdown(content) {
    const rendered = marked.parse(String(content || ''), { gfm: true, breaks: true, async: false });
    return DOMPurify.sanitize(rendered, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select'],
    });
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function formatTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function redact(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return value.replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, '$1[已脱敏]');
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return '[循环引用]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => redact(item, seen));
    const result = {};
    Object.entries(value).forEach(([key, item]) => {
      result[key] = /api[-_]?key|token|authorization|password/i.test(key) ? '[已脱敏]' : redact(item, seen);
    });
    return result;
  }

  function printable(value) {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(redact(value), null, 2);
    } catch {
      return String(value);
    }
  }

  function executionTree(events) {
    const tools = new Map();
    const notices = [];
    (events || []).forEach((event) => {
      if (!event || !event.type) return;
      if (event.type === 'tool.started' || event.type === 'tool.finished') {
        const key = String(event.callId || `${event.name || 'tool'}-${tools.size}`);
        const tool = tools.get(key) || { callId: key, name: '', args: {}, events: [] };
        tool.events.push(event);
        if (event.type === 'tool.started') {
          tool.name = event.name || tool.name;
          tool.args = event.args || {};
          tool.started = true;
        } else {
          tool.ok = event.ok !== false;
          tool.output = String(event.output || '');
          tool.durationMs = Number(event.durationMs) || 0;
          tool.finished = true;
          if (event.name) tool.name = event.name;
        }
        tools.set(key, tool);
      } else if (event.type === 'notice') {
        notices.push(event);
      }
    });
    return { tools: [...tools.values()], notices };
  }

  /** 工具名 ↔ 中文名：执行卡片标题对用户只显示中文，原始工具名放在悬停提示里备查 */
  const TOOL_LABELS = {
    list_dir: '列目录',
    read_file: '读文件',
    search: '搜索',
    edit_file: '改文件',
    write_file: '写文件',
    run_shell: '执行命令',
    studio_action: '工作台动作',
    box3d: '3D 盒子',
    list_roles: '列角色',
    load_role: '读角色',
    search_knowledge: '搜知识库',
    read_knowledge: '读知识库',
    run_pack_script: '跑专家脚本',
    analyze_image: '看图',
    analyze_video: '看视频',
    media_probe: '探测媒体',
    media_extract_frames: '抽帧',
    media_concat: '拼接片段',
    media_subtitle_burn: '烧字幕',
    media_make_srt: '生成字幕',
    media_loudnorm: '响度归一',
    media_export_prores: '导出 ProRes',
    board_patch: '改分镜字段',
    canvas_patch: '改画布节点',
    project_rollback: '回滚改动',
    memory_read: '读项目记忆',
    memory_write: '改项目记忆',
    memory_append: '记一笔',
    edit_read_timeline: '读工程时间线',
    edit_write_delivery: '写交付包',
    notify_user: '发通知',
  };

  /** 工作台动作中文名，必须与 src/tools/studio.ts 的 STUDIO_ACTION_LABELS 一致（门禁会比对） */
  const STUDIO_ACTION_LABELS = {
    'project.list': '查项目列表',
    'project.create': '新建项目',
    'script.write': '写剧本',
    'board.split': 'AI 拆分镜',
    'board.read': '读分镜',
    'board.images': '批量生分镜图',
    'board.shotImage': '重拍单镜图',
    'timeline.build': '生成时间线',
    'timeline.get': '读时间线',
    'timeline.addTransition': '加转场',
    'timeline.moveClip': '移动片段',
    'timeline.setClipDuration': '改片段时长',
    'timeline.addSubtitle': '加字幕',
    'export.video': '导出成片',
  };

  function toolLabel(tool) {
    const name = String((tool && tool.name) || '');
    if (!name) return '未命名工具';
    const action = String((tool.args && tool.args.action) || '');
    if (name === 'studio_action' && STUDIO_ACTION_LABELS[action]) return `工作台 · ${STUDIO_ACTION_LABELS[action]}`;
    return TOOL_LABELS[name] || name;
  }

  /** 参数摘要（C3）：折叠头只给一行，最多 60 字，键值对读起来比裸 JSON 省地方 */
  function toolArgsSummary(args) {
    const record = args && typeof args === 'object' ? args : {};
    const parts = [];
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || value === null || value === '') continue;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      parts.push(`${key}=${String(text).replace(/\s+/g, ' ').trim()}`);
      if (parts.join(' · ').length > 60) break;
    }
    const summary = parts.join(' · ') || '无参数';
    return summary.length > 60 ? `${summary.slice(0, 59)}…` : summary;
  }

  function firstLine(text) {
    return String(text || '').split(/\r?\n/).find((line) => line.trim()) || '';
  }

  const TOOL_OUTPUT_LINES = 40;

  function buildExecution(message) {
    const tree = executionTree(message.events);
    const root = element('details', 'assistant-execution');
    const summary = element('summary');
    summary.append(
      element('span', 'assistant-execution-summary-label', '查看执行过程'),
      element('span', 'assistant-execution-count', `${tree.tools.length} 个工具 · ${tree.notices.length} 条通知`),
    );
    const body = element('div', 'assistant-execution-body');
    if (!message.events.length) body.appendChild(element('div', 'assistant-run-notice', '正在等待执行事件…'));

    tree.tools.forEach((tool) => {
      const details = element('details', 'assistant-tool-call');
      details.dataset.callId = tool.callId;
      // 折叠状态记忆在本会话内（不落盘）：刷新后回到默认收起
      const openKey = `${message.id}:${tool.callId}`;
      if (tool.finished && !tool.ok) details.classList.add('failed');
      details.open = state.toolOpen.get(openKey) === true;
      const toolSummary = element('summary');
      const label = toolLabel(tool);
      const title = element('strong', 'assistant-tool-title', `已执行 · ${label}`);
      const action = String((tool.args && tool.args.action) || '');
      title.title = tool.name && tool.name !== label
        ? `${label}（${tool.name}${action ? ` action=${action}` : ''}）`
        : label;
      const argsSummary = element('span', 'assistant-tool-args', toolArgsSummary(tool.args));
      argsSummary.title = printable(tool.args);
      const result = element('span', `assistant-tool-result ${tool.finished ? (tool.ok ? 'ok' : 'failed') : ''}`,
        tool.finished ? (tool.ok ? '成功' : '失败') : '运行中');
      const duration = element('span', 'assistant-tool-duration', tool.finished ? `耗时 ${tool.durationMs} ms` : '等待返回');
      toolSummary.append(title, argsSummary, result, duration);
      // 失败行的折叠头直接给出错误首行，不用展开就能判断卡在哪
      if (tool.finished && !tool.ok) toolSummary.appendChild(element('span', 'assistant-tool-error', firstLine(tool.output) || '执行失败'));
      const detail = element('div', 'assistant-tool-detail');
      detail.appendChild(element('label', '', '参数（apiKey / token / authorization / password 已脱敏）'));
      detail.appendChild(element('pre', '', printable(tool.args)));
      if (tool.finished) {
        detail.appendChild(element('label', '', '输出'));
        const lines = String(tool.output || '').split(/\r?\n/);
        detail.appendChild(element('pre', '', lines.slice(0, TOOL_OUTPUT_LINES).join('\n') || '(无输出)'));
        if (lines.length > TOOL_OUTPUT_LINES) {
          detail.appendChild(element('div', 'assistant-tool-more', `共 ${lines.length} 行，这里只显示前 ${TOOL_OUTPUT_LINES} 行`));
        }
        detail.appendChild(element('label', '', `耗时 ${tool.durationMs} ms`));
      }
      details.append(toolSummary, detail);
      details.addEventListener('toggle', () => {
        if (details.open) state.toolOpen.set(openKey, true);
        else state.toolOpen.delete(openKey);
      });
      body.appendChild(details);
    });

    tree.notices.forEach((notice) => {
      const level = ['info', 'warning', 'error'].includes(notice.level) ? notice.level : 'info';
      body.appendChild(element('div', `assistant-run-notice ${level}`, notice.text || ''));
    });
    root.append(summary, body);
    return root;
  }

  function planEvent(message, type) {
    const events = message && Array.isArray(message.events) ? message.events : [];
    return [...events].reverse().find((event) => event && event.type === type) || null;
  }

  function planInfo(message) {
    const base = (message && message.plan) || {};
    const created = planEvent(message, 'plan.created');
    const skipped = planEvent(message, 'plan.skipped');
    const stage = planEvent(message, 'plan.stage');
    const approval = planEvent(message, 'plan.approval');
    const phase = PLAN_PHASE_LABELS[base.phase]
      ? base.phase
      : skipped ? 'skipped' : created ? 'awaiting-approval' : 'understand';
    return {
      title: String(base.title || (created && created.title) || '实施计划'),
      path: String(base.path || (created && created.path) || ''),
      phase,
      approval: approval ? (approval.decision === 'approve' ? '已批准' : '已拒绝') : '',
      approvalKind: approval ? (approval.decision === 'approve' ? 'approve' : 'deny') : '',
      note: skipped ? String(skipped.reason || '') : ['error', 'cancelled'].includes(phase) && stage ? String(stage.text || '') : '',
    };
  }

  /** 计划正文：优先用已加载的全文，其次用 plan.created 事件里的摘录。 */
  function planSource(message) {
    const cached = message && state.planDocs[message.id];
    if (cached && cached.content) return cached.content;
    const created = planEvent(message, 'plan.created');
    return created && created.excerpt ? String(created.excerpt) : '';
  }

  function planSections(content) {
    const sections = [];
    let current = null;
    let fenced = false;
    String(content || '').split(/\r?\n/).forEach((line) => {
      if (/^\s*```/.test(line)) fenced = !fenced;
      const heading = fenced ? null : /^##\s+(.+?)\s*$/.exec(line);
      if (heading) {
        current = { title: heading[1], body: [] };
        sections.push(current);
        return;
      }
      if (current) current.body.push(line);
    });
    return sections
      .map((section) => ({ title: section.title, body: section.body.join('\n').trim() }))
      .slice(0, 6);
  }

  function findMessage(id) {
    if (!state.active || !id) return null;
    return state.active.messages.find((message) => message.id === id) || null;
  }

  function planApprovalId(message) {
    if (!message || !state.ask || state.ask.legacy) return '';
    if (state.ask.kind !== 'plan-approval') return '';
    if (state.plan.messageId && state.plan.messageId !== message.id) return '';
    return String(state.ask.id || '');
  }

  function buildPlanCard(message) {
    const info = planInfo(message);
    const card = element('section', 'assistant-plan');
    card.dataset.planCard = message.id;

    const head = element('div', 'assistant-plan-head');
    head.append(
      element('span', 'assistant-plan-title', info.title),
      element('span', `assistant-plan-badge ${info.phase}`, PLAN_PHASE_LABELS[info.phase] || '调研中'),
    );
    if (info.approval) head.appendChild(element('span', `assistant-plan-verdict ${info.approvalKind}`, info.approval));
    card.appendChild(head);

    const path = element('div', 'assistant-plan-path');
    path.append(element('span', '', '计划文件'), element('code', '', info.path || '尚未生成'));
    path.title = info.path || '尚未生成计划文件';
    card.appendChild(path);
    if (info.note) card.appendChild(element('div', 'assistant-plan-note', info.note));

    const sections = planSections(planSource(message));
    const preview = element('details', 'assistant-plan-preview');
    const summary = element('summary');
    summary.append(
      element('span', 'assistant-plan-preview-label', '计划预览'),
      element('span', 'assistant-plan-preview-count', sections.length ? `${sections.length} 段` : '待生成'),
    );
    const body = element('div', 'assistant-plan-preview-body');
    if (!sections.length) {
      body.appendChild(element('div', 'assistant-plan-preview-empty', info.path ? '暂无预览，点击“查看计划”加载全文。' : '计划尚未生成。'));
    } else {
      sections.forEach((section) => {
        const item = element('details', 'assistant-plan-section');
        item.appendChild(element('summary', '', section.title));
        const text = element('div', 'assistant-plan-section-body assistant-markdown');
        text.innerHTML = markdown(section.body || '（暂无内容）');
        item.appendChild(text);
        body.appendChild(item);
      });
    }
    preview.append(summary, body);
    card.appendChild(preview);

    const actions = element('div', 'assistant-plan-actions');
    const open = element('button', 'assistant-plan-btn', '查看计划');
    open.type = 'button';
    open.dataset.planOpen = message.id;
    const copy = element('button', 'assistant-plan-btn', '复制路径');
    copy.type = 'button';
    copy.dataset.planCopy = message.id;
    actions.append(open, copy);

    const approvalId = planApprovalId(message);
    const submitted = Boolean(state.plan.submitted[message.id]);
    if (info.phase === 'awaiting-approval' && (approvalId || submitted)) {
      const approve = element('button', 'assistant-plan-btn primary', submitted ? '已提交' : '批准并执行');
      approve.type = 'button';
      approve.dataset.planApprove = message.id;
      approve.disabled = submitted;
      const deny = element('button', 'assistant-plan-btn danger', submitted ? '已提交' : '拒绝');
      deny.type = 'button';
      deny.dataset.planDeny = message.id;
      deny.disabled = submitted;
      actions.append(approve, deny);
    }
    card.appendChild(actions);
    return card;
  }

  /** 编排状态：优先用持久化字段，其次用最新事件兜底 */
  function agentInfo(message) {
    const base = (message && message.agent) || null;
    const steps = base && Array.isArray(base.steps) ? base.steps : [];
    const done = steps.filter((step) => step.status === 'done').length;
    const failed = steps.some((step) => step.status === 'failed');
    const phase = base ? base.phase : 'decomposing';
    return {
      task: base ? String(base.task || '') : '',
      phase,
      steps,
      done,
      total: steps.length,
      failed,
      totalMs: base && base.totalMs ? Number(base.totalMs) : 0,
      verified: base && base.verified ? base.verified : 'skipped',
    };
  }

  function agentBadge(info) {
    if (info.phase === 'done') return `已完成 · ${(info.totalMs / 1000).toFixed(1)}s`;
    if (info.phase === 'cancelled') return '已取消';
    if (info.phase === 'error') return '中断';
    if (info.phase === 'awaiting-approval') return '待批准';
    if (info.phase === 'executing') return `进行中 ${Math.min(info.done + 1, info.total)}/${info.total}`;
    if (info.phase === 'verifying') return '验证中';
    return '拆解中';
  }

  function buildAgentCard(message) {
    const info = agentInfo(message);
    const card = element('section', 'assistant-agent');
    card.dataset.agentCard = message.id;

    const head = element('div', 'assistant-agent-head');
    head.append(
      element('span', 'assistant-agent-title', `全崽 · ${info.total || 0} 步编排`),
      element('span', `assistant-agent-badge ${info.phase}`, agentBadge(info)),
    );
    card.appendChild(head);

    const list = element('div', 'assistant-agent-steps');
    info.steps.forEach((step) => {
      const row = element('div', `assistant-agent-step ${step.status}`);
      const mark = step.status === 'done' ? '✓' : step.status === 'failed' ? '✕' : step.status === 'running' ? '●' : '○';
      row.append(
        element('span', 'assistant-agent-idx', String(step.index)),
        element('span', `assistant-agent-mark ${step.status}`, mark),
        element('span', 'assistant-agent-step-title', step.title),
      );
      const meta = step.durationMs ? `${(step.durationMs / 1000).toFixed(1)}s` : step.status === 'running' ? '进行中' : '等待';
      row.appendChild(element('span', 'assistant-agent-step-meta', meta));
      if (step.summary) row.title = step.summary;
      list.appendChild(row);
    });
    card.appendChild(list);

    if (info.phase === 'done' && info.verified !== 'skipped') {
      card.appendChild(element('div', `assistant-agent-verify ${info.verified}`,
        info.verified === 'pass' ? '验证通过' : '验证未通过'));
    }

    const submitted = Boolean(state.agent.submitted[message.id]);
    const canApprove = info.phase === 'awaiting-approval' && !state.agent.legacy;
    if (canApprove) {
      const actions = element('div', 'assistant-agent-actions');
      const approve = element('button', 'assistant-agent-btn primary', submitted ? '已提交' : '开始执行');
      approve.type = 'button';
      approve.dataset.agentApprove = message.id;
      approve.disabled = submitted;
      const deny = element('button', 'assistant-agent-btn danger', submitted ? '已提交' : '取消');
      deny.type = 'button';
      deny.dataset.agentDeny = message.id;
      deny.disabled = submitted;
      actions.append(approve, deny);
      actions.appendChild(element('span', 'assistant-agent-hint', '要改步骤？在下方输入框写修改意见即可'));
      card.appendChild(actions);
    }
    return card;
  }


  /* ── C1 失败可续 ──
     以前失败只留一段红字，用户只能自己重新描述一遍。这里给三个动作：
     继续＝带着上下文接着做，重试＝把上一条用户输入原样再发一次，复制错误＝把错误原文拿走。
     轮次上限是最常见的一类失败，额外给出改设置的方向。 */
  const CONTINUE_TEXT = '继续完成上一步任务';

  function buildFailureActions(message) {
    const row = element('div', 'assistant-failure');
    row.dataset.failureFor = message.id;
    const resume = element('button', 'assistant-failure-btn primary', '继续');
    resume.type = 'button';
    resume.dataset.failureAction = 'continue';
    resume.dataset.messageId = message.id;
    resume.title = '保留上下文，让助手接着上一步继续做';
    const retry = element('button', 'assistant-failure-btn', '重试');
    retry.type = 'button';
    retry.dataset.failureAction = 'retry';
    retry.dataset.messageId = message.id;
    retry.title = '把上一条用户输入原样再发一次';
    const copy = element('button', 'assistant-failure-btn', '复制错误');
    copy.type = 'button';
    copy.dataset.failureAction = 'copy';
    copy.dataset.messageId = message.id;
    copy.title = '把错误原文复制到剪贴板';
    row.append(resume, retry, copy);
    if (/最大轮次上限/.test(String(message.content || ''))) {
      row.appendChild(element('span', 'assistant-failure-hint', '可在 设置 → 高级 调高轮次上限'));
    }
    return row;
  }

  function buildMessage(message) {
    const article = element('article', `assistant-message ${message.role} ${message.status}`);
    article.dataset.messageId = message.id;
    if (message.runId) article.dataset.runId = message.runId;
    const meta = element('div', 'assistant-message-meta');
    meta.appendChild(element('span', 'assistant-message-role', ROLE_LABELS[message.role]));
    if (message.model) meta.appendChild(element('span', '', message.model));
    if (STATUS_LABELS[message.status]) meta.appendChild(element('span', `assistant-message-state ${message.status}`, STATUS_LABELS[message.status]));
    meta.appendChild(element('time', '', formatTime(message.createdAt)));
    if (message.role === 'assistant' && message.content) {
      const copy = element('button', 'assistant-copy', '复制');
      copy.type = 'button';
      copy.dataset.copyMessage = message.id;
      copy.title = '复制助手消息';
      meta.appendChild(copy);
    }
    article.appendChild(meta);

    const bubble = element('div', 'assistant-bubble');
    if (message.role === 'assistant') {
      const content = element('div', 'assistant-markdown');
      content.innerHTML = markdownFor(message, message.content || (message.status === 'running' ? '正在思考…' : ''));
      bubble.appendChild(content);
    } else {
      bubble.textContent = message.content;
    }
    article.appendChild(bubble);

    if (message.plan && message.role === 'assistant') {
      article.appendChild(buildPlanCard(message));
    }

    if (message.agent && message.role === 'assistant') {
      article.appendChild(buildAgentCard(message));
    }

    if (message.attachments.length) {
      const list = element('div', 'assistant-message-attachments');
      message.attachments.forEach((attachment) => {
        list.appendChild(element('span', 'assistant-message-attachment', `${KIND_LABELS[attachment.kind] || '引用'} · ${attachment.name || attachment.path || attachment.id}`));
      });
      article.appendChild(list);
    }
    if (message.role === 'assistant' && (message.events.length || message.status === 'running')) {
      article.appendChild(buildExecution(message));
    }
    if (message.role === 'assistant' && message.status === 'error') {
      article.appendChild(buildFailureActions(message));
    }
    return article;
  }

  function messageElement(id) {
    return [...$('assistantMessages').querySelectorAll('.assistant-message')].find((node) => node.dataset.messageId === id) || null;
  }

  function nearBottom() {
    const box = $('assistantMessages');
    return box.scrollHeight - box.scrollTop - box.clientHeight < 72;
  }

  function updateBackBottom() {
    $('assistantBackBottom').hidden = nearBottom();
  }

  function scrollToBottom(smooth = false) {
    const box = $('assistantMessages');
    box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    requestAnimationFrame(updateBackBottom);
  }

  /* ── C5 长会话虚拟滚动 ──
     为什么：200 条以上消息时全量建 DOM + 每条都跑 marked/DOMPurify，滚动会掉到个位数帧率。
     这里只渲染视口附近 ±VIRTUAL_BUFFER 条，其余用等高占位撑出真实滚动高度；
     被渲染过的消息高度记账，未记账的先用均值，滚动时逐步收敛到真实值。 */
  const VIRTUAL_BUFFER = 10;
  const VIRTUAL_MIN_HEIGHT = 64;
  const virtual = {
    heights: new Map(),
    avg: 96,
    start: 0,
    end: 0,
    frame: 0,
    /** 消息 id → { content, html }：同一条消息被反复重建时不再重复解析 markdown */
    html: new Map(),
  };

  function resetVirtual() {
    virtual.heights.clear();
    virtual.html.clear();
    virtual.start = 0;
    virtual.end = 0;
    // 换会话不能把上一条会话的滚动位置带过去：旧会话可能滚到 3000px 开外，
    // 空会话内容不足一屏，残留的 scrollTop 会让新会话看起来「什么都没有」或者停在半空
    const box = $('assistantMessages');
    if (box) box.scrollTop = 0;
    updateBackBottom();
  }

  function virtualHeight(message) {
    const measured = virtual.heights.get(message.id);
    return measured && measured > 0 ? measured : virtual.avg;
  }

  function virtualSum(messages, from, to) {
    let total = 0;
    const end = Math.min(to, messages.length);
    for (let index = Math.max(0, from); index < end; index += 1) total += virtualHeight(messages[index]);
    return total;
  }

  /** 视口覆盖到的消息区间（按估算高度求），再各自向两侧放宽一屏 */
  function virtualRange(messages, box) {
    const top = Math.max(0, box.scrollTop);
    const viewport = Math.max(200, box.clientHeight || 480);
    let offset = 0;
    let first = messages.length;
    for (let index = 0; index < messages.length; index += 1) {
      if (offset + virtualHeight(messages[index]) > top) { first = index; break; }
      offset += virtualHeight(messages[index]);
    }
    let last = messages.length;
    let filled = 0;
    for (let index = first; index < messages.length; index += 1) {
      filled += virtualHeight(messages[index]);
      if (filled >= viewport) { last = index + 1; break; }
    }
    return {
      start: Math.max(0, first - VIRTUAL_BUFFER),
      end: Math.min(messages.length, last + VIRTUAL_BUFFER),
    };
  }

  function measureMessages(box) {
    const nodes = [...box.querySelectorAll('.assistant-message')];
    if (!nodes.length) return;
    let sum = 0;
    let count = 0;
    nodes.forEach((node) => {
      const height = node.getBoundingClientRect().height;
      if (!height) return;
      virtual.heights.set(node.dataset.messageId, height);
      sum += height;
      count += 1;
    });
    if (count) virtual.avg = Math.max(VIRTUAL_MIN_HEIGHT, Math.round(sum / count));
  }

  function renderVirtual(messages, box, stick) {
    const range = virtualRange(messages, box);
    const keepTop = box.scrollTop;
    virtual.start = range.start;
    virtual.end = range.end;
    const fragment = document.createDocumentFragment();
    const topPad = element('div', 'assistant-vpad');
    topPad.style.height = `${virtualSum(messages, 0, range.start)}px`;
    fragment.appendChild(topPad);
    for (let index = range.start; index < range.end; index += 1) {
      fragment.appendChild(buildMessage(messages[index]));
    }
    const bottomPad = element('div', 'assistant-vpad');
    bottomPad.style.height = `${virtualSum(messages, range.end, messages.length)}px`;
    fragment.appendChild(bottomPad);
    box.replaceChildren(fragment);
    // replaceChildren 会让 scrollTop 归零：这里立刻还原，否则滚动时会看到列表往上跳。
    // 跟随底部时必须同步贴底，否则下一帧之前发生的任何一次重绘都会按「用户在看顶部」计算窗口，
    // 结果最新消息根本没被渲染出来（批准按钮之类的新节点会凭空消失）。
    if (stick) box.scrollTop = box.scrollHeight;
    else box.scrollTop = keepTop;
    measureMessages(box);
    if (stick) box.scrollTop = box.scrollHeight;
  }

  /** 滚动时只在「窗口真的变了」时重建 DOM，平移一两个像素不值得动整棵树 */
  function scheduleVirtualRefresh() {
    if (virtual.frame) return;
    virtual.frame = requestAnimationFrame(() => {
      virtual.frame = 0;
      if (!state.active || !state.active.messages.length) return;
      const box = $('assistantMessages');
      const range = virtualRange(state.active.messages, box);
      if (range.start === virtual.start && range.end === virtual.end) return;
      renderMessages(false);
    });
  }

  /** 同一条消息的 markdown 只解析一次：虚拟滚动会把它们反复重建 */
  function markdownFor(message, content) {
    const cached = virtual.html.get(message.id);
    if (cached && cached.content === content) return cached.html;
    const html = markdown(content);
    if (virtual.html.size > 400) virtual.html.delete(virtual.html.keys().next().value);
    virtual.html.set(message.id, { content, html });
    return html;
  }

  /* ── C2 能力自检 ──
     数据全部来自既有接口（studio.info / apiConfigList / mcp.list），读不到就保持 null：
     宁可少提示一句，也不要把「判断不出来」说成「没配置」。 */
  const CAPABILITY_LABELS = { image: '图像接口', video: '视频接口', audio: '音频接口' };
  const SLOT_KEY = (configs, slots) => slots.some((slot) => {
    const config = configs && configs[slot];
    return Boolean(config && String(config.apiKey || '').trim() && (String(config.baseUrl || '').trim() || String(config.path || '').trim()));
  });

  async function loadCapabilities() {
    const next = { llm: '', model: '', mcp: null, image: null, video: null, audio: null, loaded: true };
    try {
      const info = typeof window.studio?.info === 'function' ? await window.studio.info() : null;
      if (info) {
        next.model = String(info.model || '');
        next.llm = info.hasKey ? next.model || '自动' : '';
        next.image = Boolean(info.hasImageKey);
      }
    } catch {
      // 读不到 info 时保持 null：不展示也不拦截
    }
    try {
      const list = typeof window.studio?.apiConfigList === 'function' ? await window.studio.apiConfigList() : null;
      const configs = (list && list.configs) || null;
      if (configs) {
        next.image = next.image === null ? SLOT_KEY(configs, ['image']) : next.image || SLOT_KEY(configs, ['image']);
        next.video = SLOT_KEY(configs, ['video', 'videoKling', 'videoHappywan']);
        next.audio = SLOT_KEY(configs, ['tts', 'music', 'asr']);
      }
    } catch {
      // 同上：槽位配置读不到就不下结论
    }
    try {
      const states = typeof window.studio?.mcp?.list === 'function' ? await window.studio.mcp.list() : null;
      if (Array.isArray(states)) {
        next.mcp = {
          services: states.filter((item) => item && item.enabled !== false).length,
          tools: states.reduce((total, item) => total + (item && Array.isArray(item.tools) ? item.tools.length : 0), 0),
        };
      }
    } catch {
      // MCP 清单读不到时这一行直接不显示
    }
    state.capabilities = next;
    if (!state.active || !state.active.messages.length) renderMessages(false);
  }

  function buildCapabilityCard() {
    const caps = state.capabilities;
    const card = element('section', 'assistant-capability');
    card.id = 'assistantCapability';
    card.appendChild(element('div', 'assistant-capability-head', '能力自检'));

    const ready = element('div', 'assistant-capability-list');
    const llm = element('div', 'assistant-capability-row');
    llm.append(
      element('span', `assistant-capability-mark ${caps.llm ? 'ok' : 'missing'}`, caps.llm ? '✓' : '·'),
      element('span', 'assistant-capability-name', '大语言模型'),
      element('span', 'assistant-capability-value', caps.llm || '未配置'),
    );
    ready.appendChild(llm);
    if (caps.mcp) {
      const mcp = element('div', 'assistant-capability-row');
      mcp.append(
        element('span', 'assistant-capability-mark ok', '✓'),
        element('span', 'assistant-capability-name', 'MCP'),
        element('span', 'assistant-capability-value', `${caps.mcp.services} 个服务 · ${caps.mcp.tools} 个工具`),
      );
      ready.appendChild(mcp);
    }
    card.appendChild(ready);

    ['image', 'video', 'audio'].forEach((key) => {
      if (caps[key] !== false) return;
      const row = element('div', 'assistant-capability-row missing');
      row.append(
        element('span', 'assistant-capability-mark missing', '!'),
        element('span', 'assistant-capability-name', CAPABILITY_LABELS[key]),
        element('span', 'assistant-capability-value', '未配置'),
      );
      const go = element('button', 'assistant-capability-go', '去配置');
      go.type = 'button';
      go.dataset.configPage = 'models';
      go.title = '打开 设置 → 模型接入';
      row.appendChild(go);
      card.appendChild(row);
    });
    return card;
  }

  /** C6 示例问题：按当前项目状态给，点一下直接填进输入框 */
  const DEFAULT_EXAMPLES = ['帮我拆解剧本为分镜', '总结这批素材的可用镜头', '这个项目下一步该做什么'];

  async function resolveExamples() {
    const project = currentProject();
    const items = [];
    try {
      const nodes = window.mcodexCanvas && typeof window.mcodexCanvas.listReferences === 'function'
        ? await window.mcodexCanvas.listReferences()
        : [];
      const hasBoard = (nodes || []).some((node) => /board|shot|script|timeline/i.test(String(node.type || '')));
      if (project && !hasBoard) items.push(DEFAULT_EXAMPLES[0]);
    } catch {
      // 画布未就绪时不推断分镜状态，避免给出误导示例
    }
    try {
      const library = await libraryItems();
      if (library.length) items.push(DEFAULT_EXAMPLES[1]);
    } catch {
      // 素材库读不到就只用默认示例
    }
    items.push(DEFAULT_EXAMPLES[2]);
    const unique = [...new Set(items)];
    DEFAULT_EXAMPLES.forEach((text) => { if (unique.length < 3 && !unique.includes(text)) unique.push(text); });
    state.examples = unique.slice(0, 3);
    const box = $('assistantExamples');
    if (box) renderExamples(box);
  }

  function renderExamples(box) {
    const items = state.examples.length ? state.examples : DEFAULT_EXAMPLES.slice();
    box.replaceChildren();
    items.forEach((text) => {
      const card = element('button', 'assistant-example', text);
      card.type = 'button';
      card.dataset.example = text;
      box.appendChild(card);
    });
  }

  function buildExamples() {
    const box = element('div', 'assistant-examples');
    box.id = 'assistantExamples';
    renderExamples(box);
    return box;
  }

  /** 浮窗欢迎语：对齐参考 UI 的三段气泡，名字跟随桌面精灵配置 */
  function welcomeBubbles() {
    const wrap = element('div', 'assistant-welcome');
    const now = new Date();
    const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()];
    const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    wrap.append(element('div', 'assistant-welcome-time', `${week} ${clock}`));
    const lines = [
      `嗨，我是${personaName}，你的 24 小时创作搭子！`,
      '想做什么直接告诉我：写剧本、剪片子、改代码、查资料，我都接得住。你专心做你的，有进展或需要你拿主意时我再回来找你。',
      `任何时候双击桌面上的${personaName}都能把我叫出来；名字和问候语可以在 设置 → 桌面精灵 里随时改。`,
    ];
    for (const line of lines) wrap.append(element('div', 'assistant-welcome-bubble', line));
    return wrap;
  }

  function renderMessages(forceBottom = false) {
    clearStreamUpdates();
    const box = $('assistantMessages');
    const stick = forceBottom || nearBottom();
    // 只有「没有历史消息」时才用整块错误提示占位；有历史就正常展示，
    // 错误通过状态栏与 toast 告知，避免一次失败把整个会话记录清空
    const hasHistory = Boolean(state.active && state.active.messages && state.active.messages.length);
    if (state.apiError && !hasHistory) {
      const error = element('div', 'assistant-api-error');
      error.append(element('strong', '', '助手暂时不可用'), document.createTextNode(state.apiError));
      box.replaceChildren(error);
      virtual.start = 0;
      virtual.end = 0;
    } else if (!state.active || !state.active.messages.length) {
      // 空态：能力自检在上，示例问题在下（C2 / C6）
      const stack = element('div', 'assistant-empty-stack');
      stack.appendChild(buildCapabilityCard());
      if (detached) {
        stack.appendChild(welcomeBubbles());
      } else {
        const empty = element('div', 'assistant-empty');
        empty.append(
          element('strong', '', state.active ? state.active.title : '开始一个新会话'),
          document.createTextNode('询问问题、描述创作任务，或输入 @ 引用当前项目节点与素材。工具运行后，可通过“查看执行过程”展开每次调用核对参数、输出与耗时。'),
        );
        stack.append(empty, buildExamples());
      }
      box.replaceChildren(stack);
      virtual.start = 0;
      virtual.end = 0;
    } else {
      renderVirtual(state.active.messages, box, stick);
    }
    renderSessionBar();
    if (stick) requestAnimationFrame(() => scrollToBottom());
    else updateBackBottom();
  }


  /**
   * 流式增量合并：一个时间窗内的多个 delta 只重建一次消息 DOM。
   * 每个 delta 都整条重建（markdown 重解析 + 全量替换节点）在长回答下是 O(n²)，
   * 合并后文本仍按块渐进出现，最终内容与逐 delta 渲染完全一致。
   */
  const STREAM_MERGE_MS = 50;
  const pendingStream = new Map();
  /** 流式阶段已写进 DOM 的纯文本（按消息 id），用于判断下个增量是追加还是回溯 */
  const streamText = new Map();

  function scheduleStreamUpdate(message) {
    if (pendingStream.has(message.id)) return;
    const timer = setTimeout(() => {
      pendingStream.delete(message.id);
      requestAnimationFrame(() => renderStreamTick(message));
    }, STREAM_MERGE_MS);
    pendingStream.set(message.id, { timer, message });
  }

  /* 流式帧只改文本，不重解析 markdown：
     marked.parse + DOMPurify 是 O(n) 的，每帧对累积全文跑一次，长回答累计就是 O(n²)。
     这里流式期间按纯文本（pre-wrap 保留换行）追加，收尾（status 不再是 running）再做一次完整
     markdown 渲染，最终看到的内容与逐帧全量渲染一致。
     工具/计划/状态这类事件不走这条路径，仍由 updateMessage 全量重建，保证执行卡片同步。 */
  function renderStreamTick(message) {
    const article = messageElement(message.id);
    // 虚拟滚动下这条消息可能不在可视窗口内：状态是唯一事实，等滚回视口时自然重建成最新内容
    if (!article) return;
    const stick = nearBottom();
    const host = article.querySelector('.assistant-markdown');
    const text = String(message.content || '');
    const written = streamText.get(message.id);
    // 内容不是「在已写入文本后面追加」（重试 / 回滚）时退回全量重建，避免拼出脏文本
    if (!host || !text || (written !== undefined && !text.startsWith(written))) {
      updateMessage(message);
      return;
    }
    if (written === text) return;
    host.classList.add('is-streaming');
    host.textContent = text;
    streamText.set(message.id, text);
    renderSessionBar();
    if (stick) requestAnimationFrame(() => scrollToBottom());
  }

  function flushStreamUpdate(message) {
    const entry = message ? pendingStream.get(message.id) : null;
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingStream.delete(message.id);
    updateMessage(message);
  }

  /** 运行结束时把仍在合并窗口里的文本先画出来，避免最后一段内容等到下次刷新才出现 */
  function flushAllStreams() {
    const entries = [...pendingStream.values()];
    pendingStream.clear();
    entries.forEach((entry) => {
      clearTimeout(entry.timer);
      updateMessage(entry.message);
    });
  }

  function clearStreamUpdates() {
    pendingStream.forEach((entry) => clearTimeout(entry.timer));
    pendingStream.clear();
    streamText.clear();
  }

  function updateMessage(message, forceBottom = false) {
    const previous = messageElement(message.id);
    if (!previous) {
      const messages = state.active ? state.active.messages : [];
      const index = messages.findIndex((item) => item.id === message.id);
      // 不在当前虚拟窗口里的消息不重建 DOM（滚动回来时会整体重建），避免后台事件反复重排长列表；
      // 但最新一条永远要画出来——批准按钮、失败动作行都长在这一条上。
      const tail = index >= 0 && index === messages.length - 1;
      if (index < 0 || tail || (index >= virtual.start && index < virtual.end)) renderMessages(forceBottom);
      return;
    }
    // 全量重建后 DOM 里是 markdown 结构，纯文本进度作废，下一帧重新记
    streamText.delete(message.id);
    const stick = forceBottom || nearBottom();
    const openStates = [...previous.querySelectorAll('details')].map((details) => details.open);
    const next = buildMessage(message);
    next.querySelectorAll('details').forEach((details, index) => {
      details.open = openStates[index] || false;
    });
    previous.replaceWith(next);
    renderSessionBar();
    if (stick) requestAnimationFrame(() => scrollToBottom());
  }

  /** 消息字节数缓存：流式时只有当前这条在变，其余历史不必每次更新上下文条都重新按 UTF-8 编码 */
  const byteCache = new Map();

  function messageBytes(message) {
    const content = String(message.content || '');
    const tail = content.slice(-16);
    const cached = byteCache.get(message.id);
    if (cached && cached.length === content.length && cached.tail === tail) return cached.bytes;
    const bytes = new TextEncoder().encode(content).length;
    byteCache.set(message.id, { length: content.length, tail, bytes });
    return bytes;
  }

  function tokenEstimate() {
    if (!state.active) return { tokens: 0, percent: 0 };
    const bytes = state.active.messages.reduce((total, message) => total + messageBytes(message), 0);
    const tokens = Math.ceil(bytes / 4);
    const budget = Math.max(1, Number(state.settings.contextBudget) || 120000);
    return { tokens, percent: Math.max(0, Math.round((tokens / budget) * 100)) };
  }

  /** 本次会话最近一条带真实用量的消息（接口未返回 usage 时数值为估算） */
  function lastUsage(session) {
    const messages = (session && session.messages) || [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const usage = messages[index].usage;
      if (usage && Number(usage.total) > 0) return usage;
    }
    return null;
  }

  function renderSessionBar() {
    const project = currentProject();
    const estimate = tokenEstimate();
    $('assistantSessionTitle').textContent = state.active ? state.active.title : '新会话';
    const projectName = project && project.name ? project.name : state.active && state.active.projectId ? `项目 ${state.active.projectId}` : '未选择项目';
    const measured = state.active ? Number(state.active.contextPercent) : NaN;
    const percent = Number.isFinite(measured) ? measured : estimate.percent;
    const usage = lastUsage(state.active);
    // D5：把前缀缓存命中率一起显示出来，命中率异常时能一眼看出来
    const cachedRate = usage && Number(usage.prompt) > 0 && Number(usage.cached) > 0
      ? Math.round((Number(usage.cached) / Number(usage.prompt)) * 100)
      : 0;
    const usageText = usage
      ? `上次 ${Number(usage.total).toLocaleString()} tokens${usage.estimated ? '（估算）' : ''}${cachedRate ? ` · 缓存命中 ${cachedRate}%` : ''}`
      : `约 ${estimate.tokens} tokens`;
    $('assistantContext').textContent = `${projectName} · 上下文 ${percent}% · ${usageText}`;
    $('assistantContext').classList.toggle('warning', percent >= Math.round((Number(state.settings.compactThreshold) || 0.8) * 100));
    $('assistantContext').title = usage
      ? `上下文用量优先取接口返回的真实 token；预算 ${Number(state.settings.contextBudget) || 120000} tokens，达到阈值后由运行时压缩旧消息。缓存命中率 = cached ÷ prompt`
      : `接口尚未返回 token 用量，暂按消息 UTF-8 字节数 ÷ 4 估算；预算 ${Number(state.settings.contextBudget) || 120000} tokens`;
  }

  function isActiveRunning() {
    if (!state.active) return false;
    if (state.running && state.running.sessionId === state.active.id) return true;
    return state.active.messages.some((message) => message.status === 'running');
  }

  /**
   * 回收僵尸运行：被打断或进程异常退出后，assistant 消息会永久停在 running，
   * 让 isActiveRunning() 恒为真——发送按钮卡在「停止」，新消息根本发不出去。
   * 真正的运行一定带 runId；没有 runId 却仍是 running 的，一律判定为残留。
   */
  function reconcileZombieRuns() {
    if (!state.active) return 0;
    if (state.running && state.running.sessionId === state.active.id && state.running.runId) return 0;
    let fixed = 0;
    for (const message of state.active.messages || []) {
      if (message.role === 'assistant' && message.status === 'running') {
        message.status = 'error';
        if (!String(message.content || '').trim()) {
          message.content = '本次运行已中断，未返回内容。可以直接重新发送。';
        }
        fixed += 1;
      }
    }
    if (fixed) {
      state.running = null;
      state.cancelling = false;
      renderMessages();
      updateComposer();
    }
    return fixed;
  }

  function updateComposer() {
    const running = isActiveRunning();
    const input = $('assistantInput');
    const hasContent = Boolean(input.value.trim());
    const send = $('assistantSend');
    send.textContent = state.cancelling ? '停止中…' : running ? '停止' : '发送';
    send.classList.toggle('stop', running);
    // 失败后不再禁用发送：用户要能立刻重试，而不是被迫新建会话
    send.disabled = state.cancelling ? true : running ? false : !hasContent;
    send.title = state.cancelling ? '正在等待当前运行停止' : running ? '停止当前运行' : '发送消息';
    setStatus(state.cancelling ? '正在停止…' : running ? '运行中…' : state.apiError ? '上次失败，可重试' : '就绪', running ? 'running' : state.apiError ? 'error' : '');
  }

  function syncSettingControls() {
    $('assistantModel').value = state.settings.model || 'auto';
    if ($('assistantModel').selectedIndex < 0) $('assistantModel').value = 'auto';
    $('assistantThinking').value = state.settings.thinking || 'default';
    $('assistantPermission').value = state.settings.permission || 'manual';
    $('assistantBrowser').classList.toggle('active', Boolean(state.settings.browserVisible));
    updateComposer();
  }

  function renderHistory() {
    const list = $('assistantHistoryList');
    const search = $('assistantSearch').value.trim().toLocaleLowerCase();
    list.replaceChildren();
    const filtered = state.sessions.filter((session) => !search || sessionHaystack(session).includes(search));
    if (!filtered.length) {
      list.appendChild(element('div', 'assistant-mention-empty', search ? '没有匹配的会话' : '还没有历史会话'));
      return;
    }
    filtered.forEach((session) => {
      const item = element('div', `assistant-history-item${state.active && state.active.id === session.id ? ' active' : ''}`);
      const open = element('button', 'assistant-history-open');
      open.dataset.historyAction = 'open';
      open.dataset.sessionId = session.id;
      const summary = element('span', 'assistant-history-summary', session.summary || '暂无摘要');
      if (state.renaming === session.id) {
        // 就地重命名：Enter 保存 / Esc 取消，不再弹 window.prompt
        const field = element('input', 'assistant-history-rename');
        field.value = session.title;
        field.dataset.renameInput = session.id;
        field.setAttribute('aria-label', '重命名会话');
        open.append(field);
      } else {
        const title = element('span', 'assistant-history-title', session.title);
        title.title = session.title;
        open.append(title);
      }
      const running = state.active && state.active.id === session.id && isActiveRunning();
      const meta = element('span', 'assistant-history-meta');
      meta.append(element('span', 'local', '本地'), document.createTextNode(` · ${formatTime(session.updatedAt || session.createdAt)}${running ? ' · 运行中' : ''}`));
      open.append(summary, meta);
      const actions = element('div', 'assistant-history-actions');
      const rename = element('button', '', '重命名');
      rename.dataset.historyAction = 'rename';
      rename.dataset.sessionId = session.id;
      rename.title = '重命名会话';
      const exportOne = element('button', '', '导出');
      exportOne.dataset.historyAction = 'export';
      exportOne.dataset.sessionId = session.id;
      exportOne.title = '导出 Markdown 到下载目录';
      const share = element('button', '', '分享包');
      share.dataset.historyAction = 'share';
      share.dataset.sessionId = session.id;
      share.title = '导出会话分享包（zip）';
      const pending = state.pendingDelete.id === session.id;
      const remove = element('button', `delete${pending ? ' confirm' : ''}`, pending ? '再点一次删除' : '删除');
      remove.dataset.historyAction = 'delete';
      remove.dataset.sessionId = session.id;
      remove.title = pending ? '再点一次确认删除' : '删除会话';
      actions.append(rename, exportOne, share, remove);
      item.append(open, actions);
      list.appendChild(item);
    });
  }

  function renderChips() {
    const box = $('assistantChips');
    box.replaceChildren();
    state.attachments.forEach((attachment, index) => {
      const chip = element('span', 'assistant-chip');
      chip.title = attachment.path || attachment.nodeId || attachment.pluginId || attachment.name;
      chip.appendChild(element('span', 'assistant-chip-name', `${KIND_LABELS[attachment.kind] || '引用'} · ${attachment.name}`));
      const remove = element('button', 'assistant-chip-remove', '×');
      remove.type = 'button';
      remove.dataset.attachmentRemove = String(index);
      remove.setAttribute('aria-label', `删除 ${attachment.name}`);
      chip.appendChild(remove);
      box.appendChild(chip);
    });
    updateComposer();
  }

  function addAttachment(raw) {
    if (!raw || !raw.kind) return;
    const kind = KIND_LABELS[raw.kind] ? raw.kind : 'file';
    const projectId = currentProjectId();
    const attachment = {
      ...raw,
      id: String(raw.id || `ref-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
      kind,
      name: String(raw.name || raw.path || raw.nodeId || raw.pluginId || '未命名引用'),
      meta: { ...(raw.meta || {}), ...(projectId && !raw.meta?.projectId ? { projectId } : {}) },
    };
    const key = (item) => `${item.kind}:${item.nodeId || item.pluginId || item.path || item.name}`;
    if (state.attachments.some((item) => key(item) === key(attachment))) return;
    state.attachments.push(attachment);
    renderChips();
  }

  function toggle(open) {
    const next = detached ? true : open === undefined ? !panel.classList.contains('show') : Boolean(open);
    panel.classList.toggle('show', next);
    document.body.classList.toggle('agent-open', next && !detached);
    const agentToggle = $('agentToggle');
    if (agentToggle) agentToggle.classList.toggle('active', next);
    try {
      if (!detached) window.qfPrefs.set('agentOpen', next ? '1' : '0');
    } catch {
      // 无痕模式下仍保持本次会话可用。
    }
    if (next) {
      renderSessionBar();
      setTimeout(() => $('assistantInput').focus(), 0);
    }
    return next;
  }

  function showDrawer(name) {
    const history = name === 'history';
    const settings = name === 'settings';
    const plan = name === 'plan';
    $('assistantHistoryPanel').hidden = !history;
    $('assistantSettingsPanel').hidden = !settings;
    $('assistantPlanPanel').hidden = !plan;
    $('assistantHistory').setAttribute('aria-expanded', String(history));
    $('assistantSettings').setAttribute('aria-expanded', String(settings));
    closeMenus();
    if (history) {
      renderHistory();
      $('assistantSearch').focus();
    }
    if (settings) fillSettingsForm();
  }

  function closeMenus() {
    $('assistantAttachMenu').hidden = true;
    $('assistantMention').hidden = true;
    $('assistantAttach').setAttribute('aria-expanded', 'false');
  }

  async function refreshSessions() {
    state.sessions = sessionSummaries(await call('list'));
    state.sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    renderHistory();
    return state.sessions;
  }

  function upsertSessionSummary(session) {
    if (!session) return;
    const index = state.sessions.findIndex((item) => item.id === session.id);
    const summary = { ...session };
    const firstMessage = summary.firstMessage || firstUserText(session);
    delete summary.messages;
    summary.firstMessage = firstMessage;
    if (index >= 0) state.sessions[index] = { ...state.sessions[index], ...summary };
    else state.sessions.unshift(summary);
    renderHistory();
  }

  async function persistActiveSession(id) {
    const next = normalizeSettings({ ...state.settings, activeSessionId: id || '' });
    state.settings = next;
    try {
      const result = await call('settingsSave', next);
      state.settings = normalizeSettings(result && result.settings ? result.settings : next);
    } catch (error) {
      toast(`保存当前会话位置失败：${errorText(error)}`);
    }
  }

  async function restoreProject(session) {
    if (!session || !session.projectId || session.projectId === currentProjectId() || typeof host.openPage !== 'function') return;
    try {
      await host.openPage('editor', { projectId: session.projectId, source: 'assistant' });
    } catch (error) {
      toast(`恢复会话项目失败：${errorText(error)}`);
    }
  }

  async function selectSession(id, options = {}) {
    const token = ++state.selectionToken;
    state.apiError = '';
    if (!id) {
      state.active = null;
      state.running = null;
      state.cancelling = false;
      state.attachments = [];
      resetVirtual();
      renderChips();
      renderMessages(true);
      renderHistory();
      return;
    }
    const session = sessionFromResult(await call('get', id));
    if (!session) throw new Error('会话数据为空或格式不正确');
    if (token !== state.selectionToken) return;
    state.active = session;
    // 服务端 running 是权威：主进程说没在跑，带 runId 的 running 消息就是残留，必须收敛
    state.running = applyServerRunning(session);
    state.cancelling = false;
    state.attachments = [];
    state.legacyMessageId = '';
    // 换会话必须清掉上一条会话的高度/渲染缓存，否则虚拟滚动会用旧高度排新消息
    resetVirtual();
    upsertSessionSummary(session);
    renderChips();
    renderMessages(true);
    updateComposer();
    if (options.restoreProject !== false) await restoreProject(session);
    await persistActiveSession(session.id);
  }

  /* 新建会话 = 立刻换到一个空会话，不等 IPC 回来再重绘。
     为什么先清空：旧实现要等 create / list 两个往返都回来才重绘，这段空档里界面上仍是上一条会话的全文；
     更糟的是请求失败会走 reportError(inline)，那条分支为了「别把历史记录清空」保留旧消息，
     于是用户看到的是「点了新建，旧会话一个字都没变」。这里先落空态，失败也只是多一条错误提示。
     selectionToken 必须自增：还在路上的 selectSession（浮窗唤起、历史项连点）拿到结果后会回写 state.active，
     不打断它就会把旧会话的消息重新盖回空会话上。 */
  async function createSession() {
    const projectId = currentProjectId();
    state.selectionToken += 1;
    state.active = null;
    state.running = null;
    state.cancelling = false;
    state.apiError = '';
    state.attachments = [];
    resetVirtual();
    renderChips();
    renderMessages(true);
    // 示例问题按当前项目状态生成：新会话要重新算一次，否则沿用上一条会话的示例
    void resolveExamples().catch(() => {});
    const result = await call('create', { projectId: projectId || undefined });
    const session = sessionFromResult(result);
    const id = session && session.id || result && (result.sessionId || result.id);
    if (!id) throw new Error('新建会话未返回 sessionId');
    await refreshSessions();
    state.active = session || { id, title: '新对话', summary: '', messages: [] };
    upsertSessionSummary(state.active);
    renderChips();
    renderMessages(true);
    await persistActiveSession(state.active.id);
    showDrawer('');
    return state.active;
  }

  async function ensureSession() {
    return state.active || createSession();
  }

  /* ── C4 会话管理 ──
     重命名改成就地输入（Enter 保存 / Esc 取消），删除改成按钮二次确认（不弹窗），
     再补一个 Markdown 导出：给人看/存档的场景，zip 分享包解决不了。 */
  function startRename(id) {
    state.renaming = id;
    renderHistory();
    const field = $('assistantHistoryList').querySelector(`[data-rename-input="${id}"]`);
    if (field) {
      field.focus();
      field.select();
    }
  }

  async function commitRename(id, value) {
    const session = state.sessions.find((item) => item.id === id) || (state.active && state.active.id === id ? state.active : null);
    const title = String(value || '').trim();
    state.renaming = '';
    if (!session || !title || title === session.title) {
      renderHistory();
      return;
    }
    try {
      const result = await call('rename', id, title);
      const renamed = sessionFromResult(result);
      const nextTitle = renamed && renamed.title || result && result.title || title;
      const item = state.sessions.find((entry) => entry.id === id);
      if (item) item.title = nextTitle;
      if (state.active && state.active.id === id) state.active.title = nextTitle;
    } finally {
      renderHistory();
      renderSessionBar();
    }
  }

  function safeFileName(value) {
    return String(value || '会话').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || '会话';
  }

  function markdownName(session) {
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    return `会话-${safeFileName(session.title)}-${stamp}.md`;
  }

  function sessionMarkdown(session) {
    const lines = [
      `# ${session.title}`,
      '',
      `- 会话 ID：${session.id}`,
      `- 项目：${session.projectId || '未关联'}`,
      `- 创建：${formatTime(session.createdAt)}`,
      `- 导出：${formatTime(new Date().toISOString())}`,
      '',
    ];
    (session.messages || []).forEach((message) => {
      const role = ROLE_LABELS[message.role] || message.role;
      lines.push(`## ${role} · ${formatTime(message.createdAt)}`, '', String(message.content || '').trim() || '（空）', '');
      const tools = (message.events || []).filter((event) => event.type === 'tool.finished');
      if (tools.length) lines.push(`> 本轮工具调用 ${tools.length} 次`, '');
    });
    return lines.join('\n');
  }

  /** 导出 Markdown：走浏览器下载（Electron 落到系统下载目录），不新增 IPC */
  function downloadText(name, text) {
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportMarkdown(id) {
    const session = state.active && state.active.id === id ? state.active : sessionFromResult(await call('get', id));
    if (!session) {
      toast('会话不存在或已删除');
      return;
    }
    const name = markdownName(session);
    downloadText(name, sessionMarkdown(session));
    toast(`已导出 ${name}`, 'ok');
  }

  async function removeSession(id) {
    const session = state.sessions.find((item) => item.id === id) || (state.active && state.active.id === id ? state.active : null);
    if (!session) return;
    // 二次点击确认：第一次只切换到「再点一次删除」，4 秒内不再点就自动复位
    if (state.pendingDelete.id !== id) {
      clearTimeout(state.pendingDelete.timer);
      state.pendingDelete = {
        id,
        timer: setTimeout(() => {
          state.pendingDelete = { id: '', timer: null };
          renderHistory();
        }, 4000),
      };
      renderHistory();
      return;
    }
    clearTimeout(state.pendingDelete.timer);
    state.pendingDelete = { id: '', timer: null };
    await call('remove', id);
    state.sessions = state.sessions.filter((item) => item.id !== id);
    if (state.active && state.active.id === id) {
      const next = state.sessions[0];
      await selectSession(next ? next.id : '', { restoreProject: false });
    } else {
      renderHistory();
    }
    toast('会话已删除');
  }

  /* 会话分享（D4）：导出为 zip / 从 zip 导入成新会话 */
  async function exportSession(id) {
    const result = await call('exportSession', id);
    if (!result || !result.ok) {
      const message = String((result && result.error) || '未知原因');
      toast(message.includes('已取消') ? message : '导出失败：' + message);
      return;
    }
    const external = Array.isArray(result.external) ? result.external : [];
    toast(external.length ? `会话已导出，但有 ${external.length} 个附件没打进去` : '会话已导出');
    if (external.length) console.warn('[会话分享包] 未打包的附件', external);
  }

  async function importSession() {
    const result = await call('importSession');
    if (!result || !result.ok) {
      const message = String((result && result.error) || '未知原因');
      toast(message.includes('已取消') ? message : '导入失败：' + message);
      return;
    }
    await refreshSessions();
    toast(`已导入会话：${result.title}（${result.messages} 条消息）`);
  }

  async function reloadActive(sessionId) {
    if (!state.active || state.active.id !== sessionId) return;
    const token = ++state.refreshToken;
    const session = sessionFromResult(await call('get', sessionId));
    if (!session || token !== state.refreshToken || !state.active || state.active.id !== sessionId) return;
    const wasRunning = isActiveRunning();
    state.active = session;
    // 同样以服务端为准：运行刚结束或已中断时，这里会把残留收敛掉
    const running = applyServerRunning(session);
    state.running = running;
    if (!running) state.cancelling = false;
    upsertSessionSummary(session);
    renderMessages();
    updateComposer();
    if (wasRunning && !running) runNotification(session);
  }

  function scheduleReload(sessionId) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      reloadActive(sessionId).catch((error) => reportError(error));
    }, 40);
  }

  function runMessage(runId, messageId) {
    if (!state.active) return null;
    if (messageId) {
      const byId = state.active.messages.find((message) => message.id === messageId);
      if (byId) return byId;
    }
    if (runId) {
      const byRun = state.active.messages.find((message) => message.runId === runId && message.role === 'assistant');
      if (byRun) return byRun;
    }
    return [...state.active.messages].reverse().find((message) => message.role === 'assistant' && message.status === 'running') || null;
  }

  function ensureRunMessage(payload) {
    if (!state.active) return null;
    let message = runMessage(payload.runId, payload.messageId);
    if (!message) {
      message = normalizeMessage({
        id: payload.messageId || `assistant-${payload.runId || Date.now()}`,
        runId: payload.runId,
        role: 'assistant',
        content: '',
        status: 'running',
        attachments: [],
        events: [],
      }, state.active.messages.length);
      state.active.messages.push(message);
      renderMessages(true);
    }
    if (payload.runId && !message.runId) message.runId = payload.runId;
    return message;
  }

  function playNotificationSound() {
    if (!state.settings.notifications.sound) return;
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = 660;
      gain.gain.setValueAtTime(0.035, context.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.16);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.16);
      oscillator.onended = () => context.close().catch(() => {});
    } catch {
      // 系统禁用音频时不影响运行结果。
    }
  }

  function runNotification() {
    // 系统通知由主进程统一发送，避免主窗口与浮窗重复弹出；渲染层只播放提示音。
    playNotificationSound();
  }

  function finishRun(payload, event) {
    if (!state.active) return;
    const message = runMessage(payload.runId, payload.messageId);
    const failed = event.status === 'error' || event.type === 'run.failed' || event.type === 'error';
    const cancelled = event.status === 'cancelled' || event.type === 'run.cancelled' || event.type === 'cancelled';
    if (message) {
      message.status = failed ? 'error' : cancelled ? 'cancelled' : 'done';
      if (typeof event.content === 'string') message.content = event.content;
      else if (event.text && failed) message.content = message.content || event.text;
      if (event.usage && Number(event.usage.total) > 0) message.usage = event.usage;
      updateMessage(message, true);
    }
    state.running = null;
    state.cancelling = false;
    // 运行结束时收起本轮的审批条，避免计划批准闸门在取消后残留。
    if (state.ask && !state.ask.legacy && (!state.ask.runId || !payload.runId || state.ask.runId === payload.runId)) hideAsk();
    updateComposer();
    renderHistory();
    runNotification(state.active);
    scheduleReload(payload.sessionId);
    if (typeof host.refreshProjects === 'function') Promise.resolve(host.refreshProjects()).catch((error) => toast(`刷新项目失败：${errorText(error)}`));
  }

  function applyPlanEvent(message, event) {
    if (!message || !event) return;
    const base = message.plan || { path: '', title: '', phase: 'understand', attempts: 0 };
    if (event.type === 'plan.created') {
      message.plan = {
        path: String(event.path || base.path || ''),
        title: String(event.title || base.title || '实施计划'),
        phase: 'awaiting-approval',
        attempts: Number(base.attempts) || 0,
      };
    } else if (event.type === 'plan.stage') {
      const phase = PLAN_PHASE_LABELS[event.phase] ? event.phase : base.phase;
      message.plan = { ...base, path: String(base.path || ''), phase: phase || 'understand' };
    } else if (event.type === 'plan.skipped') {
      message.plan = { ...base, phase: 'skipped' };
    }
    if (!message.events.includes(event)) message.events.push(event);
  }

  function applyAgentEvent(message, event) {
    if (!message || !event) return;
    const base = message.agent || { task: '', phase: 'decomposing', steps: [] };
    const steps = (base.steps || []).map((step) => ({ ...step }));
    if (event.type === 'agent.plan') {
      message.agent = {
        task: String(event.task || base.task || ''),
        phase: 'awaiting-approval',
        steps: (event.steps || []).map((step) => ({ ...step })),
      };
    } else if (event.type === 'agent.step') {
      const index = steps.findIndex((step) => step.id === event.stepId);
      const next = {
        id: String(event.stepId || ''),
        index: Number(event.index) || index + 1,
        title: String(event.title || ''),
        status: event.status,
        ...(event.summary ? { summary: String(event.summary) } : {}),
        ...(event.durationMs ? { durationMs: Number(event.durationMs) } : {}),
      };
      if (index >= 0) steps[index] = { ...steps[index], ...next };
      else steps.push(next);
      message.agent = {
        ...base,
        phase: event.status === 'failed' ? 'error' : base.phase === 'awaiting-approval' ? 'executing' : base.phase,
        steps,
      };
    } else if (event.type === 'agent.done') {
      message.agent = {
        ...base,
        phase: 'done',
        steps,
        totalMs: Number(event.totalMs) || 0,
        verified: event.verified || 'skipped',
      };
    } else if (event.type === 'agent.error') {
      message.agent = { ...base, phase: 'error', steps };
    }
    if (!message.events.includes(event)) message.events.push(event);
  }

  /**
   * 异步通知（导出完成/失败、素材导入完成、Agent 主动 notify_user）：
   * 这类事件不属于任何一次运行，没有 sessionId，必须先于下面的会话闸门处理，
   * 否则会被当成"别的会话的事件"直接丢掉。
   */
  function showAsyncNotice(payload) {
    const text = String((payload && payload.text) || '').trim();
    if (!text) return;
    const level = ['info', 'success', 'warning', 'error'].includes(payload.level) ? payload.level : 'info';
    toast(`${payload.title ? `${payload.title}：` : ''}${text}`, level === 'error' ? 'error' : level === 'warning' ? 'info' : 'ok');
    const box = $('assistantMessages');
    if (!box) return;
    const stick = nearBottom();
    const row = element('div', `assistant-run-notice ${level === 'success' ? 'info' : level}`, text);
    row.dataset.asyncNotice = String((payload && payload.id) || '');
    row.dataset.noticeAt = String((payload && payload.at) || '');
    box.appendChild(row);
    if (stick) scrollToBottom();
  }

  function onRun(payload) {
    if (payload && payload.type === 'assistant.notice') {
      showAsyncNotice(payload);
      return;
    }
    if (!payload || !payload.sessionId || !state.active || payload.sessionId !== state.active.id) return;
    if (state.running && state.running.runId && payload.runId && state.running.runId !== payload.runId) return;
    if (payload.runId) state.running = { sessionId: payload.sessionId, runId: payload.runId };
    const event = payload.event || (payload.data && payload.data.event) || (payload.type ? payload : {});
    if (!event.type) return;
    if (['run.finished', 'run.completed', 'run.failed', 'run.cancelled', 'done', 'error', 'cancelled'].includes(event.type)) {
      flushAllStreams();
      finishRun(payload, event);
      return;
    }
    const message = ensureRunMessage(payload);
    if (!message) return;
    if (event.type === 'delta' || event.type === 'message.delta') {
      message.status = 'running';
      message.content += String(event.text || '');
      scheduleStreamUpdate(message);
    } else if (['tool.started', 'tool.finished', 'notice'].includes(event.type)) {
      flushStreamUpdate(message);
      if (!message.events.some((item) => item === event)) message.events.push(event);
      updateMessage(message);
    } else if (typeof event.type === 'string' && event.type.startsWith('plan.')) {
      applyPlanEvent(message, event);
      updateMessage(message);
    } else if (typeof event.type === 'string' && event.type.startsWith('agent.')) {
      applyAgentEvent(message, event);
      updateMessage(message);
    } else if (event.type === 'message.status' && event.status) {
      flushStreamUpdate(message);
      message.status = event.status;
      updateMessage(message);
      if (event.status !== 'running') finishRun(payload, { ...event, type: event.status === 'error' ? 'run.failed' : event.status === 'cancelled' ? 'run.cancelled' : 'run.finished' });
    }
    updateComposer();
  }

  function onChanged(payload) {
    if (!payload || !payload.sessionId) return;
    if (state.running && state.running.sessionId === payload.sessionId && state.running.runId && payload.runId && state.running.runId !== payload.runId) return;
    const session = sessionFromResult(payload);
    if (!state.active || payload.sessionId !== state.active.id) {
      if (session) upsertSessionSummary(session);
      return;
    }
    if (session) {
      const wasRunning = isActiveRunning();
      state.active = session;
      const running = [...session.messages].reverse().find((message) => message.status === 'running');
      state.running = running ? { sessionId: session.id, runId: running.runId || '' } : null;
      if (!running) state.cancelling = false;
      upsertSessionSummary(session);
      renderMessages();
      updateComposer();
      if (wasRunning && !running) runNotification(session);
    } else {
      scheduleReload(payload.sessionId);
    }
  }

  function hideAsk() {
    $('assistantAsk').hidden = true;
    $('assistantAsk').classList.remove('mode-plan');
    $('assistantPlanAsk').hidden = true;
    state.plan.approvalId = '';
    state.ask = null;
  }

  function renderPlanAsk(pending) {
    $('assistantPlanAsk').hidden = false;
    $('assistantPlanAskPath').textContent = String(pending.planPath || '');
    $('assistantPlanAskPath').title = String(pending.planPath || '');
    $('assistantPlanAskNote').value = '';
    $('assistantAsk').classList.add('mode-plan');
  }

  function showAsk(payload, legacy = false) {
    if (!payload || !payload.question) return;
    if (!legacy && (!state.active || payload.sessionId !== state.active.id)) return;
    if (!legacy && state.running && state.running.runId && payload.runId && state.running.runId !== payload.runId) return;
    state.ask = { ...payload, legacy };
    $('assistantAskQ').textContent = String(payload.question);
    const isPlan = !legacy && payload.kind === 'plan-approval';
    const isAgent = !legacy && payload.kind === 'agent-plan-approval';
    if (isAgent) {
      state.agent.approvalId = String(payload.id || '');
      state.agent.messageId = String(payload.messageId || '');
      if (state.agent.messageId) delete state.agent.submitted[state.agent.messageId];
      $('assistantPlanAsk').hidden = true;
      $('assistantAsk').classList.remove('mode-plan');
      state.plan.approvalId = '';
      state.plan.messageId = '';
    } else if (isPlan) {
      state.plan.approvalId = String(payload.id || '');
      state.plan.messageId = String(payload.messageId || '');
      // 新一轮批准闸门（含按修改意见重写后的再次批准）需要重新可用。
      if (state.plan.messageId) delete state.plan.submitted[state.plan.messageId];
      renderPlanAsk(payload);
    } else {
      $('assistantPlanAsk').hidden = true;
      $('assistantAsk').classList.remove('mode-plan');
      state.plan.approvalId = '';
      state.plan.messageId = '';
    }
    $('assistantAsk').hidden = false;
    toggle(true);
    if (isPlan || isAgent) renderMessages();
  }

  /** 编排卡上的批准/取消：直接回 y / n，走与输入框同一条 answer 通道 */
  async function answerAgent(value, messageId) {
    const pendingId = state.agent.approvalId;
    if (!pendingId) {
      toast('本次编排的批准已失效，请重新发起 /agent');
      return;
    }
    const key = messageId || state.agent.messageId;
    if (key) state.agent.submitted[key] = true;
    hideAsk();
    const message = key ? findMessage(key) : null;
    if (message) updateMessage(message);
    try {
      await call('answer', pendingId, value);
    } catch (error) {
      if (key) delete state.agent.submitted[key];
      toast(`提交失败：${errorText(error)}`);
    }
  }

  async function answerAsk(value) {
    const pending = state.ask;
    if (!pending) return;
    hideAsk();
    if (pending.legacy && window.studio && typeof window.studio.answer === 'function') {
      window.studio.answer(pending.id, value);
    } else {
      await call('answer', pending.id, value);
    }
  }

  async function answerPlan(value, messageId) {
    const pendingId = state.plan.approvalId;
    if (!pendingId) {
      toast('审批已失效，请重新发起 /plan');
      return;
    }
    const key = messageId || state.plan.messageId;
    if (key) state.plan.submitted[key] = true;
    hideAsk();
    const message = key ? findMessage(key) : null;
    if (message) updateMessage(message);
    try {
      await call('answer', pendingId, value);
    } catch (error) {
      if (key) delete state.plan.submitted[key];
      state.plan.approvalId = pendingId;
      state.plan.messageId = key || '';
      if (message) updateMessage(message);
      throw error;
    }
  }

  async function copyPlanPath(messageId, button) {
    const message = findMessage(messageId);
    const path = message ? planInfo(message).path : '';
    if (!path) {
      toast('计划文件尚未生成');
      return;
    }
    const value = String(path);
    await writeClipboard(value);
    const previous = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => { if (button.isConnected) button.textContent = previous; }, 1200);
  }

  async function openPlan(message) {
    if (!message) return;
    const info = planInfo(message);
    $('assistantPlanTitle').textContent = info.title;
    $('assistantPlanFilePath').textContent = info.path || '尚未生成计划文件';
    const body = $('assistantPlanContent');
    body.replaceChildren(element('div', 'assistant-plan-preview-empty', '正在读取计划…'));
    showDrawer('plan');
    if (!state.active) return;
    try {
      const result = await call('planRead', state.active.id, message.id);
      const content = String(result && result.content || '');
      const exists = !(result && result.exists === false);
      state.planDocs[message.id] = { exists, content };
      if (!exists || !content.trim()) {
        body.replaceChildren(element('div', 'assistant-plan-preview-empty', `计划文件不存在或尚未写入：${info.path || '（未知路径）'}`));
        return;
      }
      const doc = element('div', 'assistant-markdown');
      doc.innerHTML = markdown(content);
      body.replaceChildren(doc);
      updateMessage(message);
    } catch (error) {
      body.replaceChildren(element('div', 'assistant-plan-preview-empty', `读取计划失败：${errorText(error)}`));
    }
  }

  function openPlanById(messageId) {
    const message = findMessage(messageId);
    if (!message) {
      toast('该计划消息已不在当前会话中');
      return Promise.resolve();
    }
    return openPlan(message);
  }

  /** 上一条用户输入（用于「重试」）：从失败消息往前找，找不到就退回会话里最后一条用户消息 */
  function previousUserText(messageId) {
    if (!state.active) return '';
    const index = state.active.messages.findIndex((item) => item.id === messageId);
    const head = index < 0 ? state.active.messages : state.active.messages.slice(0, index);
    const previous = [...head].reverse().find((item) => item.role === 'user' && String(item.content || '').trim());
    return previous ? String(previous.content) : '';
  }

  /** 失败续跑：继续＝同会话追加「继续完成上一步任务」，重试＝重发上一条用户输入 */
  async function resumeFailure(messageId, mode) {
    reconcileZombieRuns();
    if (isActiveRunning()) {
      toast('当前还在运行，先停止再继续');
      return;
    }
    const text = mode === 'retry' ? previousUserText(messageId) : CONTINUE_TEXT;
    if (!text) {
      toast('找不到上一条用户输入，请在输入框里重新描述');
      return;
    }
    const input = $('assistantInput');
    input.value = text;
    updateComposer();
    await send();
  }

  async function copyFailure(messageId) {
    const message = findMessage(messageId);
    const text = message ? String(message.content || '') : '';
    if (!text.trim()) {
      toast('这条消息没有可复制的错误内容');
      return;
    }
    await writeClipboard(text);
    toast('已复制', 'ok');
  }

  async function send() {
    // 先把上一次被打断留下的 running 残留回收掉，否则这里会误判成「正在运行」而只做取消
    reconcileZombieRuns();
    if (isActiveRunning()) {
      if (!state.cancelling) await cancel();
      return;
    }
    state.cancelling = false;
    const input = $('assistantInput');
    const text = input.value.trim();
    if (!text) return;
    const session = await ensureSession();
    if (!session) return;
    const attachments = clone(state.attachments);
    const now = new Date().toISOString();
    const pendingUser = normalizeMessage({
      id: `pending-user-${Date.now()}`,
      role: 'user', content: text, status: 'done', createdAt: now, attachments,
    }, session.messages.length);
    const pendingAssistant = normalizeMessage({
      id: `pending-assistant-${Date.now()}`,
      role: 'assistant', content: '', status: 'running', createdAt: now, attachments: [], events: [],
    }, session.messages.length + 1);
    session.messages.push(pendingUser, pendingAssistant);
    state.running = { sessionId: session.id, runId: '' };
    input.value = '';
    input.style.height = '';
    state.attachments = [];
    closeMenus();
    renderChips();
    renderMessages(true);
    updateComposer();
    try {
      const projectId = currentProjectId() || session.projectId || undefined;
      const result = await call('send', {
        sessionId: session.id,
        projectId,
        text,
        attachments,
        model: state.settings.model || 'auto',
        thinking: state.settings.thinking || 'default',
        permission: state.settings.permission || 'manual',
      });
      // 这一轮跑通了，把上一次的失败标记清掉，状态栏回到「就绪」
      state.apiError = '';
      if (result && result.runId && state.running && state.running.sessionId === session.id) {
        state.running.runId = result.runId;
        pendingAssistant.runId = result.runId;
      }
      const returned = sessionFromResult(result);
      if (returned) {
        state.active = returned;
        // 上游偶尔会返回空内容：如实标成「空回复」而不是留一个空气泡，
        // 用户能据此判断是重发还是改问法
        for (const message of returned.messages || []) {
          if (message.role === 'assistant' && message.status === 'done' && !String(message.content || '').trim()) {
            message.status = 'error';
            message.content = '上游返回了空内容，可以重新发送。';
          }
        }
        // 发送后回读同样以服务端 running 为准，避免上游已结束却留下悬空运行态
        const running = applyServerRunning(returned);
        state.running = running;
        if (!running) state.cancelling = false;
        upsertSessionSummary(returned);
        renderMessages();
      } else {
        await reloadActive(session.id);
      }
      if (typeof host.refreshProjects === 'function') await host.refreshProjects();
    } catch (error) {
      pendingAssistant.status = 'error';
      pendingAssistant.content = `运行失败：${errorText(error)}`;
      state.running = null;
      state.cancelling = false;
      updateMessage(pendingAssistant, true);
      updateComposer();
      reportError(error);
    }
  }

  async function cancel() {
    if (!state.active || !isActiveRunning() || state.cancelling) return;
    const sessionId = state.active.id;
    state.cancelling = true;
    updateComposer();
    try {
      await call('cancel', sessionId);
    } catch (error) {
      state.cancelling = false;
      /**
       * 主进程回「没有运行中的任务」说明本地 running 是残留：
       * 这里必须立刻清掉并回读，否则按钮永远停在「停止」，
       * 用户既发不出新消息，也取消不掉一个根本不存在的运行。
       */
      state.running = null;
      updateComposer();
      await reloadActive(sessionId).catch(() => {});
      throw error;
    }
  }

  async function loadSettings() {
    state.settings = normalizeSettings(await call('settingsGet'));
    applyPanelWidth(state.settings.panelWidth, false);
    syncSettingControls();
    fillSettingsForm();
  }

  async function saveSettings(next) {
    const previous = state.settings;
    state.settings = normalizeSettings(next);
    syncSettingControls();
    try {
      const result = await call('settingsSave', state.settings);
      state.settings = normalizeSettings(result && result.settings ? result.settings : state.settings);
      applyPanelWidth(state.settings.panelWidth, false);
      syncSettingControls();
      fillSettingsForm();
      return state.settings;
    } catch (error) {
      state.settings = previous;
      syncSettingControls();
      fillSettingsForm();
      throw error;
    }
  }

  function fillSettingsForm() {
    document.querySelectorAll('[data-assistant-setting]').forEach((control) => {
      const path = control.dataset.assistantSetting.split('.');
      let value = state.settings;
      path.forEach((key) => { value = value && value[key]; });
      if (control.type === 'checkbox') control.checked = Boolean(value);
      // 数字项为 0 表示「未设置，用默认值」，界面上显示为空而不是 0
      else if (control.type === 'number') control.value = value === undefined || value === null || Number(value) === 0 ? '' : String(value);
      else control.value = value === undefined || value === null ? '' : String(value);
    });
  }

  function readSettingsForm() {
    const next = clone(state.settings);
    document.querySelectorAll('[data-assistant-setting]').forEach((control) => {
      const path = control.dataset.assistantSetting.split('.');
      let target = next;
      path.slice(0, -1).forEach((key) => {
        if (!target[key] || typeof target[key] !== 'object') target[key] = {};
        target = target[key];
      });
      const key = path[path.length - 1];
      if (control.type === 'checkbox') {
        target[key] = control.checked;
        return;
      }
      if (control.type === 'number') {
        // 留空＝沿用运行时默认（0），不能把空串当成 1 存下去
        const raw = String(control.value).trim();
        target[key] = raw ? Math.max(1, Math.round(Number(raw) || 1)) : 0;
        return;
      }
      target[key] = control.value;
    });
    return next;
  }

  async function saveSettingsForm() {
    const status = $('assistantSettingsStatus');
    status.className = 'assistant-settings-status';
    status.textContent = '正在保存…';
    try {
      const next = readSettingsForm();
      if (next.notifications.system && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch { /* 保留设置，由系统决定是否支持通知。 */ }
      }
      await saveSettings(next);
      status.textContent = '设置已保存';
    } catch (error) {
      status.className = 'assistant-settings-status error';
      status.textContent = `保存失败：${errorText(error)}`;
    }
  }

  async function loadModels() {
    try {
      const result = await call('models');
      const list = Array.isArray(result) ? result : result && (result.models || result.data) || [];
      state.models = list.map((item) => typeof item === 'string' ? { id: item, name: item } : item).filter((item) => item && item.id && item.id !== 'auto');
      const select = $('assistantModel');
      select.replaceChildren();
      const auto = element('option', '', result && result.offline ? '自动（离线配置）' : '自动');
      auto.value = 'auto';
      select.appendChild(auto);
      state.models.forEach((model) => {
        const option = element('option', '', model.name || model.id);
        option.value = model.id;
        select.appendChild(option);
      });
      const manage = element('option', '', '管理模型…');
      manage.value = '__manage';
      select.appendChild(manage);
      select.value = state.settings.model || 'auto';
      if (select.selectedIndex < 0) select.value = 'auto';
    } catch (error) {
      toast(`模型目录读取失败，将使用离线配置：${errorText(error)}`);
    }
  }

  async function loadPlugins() {
    try {
      const result = await call('plugins');
      state.plugins = (Array.isArray(result) ? result : result && (result.plugins || result.data) || []).filter((item) => item && item.id);
    } catch (error) {
      state.plugins = [];
      toast(`插件状态读取失败：${errorText(error)}`);
    }
  }

  async function libraryItems() {
    if (typeof host.getLibrary !== 'function') return [];
    const result = await host.getLibrary();
    return Array.isArray(result) ? result : [];
  }

  function assetReference(item) {
    return {
      id: item.id,
      kind: 'asset',
      name: item.name || item.title || '未命名素材',
      path: item.path || item.image || item.src,
      meta: { type: item.type || 'asset', projectId: currentProjectId() },
      detail: `${item.type || '素材'}${item.anchor ? ` · ${item.anchor}` : ''}`,
    };
  }

  async function referenceItems() {
    const projectId = currentProjectId();
    const [nodes, library] = await Promise.all([
      window.mcodexCanvas && typeof window.mcodexCanvas.listReferences === 'function' ? window.mcodexCanvas.listReferences() : [],
      libraryItems(),
    ]);
    const nodeItems = (nodes || []).filter((node) => !projectId || !node.projectId || node.projectId === projectId).map((node) => ({
      id: node.nodeId || node.id,
      kind: node.type === 'director' ? 'director' : 'node',
      name: node.name || node.title || '未命名节点',
      nodeId: node.nodeId || node.id,
      path: node.path || node.src,
      meta: { type: node.type || 'node', projectId },
      detail: `${node.type || '节点'}${node.path || node.src ? ` · ${node.path || node.src}` : ''}`,
    }));
    const assetItems = library.map(assetReference);
    const pluginItems = state.plugins.map((plugin) => ({
      id: plugin.id,
      kind: 'plugin',
      name: plugin.name || plugin.id,
      pluginId: plugin.id,
      state: plugin.state,
      settingsPage: plugin.settingsPage,
      detail: `${plugin.state || 'unavailable'}${plugin.detail ? ` · ${plugin.detail}` : ''}`,
      meta: { state: plugin.state || 'unavailable' },
    }));
    const pickers = [
      { id: 'pick-file', kind: 'picker', picker: 'file', name: '选择本地文件…', detail: '上传到当前会话 uploads' },
      { id: 'pick-folder', kind: 'picker', picker: 'folder', name: '选择本地文件夹…', detail: '作为本轮上下文引用' },
    ];
    return [...nodeItems, ...assetItems, ...pluginItems, ...pickers];
  }

  function mentionQueryText() {
    if (state.mention.start < 0) return '';
    if (state.mention.mode !== 'mention' && state.mention.mode !== 'command') return '';
    const input = $('assistantInput');
    return input.value.slice(state.mention.start + 1, input.selectionStart).toLocaleLowerCase();
  }

  function filteredMentionItems() {
    const queryText = mentionQueryText();
    if (state.mention.mode === 'command') {
      return state.mention.items
        .filter((item) => `${item.name} ${item.detail || ''}`.toLocaleLowerCase().includes(queryText))
        .slice(0, 10);
    }
    return state.mention.items.filter((item) => `${item.name} ${item.detail || ''} ${item.nodeId || ''}`.toLocaleLowerCase().includes(queryText)).slice(0, 40);
  }

  function renderMention() {
    const menu = $('assistantMention');
    const command = state.mention.mode === 'command';
    const items = filteredMentionItems();
    state.mention.filtered = items;
    state.mention.index = Math.max(0, Math.min(state.mention.index, items.length - 1));
    menu.setAttribute('aria-label', command ? '选择斜杠命令' : '选择项目节点、素材或插件');
    menu.replaceChildren();
    if (!items.length) {
      menu.appendChild(element('div', 'assistant-mention-empty', command ? '没有匹配的命令' : '没有匹配的节点、素材或插件'));
    } else {
      items.forEach((item, index) => {
        const button = element('button', `assistant-mention-item${index === state.mention.index ? ' active' : ''}`);
        button.type = 'button';
        button.dataset.mentionIndex = String(index);
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', String(index === state.mention.index));
        const copy = element('span', 'assistant-mention-copy');
        copy.append(element('span', 'assistant-mention-name', item.name), element('span', 'assistant-mention-detail', item.detail || ''));
        button.append(element('span', 'assistant-mention-kind', item.kind === 'picker' ? '选择' : item.kind === 'command' ? '命令' : KIND_LABELS[item.kind] || item.kind), copy);
        menu.appendChild(button);
      });
    }
    menu.hidden = false;
  }

  async function openMention(mode = 'mention') {
    closeMenus();
    state.mention.mode = mode;
    state.mention.index = 0;
    state.mention.items = [];
    const request = ++state.mention.request;
    renderMention();
    try {
      const items = mode === 'asset' ? (await libraryItems()).map(assetReference) : await referenceItems();
      if (request !== state.mention.request) return;
      state.mention.items = items;
      renderMention();
    } catch (error) {
      closeMenus();
      toast(`读取可引用内容失败：${errorText(error)}`);
    }
  }

  function detectMention() {
    if (state.mention.mode === 'asset' && !$('assistantMention').hidden) return;
    const input = $('assistantInput');
    const before = input.value.slice(0, input.selectionStart);
    const at = before.lastIndexOf('@');
    if (at < 0 || (at > 0 && /\s/.test(before[at - 1]) === false) || /[\r\n]/.test(before.slice(at + 1))) {
      if (!$('assistantMention').hidden && state.mention.mode === 'mention') closeMenus();
      return;
    }
    const queryText = before.slice(at + 1);
    if (/\s{2,}/.test(queryText)) {
      closeMenus();
      return;
    }
    if ($('assistantMention').hidden || state.mention.start !== at) {
      state.mention.start = at;
      void openMention('mention');
    } else {
      renderMention();
    }
  }

  /** 斜杠命令：行首或空白后的 / 触发，复用 @ 补全浮层。 */
  function detectSlash() {
    const input = $('assistantInput');
    const before = input.value.slice(0, input.selectionStart);
    const match = /(^|\s)\/([^\s/]*)$/.exec(before);
    const menu = $('assistantMention');
    if (!match) {
      if (!menu.hidden && state.mention.mode === 'command') closeMenus();
      return false;
    }
    if (!menu.hidden && state.mention.mode !== 'command') return false;
    const start = match.index + match[1].length;
    if (state.mention.mode !== 'command' || menu.hidden || state.mention.start !== start) {
      state.mention.mode = 'command';
      state.mention.start = start;
      state.mention.index = 0;
      state.mention.items = SLASH_COMMANDS.slice();
    }
    renderMention();
    return true;
  }

  /** C6 提示行：点 @ 或 / 就等价于在光标处输入该字符并弹出对应补全层 */
  function triggerHint(kind) {
    const input = $('assistantInput');
    input.focus();
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    input.setRangeText(kind === 'command' ? '/' : '@', start, start, 'end');
    closeMenus();
    state.mention.index = 0;
    if (kind === 'command') {
      state.mention.mode = 'command';
      state.mention.start = start;
      state.mention.items = SLASH_COMMANDS.slice();
      renderMention();
    } else {
      state.mention.mode = 'mention';
      state.mention.start = start;
      void openMention('mention');
    }
    updateComposer();
  }

  /** 动作型斜杠命令：执行后用 toast 反馈，不写入对话内容 */
  async function runSlashCommand(item) {
    if (item.action === 'new') {
      await createSession();
      toast('已新建会话');
      return;
    }
    if (item.action === 'model') {
      const select = $('assistantModel');
      const current = state.settings.model && state.settings.model !== 'auto' ? state.settings.model : '自动';
      if (select) select.focus();
      toast(`当前模型：${current}，在上方下拉里切换`);
      return;
    }
    if (item.action === 'stop') {
      await cancel();
      toast('已停止当前生成');
      return;
    }
    if (item.action === 'help') {
      const input = $('assistantInput');
      input.value = '/';
      input.focus();
      detectSlash();
      toast('可用命令：/plan /agent /new /model /stop /help');
    }
  }

  async function chooseMention(index) {
    const item = state.mention.filtered[index];
    if (!item) return;
    if (state.mention.mode === 'command' && state.mention.start >= 0) {
      const input = $('assistantInput');
      if (item.action) {
        // 动作型命令：清掉输入里的 /xxx 直接执行，并用 toast 反馈结果
        input.setRangeText('', state.mention.start, input.selectionStart, 'end');
        state.mention.start = -1;
        closeMenus();
        updateComposer();
        runSlashCommand(item).catch((error) => reportError(error));
        return;
      }
      input.setRangeText(item.insert || `/${item.id} `, state.mention.start, input.selectionStart, 'end');
      state.mention.start = -1;
      closeMenus();
      updateComposer();
      input.focus();
      return;
    }
    if (state.mention.mode === 'mention' && state.mention.start >= 0) {
      const input = $('assistantInput');
      const end = input.selectionStart;
      input.setRangeText('', state.mention.start, end, 'end');
      state.mention.start = -1;
    }
    closeMenus();
    if (item.kind === 'picker') {
      await pickAttachment(item.picker);
      return;
    }
    if (item.kind === 'plugin' && item.state !== 'ready') {
      if (item.state === 'needs-setup' && typeof host.openPage === 'function') {
        if (item.settingsPage === 'comfy') await host.openPage('settings', { page: 'comfy', pluginId: item.pluginId });
        else await host.openPage(item.settingsPage || 'integrations', { pluginId: item.pluginId });
      } else {
        toast(item.detail || '插件当前不可用');
      }
      return;
    }
    const { detail, state: pluginState, settingsPage, picker, ...attachment } = item;
    addAttachment(attachment);
    updateComposer();
  }

  async function pickAttachment(kind) {
    const session = await ensureSession();
    if (!session) return;
    const result = await call('pick', { sessionId: session.id, kind });
    const list = Array.isArray(result) ? result : result && (result.attachments || result.items || result.files) || (result && result.path ? [result] : []);
    list.forEach((item) => addAttachment({ ...item, kind: item.kind || kind, name: item.name || item.path }));
    if (!list.length && result && result.canceled) return;
    if (!list.length && result && result.path) addAttachment({ ...result, kind });
  }

  async function createDirector() {
    if (!currentProjectId()) {
      toast('先打开或新建一个项目，再创建 3D-BOX');
      return;
    }
    if (typeof host.openPage === 'function') await host.openPage('canvas', { source: 'assistant' });
    const canvas = window.mcodexCanvas;
    if (!canvas || typeof canvas.createNode !== 'function') throw new Error('画布尚未就绪：mcodexCanvas.createNode');
    const node = await canvas.createNode('director');
    if (!node) throw new Error('导演台节点创建失败');
    if (typeof canvas.openDirector3D === 'function') await canvas.openDirector3D(node);
    addAttachment({
      id: node.id,
      kind: 'director',
      name: node.title || node.name || '导演台',
      nodeId: node.id,
      path: node.path || node.src,
      meta: { type: 'director', projectId: currentProjectId() },
    });
    toggle(true);
    toast('3D-BOX 已创建并加入本轮引用');
  }

  function applyPanelWidth(value, persistLocal = true) {
    // 记录用户偏好宽度；实际渲染宽度按窗口可用空间收敛（预留侧栏 176px + 主区约 480px）
    const preferred = Math.max(300, Math.min(760, Math.round(Number(value) || 420)));
    const max = Math.max(300, Math.min(760, window.innerWidth - 656));
    const width = Math.max(300, Math.min(max, preferred));
    state.settings.panelWidth = preferred;
    document.documentElement.style.setProperty('--assistant-width', `${width}px`);
    if (persistLocal) {
      try { window.qfPrefs.set('assistantPanelWidth', String(preferred)); } catch { /* 主进程设置仍是持久化来源。 */ }
    }
  }

  function bindResizer() {
    const handle = $('assistantResizer');
    handle.addEventListener('pointerdown', (event) => {
      if (detached || event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = panel.getBoundingClientRect().width;
      handle.classList.add('is-dragging');
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => applyPanelWidth(startWidth + startX - moveEvent.clientX);
      const up = async () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        handle.classList.remove('is-dragging');
        try { await saveSettings({ ...state.settings, panelWidth: state.settings.panelWidth }); }
        catch (error) { toast(`面板宽度保存失败：${errorText(error)}`); }
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  /**
   * 写系统剪贴板：优先浏览器 API；被权限拒绝或没有用户手势（如脚本触发）时回退主进程写入。
   * 主进程 clipboard.writeText 不走渲染层权限，能保证按钮在任何情况下都有实际效果。
   */
  async function writeClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // 继续走宿主兜底
    }
    const host = window.studio;
    if (!host || typeof host.clipboardWrite !== 'function') throw new Error('当前环境不支持剪贴板写入');
    await host.clipboardWrite(text);
  }

  async function copyMessage(id, button) {
    const message = state.active && state.active.messages.find((item) => item.id === id);
    if (!message) return;
    await writeClipboard(message.content);
    const previous = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => { if (button.isConnected) button.textContent = previous; }, 1200);
  }

  async function openExternal(url) {
    const safe = safeExternalUrl(url);
    if (!safe) return;
    const result = await call('browser', { visible: true, url: safe });
    state.settings.browserVisible = result && typeof result.visible === 'boolean' ? result.visible : true;
    syncSettingControls();
  }

  function legacyAppend(role, text) {
    if (!state.active) {
      toast('请先新建或选择一个助手会话');
      return null;
    }
    const mappedRole = role === 'me' || role === 'user' ? 'user' : role === 'ai' || role === 'assistant' ? 'assistant' : 'system';
    const message = normalizeMessage({ role: mappedRole, content: String(text || ''), status: 'done', attachments: [], events: [] }, state.active.messages.length);
    state.active.messages.push(message);
    renderMessages(true);
    return messageElement(message.id);
  }

  function legacyLog(text) {
    if (!state.active) return;
    let message = state.active.messages.find((item) => item.id === state.legacyMessageId);
    if (!message) {
      message = normalizeMessage({ role: 'system', content: '', status: 'done', attachments: [], events: [] }, state.active.messages.length);
      state.legacyMessageId = message.id;
      state.active.messages.push(message);
    }
    message.content += String(text || '');
    updateMessage(message);
  }

  async function runHermes(intent) {
    const text = String(intent || '').trim();
    if (!text) return;
    toggle(true);
    $('assistantInput').value = text;
    updateComposer();
    return send();
  }

  function bind() {
    document.body.classList.toggle('assistant-detached', detached);
    $('assistantNew').addEventListener('click', () => createSession().catch((error) => reportError(error, true)));
    $('assistantHistory').addEventListener('click', () => {
      const open = $('assistantHistoryPanel').hidden;
      showDrawer(open ? 'history' : '');
      if (open) refreshSessions().catch((error) => reportError(error));
    });
    $('assistantHistoryClose').addEventListener('click', () => showDrawer(''));
    $('assistantSearch').addEventListener('input', renderHistory);
    // 导入会话分享包：入口在历史会话面板头部
    $('assistantImportSession')?.addEventListener('click', () => {
      importSession().catch((error) => reportError(error));
    });
    $('assistantHistoryList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-history-action]');
      if (!button) return;
      const id = button.dataset.sessionId;
      const action = button.dataset.historyAction;
      let task;
      if (action === 'open') task = selectSession(id).then(() => showDrawer(''));
      else if (action === 'rename') task = Promise.resolve(startRename(id));
      else if (action === 'export') task = exportMarkdown(id);
      else if (action === 'share') task = exportSession(id);
      else task = removeSession(id);
      task.catch((error) => reportError(error));
    });
    // 就地重命名：Enter 保存，Esc 取消，失焦按取消处理（避免误把半截标题写进去）
    $('assistantHistoryList').addEventListener('keydown', (event) => {
      const field = event.target.closest('[data-rename-input]');
      if (!field) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        commitRename(field.dataset.renameInput, field.value).catch((error) => reportError(error));
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        state.renaming = '';
        renderHistory();
      }
    });
    $('assistantHistoryList').addEventListener('focusout', (event) => {
      const field = event.target.closest('[data-rename-input]');
      if (!field || !state.renaming) return;
      state.renaming = '';
      renderHistory();
    });
    $('assistantSettings').addEventListener('click', () => {
      const open = $('assistantSettingsPanel').hidden;
      if (!open) return showDrawer('');
      showDrawer('settings');
      loadSettings().catch((error) => {
        $('assistantSettingsStatus').className = 'assistant-settings-status error';
        $('assistantSettingsStatus').textContent = errorText(error);
      });
    });
    $('assistantSettingsClose').addEventListener('click', () => showDrawer(''));
    $('assistantSettingsSave').addEventListener('click', () => { void saveSettingsForm(); });
    $('assistantOpenAppSettings').addEventListener('click', () => {
      if (typeof host.openPage === 'function') Promise.resolve(host.openPage('settings', { page: 'general', source: 'assistant' })).catch((error) => toast(errorText(error)));
    });
    $('assistantFloat').addEventListener('click', async () => {
      try {
        const session = await ensureSession();
        if (session) await call('float', session.id);
      } catch (error) { reportError(error); }
    });
    $('assistantBrowser').addEventListener('click', async () => {
      try {
        const visible = !state.settings.browserVisible;
        const result = await call('browser', { visible });
        const browserVisible = result && typeof result.visible === 'boolean' ? result.visible : visible;
        await saveSettings({ ...state.settings, browserVisible });
      } catch (error) { reportError(error); }
    });
    $('assistantMinimize')?.addEventListener('click', () => {
      if (window.studio && typeof window.studio.selfMinimize === 'function') window.studio.selfMinimize();
    });
    $('assistantClose').addEventListener('click', () => {
      if (detached) window.close();
      else toggle(false);
    });
    $('fabAgent').addEventListener('click', () => toggle(true));
    $('assistantBackBottom').addEventListener('click', () => scrollToBottom(true));
    // C6：输入框上方常驻提示行，@ 与 / 都可点
    document.querySelectorAll('[data-hint-action]').forEach((button) => {
      button.addEventListener('click', () => triggerHint(button.dataset.hintAction === 'command' ? 'command' : 'mention'));
    });
    $('assistantMessages').addEventListener('scroll', () => {
      updateBackBottom();
      scheduleVirtualRefresh();
    });
    $('assistantMessages').addEventListener('click', (event) => {
      // C2：能力缺失项的「去配置」
      const goConfig = event.target.closest('[data-config-page]');
      if (goConfig) {
        if (typeof host.openPage === 'function') {
          Promise.resolve(host.openPage('settings', { page: goConfig.dataset.configPage || 'models' })).catch((error) => toast(errorText(error)));
        }
        return;
      }
      // C6：示例问题点一下填进输入框
      const example = event.target.closest('[data-example]');
      if (example) {
        prefill(example.dataset.example);
        updateComposer();
        return;
      }
      // C1：失败续跑三连
      const failure = event.target.closest('[data-failure-action]');
      if (failure) {
        const action = failure.dataset.failureAction;
        const messageId = failure.dataset.messageId;
        const task = action === 'copy' ? copyFailure(messageId) : resumeFailure(messageId, action);
        task.catch((error) => reportError(error));
        return;
      }
      const copy = event.target.closest('[data-copy-message]');
      if (copy) {
        copyMessage(copy.dataset.copyMessage, copy).catch((error) => toast(`复制失败：${errorText(error)}`));
        return;
      }
      const planOpen = event.target.closest('[data-plan-open]');
      if (planOpen) {
        openPlanById(planOpen.dataset.planOpen).catch((error) => toast(`读取计划失败：${errorText(error)}`));
        return;
      }
      const planCopy = event.target.closest('[data-plan-copy]');
      if (planCopy) {
        copyPlanPath(planCopy.dataset.planCopy, planCopy).catch((error) => toast(`复制失败：${errorText(error)}`));
        return;
      }
      const planApprove = event.target.closest('[data-plan-approve]');
      if (planApprove) {
        answerPlan('y', planApprove.dataset.planApprove).catch((error) => reportError(error));
        return;
      }
      const planDeny = event.target.closest('[data-plan-deny]');
      if (planDeny) {
        answerPlan('n', planDeny.dataset.planDeny).catch((error) => reportError(error));
        return;
      }
      const agentApprove = event.target.closest('[data-agent-approve]');
      if (agentApprove) {
        answerAgent('y', agentApprove.dataset.agentApprove).catch((error) => reportError(error));
        return;
      }
      const agentDeny = event.target.closest('[data-agent-deny]');
      if (agentDeny) {
        answerAgent('n', agentDeny.dataset.agentDeny).catch((error) => reportError(error));
        return;
      }
      const link = event.target.closest('a[href]');
      if (link) {
        event.preventDefault();
        openExternal(link.getAttribute('href')).catch((error) => toast(`打开链接失败：${errorText(error)}`));
      }
    });
    $('assistantChips').addEventListener('click', (event) => {
      const button = event.target.closest('[data-attachment-remove]');
      if (!button) return;
      state.attachments.splice(Number(button.dataset.attachmentRemove), 1);
      renderChips();
      $('assistantInput').focus();
    });
    $('assistantInput').addEventListener('input', () => {
      updateComposer();
      if (detectSlash()) return;
      detectMention();
    });
    $('assistantInput').addEventListener('keydown', (event) => {
      const mentionOpen = !$('assistantMention').hidden;
      if (mentionOpen && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const count = state.mention.filtered.length;
        if (count) state.mention.index = (state.mention.index + offset + count) % count;
        renderMention();
        return;
      }
      if (event.key === 'Escape') {
        closeMenus();
        return;
      }
      if (event.key === 'Enter' && mentionOpen && !event.shiftKey) {
        event.preventDefault();
        chooseMention(state.mention.index).catch((error) => reportError(error));
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        send().catch((error) => reportError(error));
      }
    });
    $('assistantSend').addEventListener('click', () => send().catch((error) => reportError(error)));
    const legacyHermesRun = $('hermesRun');
    if (legacyHermesRun) legacyHermesRun.addEventListener('click', () => {
      const input = $('hermesInput');
      const intent = input.value;
      input.value = '';
      runHermes(intent).catch((error) => reportError(error));
    });
    $('assistantAttach').addEventListener('click', () => {
      const open = $('assistantAttachMenu').hidden;
      closeMenus();
      $('assistantAttachMenu').hidden = !open;
      $('assistantAttach').setAttribute('aria-expanded', String(open));
    });
    $('assistantAttachMenu').addEventListener('click', (event) => {
      const command = event.target.closest('[data-assistant-command]');
      if (command) {
        closeMenus();
        const item = SLASH_COMMANDS.find((entry) => entry.id === command.dataset.assistantCommand);
        if (!item) return;
        if (item.action) {
          runSlashCommand(item).catch((error) => reportError(error));
          return;
        }
        const input = $('assistantInput');
        input.value = `${input.value.replace(/\s*$/, '')}${input.value.trim() ? ' ' : ''}${item.insert || `/${item.id} `}`;
        input.focus();
        updateComposer();
        return;
      }
      const button = event.target.closest('[data-assistant-attach]');
      if (!button) return;
      closeMenus();
      const kind = button.dataset.assistantAttach;
      const task = kind === 'asset' ? openMention('asset') : kind === 'director' ? createDirector() : pickAttachment(kind);
      Promise.resolve(task).catch((error) => reportError(error));
    });
    $('assistantMention').addEventListener('click', (event) => {
      const button = event.target.closest('[data-mention-index]');
      if (button) chooseMention(Number(button.dataset.mentionIndex)).catch((error) => reportError(error));
    });
    $('assistantModel').addEventListener('change', () => {
      const value = $('assistantModel').value;
      if (value === '__manage') {
        $('assistantModel').value = state.settings.model || 'auto';
        if (typeof host.openPage === 'function') Promise.resolve(host.openPage('settings', { page: 'models', source: 'assistant' })).catch((error) => toast(errorText(error)));
        return;
      }
      saveSettings({ ...state.settings, model: value }).catch((error) => reportError(error));
    });
    $('assistantThinking').addEventListener('change', () => {
      saveSettings({ ...state.settings, thinking: $('assistantThinking').value }).catch((error) => reportError(error));
    });
    $('assistantPermission').addEventListener('change', () => {
      const value = $('assistantPermission').value;
      if (value === 'full' && !window.confirm('完全访问会自动执行已授权动作，并授权目录外文件访问。\n危险命令保护仍然启用。确定切换吗？')) {
        $('assistantPermission').value = state.settings.permission;
        return;
      }
      saveSettings({ ...state.settings, permission: value }).catch((error) => reportError(error));
    });
    $('assistantAskAllow').addEventListener('click', () => answerAsk('y').catch((error) => reportError(error)));
    $('assistantAskAlways').addEventListener('click', () => answerAsk('a').catch((error) => reportError(error)));
    $('assistantAskDeny').addEventListener('click', () => answerAsk('').catch((error) => reportError(error)));
    $('assistantPlanAskApprove').addEventListener('click', () => answerPlan('y').catch((error) => reportError(error)));
    $('assistantPlanAskDeny').addEventListener('click', () => answerPlan('n').catch((error) => reportError(error)));
    $('assistantPlanAskRevise').addEventListener('click', () => {
      const note = $('assistantPlanAskNote').value.trim();
      if (!note) {
        toast('请先填写修改意见');
        $('assistantPlanAskNote').focus();
        return;
      }
      answerPlan(note).catch((error) => reportError(error));
    });
    $('assistantPlanClose').addEventListener('click', () => showDrawer(''));
    document.addEventListener('pointerdown', (event) => {
      if (!event.target.closest('.assistant-composer')) closeMenus();
    });
    window.addEventListener('resize', () => applyPanelWidth(state.settings.panelWidth, false));
    bindResizer();
  }

  function subscribe(name, handler) {
    if (!api || typeof api[name] !== 'function') return;
    const unsubscribe = api[name]((payload) => {
      try { handler(payload); } catch (error) { reportError(error); }
    });
    if (typeof unsubscribe === 'function') window.addEventListener('unload', unsubscribe, { once: true });
  }

  async function init() {
    bind();
    if (detached) {
      toggle(true);
      syncBrand();
      if (window.studio && window.studio.pet && typeof window.studio.pet.config === 'function') {
        window.studio.pet.config().then((config) => {
          const name = config && typeof config.name === 'string' ? config.name.trim() : '';
          if (name) personaName = name;
          syncBrand();
          if (!state.active || !state.active.messages.length) renderMessages();
        }).catch(() => { /* 读不到精灵配置时沿用默认名 */ });
      }
    }
    try {
      const localWidth = window.qfPrefs.get('assistantPanelWidth');
      if (localWidth) applyPanelWidth(Number(localWidth), false);
      if (!detached && window.qfPrefs.get('agentOpen') === '1') toggle(true);
    } catch {
      // 忽略不可用的 localStorage。
    }
    renderChips();
    renderMessages(true);
    syncSettingControls();
    if (!api) {
      reportError(new Error('助手 API 未就绪：缺少 window.studio.assistant，请更新并重启桌面端'), true);
      return;
    }
    subscribe('onRun', onRun);
    subscribe('onChanged', onChanged);
    subscribe('onAsk', (payload) => showAsk(payload));
    subscribe('onFloatSession', (payload) => {
      if (payload && payload.sessionId) selectSession(payload.sessionId).catch((error) => reportError(error));
    });
    // 能力自检与示例问题都能晚一步到：先渲染骨架，拿到了再就地补内容
    loadCapabilities().catch(() => {});
    resolveExamples().catch(() => {});
    try {
      await loadSettings();
      await refreshSessions();
      const requested = query.get('sessionId');
      const activeId = requested || state.settings.activeSessionId || (state.sessions[0] && state.sessions[0].id) || '';
      if (activeId) await selectSession(activeId, { restoreProject: Boolean(requested) });
      await Promise.all([loadModels(), loadPlugins()]);
    } catch (error) {
      reportError(error, true);
    }
  }

  /** 预填输入框（桌面精灵对话入口）：只填不发送，聚焦后把光标放到末尾 */
  function prefill(text) {
    const input = $('assistantInput');
    if (!input) return;
    input.value = String(text || '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  window.mcodexAssistant = {
    toggle,
    send,
    cancel,
    prefill,
    updateContext: renderSessionBar,
    legacyAppend,
    legacyLog,
    runHermes,
    showLegacyAsk: (payload) => showAsk(payload, true),
    getActiveSession: () => state.active,
  };

  init().catch((error) => reportError(error, true));
})();
