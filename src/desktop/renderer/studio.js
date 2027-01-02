// 首屏分段度量：记录本脚本开始执行的时刻（perf-renderer.js 提供）
window.__qfPerf && window.__qfPerf.mark('start:studio');
const $ = (id) => document.getElementById(id);
const api = window.studio;

/* ── 跨页一致性公共层 qfUi ──
   空态、失败态、忙态、Esc 层级原先在十几个列表页各写一份，文案与时长会随局部修改漂移；
   后续画布 / 设置 / 助手三组都要用同一套，所以这里只留一份实现，
   对外同时挂 window.qfUi（跨文件复用）和本地 ui（本文件直接用）。 */
const ui = (() => {
  const TOAST_MS = { ok: 1800, info: 2500, error: 4000 };
  // 未显式分级时按文案兜底判错：失败类提示必须留够 4 秒，宁可多判也不要把报错压成 1.8 秒
  const ERROR_HINT = /失败|出错|错误|异常|不可用|未授权|未配置|超时|拒绝|不存在/;

  /** 单容器 toast：连续调用只替换文案与时长，避免多条叠在底部互相遮挡 */
  function toast(text, kind) {
    const el = $('toast');
    if (!el) return null;
    const raw = String(text == null ? '' : text);
    const level = TOAST_MS[kind] ? kind : (ERROR_HINT.test(raw) ? 'error' : 'ok');
    el.textContent = raw;
    el.dataset.kind = level;
    el.setAttribute('role', level === 'error' ? 'alert' : 'status');
    el.classList.add('show');
    el.classList.toggle('is-closable', level === 'error');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), TOAST_MS[level]);
    return el;
  }

  // 错误提示可以点掉：读者看完就走，不该被残留文字挡住界面
  document.addEventListener('click', (event) => {
    const el = event.target instanceof Element ? event.target.closest('#toast.is-closable') : null;
    if (!el) return;
    clearTimeout(el._t);
    el.classList.remove('show');
  });

  /**
   * 空态工厂。action 给的是「下一步该点哪里」，空列表最伤人的是让读者自己找入口。
   * illu 传 assets/ui/empty 下的线稿名，传了就按插画版渲染。
   */
  function empty(options = {}) {
    const node = document.createElement('div');
    node.className = `empty${options.illu ? ' empty--illu' : ''}${options.cls ? ` ${options.cls}` : ''}`;
    if (options.id) node.id = options.id;
    if (options.illu) node.style.setProperty('--empty-img', `url('./assets/ui/empty/${options.illu}.webp')`);
    if (options.title) {
      const title = document.createElement('div');
      title.className = 'ui-empty-title';
      title.textContent = options.title;
      node.appendChild(title);
    }
    if (options.desc) {
      const desc = document.createElement('div');
      desc.className = 'ui-empty-desc';
      desc.textContent = options.desc;
      node.appendChild(desc);
    }
    const actions = (Array.isArray(options.action) ? options.action : [options.action]).filter(Boolean);
    if (actions.length) {
      const bar = document.createElement('div');
      bar.className = 'ui-empty-actions';
      for (const action of actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn${action.primary ? ' primary' : ''}`;
        btn.textContent = action.label || '继续';
        btn.onclick = () => {
          if (typeof action.onClick === 'function') action.onClick();
        };
        bar.appendChild(btn);
      }
      node.appendChild(bar);
    }
    return node;
  }

  /** 加载态：转圈 + 文案，替代各页「扫描中…」的裸灰字 */
  function loading(text) {
    const node = document.createElement('div');
    node.className = 'ui-loading';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    const spin = document.createElement('span');
    spin.className = 'ui-spin';
    spin.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = text || '加载中…';
    node.append(spin, label);
    return node;
  }

  /** 失败态：说清原因并原地给「重试」，只 toast 一句就结束的话读者无从下手 */
  function error(options = {}) {
    const node = document.createElement('div');
    node.className = 'ui-error';
    node.setAttribute('role', 'alert');
    const text = document.createElement('div');
    text.className = 'ui-error-text';
    text.textContent = options.text || '加载失败';
    node.appendChild(text);
    if (typeof options.retry === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ui-retry';
      btn.textContent = options.retryLabel || '重试';
      btn.onclick = () => {
        busy(btn, true, '重试中…');
        Promise.resolve()
          .then(() => options.retry())
          .catch(() => {})
          .finally(() => busy(btn, false));
      };
      node.appendChild(btn);
    }
    return node;
  }

  /**
   * 忙碌态：disabled + 文案替换 + aria-busy。
   * 原文案按「有无子元素」分开记：纯文字按钮存 textContent，带图标的存 innerHTML，
   * 否则 btnOpenData 这类图标按钮在恢复时会把 svg 抹掉。
   */
  function busy(button, on, busyText) {
    const btn = button instanceof Element ? button : null;
    if (!btn) return;
    if (on) {
      if (btn.dataset.uiBusy === '1') return;
      const withIcons = btn.children.length > 0;
      btn.dataset.uiBusy = '1';
      btn.dataset.uiBusyIcons = withIcons ? '1' : '0';
      if (withIcons) btn.dataset.uiBusyHtml = btn.innerHTML;
      else btn.dataset.uiBusyLabel = btn.textContent;
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.textContent = busyText || '处理中…';
      return;
    }
    if (btn.dataset.uiBusy !== '1') return;
    const withIcons = btn.dataset.uiBusyIcons === '1';
    if (withIcons) btn.innerHTML = btn.dataset.uiBusyHtml || '';
    else btn.textContent = btn.dataset.uiBusyLabel || '';
    delete btn.dataset.uiBusy;
    delete btn.dataset.uiBusyIcons;
    delete btn.dataset.uiBusyHtml;
    delete btn.dataset.uiBusyLabel;
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  }

  /**
   * Esc 关闭栈：后注册的算更上层（弹窗 > 右键菜单 > 面板）。
   * 处理器返回 false 表示「我这层没开着」，继续往下一层问；
   * 消费成功才 stopPropagation，避免一次 Esc 连关两层。
   */
  const escapeHandlers = [];
  function onEscape(handler) {
    if (typeof handler !== 'function') return () => {};
    escapeHandlers.push(handler);
    return () => {
      const index = escapeHandlers.indexOf(handler);
      if (index >= 0) escapeHandlers.splice(index, 1);
    };
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !escapeHandlers.length) return;
    for (let i = escapeHandlers.length - 1; i >= 0; i -= 1) {
      if (escapeHandlers[i](event) === false) continue;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }, true);

  return { toast, empty, loading, error, busy, onEscape };
})();
window.qfUi = ui;

/* 窄窗标记：布局仍由 CSS 媒体查询完成，这里只打类名给跨模块判断用，
   避免各模块各自读 innerWidth 算出不一致的结论。 */
(function syncNarrowFlag() {
  const query = window.matchMedia('(max-width: 1100px)');
  const apply = () => document.body.classList.toggle('is-narrow', query.matches);
  apply();
  if (typeof query.addEventListener === 'function') query.addEventListener('change', apply);
})();

/* ── 自绘玻璃标题栏 ──
   titleBarStyle:hidden 移除了系统标题栏：拖动由 CSS 的 app-region 提供，
   这里补上三键、双击最大化与还原态图标；关闭走 close()，复用主进程原有的托盘/退出询问。 */
(function setupTitlebar() {
  const bar = $('appTitlebar');
  const controls = api && api.appWindow;
  if (!bar || !controls) return;
  const maxBtn = $('winMax');
  // 最大化态同步：按钮图标切成「还原」，同时给 body 打标记便于样式微调
  const syncMax = (maximized) => {
    document.body.classList.toggle('is-maximized', Boolean(maximized));
    if (!maxBtn) return;
    maxBtn.title = maximized ? '还原' : '最大化';
    maxBtn.setAttribute('aria-label', maxBtn.title);
    maxBtn.innerHTML = maximized
      ? '<svg viewBox="0 0 10 10" aria-hidden="true"><rect x=".5" y="2.5" width="7" height="7" rx="1"/><path d="M2.5 2.5V.5h7v7h-2"/></svg>'
      : '<svg viewBox="0 0 10 10" aria-hidden="true"><rect x=".5" y=".5" width="9" height="9" rx="1"/></svg>';
  };
  Promise.resolve(controls.isMaximized()).then(syncMax).catch(() => {});
  if (typeof controls.onMaximizedChange === 'function') controls.onMaximizedChange(syncMax);
  const minBtn = $('winMin');
  if (minBtn) minBtn.addEventListener('click', () => controls.minimize());
  if (maxBtn) {
    maxBtn.addEventListener('click', () => {
      Promise.resolve(controls.toggleMaximize()).then(syncMax).catch(() => {});
    });
  }
  const closeBtn = $('winClose');
  if (closeBtn) closeBtn.addEventListener('click', () => controls.close());
  // 原生标题栏本就支持双击最大化，自绘后必须补回来（点在按钮上时不算）
  bar.addEventListener('dblclick', (event) => {
    if (event.target.closest('.app-titlebar-actions')) return;
    Promise.resolve(controls.toggleMaximize()).then(syncMax).catch(() => {});
  });

  /* ── 标题栏右键菜单 ──
     原生标题栏的系统菜单随 titleBarStyle:hidden 一起消失，这里按同样的语义补回来。
     只实现真正可用的动作：还原 / 最小化 / 最大化 / 关闭；
     原生的「移动」「大小」需要系统级拖动模式，自绘无法伪造，故不放进菜单假装能用。 */
  const menu = $('tbMenu');
  if (!menu) return;
  const menuRestore = $('tbMenuRestore');
  const menuMax = $('tbMenuMax');
  const closeMenu = () => {
    menu.classList.remove('show');
    menu.setAttribute('aria-hidden', 'true');
  };
  const openMenu = (x, y) => {
    // 与原生菜单一致：还原与最大化互斥，按当前窗口态只看得到可用的那个
    const maximized = document.body.classList.contains('is-maximized');
    if (menuRestore) menuRestore.disabled = !maximized;
    if (menuMax) menuMax.disabled = maximized;
    menu.classList.add('show');
    menu.setAttribute('aria-hidden', 'false');
    // 贴边翻转：菜单不顶出窗口左右/下边界
    const rect = menu.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 6));
    const top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 6));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };
  bar.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openMenu(event.clientX, event.clientY);
  });
  menu.addEventListener('click', (event) => {
    const btn = event.target.closest('.tb-menu-item');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    closeMenu();
    if (act === 'restore' || act === 'maximize') {
      Promise.resolve(controls.toggleMaximize()).then(syncMax).catch(() => {});
      return;
    }
    if (act === 'minimize') {
      controls.minimize();
      return;
    }
    if (act === 'close') controls.close();
  });
  // 点外部 / Esc / 窗口失焦 / 任意滚动都收起，避免菜单赖在屏幕上
  document.addEventListener('mousedown', (event) => {
    if (menu.classList.contains('show') && !menu.contains(event.target)) closeMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMenu();
  });
  window.addEventListener('blur', closeMenu);
  document.addEventListener('scroll', closeMenu, true);
})();

const state = {
  info: null,
  projects: [],
  current: null,
  assets: [],
  roles: [],
  runs: 0,
  tools: 0,
  busy: false,
  search: '',
  board: [],
  library: [],
  integrations: [],
};

/** 既有调用点保持不变，内部统一转调 ui.toast（kind 留给需要显式分级的调用方） */
function toast(text, kind) {
  return ui.toast(text, kind);
}

/**
 * 打开数据目录 / 专家包 / 具体文件。
 * 主进程约定：返回空串表示成功，返回字符串表示失败原因。
 * 之前各处直接调 api.open 丢弃返回值，目录被删或路径失效时用户只会看到「点了没反应」。
 * 传了 button 就走忙碌态：系统对话框拉起前的空窗期，按钮不动会让人以为没点中。
 */
async function openPath(which, target, button) {
  ui.busy(button, true, '打开中…');
  try {
    const reason = await api.open(which, target);
    if (reason) toast(`打开失败：${reason}`, 'error');
    return !reason;
  } catch (err) {
    toast(`打开失败：${(err && err.message) || err}`, 'error');
    return false;
  } finally {
    ui.busy(button, false);
  }
}

/** 空态里「去配置」类入口：设置是异步打开的，先打开再切页 */
async function openSettingsPage(page) {
  await openSettings();
  if (page) switchSettingsPage(page);
}

window.mcodexAssistantHost = {
  getCurrentProject: () => state.current,
  getLibrary: async () => {
    await ensureLibrary();
    return state.library;
  },
  openPage: async (page, options = {}) => {
    if (options.projectId && (!state.current || state.current.id !== options.projectId)) {
      if (!state.projects.some((project) => project.id === options.projectId)) await loadProjects();
      if (!state.projects.some((project) => project.id === options.projectId)) throw new Error('会话关联的项目已不存在');
      await openProject(options.projectId);
    }
    if (page === 'settings') {
      await openSettings();
      if (options.page) switchSettingsPage(options.page);
      return;
    }
    go(page);
    if (page === 'canvas' && window.mcodexCanvas && typeof window.mcodexCanvas.enter === 'function') {
      await window.mcodexCanvas.enter();
    }
  },
  refreshProjects: () => loadProjects(),
  // 助手复用同一套分级：kind 缺省时由 ui.toast 按文案判错，失败类提示在那边也留 4 秒
  toast: (text, kind) => ui.toast(text, kind),
};

/* 助手面板是最底层浮层：先注册，后注册的弹窗与右键菜单才会优先消费 Esc */
ui.onEscape(() => {
  const panel = $('agentPanel');
  if (!panel || !panel.classList.contains('show')) return false;
  if (window.mcodexAssistant && typeof window.mcodexAssistant.toggle === 'function') window.mcodexAssistant.toggle(false);
  else panel.classList.remove('show');
  return true;
});

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/* ── 路由 ── */
window.__qfPerf && window.__qfPerf.mark('seg:路由');
function go(page) {
  document.querySelectorAll('.page').forEach((el) => el.classList.remove('active'));
  const target = $('page-' + page);
  if (target) target.classList.add('active');
  /* 目标页在收起的分组里时先展开，避免高亮项看不见 */
  const owner = document.querySelector(`.nav-item[data-page="${page}"]`)?.closest('.nav-set[data-set]');
  if (owner && owner.classList.contains('is-collapsed')) setNavCollapsed(owner.dataset.set, false);
  const main = document.querySelector('main');
  if (main) main.scrollTop = 0;
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === page);
  });
  if (page === 'projects') renderProjects();
  if (page === 'assets') renderAssets();
  if (page === 'team') renderRoles();
  if (page === 'skills') renderSkills();
  if (page === 'produce') renderProduce();
  if (page === 'script') loadScript();
  if (page === 'board') loadBoard();
  if (page === 'timeline' && typeof renderTimeline === 'function') renderTimeline();
  if (page === 'library') loadLibraryPage();
  if (page === 'integrations') loadIntegrations();
  if (page === 'mcp') renderMcp();
  if (page === 'grants') renderGrants();
  if (page === 'downloads') renderDownloads();
  if (page === 'audio') loadAudioPage();
  if (page === 'usage') refreshUsage();
  // 创意灵感入口只有一份节点，切页时搬过去；不在这里重绘内容，状态由模块自己维护
  mountInspireForPage(page);
}

document.querySelectorAll('.nav-item[data-page]').forEach((el) => {
  el.addEventListener('click', () => {
    const page = el.dataset.page;
    if (page === 'settings') return openSettings();
    go(page);
    // 记住该项目停留的视图，供下次从项目卡片进入时恢复
    if (state.current && PROJECT_VIEW_PAGES.includes(page)) {
      window.qfPrefs.set(`mcodex.project.view.${state.current.id}`, page);
    }
  });
});

/* ── 侧栏折叠分组 ── */
const NAV_COLLAPSE_KEY = 'mcodex.nav.collapsed';

function readCollapsedGroups() {
  try {
    const raw = window.qfPrefs.get(NAV_COLLAPSE_KEY);
    if (raw === null) return ['system'];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : ['system'];
  } catch {
    return ['system'];
  }
}

function setNavCollapsed(name, collapsed, persist = true) {
  const set = document.querySelector(`.nav-set[data-set="${name}"]`);
  const label = document.querySelector(`.nav-group[data-collapsible="${name}"]`);
  if (!set || !label) return;
  set.classList.toggle('is-collapsed', collapsed);
  label.classList.toggle('is-collapsed', collapsed);
  label.setAttribute('aria-expanded', String(!collapsed));
  if (!persist) return;
  const saved = new Set(readCollapsedGroups());
  if (collapsed) saved.add(name);
  else saved.delete(name);
  window.qfPrefs.set(NAV_COLLAPSE_KEY, JSON.stringify([...saved]));
}

// 首屏恢复折叠状态：必须先把节点全部查完再改样式。
// 反面教材（原来就是这么写的）：循环里 querySelector + classList.toggle，
// 每次 toggle 让样式失效、下一次属性选择器查询又强制整页重算，
// 按分组数做 N 次全量样式重算，实测吃掉 5.67 秒。
(function restoreCollapsedGroups() {
  const names = readCollapsedGroups();
  if (!names.length) return;
  const sets = new Map();
  document.querySelectorAll('.nav-set[data-set]').forEach((el) => sets.set(el.dataset.set, el));
  const labels = new Map();
  document.querySelectorAll('.nav-group[data-collapsible]').forEach((el) => labels.set(el.dataset.collapsible, el));
  names.forEach((name) => {
    const set = sets.get(name);
    const label = labels.get(name);
    if (!set || !label) return;
    set.classList.add('is-collapsed');
    label.classList.add('is-collapsed');
    label.setAttribute('aria-expanded', 'false');
  });
})();

// 记录「用户手动展开」的分组，点侧栏外部时只收这些，不动默认展开的组
const manualOpened = new Set();

document.querySelectorAll('.nav-group[data-collapsible]').forEach((label) => {
  label.setAttribute('role', 'button');
  label.setAttribute('tabindex', '0');
  const toggle = () => {
    const name = label.dataset.collapsible;
    const set = document.querySelector(`.nav-set[data-set="${name}"]`);
    const collapse = !(set && set.classList.contains('is-collapsed'));
    setNavCollapsed(name, collapse);
    if (collapse) manualOpened.delete(name);
    else manualOpened.add(name);
  };
  label.addEventListener('click', toggle);
  label.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  });
});

// 点击侧栏外部：收起「用户手动展开」的分组；默认展开的分组不受影响，避免侧栏自己乱跳
document.addEventListener('mousedown', (event) => {
  if (event.target.closest && event.target.closest('#nav')) return;
  [...manualOpened].forEach((name) => setNavCollapsed(name, true, false));
  manualOpened.clear();
});

/* ── 通用输入弹层 ── */
function askText(title, placeholder) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal show';
    wrap.innerHTML = `
      <div class="sheet" style="width:420px">
        <h3>${title}</h3>
        <div class="field"><input id="askInput" placeholder="${placeholder}" /></div>
        <div class="actions">
          <button class="btn" id="askCancel">取消</button>
          <button class="btn primary" id="askOk">确定</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const input = wrap.querySelector('#askInput');
    input.focus();
    const done = (value) => {
      wrap.remove();
      resolve(value);
    };
    wrap.querySelector('#askOk').onclick = () => done(input.value.trim());
    wrap.querySelector('#askCancel').onclick = () => done(null);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') done(input.value.trim());
      if (e.key === 'Escape') done(null);
    });
  });
}

/* ── 项目 ── */
window.__qfPerf && window.__qfPerf.mark('seg:项目');
async function loadProjects() {
  state.projects = await api.projects();
  renderHome();
  renderProjects();
}

/* 跨脚本约定（同 window.qfThumbs / window.qfPrefs）：canvas.js 导入分享包后要刷新并打开新项目 */
window.qfProjects = { reload: loadProjects, open: openProject };

function projectCard(meta) {
  const btn = document.createElement('button');
  btn.className = 'proj';
  btn.innerHTML = `
    <div class="thumb">▤</div>
    <div class="meta">
      <div class="name"></div>
      <div class="sub"></div>
    </div>`;
  btn.querySelector('.name').textContent = meta.name;
  btn.querySelector('.sub').textContent =
    `${meta.group ? meta.group + ' · ' : ''}${meta.mode || '未定模式'} · ${fmtDate(meta.updatedAt)}`;
  btn.onclick = () => openProjectToView(meta.id);
  btn.oncontextmenu = (e) => {
    e.preventDefault();
    openProjMenu(e.clientX, e.clientY, meta.id);
  };
  return btn;
}

let projMenuId = null;

function openProjMenu(x, y, id) {
  projMenuId = id;
  const menu = $('projMenu');
  menu.style.left = Math.min(x, window.innerWidth - 170) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 190) + 'px';
  menu.classList.add('show');
}

function closeProjMenu() {
  $('projMenu').classList.remove('show');
}

/* 右键菜单在面板之上、设置弹窗之下：Esc 先关掉它，而不是连带把助手面板一起收起 */
ui.onEscape(() => {
  const menu = $('projMenu');
  if (!menu || !menu.classList.contains('show')) return false;
  closeProjMenu();
  return true;
});

// glyph 是卡片常态的单一符号（SVG path，24 网格）；线稿封面改为 hover 时才浮现的细节
const HOME_TPL = [
  { t: '三集成片工作台', d: '剧本 → 资产 → 分镜 → 提示词，一条链跑完', badge: '全链路', cover: 'cover-01', glyph: 'M3 6h18v12H3z M7 6v12 M11 9h6 M11 12h6 M11 15h6', task: '按全帧派标准做三集成片：先立项，再剧本、资产板、分镜、提示词，每步落盘' },
  { t: '卡点诊断', d: '按八项审计找出一票否决项', badge: '质检', cover: 'cover-02', glyph: 'M2 12h4l2-6 3 12 3-9 2 3h6', task: '以质检总监身份审计当前项目产出，按八项出质检报告，写出一票否决项与修改建议' },
  { t: '角色定妆', d: '外观锚点 + 跨剧不撞脸校验', badge: '资产', cover: 'cover-03', glyph: 'M12 11a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4M5.5 20c1.2-3.2 3.6-4.8 6.5-4.8s5.3 1.6 6.5 4.8', task: '以角色设计身份为当前项目主角出定妆描述：外观锚点、服装形制、记忆点，并检查跨剧撞脸风险' },
];

function renderHome() {
  const modelName = (state.info && state.info.model) || 'deepseek-chat';
  const modelLabel = $('homeModelLabel');
  if (modelLabel) modelLabel.textContent = modelName;
  const modelChip = $('homeModel');
  if (modelChip) modelChip.title = `切换对话模型（当前：${modelName}）`;
  $('homePackTip').textContent =
    state.info && state.info.packName
      ? `${state.info.packName} · ${state.info.packRoles} 位专家`
      : '未挂载专家包';

  const car = $('homeCarousel');
  car.innerHTML = '';

  const add = document.createElement('button');
  add.className = 'pcard new';
  add.textContent = '＋ 新建项目';
  add.onclick = async () => {
    const created = await createProject();
    if (created) await openProjectToView(created.id);
  };
  car.appendChild(add);

  state.projects.slice(0, 10).forEach((meta) => {
    const btn = document.createElement('button');
    btn.className = 'pcard';
    btn.innerHTML = '<div class="thumb">▤</div><div class="nm"></div><div class="st"></div>';
    btn.querySelector('.nm').textContent = meta.name;
    btn.querySelector('.st').textContent = `${meta.mode || '未定模式'} · ${fmtDate(meta.updatedAt)}`;
    btn.onclick = () => openProjectToView(meta.id);
    car.appendChild(btn);

    // 用项目里第一张图当封面
    api.getProject(meta.id).then((data) => {
      const cover = data.assets.find((a) => /\.(png|jpe?g|webp|gif)$/i.test(a.name));
      if (!cover || !state.info) return;
      const abs = `${state.info.projectRoot}\\${meta.id}\\assets\\${cover.name}`.replace(/\\/g, '/');
      const thumb = btn.querySelector('.thumb');
      thumb.style.background = `url("file:///${abs}") center/cover no-repeat`;
      thumb.textContent = '';
    }).catch(() => {});
  });

  const pills = $('homePills');
  pills.innerHTML = '';
  TOOLS.forEach((tool) => {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = tool.t;
    b.onclick = () => {
      go('editor');
      $('edTask').value = tool.task;
      $('edTask').focus();
      toast('已填入编辑器，补齐项目后发送');
    };
    pills.appendChild(b);
  });

  const grid = $('homeTpl');
  grid.innerHTML = '';
  [...HOME_TPL, ...TOOLS.slice(0, 5)].forEach((item) => {
    const card = document.createElement('div');
    card.className = 'tpl';
    card.innerHTML = '<div class="bg"></div><div class="tt"></div><div class="dd"></div>' +
      (item.badge ? '<div class="badge"></div>' : '');
    card.querySelector('.tt').textContent = item.t;
    card.querySelector('.dd').textContent = item.d;
    if (item.badge) card.querySelector('.badge').textContent = item.badge;
    if (item.glyph) {
      card.insertAdjacentHTML('beforeend',
        `<svg class="tpl-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="${item.glyph}"/></svg>`);
    }
    if (item.cover) {
      const bg = card.querySelector('.bg');
      bg.classList.add('bg--cover');
      bg.style.setProperty('--tpl-cover', `url('./assets/ui/covers/${item.cover}.webp')`);
    }
    card.onclick = () => {
      go('editor');
      $('edTask').value = item.task;
      $('edTask').focus();
      toast('已填入编辑器，补齐项目后发送');
    };
    grid.appendChild(card);
  });
}

let projQuery = '';
let projGroup = '全部';

function renderProjects() {
  const grid = $('projGrid');
  grid.innerHTML = '';

  const groups = ['全部', ...new Set(state.projects.map((p) => p.group).filter(Boolean))];
  const bar = $('projGroups');
  bar.innerHTML = '';
  groups.forEach((g) => {
    const b = document.createElement('button');
    b.className = 'gchip' + (projGroup === g ? ' on' : '');
    b.textContent = g;
    b.onclick = () => {
      projGroup = g;
      renderProjects();
    };
    bar.appendChild(b);
  });

  const list = state.projects.filter((p) => {
    if (projGroup !== '全部' && (p.group || '') !== projGroup) return false;
    if (projQuery && !p.name.toLowerCase().includes(projQuery.toLowerCase())) return false;
    return true;
  });

  $('projCount').textContent = `${list.length} / ${state.projects.length} 个项目 · 全部存在本地文件夹`;
  if (list.length === 0) {
    // 一个项目都没有时，即使输入了搜索词也该引导新建，而不是让读者去「清除筛选」
    const searching = state.projects.length > 0 && (!!projQuery || projGroup !== '全部');
    grid.appendChild(searching
      ? ui.empty({
        title: '没有匹配的项目',
        desc: '换个关键词，或切回「全部」分组',
        action: {
          label: '清除筛选',
          onClick: () => {
            projQuery = '';
            projGroup = '全部';
            $('projSearch').value = '';
            renderProjects();
          },
        },
      })
      : ui.empty({
        illu: 'empty-projects',
        title: '还没有项目，点右上「新建项目」',
        desc: '一个项目就是一个本地文件夹：剧本、素材、分镜都放在里面',
        action: { label: '新建项目', primary: true, onClick: () => $('projNew').click() },
      }));
    return;
  }
  list.forEach((meta) => grid.appendChild(projectCard(meta)));
}

async function createProject() {
  const name = await askText('新建项目', '项目名称，例如：七零林场 第一季');
  if (name === null) return null;
  const meta = await api.createProject(name || '未命名项目');
  await loadProjects();
  toast('项目已创建');
  return meta;
}

async function openProject(id) {
  const data = await api.getProject(id);
  if (!data.meta) return toast('项目不存在');
  state.current = data.meta;
  state.assets = data.assets;
  $('edTitle').textContent = `${data.meta.name} · ${data.meta.mode || '未定模式'}`;
  $('edPreview').textContent = '选择左侧素材预览';
  renderEditorAssets();
  if (typeof updateAgentCtx === 'function') updateAgentCtx();
  go('editor');
}

/**
 * 项目内可记忆的视图页：卡片进入时回到上次停留的那一页。
 * 此前固定落「创作编辑器」，要看节点还得再点一次「画布」，日常路径多一跳。
 */
const PROJECT_VIEW_PAGES = ['canvas', 'editor', 'script', 'board', 'timeline', 'audio'];

function projectEntryPage(id) {
  if (!id) return 'canvas';
  const saved = window.qfPrefs.get(`mcodex.project.view.${id}`);
  return PROJECT_VIEW_PAGES.includes(saved) ? saved : 'canvas';
}

/** 从项目卡片进入：先打开项目，再落到该项目上次停留的视图（默认画布） */
async function openProjectToView(id) {
  await openProject(id);
  if (!state.current || state.current.id !== id) return;
  const page = projectEntryPage(id);
  if (page === 'editor') return; // openProject 已经落在编辑器，不必重复切
  go(page);
  // 画布需要显式 enter 才会初始化视图与节点
  if (page === 'canvas') setTimeout(() => window.mcodexCanvas && window.mcodexCanvas.enter(), 40);
}

function renderEditorAssets() {
  const box = $('edAssets');
  box.innerHTML = '';
  if (state.assets.length === 0) {
    const p = document.createElement('div');
    p.style.cssText = 'color:var(--gray-400);font-size:12px;padding:8px';
    p.textContent = '还没有素材，点右上「导入」';
    box.appendChild(p);
    return;
  }
  state.assets.forEach((asset) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="fname"></span><span class="meta"></span>`;
    row.querySelector('.fname').textContent = asset.name;
    row.querySelector('.meta').textContent = fmtSize(asset.size);
    row.onclick = () => previewAsset(asset);
    box.appendChild(row);
  });
}

function previewAsset(asset) {
  const box = $('edPreview');
  const lower = asset.name.toLowerCase();
  const isImage = /\.(png|jpe?g|webp|gif)$/.test(lower);
  if (isImage && state.current) {
    const dir = `${state.info.projectRoot}\\${state.current.id}\\assets\\${asset.name}`;
    box.innerHTML = `<img src="file:///${dir.replace(/\\/g, '/')}" alt="" />`;
  } else {
    box.textContent = `${asset.name} · ${fmtSize(asset.size)}（不可预览，可用系统程序打开）`;
  }
}

/* ── 资产与缓存 ── */
window.__qfPerf && window.__qfPerf.mark('seg:资产');
const assetState = { rows: [], total: 0, sort: 'size' };

function formatMtime(ms) {
  return fmtDate(new Date(ms).toISOString());
}

async function renderAssets() {
  const box = $('assetList');
  box.textContent = '';
  box.appendChild(ui.loading('正在扫描素材…'));
  try {
    const res = await api.assetsList();
    assetState.rows = res.rows || [];
    assetState.total = res.total || 0;
  } catch (err) {
    box.textContent = '';
    box.appendChild(ui.error({
      text: '扫描素材失败：' + (err && err.message ? err.message : String(err)),
      retry: renderAssets,
    }));
    return;
  }
  drawAssets();
}

function drawAssets() {
  const box = $('assetList');
  const rows = [...assetState.rows];
  if (assetState.sort === 'size') rows.sort((a, b) => b.size - a.size);
  else if (assetState.sort === 'time') rows.sort((a, b) => b.mtime - a.mtime);
  else rows.sort((a, b) => a.name.localeCompare(b.name, 'zh'));

  const projects = new Set(assetState.rows.map((r) => r.projectId)).size;
  $('assetCount').textContent = `${assetState.rows.length} 个文件 · ${projects} 个项目`;
  $('assetTotal').textContent = `共占用 ${fmtSize(assetState.total)}`;

  box.innerHTML = '';
  if (!rows.length) {
    box.appendChild(ui.empty({
      illu: 'empty-assets',
      title: '还没有素材，去项目里导入或生成',
      desc: '素材按项目归档，导入后可在分镜与时间线里直接引用',
      action: [
        { label: '去项目导入', primary: true, onClick: () => go('projects') },
        { label: '重新扫描', onClick: renderAssets },
      ],
    }));
    return;
  }

  const table = document.createElement('table');
  table.className = 'tbl';
  table.innerHTML =
    '<thead><tr><th>名称</th><th>项目</th><th style="width:88px">大小</th>' +
    '<th style="width:132px">修改时间</th><th style="width:128px"></th></tr></thead>';
  const body = document.createElement('tbody');
  rows.forEach((row) => {
    const tr = document.createElement('tr');

    const tdName = document.createElement('td');
    tdName.className = 'nm';
    tdName.textContent = row.name;
    tdName.title = row.path;

    const tdProj = document.createElement('td');
    tdProj.textContent = row.projectName;

    const tdSize = document.createElement('td');
    tdSize.textContent = fmtSize(row.size);

    const tdTime = document.createElement('td');
    tdTime.textContent = formatMtime(row.mtime);

    const tdOps = document.createElement('td');
    tdOps.className = 'ops';
    const locate = document.createElement('button');
    locate.textContent = '定位';
    locate.onclick = () => api.assetsReveal(row.path);
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = '删除';
    del.onclick = async () => {
      if (!window.confirm(`删除「${row.name}」？文件会从项目 assets 里删掉，不可恢复。`)) return;
      await api.assetsDelete([row.path]);
      assetState.rows = assetState.rows.filter((r) => r.path !== row.path);
      assetState.total -= row.size;
      drawAssets();
      toast('已删除');
    };
    tdOps.append(locate, del);

    tr.append(tdName, tdProj, tdSize, tdTime, tdOps);
    body.appendChild(tr);
  });
  table.appendChild(body);
  box.appendChild(table);
}

async function runDupes() {
  const box = $('assetList');
  box.textContent = '';
  box.appendChild(ui.loading('按体积分组并计算哈希…'));
  ui.busy($('assetDupes'), true, '检测中…');
  let groups = [];
  try {
    groups = await api.assetsDupes();
  } catch (err) {
    box.textContent = '';
    box.appendChild(ui.error({
      text: '重复文件检测失败：' + (err && err.message ? err.message : String(err)),
      retry: runDupes,
    }));
    return;
  } finally {
    ui.busy($('assetDupes'), false);
  }
  box.innerHTML = '';
  if (!groups.length) {
    box.appendChild(ui.empty({
      title: '没有发现重复文件',
      desc: '同一份内容只存了一份，缓存干净',
      action: { label: '返回素材列表', primary: true, onClick: renderAssets },
    }));
    return;
  }
  const wasted = groups.reduce((sum, g) => sum + g.size * (g.files.length - 1), 0);
  const head = document.createElement('div');
  head.style.cssText = 'padding:6px 2px 10px;color:var(--gray-250);font-size:12px';
  head.textContent = `${groups.length} 组重复内容，清理后可回收 ${fmtSize(wasted)}`;
  box.appendChild(head);

  groups.forEach((group) => {
    const wrap = document.createElement('div');
    wrap.className = 'dupe-group';
    const title = document.createElement('div');
    title.className = 'dg-head';
    const label = document.createElement('span');
    label.textContent = `${group.files.length} 份相同 · 每份 ${fmtSize(group.size)} · ${group.hash.slice(0, 8)}`;
    const clean = document.createElement('button');
    clean.className = 'btn';
    clean.style.cssText = 'margin-left:auto;padding:2px 8px;font-size:11px';
    clean.textContent = '保留一份，删除其余';
    clean.onclick = async () => {
      const paths = group.files.slice(1).map((f) => f.path);
      await api.assetsDelete(paths);
      toast(`已删除 ${paths.length} 个重复文件`);
      await renderAssets();
    };
    title.append(label, clean);
    wrap.appendChild(title);

    group.files.forEach((file, index) => {
      const line = document.createElement('div');
      line.style.cssText = 'display:flex;gap:8px;font-size:11.5px;color:var(--gray-200);padding:2px 0';
      const nameEl = document.createElement('span');
      nameEl.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      nameEl.textContent = `${file.projectName} / ${file.name}`;
      const tag = document.createElement('span');
      tag.style.color = index === 0 ? '#7fae7f' : 'var(--gray-300)';
      tag.textContent = index === 0 ? '保留' : '重复';
      line.append(nameEl, tag);
      wrap.appendChild(line);
    });
    box.appendChild(wrap);
  });
}

/* ── 制作组 ── */
window.__qfPerf && window.__qfPerf.mark('seg:制作组');
function renderRoles() {
  const grid = $('roleGrid');
  grid.innerHTML = '';
  $('teamDesc').textContent = state.roles.length
    ? `${state.roles.length} 个角色，来自专家包`
    : '未挂载专家包，可在设置里指定目录';
  if (!state.roles.length) {
    grid.appendChild(ui.empty({
      illu: 'empty-roles',
      title: '制作组还是空的：未挂载专家包',
      desc: '专家包提供角色、知识库与质检脚本，挂载后这里会列出全部角色',
      action: { label: '去配置专家包', primary: true, onClick: () => openSettingsPage('packs') },
    }));
    return;
  }
  state.roles.forEach((role) => {
    const btn = document.createElement('button');
    btn.className = 'role';
    btn.innerHTML = `<div class="n"></div><div class="p"></div>`;
    btn.querySelector('.n').textContent = role.name || role.id;
    btn.querySelector('.p').textContent = role.profession || role.id;
    btn.onclick = () => {
      go('editor');
      $('edTask').value = `请以「${role.name}（${role.profession}）」的身份，先 load_role 读取你的职责，然后…`;
      $('edTask').focus();
    };
    grid.appendChild(btn);
  });
}

/* ── 工具 ── */
const TOOLS = [
  { t: '立项提案', d: '读市场情报与模式表，出 3 个可立项方案', cover: 'cover-04', glyph: 'M6 3h8l4 4v14H6z M14 3v4h4 M9 12h6 M9 16h6', task: '以主理人身份出立项提案：3 个方案（题材、模式、钩子、平台、成本档），文末列待拍板项，写入 立项提案.md' },
  { t: '三集剧本', d: '按总编剧标准拆三集，卡点前置', cover: 'cover-05', glyph: 'M9 3h8v3 M7 6h9v3 M4 9h10v12H4z M7 13h4 M7 17h4', task: '以总编剧边有骨的身份写三集剧本大纲，每集卡一个钩子，写入 剧本大纲.md' },
  { t: '资产板', d: '角色/场景/道具六类资产描述', cover: 'cover-06', glyph: 'M4 4h5v5H4z M10 4h5v5h-5z M16 4h4v5h-4z M4 10h5v5H4z M10 10h5v5h-5z M16 10h4v5h-4z M4 16h5v4H4z M10 16h5v4h-5z M16 16h4v4h-4z', task: '以美术指导的身份输出六类资产板描述（角色、场景、道具、服装、妆造、光效），写入 资产板.md' },
  { t: '分镜表', d: '三级坐标 + 机位 + 景别阶梯', cover: 'cover-07', glyph: 'M3 5h18v14H3z M3 10h18 M3 15h18 M9 5v14 M15 5v14', task: '以分镜导演的身份输出分镜表：三级坐标、机位、景别、时长，写入 分镜表.md' },
  { t: '提示词', d: '五段式，逐镜可生成', cover: 'cover-08', glyph: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v4 M12 18v4 M2 12h4 M18 12h4', task: '以提示词工程师身份把分镜转成五段式提示词，写入 prompts.md' },
  { t: '质检报告', d: '八项审计 + 一票否决', task: '以质检总监身份审计当前项目产出，按八项出质检报告，写入 质检报告.md' },
];

function renderTools() {
  const grid = $('toolGrid');
  grid.innerHTML = '';
  TOOLS.forEach((tool) => {
    const btn = document.createElement('button');
    btn.className = 'tool';
    btn.innerHTML = `<div class="t"></div><div class="d"></div>`;
    btn.querySelector('.t').textContent = tool.t;
    btn.querySelector('.d').textContent = tool.d;
    btn.onclick = () => {
      go('editor');
      $('edTask').value = tool.task;
      $('edTask').focus();
    };
    grid.appendChild(btn);
  });
}

/* ── 学院 ── */
const ACADEMY = [
  { t: '三级坐标系统', d: '场景物理坐标 → 屏幕方向 → 机位库，连戏不崩的根' },
  { t: '景别阶梯', d: '相邻镜不同档、组内呼吸、跨段落差 ≥1 档' },
  { t: '损失沿链传递', d: '画质上限由最原始素材决定，禁止链式重生成' },
  { t: '物理行为写实', d: '只写手在哪、呼吸深浅、视线落点，不写情绪词' },
  { t: '服装看形制，妆造看脸', d: '同时间轴上服装记攥皱，妆造记血痕' },
  { t: '八种项目模式', d: '模式决定全片取舍，选错比做错镜头更致命' },
];

function renderAcademy() {
  const grid = $('academyGrid');
  grid.innerHTML = '';
  const packName = state.info ? state.info.packName : '';
  $('academyDesc').textContent = packName
    ? `内容来自 ${packName}（${state.info.packRoles} 个角色）`
    : '未挂载专家包';
  // 未挂载专家包时学院只有通用条目：给一块「去配置专家包」的引导，挂载后不再出现
  if (!packName) {
    grid.appendChild(ui.empty({
      illu: 'empty-roles',
      title: '还没挂载专家包',
      desc: '学院的知识条目按专家包组织：挂载后这里会按角色与知识库重排生成',
      action: { label: '去配置专家包', primary: true, onClick: () => openSettingsPage('packs') },
    }));
  }
  ACADEMY.forEach((item) => {
    const div = document.createElement('div');
    div.className = 'tool';
    div.innerHTML = `<div class="t"></div><div class="d"></div>`;
    div.querySelector('.t').textContent = item.t;
    div.querySelector('.d').textContent = item.d;
    grid.appendChild(div);
  });
}

/* ── 技能 · 指令 ── */
window.__qfPerf && window.__qfPerf.mark('seg:技能');
let skillBusy = false;
let skillEditing = null;
let appActionList = [];

async function renderSkills() {
  renderSkillLib();
  renderLearnCandidates();
  renderActionPicker();
  renderSkillScripts();
}

async function renderSkillLib() {
  const grid = $('skillLibGrid');
  grid.innerHTML = '';
  let list = [];
  try {
    list = (await api.skillsLibList()) || [];
  } catch (err) {
    $('skillLibSub').textContent = '读取技能库失败';
    grid.appendChild(ui.error({
      text: '读取技能库失败：' + (err && err.message ? err.message : String(err)),
      retry: renderSkillLib,
    }));
    return;
  }
  const enabled = list.filter((item) => item.enabled).length;
  $('skillLibSub').textContent = `${list.length} 个技能 · ${enabled} 个已启用 · 启用的技能会注入 Agent 上下文`;
  if (!list.length) {
    grid.innerHTML = '';
    grid.appendChild(ui.empty({
      illu: 'empty-skills',
      title: '还没有技能，点右上「新建技能」写一条',
      desc: '技能是写给 Agent 的常驻指令，可随时停用或编辑',
      action: { label: '新建技能', primary: true, onClick: () => $('skillNew').click() },
    }));
    return;
  }
  list.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'sk' + (item.enabled ? ' on' : '');
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.textContent = item.name;
    const ds = document.createElement('div');
    ds.className = 'ds';
    ds.textContent = item.desc || '（没有说明）';
    const ft = document.createElement('div');
    ft.className = 'ft';
    const sw = document.createElement('button');
    sw.className = 'sw' + (item.enabled ? ' on' : '');
    sw.title = item.enabled ? '点击停用' : '点击启用';
    sw.onclick = async (event) => {
      event.stopPropagation();
      await api.skillsLibToggle(item.id, !item.enabled);
      renderSkillLib();
    };
    const edit = document.createElement('button');
    edit.className = 'edit';
    edit.textContent = '编辑';
    edit.onclick = (event) => {
      event.stopPropagation();
      openSkillEditor(item.id);
    };
    const size = document.createElement('span');
    size.textContent = `${Math.max(1, Math.round(item.size / 1024))} KB`;
    ft.append(sw, edit, size);
    card.append(nm, ds, ft);
    grid.appendChild(card);
  });
}

async function openSkillEditor(id) {
  const box = $('skillEditor');
  let doc = { id: '', name: '', desc: '', body: '' };
  if (id) {
    try {
      doc = (await api.skillsLibRead(id)) || doc;
    } catch (err) {
      toast('读取技能失败');
    }
  }
  skillEditing = doc.id || null;
  $('skName').value = doc.name || '';
  $('skDesc').value = doc.desc || '';
  $('skBody').value = doc.body || '';
  box.style.display = 'block';
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  $('skBody').focus();
}

async function saveSkill() {
  const name = $('skName').value.trim();
  if (!name) return toast('先填技能名称');
  await api.skillsLibSave({
    id: skillEditing || undefined,
    name,
    desc: $('skDesc').value.trim(),
    body: $('skBody').value,
  });
  toast('技能已保存');
  $('skillEditor').style.display = 'none';
  skillEditing = null;
  renderSkillLib();
}

async function deleteSkill() {
  if (!skillEditing) return toast('这是新技能，直接收起即可');
  const res = await api.skillsLibDelete(skillEditing);
  if (res && res.ok) {
    toast('技能已删除');
    $('skillEditor').style.display = 'none';
    skillEditing = null;
    renderSkillLib();
  } else {
    toast('删除失败');
  }
}

async function renderActionPicker() {
  const sel = $('appActionSel');
  if (!appActionList.length) {
    try {
      appActionList = (await api.appActions()) || [];
    } catch (err) {
      appActionList = [];
    }
  }
  if (!appActionList.length) {
    $('appActionDesc').textContent = '指令总线未就绪';
    return;
  }
  if (!sel.options.length) {
    appActionList.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = `${item.title} · ${item.id}`;
      sel.appendChild(opt);
    });
    sel.onchange = syncActionArgs;
  }
  syncActionArgs();
}

function syncActionArgs() {
  const act = appActionList.find((item) => item.id === $('appActionSel').value);
  $('appActionDesc').textContent = act ? act.desc : '';
  if (!act) return;
  const example = JSON.parse(JSON.stringify(act.example || {}));
  if (Object.prototype.hasOwnProperty.call(example, 'projectId')) {
    example.projectId = state.current ? state.current.id : '';
  }
  $('appArgs').value = JSON.stringify(example, null, 2);
}

async function runAppAction() {
  const log = $('appLog');
  log.classList.add('show');
  const action = $('appActionSel').value;
  let args = {};
  try {
    args = JSON.parse($('appArgs').value || '{}');
  } catch (err) {
    return toast('参数不是合法 JSON');
  }
  const res = await api.appRun(action, args);
  log.textContent += `${res.ok ? '✓' : '✕'} ${action} · ${res.summary}${res.error ? '：' + res.error : ''}\n`;
  if (res.ok && res.data !== undefined) {
    log.textContent += JSON.stringify(res.data, null, 2).slice(0, 1600) + '\n';
  }
  log.scrollTop = log.scrollHeight;
  if (res.ok) {
    toast(res.summary);
    if (action.startsWith('project.')) await loadProjects();
    if (action.startsWith('board.') && $('page-board').classList.contains('active')) loadBoard();
  } else {
    toast('执行失败：' + (res.error || res.summary));
  }
}

async function undoAppAction() {
  const res = await api.appUndo();
  toast(res && res.summary ? res.summary : '没有可撤销的步骤');
}

async function renderSkillScripts() {
  const grid = $('skillGrid');
  grid.innerHTML = '';
  let data = { dir: '', scripts: [] };
  try {
    data = await api.skillsList();
  } catch (err) {
    $('skillDesc').textContent = '读取脚本目录失败';
    grid.appendChild(ui.error({
      text: '读取专家包脚本目录失败：' + (err && err.message ? err.message : String(err)),
      retry: renderSkillScripts,
    }));
    return;
  }
  const scripts = data.scripts || [];
  $('skillDesc').textContent = scripts.length
    ? `${scripts.length} 个脚本 · 项目级脚本在当前项目目录执行，质检脚本留在专家包内`
    : '未找到专家包 scripts 目录，可在设置里指定专家包';
  if (!scripts.length) {
    grid.appendChild(ui.empty({
      title: '没有可用的 Python 脚本',
      desc: '脚本来自专家包 scripts 目录，指定专家包后会自动出现',
      action: { label: '去配置专家包', onClick: () => openSettingsPage('packs') },
    }));
    return;
  }
  scripts.forEach((script) => {
    const btn = document.createElement('button');
    btn.className = 'tool';
    btn.innerHTML = '<div class="t"></div><div class="d"></div>';
    btn.querySelector('.t').textContent = script.name + (script.internal ? '（内部）' : '');
    btn.querySelector('.d').textContent = `${script.desc} · ${Math.round(script.size / 1024)} KB`;
    btn.onclick = () => runSkill(script.name);
    grid.appendChild(btn);
  });
}

async function runSkill(name) {
  if (skillBusy) return toast('上一个脚本还在运行');
  skillBusy = true;
  const out = $('skillOut');
  out.classList.add('show');
  out.textContent = `▶ python ${name} ${$('skillArgs').value.trim()}\n`;
  try {
    const res = await api.skillsRun({
      script: name,
      args: $('skillArgs').value.trim(),
      projectId: state.current ? state.current.id : undefined,
    });
    out.textContent += `\n[退出码 ${res.code === null ? '—' : res.code}]`;
    out.scrollTop = out.scrollHeight;
    if (res.ok) toast('脚本执行完成');
    else toast('脚本退出码 ' + res.code);
  } catch (err) {
    out.textContent += '\n执行失败：' + (err && err.message ? err.message : String(err));
  } finally {
    skillBusy = false;
  }
}

/* ── 剧本 ── */
window.__qfPerf && window.__qfPerf.mark('seg:剧本');
/** 剧本为空时显示插画引导，有内容即收起 */
function syncScriptEmpty() {
  const box = $('scriptEmpty');
  if (box) box.hidden = $('scriptText').value.trim().length > 0;
}

/* 剧本空态改用统一工厂重建：保留 #scriptEmpty 这个 id（显隐逻辑与 .script-empty 样式都按它走） */
(function rebuildScriptEmpty() {
  const box = $('scriptEmpty');
  if (!box) return;
  box.replaceWith(ui.empty({
    id: 'scriptEmpty',
    illu: 'empty-script',
    cls: 'script-empty',
    title: '还没有剧本：粘贴或导入剧本，或用「AI 拆解分镜」从零开始',
    action: { label: '导入剧本', primary: true, onClick: () => $('scriptImport').click() },
  }));
})();

async function loadScript() {
  const meta = $('scriptMeta');
  if (!state.current) {
    meta.textContent = '先在「项目」里打开一个项目';
    $('scriptText').value = '';
    syncScriptEmpty();
    return;
  }
  const text = (await api.readText(state.current.id, 'script.md')) || '';
  $('scriptText').value = text;
  meta.textContent = `${state.current.name} · ${text.length} 字`;
  syncScriptEmpty();
}

async function saveScript(silent) {
  if (!state.current) return toast('先打开项目');
  const text = $('scriptText').value;
  await api.writeText(state.current.id, 'script.md', text);
  $('scriptMeta').textContent = `${state.current.name} · ${text.length} 字`;
  if (!silent) toast('剧本已保存');
}

function normalizeShot(item, index) {
  return {
    no: Number(item.no) || index + 1,
    scene: String(item.scene ?? ''),
    shotSize: String(item.shotSize ?? item.size ?? ''),
    camera: String(item.camera ?? ''),
    seconds: Number(item.seconds) || 2,
    visual: String(item.visual ?? ''),
    dialogue: String(item.dialogue ?? ''),
    prompt: String(item.prompt ?? ''),
    image: String(item.image ?? ''),
  };
}

async function breakScript() {
  if (!state.current) return toast('先打开项目');
  const text = $('scriptText').value.trim();
  if (!text) return toast('先导入或粘贴剧本');
  await saveScript(true);
  $('scriptMsg').textContent = 'AI 正在拆解分镜，视剧本长度约 10–60 秒…';
  const res = await api.aiJson({
    projectId: state.current.id,
    system:
      '你是短剧分镜导演。把剧本拆成镜头表，只输出 JSON 数组，不要解释、不要 Markdown。' +
      '每个元素字段：no(镜号数字)、scene(场次)、shotSize(景别)、camera(机位/运镜)、' +
      'seconds(时长秒数，0.5-8)、visual(画面描述，写清人物位置与动作)、' +
      'dialogue(台词或旁白，没有就空串)、prompt(可直接用于文生图的五段式提示词)。' +
      '镜头数 6-24 个，按剧本顺序。',
    prompt: text.slice(0, 12000),
  });
  if (!res.ok) {
    $('scriptMsg').textContent = '拆解失败：' + (res.error || '未知错误');
    return;
  }
  const list = Array.isArray(res.data)
    ? res.data
    : res.data && Array.isArray(res.data.shots)
      ? res.data.shots
      : null;
  if (!list) {
    $('scriptMsg').textContent = '模型没有返回镜头数组：' + String(res.raw || '').slice(0, 160);
    return;
  }
  const rows = list.map((item, index) => normalizeShot(item || {}, index));
  await api.writeText(state.current.id, 'board.json', JSON.stringify(rows, null, 2));
  state.board = rows;
  $('scriptMsg').textContent = `已拆出 ${rows.length} 个镜头，切到「分镜」查看`;
  go('board');
}

/* ── 分镜 ── */
let boardTimer = null;

function scheduleBoardSave() {
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => saveBoard(true), 800);
}

async function loadBoard() {
  if (!state.current) {
    $('boardMeta').textContent = '先在「项目」里打开一个项目';
    state.board = [];
    renderBoard();
    return;
  }
  const raw = await api.readText(state.current.id, 'board.json');
  try {
    state.board = raw ? JSON.parse(raw) : [];
  } catch {
    state.board = [];
  }
  if (!Array.isArray(state.board)) state.board = [];
  state.board = state.board.map((item, index) => normalizeShot(item || {}, index));
  renderBoard();
}

async function saveBoard(silent) {
  if (!state.current) return;
  await api.writeText(state.current.id, 'board.json', JSON.stringify(state.board, null, 2));
  $('boardMeta').textContent = `${state.current.name} · ${state.board.length} 个镜头`;
  if (!silent) toast('分镜已保存');
}

function boardCell(row, key, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.contentEditable = 'true';
  td.spellcheck = false;
  td.textContent = String(row[key] ?? '');
  td.addEventListener('input', () => {
    row[key] = key === 'seconds' ? Number(td.textContent) || 0 : td.textContent;
    scheduleBoardSave();
  });
  return td;
}

function renderBoard() {
  const table = $('boardTable');
  table.innerHTML = '';
  $('boardMeta').textContent = state.current
    ? `${state.current.name} · ${state.board.length} 个镜头`
    : '先在「项目」里打开一个项目';

  const thead = document.createElement('thead');
  thead.innerHTML =
    '<tr><th class="col-no">镜号</th><th class="col-sec">场次</th><th class="col-size">景别</th>' +
    '<th class="col-cam">机位</th><th class="col-no">秒</th><th class="col-vis">画面</th>' +
    '<th class="col-dlg">台词/旁白</th><th class="col-pr">提示词</th><th class="col-img">成图</th></tr>';
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (!state.board.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 9;
    td.style.cssText = 'padding:18px;text-align:center';
    td.appendChild(state.current
      ? ui.empty({
        illu: 'empty-board',
        cls: 'is-flat',
        title: '还没有分镜：去「剧本」点 AI 拆解分镜，或点右上「加一镜」',
        action: [
          { label: '去拆解剧本', primary: true, onClick: () => go('script') },
          { label: '加一镜', onClick: () => addShot() },
        ],
      })
      : ui.empty({
        title: '先在「项目」里打开一个项目',
        action: { label: '打开项目', primary: true, onClick: () => go('projects') },
      }));
    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  state.board.forEach((row) => {
    const tr = document.createElement('tr');
    tr.append(
      boardCell(row, 'no', 'col-no'),
      boardCell(row, 'scene', 'col-sec'),
      boardCell(row, 'shotSize', 'col-size'),
      boardCell(row, 'camera', 'col-cam'),
      boardCell(row, 'seconds', 'col-no'),
      boardCell(row, 'visual', 'col-vis'),
      boardCell(row, 'dialogue', 'col-dlg'),
      boardCell(row, 'prompt', 'col-pr'),
    );

    const tdImg = document.createElement('td');
    tdImg.className = 'col-img';
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (row.image) {
      const img = document.createElement('img');
      img.src = row.image;
      img.alt = '';
      thumb.appendChild(img);
    } else {
      thumb.textContent = '点击生成';
    }
    thumb.title = '点击生成/重新生成这一镜';
    thumb.onclick = () => genShot(row).then((res) => {
      if (res.ok) {
        renderBoard();
        toast(`镜 ${row.no} 已生成`);
      } else {
        toast('生成失败：' + (res.error || '未知错误'));
      }
    });
    const ops = document.createElement('div');
    ops.className = 'row-ops';
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = '删除';
    del.onclick = () => {
      state.board = state.board.filter((r) => r !== row);
      renderBoard();
      scheduleBoardSave();
    };
    ops.appendChild(del);
    tdImg.append(thumb, ops);
    tr.appendChild(tdImg);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
}

async function ensureLibrary() {
  if (!state.current) {
    state.library = [];
    return;
  }
  const raw = await api.readText(state.current.id, 'library.json');
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    state.library = Array.isArray(parsed) ? parsed : [];
  } catch {
    state.library = [];
  }
}

function anchorText(text) {
  return (state.library || [])
    .filter((it) => it.type === 'character' && it.name && it.anchor && text.includes(it.name))
    .map((it) => `${it.name}：${it.anchor}`)
    .join('；');
}

function rawPath(src) {
  if (!src) return '';
  if (!src.startsWith('file:///')) return src;
  return decodeURIComponent(src.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
}

/** 角色一致性：命中角色且有参考图时走图生图，否则纯文生图 */
function characterRef(text) {
  return (state.library || []).find(
    (item) => item.type === 'character' && item.image && item.name && text.includes(item.name),
  );
}

async function genShot(row) {
  if (!state.current) return { ok: false, error: '先打开项目' };
  const base = String(row.prompt || row.visual || '').trim();
  if (!base) return { ok: false, error: '该镜没有提示词' };
  await ensureLibrary();
  const anchors = anchorText(`${row.visual} ${row.prompt} ${row.dialogue}`);
  const prompt = anchors ? `${anchors}。${base}` : base;
  const ref = characterRef(`${row.visual} ${row.prompt} ${row.dialogue}`);
  const res =
    ref && api.editImage
      ? await api.editImage({ id: state.current.id, file: rawPath(ref.image), prompt, size: '1280x720' })
      : await api.generate({ id: state.current.id, prompt, size: '1280x720' });
  if (res.ok) {
    row.image = res.path;
    scheduleBoardSave();
  }
  return res;
}

async function genAllShots() {
  if (!state.current) return toast('先打开项目');
  if (!state.board.length) return toast('没有镜头');
  await ensureLibrary();
  let done = 0;
  for (let i = 0; i < state.board.length; i++) {
    $('boardMsg').textContent = `生成中 ${i + 1}/${state.board.length}…`;
    const res = await genShot(state.board[i]);
    if (res.ok) {
      done++;
      renderBoard();
    }
  }
  $('boardMsg').textContent = `完成：${done}/${state.board.length} 张`;
  toast('逐镜生图完成');
}

async function exportPrompts() {
  if (!state.current) return toast('先打开项目');
  if (!state.board.length) return toast('没有镜头');
  const md = state.board
    .map((r) => `## 镜 ${r.no} · ${r.shotSize || ''}\n\n${r.prompt || r.visual || ''}\n`)
    .join('\n');
  await api.writeText(state.current.id, 'prompts.md', md);
  toast('已导出 prompts.md 到项目目录');
}

function addShot() {
  if (!state.current) return toast('先打开项目');
  const no = state.board.length ? Math.max(...state.board.map((r) => r.no)) + 1 : 1;
  state.board.push(normalizeShot({ no, seconds: 2 }, state.board.length));
  renderBoard();
  scheduleBoardSave();
}

/* ── 角色与场景库 ── */
const LIB_TYPE = { character: '角色', scene: '场景', prop: '道具' };

async function loadLibraryPage() {
  if (!state.current) {
    $('libMeta').textContent = '先在「项目」里打开一个项目';
    state.library = [];
    renderLibrary();
    return;
  }
  await ensureLibrary();
  renderLibrary();
}

function saveLibrary(silent) {
  if (!state.current) return;
  api.writeText(state.current.id, 'library.json', JSON.stringify(state.library, null, 2));
  if (!silent) toast('已保存');
}

function renderLibrary() {
  const grid = $('libGrid');
  grid.innerHTML = '';
  $('libMeta').textContent = state.current
    ? `${state.current.name} · ${state.library.length} 条资产（生图时自动带角色锚点）`
    : '先在「项目」里打开一个项目';

  if (!state.current) {
    grid.appendChild(ui.empty({
      title: '先在「项目」里打开一个项目',
      desc: '角色与场景锚点按项目保存，生图时自动带上',
      action: { label: '打开项目', primary: true, onClick: () => go('projects') },
    }));
    return;
  }
  if (!state.library.length) {
    grid.innerHTML = '';
    grid.appendChild(ui.empty({
      illu: 'empty-roles',
      title: '还没有角色/场景，点右上按钮新建',
      desc: '锚点写清外观与空间，跨镜才不撞脸',
      action: { label: '新建角色', primary: true, onClick: () => $('libAddChar').click() },
    }));
    return;
  }

  state.library.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'lib-card';

    const head = document.createElement('div');
    head.className = 'lc-head';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = LIB_TYPE[item.type] || '资产';
    const name = document.createElement('input');
    name.className = 'lc-name';
    name.value = item.name || '';
    name.placeholder = '名称';
    name.addEventListener('input', () => {
      item.name = name.value;
      saveLibrary(true);
    });
    const del = document.createElement('button');
    del.className = 'lc-del';
    del.textContent = '删除';
    del.onclick = () => {
      state.library = state.library.filter((it) => it !== item);
      renderLibrary();
      saveLibrary(true);
    };
    head.append(tag, name, del);

    const body = document.createElement('div');
    body.className = 'lc-body';
    const thumb = document.createElement('div');
    thumb.className = 'lc-thumb';
    thumb.title = '点击生成参考图';
    if (item.image) {
      const img = document.createElement('img');
      img.src = item.image;
      img.alt = '';
      thumb.appendChild(img);
    } else {
      thumb.textContent = '生成参考图';
    }
    const anchor = document.createElement('textarea');
    anchor.className = 'lc-anchor';
    anchor.placeholder =
      item.type === 'character'
        ? '外观锚点：年龄、脸型、发型、服装形制、记忆点（生图时自动拼接）'
        : '空间/道具锚点：年代、材质、色调、关键细节';
    anchor.value = item.anchor || '';
    anchor.addEventListener('input', () => {
      item.anchor = anchor.value;
      saveLibrary(true);
    });
    body.append(thumb, anchor);

    const ops = document.createElement('div');
    ops.className = 'lc-ops';
    const pick = document.createElement('button');
    pick.className = 'btn';
    pick.textContent = '导入参考图';
    pick.onclick = async () => {
      const picked = await api.importLibraryImage(state.current.id);
      if (picked && picked.path) {
        item.image = picked.path;
        renderLibrary();
        saveLibrary(true);
      }
    };
    const gen = document.createElement('button');
    gen.className = 'btn';
    gen.textContent = '生成参考图';
    gen.onclick = async () => {
      const label = LIB_TYPE[item.type] || '资产';
      const prompt =
        item.type === 'character'
          ? `${item.name} 角色定妆照，正面半身，纯色背景，${item.anchor || ''}`
          : `${item.name} 概念图，${item.anchor || ''}`;
      toast('生成中…');
      const res = await api.generate({ id: state.current.id, prompt, size: '1024x1024' });
      if (res.ok) {
        item.image = res.path;
        renderLibrary();
        saveLibrary(true);
        toast(label + '参考图已生成');
      } else {
        toast('生成失败：' + (res.error || '未知错误'));
      }
    };
    ops.append(pick, gen);

    thumb.onclick = gen.onclick;
    card.append(head, body, ops);
    grid.appendChild(card);
  });
}

function addLibraryItem(type) {
  if (!state.current) return toast('先打开项目');
  state.library.push({
    id: 'l' + Date.now(),
    type,
    name: type === 'character' ? '新角色' : type === 'scene' ? '新场景' : '新道具',
    anchor: '',
    image: '',
  });
  renderLibrary();
  saveLibrary(true);
}

/* ── 扩展接入 ── */
const IG_TYPE = { http: 'HTTP', cli: 'CLI', mcp: 'MCP' };

const IG_PRESETS = [
  {
    name: '小云雀 CLI', type: 'cli', use: '调小云雀 CLI 出营销成片 / 短剧',
    hint: '填小云雀 CLI 的可执行文件名或完整路径（如 xyq、pippit-tool-cli，以你本机实际为准）',
  },
  {
    name: '小云雀 MCP', type: 'mcp', use: '接小云雀 MCP 服务做素材与成片',
    hint: '填 MCP 启动命令与参数，例如 npx -y <包名> 或本地 xxx-mcp.exe',
  },
  {
    name: '即梦 CLI', type: 'cli', use: '调即梦 CLI 批量出图 / 出视频',
    hint: '填即梦 CLI 命令或脚本路径',
  },
  {
    name: '即梦 MCP', type: 'mcp', use: '接即梦 MCP 服务生成素材',
    hint: '填即梦 MCP 启动命令',
  },
  {
    name: 'libutv CLI', type: 'cli', use: '调 libutv 命令行工具',
    hint: '名称待确认：填你本机 libutv 的命令或路径',
  },
  {
    name: 'libutv MCP', type: 'mcp', use: '接 libutv MCP 服务',
    hint: '填 libutv MCP 启动命令',
  },
];

const IG_HINT_GENERIC = 'CLI 需填命令；MCP 留空运行 = 列出工具';

function igPresetOf(item) {
  if (!item) return null;
  const name = String(item.name || '').trim();
  return IG_PRESETS.find((preset) => preset.type === item.type && preset.name === name) || null;
}

function igHintOf(item) {
  const preset = igPresetOf(item);
  if (preset) return preset.hint;
  if (item.type === 'http') return 'HTTP 接口：URL 支持 {{input}}，Headers / Body 填 JSON';
  return IG_HINT_GENERIC;
}

function renderIgTemplates() {
  const box = $('igTemplates');
  if (!box) return;
  box.innerHTML = '';
  IG_PRESETS.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ig-tpl';
    btn.title = preset.hint;
    const name = document.createElement('div');
    name.className = 'ig-tpl-name';
    name.textContent = preset.name;
    const tag = document.createElement('span');
    tag.className = 'ig-tpl-tag';
    tag.textContent = preset.type === 'mcp' ? 'MCP' : 'CLI';
    name.appendChild(tag);
    const use = document.createElement('div');
    use.className = 'ig-tpl-use';
    use.textContent = preset.use;
    btn.append(name, use);
    btn.onclick = () => addIntegrationFromTemplate(preset);
    box.appendChild(btn);
  });
}

/* ── AI 助手插件清单 ──
   清单与状态由主进程 assistant/plugins.ts 给出，这里只负责渲染与「添加」跳转，
   不在渲染层另算一套状态，避免两处判定不一致。 */
/* 品牌图标取自公开图标库的官方单色路径（simple-icons / thesvg / icon-park-outline / arcticons / iconoir），
   没有公开标志的本地工具用自绘线性图标；全部内联，不引外部图片资源。 */
const IG_PLUGIN_ICONS = {
  screen: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/></g>' },
  // 百度网盘：arcticons:baidu-netdisk
  cloud: { viewBox: '0 0 48 48', body: '<g fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.81" cy="29.904" r="9.307"/><circle cx="26.441" cy="17.321" r="8.532"/><path d="m21.14 35.639l11.161-12.117c3.288-3.568 12.447-1.495 12.447 5.863c0 9.826-8.692 13.045-15.019 4.747m-4.597-20.767c-2.054 1.236-3.8 2.713-2.62 6.675"/></g>' },
  // Blender：simple-icons:blender
  cube: { viewBox: '0 0 24 24', body: '<path fill="currentColor" d="M12.51 13.214c.046-.8.438-1.506 1.03-2.006a3.42 3.42 0 0 1 2.212-.79c.85 0 1.631.3 2.211.79c.592.5.983 1.206 1.028 2.005c.045.823-.285 1.586-.865 2.153a3.4 3.4 0 0 1-2.374.938a3.4 3.4 0 0 1-2.376-.938c-.58-.567-.91-1.33-.865-2.152M7.35 14.831c.006.314.106.922.256 1.398a7.4 7.4 0 0 0 1.593 2.757a8.2 8.2 0 0 0 2.787 2.001a8.95 8.95 0 0 0 3.66.76a9 9 0 0 0 3.657-.772a8.3 8.3 0 0 0 2.785-2.01a7.4 7.4 0 0 0 1.592-2.762a7 7 0 0 0 .25-3.074a7.1 7.1 0 0 0-1.016-2.779a7.8 7.8 0 0 0-1.852-2.043h.002L13.566 2.55l-.02-.015c-.492-.378-1.319-.376-1.86.002c-.547.382-.609 1.015-.123 1.415l-.001.001l3.126 2.543l-9.53.01h-.013c-.788.001-1.545.518-1.695 1.172c-.154.665.38 1.217 1.2 1.22V8.9l4.83-.01l-8.62 6.617l-.034.025c-.813.622-1.075 1.658-.563 2.313c.52.667 1.625.668 2.447.004L7.414 14s-.069.52-.063.831zm12.09 1.741c-.97.988-2.326 1.548-3.795 1.55c-1.47.004-2.827-.552-3.797-1.538a4.5 4.5 0 0 1-1.036-1.622a4.28 4.28 0 0 1 .282-3.519a4.7 4.7 0 0 1 1.153-1.371c.942-.768 2.141-1.183 3.396-1.185c1.256-.002 2.455.41 3.398 1.175c.48.391.87.854 1.152 1.367a4.3 4.3 0 0 1 .522 1.706a4.2 4.2 0 0 1-.239 1.811a4.5 4.5 0 0 1-1.035 1.626"/>' },
  // ComfyUI：thesvg:comfyui
  node: { viewBox: '0 0 24 24', body: '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M5.485 23.76c-.568 0-1.026-.207-1.325-.598c-.307-.402-.387-.964-.22-1.54l.672-2.315a.6.6 0 0 0-.1-.536a.62.62 0 0 0-.494-.243H2.085c-.568 0-1.026-.207-1.325-.598c-.307-.403-.387-.964-.22-1.54l2.31-7.917l.255-.87c.343-1.18 1.592-2.14 2.786-2.14h2.313c.276 0 .519-.18.595-.442l.764-2.633C9.906 1.208 11.155.249 12.35.249l4.945-.008h3.62c.568 0 1.027.206 1.325.597c.307.402.387.964.22 1.54l-1.035 3.566c-.343 1.178-1.593 2.137-2.787 2.137l-4.956.01H11.37a.62.62 0 0 0-.594.441l-1.928 6.604a.6.6 0 0 0 .1.537c.118.153.3.243.495.243l3.275-.006h3.61c.568 0 1.026.206 1.325.598c.307.402.387.964.22 1.54l-1.036 3.565c-.342 1.179-1.592 2.138-2.786 2.138l-4.957.01h-3.61z"/>' },
  // 飞书：icon-park-outline:lark
  plane: { viewBox: '0 0 48 48', body: '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M41.072 5.994L3.31 16.52l9.075 9.294l8.414.146l9.683-9.44q-.384-.787-.384-1.318c0-.794.311-1.422.796-1.868q1.244-1.145 2.994-.342zm1.03.734L31.578 44.49l-9.294-9.075L22.137 27l9.375-9.518a2.54 2.54 0 0 0 1.664.495c.902-.05 1.485-.596 1.759-.917a2.35 2.35 0 0 0 .567-1.649a2.57 2.57 0 0 0-.52-1.464z"/>' },
  // GitHub：simple-icons:github
  branch: { viewBox: '0 0 24 24', body: '<path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12c0 5.303 3.438 9.8 8.205 11.385c.6.113.82-.258.82-.577c0-.285-.01-1.04-.015-2.04c-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729c1.205.084 1.838 1.236 1.838 1.236c1.07 1.835 2.809 1.305 3.495.998c.108-.776.417-1.305.76-1.605c-2.665-.3-5.466-1.332-5.466-5.93c0-1.31.465-2.38 1.235-3.22c-.135-.303-.54-1.523.105-3.176c0 0 1.005-.322 3.3 1.23c.96-.267 1.98-.399 3-.405c1.02.006 2.04.138 3 .405c2.28-1.552 3.285-1.23 3.285-1.23c.645 1.653.24 2.873.12 3.176c.765.84 1.23 1.91 1.23 3.22c0 4.61-2.805 5.625-5.475 5.92c.42.36.81 1.096.81 2.22c0 1.606-.015 2.896-.015 3.286c0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>' },
  // Notion：simple-icons:notion
  book: { viewBox: '0 0 24 24', body: '<path fill="currentColor" d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514c-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233l4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632"/>' },
  // OpenCLI：无公开标志，线性终端图标
  terminal: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12.5 15H17"/></g>' },
  // 小云雀：无公开标志，线性雀形图标
  bird: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M19 7.5c0 4.4-3.5 8-8 8a6.7 6.7 0 0 1-5-2.2a5.2 5.2 0 0 0 5.4-2a3.6 3.6 0 0 1-2.9-1.5c.9.2 1.6 0 2.1-.3a3.4 3.4 0 0 1-2.3-3.3a9 9 0 0 0 6.4 2a3.4 3.4 0 0 1 3-2.4l1.6.1l-1.3 1.6Z"/></g>' },
  // libTV：无公开标志，线性胶片图标
  film: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7.5 4v16M16.5 4v16M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21"/></g>' },
  // TapNow：无公开标志，线性手势图标
  hand: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11.5V6a1.5 1.5 0 0 1 3 0v5M12 11V4.5a1.5 1.5 0 0 1 3 0V11M15 11V7a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7h-1a6 6 0 0 1-4.4-1.9L4 17a1.6 1.6 0 0 1 2.4-2.1L9 17.5V11.5Z"/></g>' },
  // DaVinci Resolve：simple-icons:davinciresolve
  aperture: { viewBox: '0 0 24 24', body: '<path fill="currentColor" d="M17.621 0L5.977.004c-1.37 0-2.756.345-3.762 1.11a4.9 4.9 0 0 0-1.61 2.003C.233 3.93 0 5.02 0 5.951l.012 12.2c.002 1.604.479 3.057 1.461 4.112c.984 1.056 2.462 1.683 4.331 1.691L16.856 24c1.26.005 3.095-.036 4.303-.714c1.075-.605 2.025-1.556 2.497-2.984c.278-.84.345-2.084.344-3.147l-.021-11.13c-.002-.888-.15-2.023-.547-2.934c-.425-.976-1.181-1.815-2.322-2.425C20.353.26 19.123 0 17.622 0zm0 .93c1.378 0 2.538.295 3.04.565c.977.523 1.544 1.166 1.889 1.96c.315.721.47 1.793.473 2.572l.018 11.13c.002 1.013-.097 2.257-.298 2.86c-.396 1.202-1.146 1.946-2.063 2.462c-.814.457-2.612.593-3.82.588l-11.05-.044c-1.657-.007-2.832-.534-3.626-1.386c-.792-.851-1.212-2.06-1.212-3.485L.999 5.95c0-.829.196-1.827.474-2.437c.345-.757.75-1.207 1.365-1.674C3.585 1.27 4.868.97 6.08.97zm-5.66 3.423c-1.976.089-3.204 1.658-3.214 3.29c.019 1.443 1.635 3.481 2.884 4.53c.12.099.154.109.33.18c.062.025.198-.047.327-.135c.36-.245.993-.947 1.648-1.738a7.7 7.7 0 0 0 1.031-1.683c.409-.89.261-1.599.235-1.888a4 4 0 0 0-.99-1.692a3.36 3.36 0 0 0-2.251-.864m4.172 7.922a10.2 10.2 0 0 0-3.244.61c-.15.058-.26.1-.374.17c-.057.036-.11.135-.105.292c.017.433.29 1.278.624 2.27c.384 1.135 1.066 2.27 1.844 2.74a3.23 3.23 0 0 0 2.53.342c.832-.243 1.595-.868 1.962-1.546c.986-1.818.19-3.548-1.121-4.417c-.447-.296-1.133-.445-1.89-.46zm-8.432.038a6 6 0 0 0-.752.047c-.596.078-.932.273-1.29.51a3.18 3.18 0 0 0-1.365 1.979c-.075.552-.086 1.053.033 1.507c.433 1.389 1.326 2.222 2.847 2.452c.636.028 1.37-.063 1.99-.45c1.269-.782 2.08-3.17 2.412-4.742c.053-.176.035-.357-.013-.42c-.005-.067-.044-.113-.19-.183c-.398-.192-1.32-.417-2.375-.6a7.7 7.7 0 0 0-1.297-.1"/>' },
  // After Effects：iconoir:adobe-after-effects
  layers: { viewBox: '0 0 24 24', body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 7v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4"/><path d="M14 13v-1a2 2 0 1 1 4 0v1zm0 0v1a2 2 0 0 0 2 2h1.5M6 16l1.125-3M12 16l-1.125-3m-3.75 0L9 8l1.875 5m-3.75 0h3.75"/></g>' },
};

const IG_PLUGIN_STATE_TEXT = { ready: '使用', 'needs-setup': '添加', unavailable: '不可用' };
const IG_PLUGIN_GROUP_TEXT = { computer: '电脑', plugin: '插件' };

function igPluginIcon(key) {
  const icon = IG_PLUGIN_ICONS[key] || IG_PLUGIN_ICONS.screen;
  const wrap = document.createElement('div');
  wrap.className = 'ig-plugin-ico';
  wrap.innerHTML = `<svg viewBox="${icon.viewBox}" aria-hidden="true">${icon.body}</svg>`;
  return wrap;
}

/** 渲染清单；数据来自 state.info.assistantPlugins（主进程判定），缺失时先不画，避免闪空卡 */
function renderAssistantPlugins() {
  const grid = $('igPluginsGrid');
  if (!grid) return;
  const list = (state.info && Array.isArray(state.info.assistantPlugins)) ? state.info.assistantPlugins : [];
  grid.innerHTML = '';
  if (!list.length) return;

  list.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'ig-plugin';
    card.dataset.state = item.state || 'needs-setup';
    card.dataset.plugin = item.id;
    card.appendChild(igPluginIcon(item.icon));

    const main = document.createElement('div');
    main.className = 'ig-plugin-main';
    const name = document.createElement('div');
    name.className = 'ig-plugin-name';
    const label = document.createElement('span');
    label.textContent = item.name;
    const group = document.createElement('i');
    group.className = 'ig-plugin-group';
    group.textContent = IG_PLUGIN_GROUP_TEXT[item.group] || '插件';
    name.append(label, group);
    const desc = document.createElement('div');
    desc.className = 'ig-plugin-desc';
    desc.textContent = item.description || '';
    desc.title = item.detail || '';
    main.append(name, desc);
    card.appendChild(main);

    const state = document.createElement('button');
    state.type = 'button';
    state.className = 'ig-plugin-state';
    state.textContent = IG_PLUGIN_STATE_TEXT[item.state] || '添加';
    state.title = item.detail || '';
    state.disabled = item.state === 'unavailable';
    state.onclick = () => onPluginStateClick(item);
    card.appendChild(state);

    grid.appendChild(card);
  });
}

let igPluginTimer = 0;
/** 集成条目改动后重算状态：拉一次 info 再重绘，避免只改本地状态导致与主进程不一致 */
function schedulePluginStatusRefresh() {
  clearTimeout(igPluginTimer);
  igPluginTimer = setTimeout(async () => {
    try {
      state.info = await api.info();
    } catch (err) {
      return;
    }
    renderAssistantPlugins();
  }, 500);
}

async function onPluginStateClick(item) {
  if (item.state === 'ready') {
    toast(`「${item.name}」已就绪，在 AI 助手里 @ 引用即可调用`);
    return;
  }
  if (item.settingsPage === 'comfy') {
    await openSettings();
    switchSettingsPage('comfy');
    return;
  }
  if (item.settingsPage === 'mcp') {
    go('mcp');
    toast(`在 MCP 服务里添加「${item.name}」并保存`);
    return;
  }
  // 扩展接入：建一条同 id 的条目，填好命令后即变为可用
  go('integrations');
  await loadIntegrations();
  const exists = (state.integrations || []).find((it) => it.id === item.id);
  if (exists) {
    highlightIntegration(exists);
    toast(`「${item.name}」已有条目，补全命令即可`);
    return;
  }
  const entry = {
    id: item.id,
    name: item.name,
    type: 'cli',
    method: 'POST',
    url: '',
    headers: '',
    body: '',
    command: '',
    args: '{{input}}',
    cwd: '',
  };
  state.integrations.push(entry);
  renderIntegrations();
  saveIntegrations();
  highlightIntegration(entry);
  toast(`已建「${item.name}」条目，填上命令即可用`);
}

/** 接入本机工具：探测 → 幂等合并进 integrations → 重绘 */
async function connectLocalTools() {
  const btn = $('igPluginsDetect');
  if (btn) btn.disabled = true;
  try {
    const probes = await api.detectLocalTools();
    const list = Array.isArray(probes) ? probes : [];
    const found = list.filter((probe) => probe && probe.path);
    if (!Array.isArray(state.integrations)) state.integrations = [];
    found.forEach((probe) => {
      const exists = state.integrations.find((it) => it.id === probe.id);
      if (exists) {
        exists.type = 'cli';
        exists.command = probe.path;
        if (!exists.args) exists.args = probe.args || '{{input}}';
        return;
      }
      state.integrations.push({
        id: probe.id,
        name: probe.name,
        type: 'cli',
        method: 'POST',
        url: '',
        headers: '',
        body: '',
        command: probe.path,
        args: probe.args || '{{input}}',
        cwd: '',
      });
    });
    if (found.length) {
      saveIntegrations();
      renderIntegrations();
    }
    const missing = list.filter((probe) => probe && !probe.path);
    if (!found.length) {
      toast(missing.length ? missing[0].hint : '没探测到可接入的本机工具');
    } else {
      toast(`已接入 ${found.length} 个本机工具${missing.length ? '，另有 ' + missing.length + ' 个需手动填路径' : ''}`);
    }
    await refreshAssistantPlugins();
    if (missing.length) {
      const out = $('igOut');
      out.classList.add('show');
      out.textContent += missing.map((probe) => probe.hint).join('\n') + '\n';
    }
  } catch (err) {
    toast('探测失败：' + (err && err.message ? err.message : String(err)));
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 从主进程重新取一次清单状态 */
async function refreshAssistantPlugins() {
  try {
    state.info = await api.info();
  } catch (err) {
    // 读不到就保留上一次渲染，不清空
    return;
  }
  renderAssistantPlugins();
}

function highlightIntegration(target) {
  const items = state.integrations || [];
  const index = items.indexOf(target);
  const grid = $('igGrid');
  const card = index >= 0 && grid ? grid.children[index] : null;
  if (!card || !card.classList.contains('ig-card')) return;
  card.classList.add('ig-hl');
  card.scrollIntoView({ block: 'nearest' });
  setTimeout(() => card.classList.remove('ig-hl'), 1600);
}

function addIntegrationFromTemplate(preset) {
  if (!Array.isArray(state.integrations)) state.integrations = [];
  const exists = state.integrations.find((item) => igPresetOf(item) === preset);
  if (exists) {
    toast('已添加过');
    highlightIntegration(exists);
    return;
  }
  const item = {
    id: 'ig' + Date.now(),
    name: preset.name,
    type: preset.type,
    method: 'POST',
    url: '',
    headers: '',
    body: '',
    command: '',
    args: preset.type === 'cli' ? '{{input}}' : '',
    cwd: '',
  };
  state.integrations.push(item);
  renderIntegrations();
  saveIntegrations();
  highlightIntegration(item);
}

async function loadIntegrations() {
  try {
    state.integrations = await api.integrationsList();
  } catch (err) {
    state.integrations = [];
  }
  renderIntegrations();
  // 清单状态依赖 integrations，这里一并重绘，避免进页面看到旧状态
  if (state.info) renderAssistantPlugins();
}

function saveIntegrations() {
  api.integrationsSave(state.integrations || []);
  schedulePluginStatusRefresh();
}

function igInput(card, label, value, placeholder, onChange) {
  const row = document.createElement('div');
  row.className = 'ig-row';
  const tag = document.createElement('span');
  tag.className = 'ig-label';
  tag.textContent = label;
  const input = document.createElement('input');
  input.className = 'mini-input';
  input.value = value || '';
  input.placeholder = placeholder || '';
  input.addEventListener('input', () => {
    onChange(input.value);
    saveIntegrations();
  });
  row.append(tag, input);
  card.appendChild(row);
  return input;
}

function igText(card, label, value, placeholder, onChange) {
  const row = document.createElement('div');
  row.className = 'ig-row';
  const tag = document.createElement('span');
  tag.className = 'ig-label';
  tag.textContent = label;
  const area = document.createElement('textarea');
  area.style.flex = '1';
  area.style.minWidth = '0';
  area.value = value || '';
  area.placeholder = placeholder || '';
  area.addEventListener('input', () => {
    onChange(area.value);
    saveIntegrations();
  });
  row.appendChild(tag);
  row.appendChild(area);
  card.appendChild(row);
  return area;
}

function igMethod(card, item) {
  const row = document.createElement('div');
  row.className = 'ig-row';
  const tag = document.createElement('span');
  tag.className = 'ig-label';
  tag.textContent = '方法';
  const select = document.createElement('select');
  select.className = 'mini-input';
  select.style.flex = '1';
  ['GET', 'POST', 'PUT', 'DELETE'].forEach((method) => {
    const option = document.createElement('option');
    option.value = method;
    option.textContent = method;
    select.appendChild(option);
  });
  select.value = item.method || 'POST';
  select.onchange = () => {
    item.method = select.value;
    saveIntegrations();
  };
  row.append(tag, select);
  card.appendChild(row);
}

function renderIntegrations() {
  const grid = $('igGrid');
  grid.innerHTML = '';
  const items = state.integrations || [];
  if (!items.length) {
    grid.appendChild(ui.empty({
      illu: 'empty-ext',
      title: '还没有扩展，点右上新建：HTTP API / CLI / MCP',
      desc: '三种接入都能直接在页内运行，结果留在下方输出区',
      action: { label: '新建 HTTP API', primary: true, onClick: () => $('igAddHttp').click() },
    }));
    return;
  }

  items.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'ig-card';

    const head = document.createElement('div');
    head.className = 'lc-head';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = IG_TYPE[item.type] || '?';
    const name = document.createElement('input');
    name.className = 'lc-name';
    name.value = item.name || '';
    name.placeholder = '名称';
    name.addEventListener('input', () => {
      item.name = name.value;
      saveIntegrations();
    });
    const del = document.createElement('button');
    del.className = 'lc-del';
    del.textContent = '删除';
    del.onclick = () => {
      state.integrations = state.integrations.filter((it) => it !== item);
      renderIntegrations();
      saveIntegrations();
    };
    head.append(tag, name, del);
    card.appendChild(head);

    const hint = document.createElement('div');
    hint.className = 'ig-hint';
    hint.textContent = igHintOf(item);
    card.appendChild(hint);

    if (item.type === 'http') {
      igMethod(card, item);
      igInput(card, 'URL', item.url, 'https://api.example.com/run（支持 {{input}}）', (v) => (item.url = v));
      igText(card, 'Headers', item.headers, '{"Authorization":"Bearer xxx"}', (v) => (item.headers = v));
      igText(card, 'Body', item.body, '{"prompt":"{{input}}"}', (v) => (item.body = v));
    } else {
      igInput(card, '命令', item.command, 'python / node / npx / 可执行文件路径', (v) => (item.command = v));
      igInput(card, '参数', item.args, '例如 -y "{{input}}"', (v) => (item.args = v));
      if (item.type === 'cli') {
        igInput(card, '目录', item.cwd, '工作目录（可选）', (v) => (item.cwd = v));
      }
    }

    const input = document.createElement('textarea');
    input.className = 'ig-input';
    input.placeholder =
      item.type === 'mcp'
        ? '留空 = 列出工具；或 {"tool":"名称","arguments":{...}}'
        : '运行输入：替换 {{input}}，CLI 无占位符时写入 stdin';
    card.appendChild(input);

    const ops = document.createElement('div');
    ops.className = 'ig-ops';
    const run = document.createElement('button');
    run.className = 'btn primary';
    run.textContent = '运行';
    const stat = document.createElement('span');
    stat.className = 'ig-stat';
    run.onclick = async () => {
      const out = $('igOut');
      out.classList.add('show');
      out.textContent = `▶ ${item.name || item.type}\n`;
      stat.textContent = '运行中…';
      run.disabled = true;
      try {
        const res = await api.integrationRun(item.id, input.value);
        out.textContent += `\n[${res.ok ? '成功' : '失败'}]\n`;
        out.scrollTop = out.scrollHeight;
        stat.textContent = res.ok ? '成功' : '失败';
      } catch (err) {
        out.textContent += '\n出错：' + (err && err.message ? err.message : String(err));
        stat.textContent = '出错';
      } finally {
        run.disabled = false;
      }
    };
    ops.append(run, stat);
    card.appendChild(ops);
    grid.appendChild(card);
  });
}

function addIntegration(type) {
  state.integrations.push({
    id: 'ig' + Date.now(),
    name: type === 'http' ? '新接口' : type === 'cli' ? '新命令' : '新 MCP',
    type,
    method: 'POST',
    url: '',
    headers: '',
    body: '',
    command: '',
    args: '',
    cwd: '',
  });
  renderIntegrations();
  saveIntegrations();
}

/* ── 音频与字幕 ── */
const audioState = { voices: [], langs: [], ttsPath: '', ttsName: '', asrFile: '', asrRaw: '', asrPath: '', asrName: '' };
const DEFAULT_TTS_VOICE = 'zh-CN-XiaoxiaoNeural';
const TTS_LANG_ORDER = ['普通话', '东北话', '陕西话', '粤语', '台湾国语', '英语', '哈萨克语', '蒙古语', '朝鲜语'];
const TTS_LANG_OTHER = '其他语言';

function ttsLangLabel(voice) {
  const label = (voice && voice.langLabel) || (voice && voice.locale) || '';
  if (!label) return TTS_LANG_OTHER;
  return TTS_LANG_ORDER.includes(label) ? label : TTS_LANG_OTHER;
}

function countVoiceLangs(voices) {
  const map = new Map();
  (voices || []).forEach((voice) => {
    const label = ttsLangLabel(voice);
    map.set(label, (map.get(label) || 0) + 1);
  });
  const list = [];
  map.forEach((count, key) => {
    list.push({
      locale: key,
      label: key,
      count,
    });
  });
  return list;
}

async function fetchTtsVoices(refresh) {
  const fn = refresh ? api.ttsVoicesRefresh : api.ttsVoices;
  if (typeof fn !== 'function') throw new Error(refresh ? '当前版本不支持刷新音色' : '当前版本不支持读取音色');
  const data = await fn();
  if (Array.isArray(data)) return { voices: data, langs: countVoiceLangs(data), source: 'builtin', updatedAt: '' };
  return {
    voices: Array.isArray(data && data.voices) ? data.voices : [],
    langs: Array.isArray(data && data.langs) ? data.langs : [],
    source: (data && data.source) || 'builtin',
    updatedAt: (data && data.updatedAt) || '',
  };
}

function renderTtsLangFilter() {
  const select = $('ttsLang');
  if (!select) return;
  const previous = select.value || 'all';
  select.innerHTML = '';
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = '全部语言';
  select.appendChild(all);
  TTS_LANG_ORDER.forEach((label) => {
    const exists = (audioState.voices || []).some((voice) => ttsLangLabel(voice) === label);
    if (!exists) return;
    const opt = document.createElement('option');
    opt.value = label;
    opt.textContent = label;
    select.appendChild(opt);
  });
  if ((audioState.voices || []).some((voice) => ttsLangLabel(voice) === TTS_LANG_OTHER)) {
    const other = document.createElement('option');
    other.value = TTS_LANG_OTHER;
    other.textContent = TTS_LANG_OTHER;
    select.appendChild(other);
  }
  const cloud = document.createElement('option');
  cloud.value = 'ug';
  cloud.textContent = '维吾尔语（需云端）';
  cloud.dataset.cloud = '1';
  select.appendChild(cloud);
  const kept = Array.from(select.options).some((opt) => opt.value === previous);
  select.value = kept ? previous : 'all';
}

function renderTtsVoices() {
  const select = $('ttsVoice');
  if (!select) return;
  const filter = $('ttsLang') ? $('ttsLang').value : 'all';
  const previous = select.value;
  select.innerHTML = '';
  const groups = new Map();
  (audioState.voices || []).forEach((voice) => {
    const label = ttsLangLabel(voice);
    if (filter && filter !== 'all' && label !== filter) return;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(voice);
  });
  const ordered = [];
  TTS_LANG_ORDER.forEach((label) => {
    if (groups.has(label)) {
      ordered.push([label, groups.get(label)]);
      groups.delete(label);
    }
  });
  groups.forEach((list, label) => ordered.push([label, list]));
  ordered.forEach((pair) => {
    const group = document.createElement('optgroup');
    group.label = pair[0];
    pair[1].forEach((voice) => {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.name;
      group.appendChild(option);
    });
    select.appendChild(group);
  });
  const hasPrevious = Array.from(select.options).some((opt) => opt.value === previous);
  const hasDefault = Array.from(select.options).some((opt) => opt.value === DEFAULT_TTS_VOICE);
  if (hasPrevious) select.value = previous;
  else if (hasDefault) select.value = DEFAULT_TTS_VOICE;
}

async function loadAudioPage() {
  $('audioMeta').textContent = state.current
    ? `${state.current.name} · 结果保存到项目`
    : '未打开项目：结果暂存到全局目录';
  if (!audioState.voices.length) {
    try {
      const data = await fetchTtsVoices(false);
      audioState.voices = data.voices;
      audioState.langs = data.langs;
    } catch (err) {
      audioState.voices = [];
      audioState.langs = [];
      $('ttsStatus').textContent = '音色读取失败：' + errText(err);
    }
  }
  renderTtsLangFilter();
  renderTtsVoices();
  renderMusicSection();
  ensureMusicPresets();
}

if ($('ttsLang')) {
  $('ttsLang').onchange = () => {
    if ($('ttsLang').value === 'ug') {
      $('ttsLang').value = 'all';
      renderTtsVoices();
      $('ttsStatus').textContent = '本地 Edge 暂不提供维语，请用设置里的云端 TTS';
      toast('本地 Edge 暂不提供维语，请用设置里的云端 TTS');
      return;
    }
    renderTtsVoices();
  };
}
if ($('ttsRefresh')) {
  $('ttsRefresh').onclick = async () => {
    $('ttsRefresh').disabled = true;
    $('ttsStatus').textContent = '正在刷新音色目录…';
    try {
      const data = await fetchTtsVoices(true);
      audioState.voices = data.voices;
      audioState.langs = data.langs;
      renderTtsLangFilter();
      renderTtsVoices();
      $('ttsStatus').textContent = `音色已刷新：${data.voices.length} 个（来源：${data.source === 'edge' ? '在线目录' : '内置兜底'}）`;
    } catch (err) {
      $('ttsStatus').textContent = '音色刷新失败：' + errText(err);
    } finally {
      $('ttsRefresh').disabled = false;
    }
  };
}

async function runTts() {
  const text = $('ttsText').value.trim();
  if (!text) return toast('先写台词或旁白');
  $('ttsRun').disabled = true;
  $('ttsStatus').textContent = '生成中…';
  const res = await api.ttsSpeak({
    projectId: state.current ? state.current.id : undefined,
    text,
    voice: $('ttsVoice').value,
    rate: $('ttsRate').value,
  });
  $('ttsRun').disabled = false;
  if (res.ok) {
    audioState.ttsPath = res.raw;
    audioState.ttsName = res.name;
    const player = $('ttsPlayer');
    player.src = res.path;
    player.style.display = 'block';
    player.play().catch(() => {});
    $('ttsStatus').textContent = '已生成：' + res.name;
    $('ttsUse').disabled = false;
  } else {
    $('ttsStatus').textContent = '失败：' + res.error;
  }
}

async function pickAsrFile() {
  const picked = await api.pickMedia('av');
  if (!picked) return;
  audioState.asrFile = picked.path;
  $('asrFile').textContent = '已选择：' + picked.name;
  $('asrRun').disabled = false;
}

async function runAsr() {
  if (!audioState.asrFile) return toast('先选择视频或音频');
  $('asrRun').disabled = true;
  $('asrStatus').textContent = '识别中…首次会下载模型';
  const res = await api.asrRun({
    projectId: state.current ? state.current.id : undefined,
    file: audioState.asrFile,
    model: $('asrModel').value,
    language: $('asrLang').value,
  });
  $('asrRun').disabled = false;
  if (res.ok) {
    audioState.asrRaw = res.raw;
    audioState.asrName = res.name;
    audioState.asrPath = res.path;
    $('asrSrt').value = res.srt || '';
    $('asrStatus').textContent = '识别完成：' + res.name;
    $('asrSave').disabled = false;
    $('asrUse').disabled = false;
  } else {
    $('asrStatus').textContent = '失败：' + res.error;
  }
}

async function saveAsr() {
  if (!state.current) return toast('先打开项目');
  await api.writeText(state.current.id, 'subtitles.srt', $('asrSrt').value);
  toast('已保存到项目 subtitles.srt');
}

/* ── 旧助手调用兼容：消息状态统一由 assistant.js 管理 ── */
function agentAppend(role, text) {
  return window.mcodexAssistant && window.mcodexAssistant.legacyAppend(role, text);
}

function agentLog(text) {
  if (window.mcodexAssistant) window.mcodexAssistant.legacyLog(text);
}

function updateAgentCtx() {
  if (window.mcodexAssistant) window.mcodexAssistant.updateContext();
}

async function agentSend() {
  if (!window.mcodexAssistant) return toast('助手尚未就绪，请稍后重试');
  return window.mcodexAssistant.send();
}

async function hermesRun(intent) {
  if (!window.mcodexAssistant) return toast('助手尚未就绪，请稍后重试');
  return window.mcodexAssistant.runHermes(intent);
}

/* ── 对话 ── */
function chatClass(line) {
  if (/^\s*⏺/.test(line)) return 'tool';
  if (/^\s*↳/.test(line)) return 'res';
  if (/^\s*⚙/.test(line)) return 'warn';
  if (/^\s*[✓]/.test(line)) return 'ok';
  if (/^\s*[✗✕]/.test(line)) return 'err';
  if (/^\s*▌/.test(line)) return 'hd';
  return '';
}

function appendChat(text) {
  const box = $('edChat');
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  for (const line of String(text).split('\n')) {
    const div = document.createElement('div');
    div.className = 'l ' + chatClass(line);
    div.textContent = line.length ? line : ' ';
    box.appendChild(div);
  }
  if (stick) box.scrollTop = box.scrollHeight;
}

async function sendTask() {
  if (state.busy) return;
  const task = $('edTask').value.trim();
  if (!task) return;
  if (!state.current) {
    const created = await createProject();
    if (!created) return;
    await openProject(created.id);
  }
  state.busy = true;
  $('edSend').disabled = true;
  $('edTask').value = '';
  hidePalette();
  hideSuggestions();
  appendChat('› ' + task);
  state.runs++;

  try {
    const res = await api.run({
      projectId: state.current ? state.current.id : undefined,
      task,
      single: false,
      useVerify: false,
    });
    state.tools += res.toolCount || 0;
    appendChat(res.ok ? `✓ 完成（${res.toolCount} 次工具调用）` : `✗ ${res.text}`);
    await loadProjects();
  } catch (err) {
    appendChat('✗ ' + (err && err.message ? err.message : String(err)));
  } finally {
    state.busy = false;
    $('edSend').disabled = false;
    refreshUsage();
  }
}

/* ── 设置中心 ── */
window.__qfPerf && window.__qfPerf.mark('seg:设置中心');
const SETTINGS_TITLES = {
  general: '通用', appearance: '外观与交互', account: '账号管理', storage: '存储', network: '网络',
  models: '模型接入', memory: '记忆', assets: '资产库', comfy: 'ComfyUI', native: '本机能力',
  pet: '桌面精灵', advanced: '高级', presets: '预设与模板', guide: '新手跟练', updates: '软件更新',
  packs: '存储与能力包',
};

/* ── 设置分区：单一分组表 ──
   左栏的分组标题、组内条目、脚本门禁与搜索范围都以这张表为准。
   studio.html 里的静态条目保留原 id 与 data-settings-target（既有门禁按 id 断言），
   scripts/verify-settings-meta.mjs 会双向比对，任何一边少一项都会失败。 */
const SETTINGS_GROUPS = [
  { id: 'basic', title: '通用', pages: ['general', 'account', 'pet'] },
  { id: 'appearance', title: '外观与交互', pages: ['appearance'] },
  { id: 'storage', title: '存储与缓存', pages: ['storage', 'assets', 'packs'] },
  { id: 'models', title: '模型与能力', pages: ['models', 'comfy', 'native', 'memory'] },
  { id: 'extension', title: '扩展', pages: ['network', 'advanced', 'presets'] },
  { id: 'help', title: '更新与帮助', pages: ['updates', 'guide'] },
];

/* ── 设置元数据：一个控件登记「归属页 / 生效方式 / 默认值」 ──
   为什么合成一张表：生效方式与默认值原先散落在十几个保存函数与 HTML 属性里，
   改一处忘一处就会出现「说明说重启生效、实际即时生效」这类自相矛盾的页面。
   items 每项 = [控件 id, 设置键, 默认值]；transient = 只是操作入口、不落盘的控件。 */
const SETTINGS_META_ROWS = [
  {
    page: 'general', effect: 'instant',
    items: [
      ['sLanguage', 'language', 'zh-CN'],
      ['sAiSuggestions', 'aiSuggestions', true],
      ['sRemoveWatermark', 'removeWatermark', true],
      ['sCloseBehavior', 'closeBehavior', 'ask'],
      ['sOpenAtLogin', 'openAtLogin', false],
      ['sTrayEnabled', 'trayEnabled', true],
    ],
  },
  {
    page: 'appearance', effect: 'instant',
    items: [
      ['sTheme', 'theme', 'system'],
      ['sFloating', 'floatingLayout', true],
      // 皮肤是按钮卡片而不是表单控件，但同样要能被「重置本页」还原成默认金色
      ['skinGrid', 'skin', 'gold'],
    ],
  },
  { page: 'account', effect: 'instant', items: [['sAccountName', 'accountName', '本机创作者']] },
  { page: 'storage', effect: 'instant', items: [], transient: ['sDataMigrate'] },
  {
    page: 'network', effect: 'external',
    items: [
      ['sNetworkMode', 'networkMode', 'system'],
      ['sProxyUrl', 'proxyUrl', ''],
    ],
  },
  {
    page: 'models', effect: 'external',
    items: [
      ['sChatPreset', 'apiConfig.llm.preset', ''],
      ['sChatModel', 'chatModel', ''],
      ['sVisionModel', 'visionModel', ''],
      ['sChatKey', 'apiConfig.llm.apiKey', ''],
      ['sImagePreset', 'apiConfig.image.preset', ''],
      ['sImageModel', 'imageModel', 'Kwai-Kolors/Kolors'],
      ['sImageKey', 'imageKey', ''],
      ['sImageBase', 'imageBaseUrl', 'https://api.siliconflow.cn/v1'],
      ['sVideoPreset', 'apiConfig.video.preset', ''],
      ['sVideoModel', 'apiConfig.video.model', ''],
      ['sVideoKey', 'apiConfig.video.apiKey', ''],
      ['sGen3dProvider', 'apiConfig.gen3d.provider', 'tripo'],
      ['sGen3dKey', 'apiConfig.gen3d.apiKey', ''],
      ['sGen3dBase', 'apiConfig.gen3d.baseUrl', ''],
      ['sGen3dWorkflow', 'apiConfig.gen3d.workflow', ''],
      ['sWebProvider', 'apiConfig.web.provider', ''],
      ['sWebKey', 'apiConfig.web.apiKey', ''],
      ['sDeskInteract', 'desktopInteractionMode', 'background'],
      ['sDeskMode', 'desktopAllowAll', 'allow'],
      ['sDeskHotkey', 'desktopHotkey', 'Control+Alt+Shift+Escape'],
      ['sDeskMaxActions', 'desktopMaxActions', 20],
      ['sDeskMaxWall', 'desktopMaxWallSeconds', 60],
      ['sDeskYield', 'desktopYieldToUser', 'on'],
      ['sDeskAllowlist', 'desktopAllowlist', ''],
      ['sDeskDeny', 'desktopDenyProcesses', ''],
      ['sDeskProtect', 'desktopProtectSensitive', 'on'],
      ['sSpeechVoice', 'ttsVoice', ''],
      ['sTtsPreset', 'apiConfig.tts.preset', ''],
      ['sTtsModel', 'apiConfig.tts.model', ''],
      ['sTtsBase', 'apiConfig.tts.baseUrl', ''],
      ['sTtsKey', 'apiConfig.tts.apiKey', ''],
      ['sMusicPreset', 'apiConfig.music.preset', ''],
      ['sMusicModel', 'apiConfig.music.model', ''],
      ['sMusicBase', 'apiConfig.music.baseUrl', ''],
      ['sMusicPath', 'apiConfig.music.path', '/audio/generations'],
      ['sMusicKey', 'apiConfig.music.apiKey', ''],
      ['sChatProvider', 'chatProvider', 'cloud'],
      ['sOllamaModel', 'ollamaModel', 'qwen2.5:7b'],
      ['sOllama', 'ollamaUrl', 'http://127.0.0.1:11434'],
      ['sLlmBase', 'apiConfig.llm.baseUrl', ''],
      ['sLlmPath', 'apiConfig.llm.path', ''],
      ['sLlmModel', 'apiConfig.llm.customModel', ''],
      ['sLlmKey', 'apiConfig.llm.customKey', ''],
      ['sLlmMethod', 'apiConfig.llm.method', 'POST'],
      ['sLlmHeaders', 'apiConfig.llm.headers', ''],
      ['sLlmExtra', 'apiConfig.llm.extra', ''],
      ['sLlmEnabled', 'apiConfig.llm.enabled', false],
      ['sApiBase', 'apiConfig.slot.baseUrl', ''],
      ['sApiPath', 'apiConfig.slot.path', ''],
      ['sApiModel', 'apiConfig.slot.model', ''],
      ['sApiKey', 'apiConfig.slot.apiKey', ''],
      ['sApiMethod', 'apiConfig.slot.method', 'POST'],
      ['sApiHeaders', 'apiConfig.slot.headers', ''],
      ['sApiExtra', 'apiConfig.slot.extra', ''],
      ['sApiEnabled', 'apiConfig.slot.enabled', false],
    ],
    transient: ['sApiSlot'],
  },
  {
    // 多模型档案：一页可存多条接口，这些输入框只是表单入口（保存走 apiProfiles.save），
    // 不直接落盘，所以登记成 transient；单独一行用 instant，避免被标成「需配置」徽标。
    page: 'models', effect: 'instant',
    items: [],
    transient: [
      'sPrfName', 'sPrfBase', 'sPrfPath', 'sPrfModel', 'sPrfKey', 'sPrfCompat',
      'sPrfPurposeChat', 'sPrfPurposeStory', 'sPrfPurposeVision', 'sPrfEnabled',
    ],
  },
  { page: 'memory', effect: 'instant', items: [['sMemoryEnabled', 'memoryEnabled', true]], transient: ['sMemoryInput'] },
  { page: 'assets', effect: 'instant', items: [] },
  {
    page: 'comfy', effect: 'external',
    items: [
      ['sComfy', 'comfyUrl', 'http://127.0.0.1:8188'],
      ['sComfyDir', 'comfyDir', ''],
    ],
  },
  { page: 'native', effect: 'external', items: [['npEnabled', 'nativeEnabled', true]] },
  {
    page: 'pet', effect: 'external',
    items: [
      ['sPetEnabled', 'pet.enabled', true],
      ['sPetSize', 'pet.size', '128'],
      ['sPetAlwaysOnTop', 'pet.alwaysOnTop', true],
      ['sPetPauseHidden', 'pet.pauseWhenHidden', true],
      ['sPetContextMenu', 'pet.contextMenu', true],
      ['sPetClick', 'pet.clickAction', 'greet'],
      ['sPetDblclick', 'pet.dblclickAction', 'float'],
      ['sPetName', 'pet.name', '全崽'],
      ['sPetGreeting', 'pet.greeting', '你好，我是全崽'],
    ],
  },
  {
    page: 'advanced', effect: 'external',
    items: [
      ['sPack', 'packDir', ''],
      ['sHardwareAcceleration', 'hardwareAcceleration', true, 'restart'],
      ['sCvSnap', 'canvasPrefs.snap', true],
      ['sCvGrid', 'canvasPrefs.showGrid', true],
      ['sCvEdges', 'canvasPrefs.showEdges', true],
      ['sCvAutosave', 'canvasPrefs.autosaveMs', 1500],
      ['sCvGenMode', 'canvasPrefs.defaultGenMode', 'cloud'],
    ],
  },
  {
    page: 'presets', effect: 'instant',
    items: [
      ['psDefImage', 'presetDefaults.imagePresetId', ''],
      ['psDefRatio', 'presetDefaults.imageRatio', '1:1'],
      ['psDefCount', 'presetDefaults.imageCount', '1'],
      ['psDefVideo', 'presetDefaults.videoPresetId', ''],
      ['psDefDuration', 'presetDefaults.videoDuration', '5'],
      ['psDefAudio', 'presetDefaults.audioPresetId', ''],
      ['psDefMusic', 'presetDefaults.musicPresetId', ''],
      ['psDefTemplate', 'presetDefaults.templateId', ''],
    ],
    transient: ['psSearch', 'psKind'],
  },
  { page: 'guide', effect: 'instant', items: [] },
  { page: 'updates', effect: 'instant', items: [] },
  { page: 'packs', effect: 'instant', items: [] },
];

/** 控件 id → { page, effect, key, writable } */
const SETTINGS_META = {};
/** 设置键 → 默认值（「恢复默认」与「重置本页」的唯一来源） */
const SETTINGS_DEFAULTS = {};
SETTINGS_META_ROWS.forEach((row) => {
  (row.items || []).forEach(([id, key, def, effect]) => {
    // 第 4 位是逐项覆盖：硬件加速这类「写盘即时、生效要重启」的项不能跟着整页取外部条件
    SETTINGS_META[id] = { page: row.page, effect: effect || row.effect, key, writable: true };
    SETTINGS_DEFAULTS[key] = def;
  });
  (row.transient || []).forEach((id) => {
    SETTINGS_META[id] = { page: row.page, effect: row.effect, key: '', writable: false };
  });
});

/* 生效方式的严格度：立即 < 重启 < 外部条件。
   外部条件排在最后，因为它不是「等一会儿就好」，而是应用自己没法满足；
   分区顶部按本页最严格的一项显示，避免读者以为改完就生效。 */
const SETTINGS_EFFECT_RANK = { instant: 0, restart: 1, external: 2 };
const SETTINGS_EFFECT_TEXT = {
  instant: { label: '立即生效', short: '立即生效', desc: '改完即时写入本机配置并生效，不需要重启应用。' },
  restart: { label: '需重启应用', short: '需重启', desc: '配置会立刻写入，但要重启应用才真正生效。' },
  external: { label: '需外部条件', short: '需外部条件', desc: '要本机服务、接口密钥或宿主能力就位才会生效，条件不满足时保存会被拦下。' },
};

/** 本页每种生效方式各有多少项（以 SETTINGS_META 的逐项 effect 为准，逐项覆盖优先于整行） */
function settingsEffectCountsOf(page) {
  const counts = { instant: 0, restart: 0, external: 0 };
  const add = (effect) => { counts[effect] = (counts[effect] || 0) + 1; };
  SETTINGS_META_ROWS.filter((row) => row.page === page).forEach((row) => {
    (row.items || []).forEach((item) => add(item[3] || row.effect || 'instant'));
    // 只做操作入口的控件（迁移 / 搜索）也算本页的一项，不然「含几项」会对不上用户看到的东西
    (row.transient || []).forEach(() => add(row.effect || 'instant'));
  });
  return counts;
}

/* 最严格项：立即 < 重启 < 外部条件。
   用逐项统计求，而不是直接读整行的 effect——同一页里逐项覆盖（硬件加速这种）必须被算进去。 */
function settingsEffectsOf(page) {
  const counts = settingsEffectCountsOf(page);
  return Object.keys(counts)
    .sort((a, b) => SETTINGS_EFFECT_RANK[b] - SETTINGS_EFFECT_RANK[a])
    .find((effect) => counts[effect] > 0) || 'instant';
}

/* 漏登记的控件不能把页面打崩：按「立即生效」处理，
   但把 id 记在 window.__qfSettingsMetaMissing 里，开发态在控制台提醒补表（门禁脚本会先失败）。 */
const settingsMetaMissing = new Set();
if (!Array.isArray(window.__qfSettingsMetaMissing)) window.__qfSettingsMetaMissing = [];
const SETTINGS_DEV = /(?:^|[?&])dev(?:=|&|$)/.test(location.search);
function settingsMetaOf(id) {
  const hit = SETTINGS_META[id];
  if (hit) return hit;
  if (!settingsMetaMissing.has(id)) {
    settingsMetaMissing.add(id);
    window.__qfSettingsMetaMissing.push(id);
    if (SETTINGS_DEV) console.warn('[settings] 控件未登记 SETTINGS_META，按立即生效处理：' + id);
  }
  return { page: settingsPageCurrent, effect: 'instant', key: '', writable: false };
}

/* 「改完立即落盘」的控件家族：其余控件要等本页保存按钮，
   恢复默认时只回填不代按保存——否则会把用户还没确认的半套改动一起提交。 */
const SETTINGS_AUTOSAVE = {
  sLanguage: 'pref', sTheme: 'pref', sFloating: 'pref', sAiSuggestions: 'pref',
  sRemoveWatermark: 'pref', sCloseBehavior: 'pref', sOpenAtLogin: 'pref', sTrayEnabled: 'pref',
  sMemoryEnabled: 'memory',
  sPetEnabled: 'pet', sPetSize: 'pet', sPetAlwaysOnTop: 'pet', sPetPauseHidden: 'pet',
  sPetContextMenu: 'pet', sPetClick: 'pet', sPetDblclick: 'pet', sPetName: 'pet', sPetGreeting: 'pet',
  sCvSnap: 'canvas', sCvGrid: 'canvas', sCvEdges: 'canvas', sCvAutosave: 'canvas', sCvGenMode: 'canvas',
};
const SETTINGS_CANVAS_KEYS = {
  sCvSnap: 'snap', sCvGrid: 'showGrid', sCvEdges: 'showEdges',
  sCvAutosave: 'autosaveMs', sCvGenMode: 'defaultGenMode',
};

/* ── 地址 / 端口 / 路径 / 数值的统一校验 ──
   保存前拦下来并指明是哪一个字段：主进程只会回「设置字段类型无效」这类泛化报错，
   用户拿不到「到底哪个框填错了」，改十次也改不对。 */
const SETTINGS_URL_FIELDS = {
  sProxyUrl: '代理地址', sComfy: 'ComfyUI 地址', sOllama: 'Ollama 地址',
  sImageBase: '图片接口地址', sGen3dBase: '3D 生成接口地址', sTtsBase: '云端语音接口地址',
  sMusicBase: '云端音乐接口地址', sLlmBase: '大语言模型接口地址', sApiBase: '自定义接口地址',
};
const SETTINGS_PATH_FIELDS = {
  sComfyDir: 'ComfyUI 安装目录', sPack: '专家包目录', sGen3dWorkflow: '工作流 JSON',
};
const SETTINGS_NUMBER_FIELDS = {
  sCvAutosave: [500, 10000, '自动保存间隔（毫秒）'],
  sDeskMaxActions: [1, 200, '单任务最多动作数'],
  sDeskMaxWall: [5, 600, '单任务最长秒数'],
};

/** 只做格式判断：拿不到真实文件系统时不假装能验证存在性 */
function settingsUrlError(value) {
  const raw = String(value || '').trim();
  if (!raw) return '不能为空';
  let url = null;
  try {
    url = new URL(raw);
  } catch {
    return '不是合法地址，需要形如 http://主机:端口';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '只支持 http / https';
  if (!url.hostname) return '缺少主机名';
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return '端口必须落在 1–65535';
  }
  return '';
}

function settingsPathError(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(raw)) return '要填绝对路径（例如 D:\\ComfyUI 或 /opt/comfy）';
  if (/[<>|"?*]/.test(raw)) return '路径里不能出现 < > | " ? * 这些字符';
  return '';
}

/**
 * 逐个校验给定控件，返回第一个错误 { id, message }。
 * 只校验「用户真的会在意」的字段：地址看协议/端口，路径看格式，数值看上下限。
 */
function settingsValidationError(ids) {
  for (const id of ids) {
    const control = $(id);
    if (!control) continue;
    let message = '';
    if (SETTINGS_URL_FIELDS[id]) message = settingsUrlError(control.value);
    else if (SETTINGS_PATH_FIELDS[id]) message = settingsPathError(control.value);
    else if (SETTINGS_NUMBER_FIELDS[id]) {
      const [min, max, label] = SETTINGS_NUMBER_FIELDS[id];
      const value = Number(control.value);
      if (!Number.isFinite(value)) message = `${label} 要填数字`;
      else if (value < min || value > max) message = `${label} 需要在 ${min}–${max} 之间`;
    }
    if (message) return { id, message };
  }
  return null;
}

/** 字段的中文名：出错提示要说「代理地址」，不能只说「这一项」 */
function settingsFieldLabel(id) {
  return SETTINGS_URL_FIELDS[id] || SETTINGS_PATH_FIELDS[id] || (SETTINGS_NUMBER_FIELDS[id] ? SETTINGS_NUMBER_FIELDS[id][2] : '') || '这一项';
}

/** 标红出错字段并在同一行下方写出原因，滚回视野内 */
function markSettingsInvalid(hit) {
  document.querySelectorAll('.settings-input[aria-invalid],.settings-select[aria-invalid]').forEach((el) => {
    el.removeAttribute('aria-invalid');
    const err = el.parentElement && el.parentElement.querySelector('.settings-error');
    if (err) err.remove();
  });
  if (!hit) return;
  const control = $(hit.id);
  if (!control) return;
  control.setAttribute('aria-invalid', 'true');
  const host = control.closest('.settings-row') || control.closest('.settings-field') || control.parentElement;
  if (host) {
    const note = document.createElement('span');
    note.className = 'settings-error';
    note.textContent = `${settingsFieldLabel(hit.id)}：${hit.message}`;
    host.appendChild(note);
  }
  control.scrollIntoView({ block: 'center' });
  toast(`${settingsFieldLabel(hit.id)}：${hit.message}`, 'error');
}

/** 保存前统一过一遍校验：不合法就拦下，不把必然失败的请求发给主进程 */
function guardSettings(ids) {
  const hit = settingsValidationError(ids);
  markSettingsInvalid(hit);
  return !hit;
}
let settingsPageCurrent = 'general';
const systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');

/** 主题解析：system 走系统偏好，结果只认 dark / light（data-theme 就这两个值） */
function resolvedTheme(theme) {
  const wanted = theme === 'system' || !theme ? (systemThemeMedia.matches ? 'dark' : 'light') : theme;
  return wanted === 'light' ? 'light' : 'dark';
}

function applyAppPreferences() {
  const info = state.info || {};
  document.documentElement.dataset.theme = resolvedTheme(info.theme);
  document.documentElement.dataset.skin = SKINS.some((s) => s.id === info.skin) ? info.skin : 'gold';
  document.body.classList.toggle('floating-layout', info.floatingLayout !== false);
  if (info.aiSuggestions === false) hideSuggestions();
}

/* ── 界面皮肤 ──
   每套皮肤是一组 CSS 变量（见 studio.html 的 data-skin 块），
   切换时连同该皮肤倾向的明暗一起写入设置，保证两处不打架。 */
const SKINS = [
  { id: 'gold', name: '金色暗夜', hint: '深黑底 + 金属金（默认）', mode: 'dark', sw: ['#0d0d0f', '#1e1e22', '#c9a94e'] },
  { id: 'deepspace', name: '深空霓虹', hint: '纯黑 + 电蓝光斑', mode: 'dark', sw: ['#05050b', '#12172a', '#5b8cff'] },
  { id: 'film', name: '胶片暖调', hint: '深棕黑 + 琥珀金', mode: 'dark', sw: ['#0a0806', '#1e1913', '#d6b26e'] },
  { id: 'graphite', name: '石墨冷灰', hint: '中性冷灰 + 青绿点缀', mode: 'dark', sw: ['#0b0c0e', '#1a1e25', '#9aa4b4'] },
  { id: 'ocean', name: '深海青', hint: '深青底 + 薄荷蓝', mode: 'dark', sw: ['#07100f', '#0e2528', '#48b6c0'] },
  { id: 'noir', name: '黑白高对比', hint: '纯黑纯白 + 单点高光', mode: 'dark', sw: ['#000000', '#1c1c1c', '#e2e2e2'] },
  { id: 'mono', name: '极简明快', hint: '白底 + 细边框 + 大圆角', mode: 'light', sw: ['#ffffff', '#f5f5f3', '#111110'] },
  { id: 'paper', name: '米黄纸感', hint: '暖白 + 墨黑 + 朱红', mode: 'light', sw: ['#fffdf8', '#f6f1e6', '#b24a2e'] },
  { id: 'cinema', name: '影院午夜', hint: '近黑 + 冷银幕光', mode: 'dark', sw: ['#05070a', '#131925', '#e2ecff'] },
  { id: 'amber', name: '琥珀夜戏', hint: '深棕红 + 暖橙调', mode: 'dark', sw: ['#0b0604', '#281910', '#ffa85c'] },
  { id: 'mint', name: '薄荷清晓', hint: '浅青绿 + 墨绿描边', mode: 'light', sw: ['#fdfefd', '#eef5f2', '#2e7c6e'] },
];

function renderSkinGrid() {
  const grid = $('skinGrid');
  if (!grid) return;
  const current = document.documentElement.dataset.skin || 'gold';
  grid.innerHTML = '';
  SKINS.forEach((skin) => {
    const card = document.createElement('button');
    card.className = 'skin-card' + (skin.id === current ? ' on' : '');
    card.innerHTML = '<div class="skin-swatch"><i></i><i></i><i></i></div><div class="skin-name"></div>' +
      '<div class="skin-hint"></div><span class="skin-on">使用中</span>';
    card.querySelectorAll('.skin-swatch i').forEach((dot, i) => { dot.style.background = skin.sw[i]; });
    card.querySelector('.skin-name').textContent = skin.name;
    card.querySelector('.skin-hint').textContent = skin.hint;
    card.onclick = () => applySkin(skin.id);
    grid.appendChild(card);
  });
}

async function applySkin(id) {
  const skin = SKINS.find((s) => s.id === id) || SKINS[0];
  try {
    await persistSettings({ skin: skin.id, theme: skin.mode });
    renderSkinGrid();
    toast(`已切换到「${skin.name}」`);
  } catch (err) {
    toast('皮肤切换失败：' + (err && err.message ? err.message : String(err)));
  }
}

systemThemeMedia.addEventListener('change', () => {
  if (!state.info || state.info.theme === 'system') applyAppPreferences();
});

function switchSettingsPage(page) {
  if (!SETTINGS_TITLES[page]) page = 'general';
  settingsPageCurrent = page;
  document.querySelectorAll('[data-settings-target]').forEach((el) => {
    el.classList.toggle('active', el.dataset.settingsTarget === page);
  });
  document.querySelectorAll('[data-settings-page]').forEach((el) => {
    el.classList.toggle('active', el.dataset.settingsPage === page);
  });
  $('settingsTitle').textContent = SETTINGS_TITLES[page];
  const content = document.querySelector('.settings-content');
  if (content) content.scrollTop = 0;
  if (page === 'storage' || page === 'assets' || page === 'account') refreshSettingsStats();
  if (page === 'storage') refreshDataRoot();
  if (page === 'memory') renderMemories();
  if (page === 'updates') refreshUpdates();
  if (page === 'comfy') refreshComfyStatus();
  if (page === 'native') renderNativePage();
  if (page === 'presets') renderPresetsPage();
  paintSettingsEffect(page);
  paintSettingsGates();
  // 选中项可能落在折叠组里：展开它并滚进视野，否则标题换了、左栏看不到高亮
  const active = document.querySelector(`[data-settings-target="${page}"]`);
  const group = active ? active.closest('[data-settings-group]') : null;
  if (group && group.classList.contains('collapsed')) {
    group.classList.remove('collapsed');
    const head = group.querySelector('[data-settings-group-toggle]');
    if (head) head.setAttribute('aria-expanded', 'true');
  }
  if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
}

/* ── 前置条件门控 ──
   只拦「保存必然失败」的情况：地址非法、必填缺失、本机宿主不在。
   每道闸给 buttons（禁用哪些保存/测试按钮）、controls（禁用哪些开关）、
   ok（是否满足）与 hint（怎么才能满足），不满足时在本页底部写明白。 */
function desktopHostReady() {
  const caps = (state.info && state.info.desktopCapabilities) || null;
  const host = window.studio && window.studio.desktop;
  const callable = Boolean(host && typeof host.capabilities === 'function');
  const items = caps && Array.isArray(caps.items) ? caps.items : [];
  return { ready: callable && items.length > 0, callable, count: items.length };
}

function petHostReady() {
  const pet = window.studio && window.studio.pet;
  return Boolean(pet && typeof pet.resetPosition === 'function' && state.info && state.info.pet);
}

/** 各模型卡片能否保存：地址与必填项齐了才放行，缺 Key 的卡片照常提示但不清空已存 Key */
function modelCardGate(kind) {
  const saved = apiConfigMap[kind] || {};
  const val = (id) => ($(id) ? $(id).value.trim() : '');
  if (kind === 'llm') {
    const preset = currentPreset('llm', 'sChatPreset');
    const base = preset ? preset.baseUrl : val('sLlmBase');
    const keyed = val('sChatKey') || saved.apiKey || (state.info && state.info.hasKey);
    if (!base) return { ok: false, hint: '对话模型：先选服务商模板，或在「高级设置」里填接口地址' };
    if (settingsUrlError(base)) return { ok: false, hint: '对话模型：接口地址不是合法的 http/https 地址' };
    if (!keyed) return { ok: false, hint: '对话模型：还缺 API Key，点「获取 Key」拿到后填入' };
    return { ok: true };
  }
  if (kind === 'image') {
    const preset = currentPreset('image', 'sImagePreset');
    const base = preset ? preset.baseUrl : (val('sImageBase') || String((state.info && state.info.imageBaseUrl) || ''));
    if (!base || settingsUrlError(base)) return { ok: false, hint: '图片模型：接口地址为空或不是合法的 http/https 地址' };
    if (!val('sImageModel')) return { ok: false, hint: '图片模型：模型名不能为空' };
    return { ok: true };
  }
  if (kind === 'video') {
    const preset = currentPreset('video', 'sVideoPreset');
    if (!preset) return { ok: false, hint: '视频模型：先选服务商模板，接口地址由模板带出' };
    return { ok: true };
  }
  if (kind === 'tts' || kind === 'music') {
    const preset = currentPreset(kind, kind === 'tts' ? 'sTtsPreset' : 'sMusicPreset');
    const base = preset ? preset.baseUrl : val(kind === 'tts' ? 'sTtsBase' : 'sMusicBase');
    if (!base || settingsUrlError(base)) return { ok: false, hint: `${kind === 'tts' ? '云端语音' : '云端音乐'}：接口地址为空或不是合法的 http/https 地址` };
    return { ok: true };
  }
  return { ok: true };
}

const SETTINGS_GATES = {
  network: () => [{
    buttons: ['sNetworkSave', 'sNetworkTest'],
    ok: $('sNetworkMode').value !== 'proxy' || !settingsUrlError($('sProxyUrl').value),
    hint: '选「自定义代理」时必须填合法地址（例 http://127.0.0.1:7890），并先让代理软件跑起来；改用「跟随系统」或「直连」可以跳过这条。',
  }],
  comfy: () => [{
    buttons: ['sComfySave', 'sTestComfy', 'sComfyStart'],
    ok: !settingsUrlError($('sComfy').value),
    hint: '先填本机 ComfyUI 的 http 地址（默认 http://127.0.0.1:8188）并启动 ComfyUI；地址非法时保存后测试必然失败。',
  }],
  native: () => [{
    controls: ['npEnabled'],
    ok: desktopHostReady().ready,
    hint: '本机能力由 native 宿主执行：先跑 npm run build:native 构建宿主，再到「本机能力」页点「自检」确认宿主在线。',
  }],
  pet: () => [{
    controls: ['sPetEnabled', 'sPetSize', 'sPetAlwaysOnTop', 'sPetPauseHidden', 'sPetContextMenu',
      'sPetClick', 'sPetDblclick', 'sPetName', 'sPetGreeting'],
    ok: petHostReady(),
    hint: '桌面精灵需要主进程创建精灵窗口（pet 通道）：当前版本未暴露该通道，先升级或重新安装桌面版。',
  }],
  models: () => {
    const gates = [];
    const push = (buttons, result) => gates.push({ buttons, ok: result.ok, hint: result.hint || '' });
    push(['sChatSaveTest'], modelCardGate('llm'));
    push(['sImageSaveTest'], modelCardGate('image'));
    push(['sVideoSaveTest'], modelCardGate('video'));
    push(['sMusicSave'], modelCardGate('music'));
    push(['sTtsSave'], modelCardGate('tts'));
    const g3 = $('sGen3dBase');
    const gen3dOk = $('sGen3dProvider').value === 'comfy'
      ? !settingsUrlError(g3.value)
      : Boolean($('sGen3dKey').value.trim() || (apiConfigMap.gen3d && apiConfigMap.gen3d.apiKey));
    push(['sGen3dSave'], {
      ok: gen3dOk,
      hint: $('sGen3dProvider').value === 'comfy'
        ? '3D 生成（ComfyUI）：接口地址要填本机 ComfyUI 的 http 地址，并选好 Hunyuan3D 工作流 JSON'
        : '3D 生成：选云端服务商时要先填该服务商的 API Key',
    });
    push(['sDeskSave', 'sDeskTrip', 'sDeskReset'], {
      ok: desktopHostReady().ready,
      hint: '桌面操控权限依赖 native 宿主：先跑 npm run build:native 构建，再到「本机能力」页自检',
    });
    push(['sLlmSave', 'sLlmTest'], {
      ok: !settingsUrlError($('sLlmBase').value),
      hint: '大语言模型专属接口：接口地址为空或不是合法的 http/https 地址',
    });
    push(['sApiSave', 'sApiTest'], {
      ok: !settingsUrlError($('sApiBase').value),
      hint: '自定义接口：接口地址为空或不是合法的 http/https 地址',
    });
    return gates;
  },
  advanced: () => [{
    buttons: ['sAdvancedSave'],
    ok: selUploadOk(),
    hint: '高级设置：自动保存间隔要在 500–10000 毫秒之间',
  }],
};

function selUploadOk() {
  const hit = settingsValidationError(['sCvAutosave']);
  return !hit;
}

/** 把当前页各道闸的结论刷到按钮 / 开关与本页说明上 */
function paintSettingsGates() {
  const page = settingsPageCurrent;
  const build = SETTINGS_GATES[page];
  const gates = typeof build === 'function' ? build() : [];
  const blocked = [];
  gates.forEach((gate) => {
    (gate.controls || []).forEach((id) => {
      const el = $(id);
      if (el) el.disabled = !gate.ok;
    });
    (gate.buttons || []).forEach((id) => {
      const el = $(id);
      if (!el) return;
      if (!gate.ok) {
        el.disabled = true;
        el.dataset.gateBlocked = '1';
        el.title = gate.hint;
      } else if (el.dataset.gateBlocked === '1' && el.dataset.uiBusy !== '1') {
        delete el.dataset.gateBlocked;
        el.disabled = false;
        el.removeAttribute('title');
      }
    });
    if (!gate.ok && gate.hint) blocked.push(gate.hint);
  });
  const section = document.querySelector(`[data-settings-page="${page}"]`);
  if (!section) return;
  let note = section.querySelector('.settings-gate');
  if (!blocked.length) {
    if (note) note.remove();
    return;
  }
  if (!note) {
    note = document.createElement('div');
    note.className = 'settings-gate';
    section.appendChild(note);
  }
  note.textContent = '暂不可保存：' + blocked.join('；');
}

/** 分区顶部的生效方式说明：一页一行，先给最严格项，再列出本页其它生效方式
 *  为什么不全写「立即生效」：一页里往往混着几种（高级页的硬件加速要重启，网络页要外部代理），
 *  只写最严格那一条，用户会以为这页剩下的项也得等重启；只写「立即生效」更是直接答错。 */
function paintSettingsEffect(page) {
  const section = document.querySelector(`[data-settings-page="${page}"]`);
  if (!section) return;
  const node = section.querySelector('[data-settings-effect]');
  if (!node) return;
  const counts = settingsEffectCountsOf(page);
  const effect = settingsEffectsOf(page);
  const text = SETTINGS_EFFECT_TEXT[effect];
  node.dataset.effect = effect;
  node.textContent = '';
  const label = document.createElement('b');
  label.textContent = text.label;
  const desc = document.createElement('span');
  desc.textContent = text.desc;
  node.append(label, desc);
  // 其余生效方式按严格度倒序补在后面：条数写清，谁要重启、谁只是立即生效一眼能看出来
  Object.keys(counts)
    .filter((kind) => kind !== effect && counts[kind] > 0)
    .sort((a, b) => SETTINGS_EFFECT_RANK[b] - SETTINGS_EFFECT_RANK[a])
    .forEach((kind) => {
      const extra = document.createElement('span');
      extra.className = `settings-effect-extra ${kind}`;
      extra.textContent = `· 另含 ${counts[kind]} 项${SETTINGS_EFFECT_TEXT[kind].short}`;
      node.appendChild(extra);
    });
}

/** 全部页面的说明一次性刷好：切页只重建最省事，但文字本身与页面无关，不必每次重算 */
function paintAllSettingsEffects() {
  Object.keys(SETTINGS_TITLES).forEach((page) => paintSettingsEffect(page));
}

/** 生效方式徽标：立即生效不加噪音，只标「需重启 / 需配置」 */
function paintSettingsBadges() {
  Object.entries(SETTINGS_META).forEach(([id, meta]) => {
    if (meta.effect === 'instant' || meta.effect === undefined) return;
    const control = $(id);
    if (!control) return;
    const host = control.closest('.settings-control') || control.parentElement;
    if (!host || host.querySelector(`.settings-badge.effect[data-for="${id}"]`)) return;
    const badge = document.createElement('span');
    badge.className = `settings-badge effect ${meta.effect}`;
    badge.dataset.for = id;
    badge.textContent = meta.effect === 'restart' ? '需重启' : '需配置';
    host.appendChild(badge);
  });
}

/* 「恢复默认」的二次确认：第一次点只把按钮变成「恢复默认？」，3 秒内再点才执行。
   不用 window.confirm：连着恢复几项时会变成弹窗地狱，还挡住要对照的页面。 */
function armSettingsConfirm(btn, label, run) {
  if (!btn) return;
  if (btn.dataset.armed === '1') {
    delete btn.dataset.armed;
    clearTimeout(Number(btn.dataset.armTimer));
    btn.classList.remove('is-confirm');
    btn.textContent = btn.dataset.armBase === undefined ? '↺' : btn.dataset.armBase;
    Promise.resolve().then(run).catch((err) => toast('恢复默认失败：' + errText(err), 'error'));
    return;
  }
  if (btn.dataset.armBase === undefined) btn.dataset.armBase = btn.textContent;
  btn.dataset.armed = '1';
  btn.classList.add('is-confirm');
  btn.textContent = `${label}？`;
  clearTimeout(Number(btn.dataset.armTimer));
  btn.dataset.armTimer = String(setTimeout(() => {
    delete btn.dataset.armed;
    btn.classList.remove('is-confirm');
    btn.textContent = btn.dataset.armBase === undefined ? '↺' : btn.dataset.armBase;
  }, 3000));
}

/**
 * 把单个控件恢复成 SETTINGS_DEFAULTS 里的默认值。
 * 自动落盘的控件（偏好 / 精灵 / 画布偏好 / 记忆）直接写；其余只填回值等本页保存，
 * 免得不声不响替用户按下保存，把半套改动一起提交。
 */
async function settingsApplyDefault(id) {
  const control = $(id);
  const meta = SETTINGS_META[id];
  if (!meta || !meta.writable) return 'skip';
  const value = SETTINGS_DEFAULTS[meta.key];
  if (id === 'skinGrid') {
    await applySkin(String(value || 'gold'));
    return 'saved';
  }
  if (!control) return 'skip';
  if (control.type === 'checkbox') control.checked = Boolean(value);
  else control.value = value === undefined || value === null ? '' : String(value);
  const family = SETTINGS_AUTOSAVE[id];
  if (family === 'pref') {
    await savePreference(meta.key, control);
    return 'saved';
  }
  if (family === 'pet') {
    await savePetPatch({ [String(meta.key).replace(/^pet\./, '')]: value }, null);
    return 'saved';
  }
  if (family === 'canvas') {
    await saveCanvasPrefsPatch({ [SETTINGS_CANVAS_KEYS[id]]: value }, null);
    return 'saved';
  }
  if (family === 'memory') {
    await persistSettings({ memoryEnabled: Boolean(value) });
    return 'saved';
  }
  return 'dirty';
}

async function resetSettingsPage(page) {
  const ids = Object.entries(SETTINGS_META)
    .filter(([, meta]) => meta.page === page && meta.writable)
    .map(([id]) => id);
  let saved = 0;
  let dirty = 0;
  for (const id of ids) {
    const result = await settingsApplyDefault(id);
    if (result === 'saved') saved += 1;
    else if (result === 'dirty') dirty += 1;
  }
  paintSettingsGates();
  toast(`已恢复 ${saved} 项默认值` + (dirty ? `；另 ${dirty} 项只填回默认值，需按本页保存按钮写入` : ''), 'info');
}

/** 每个控件右侧的「恢复默认」入口：hover / 键盘聚焦时才露头 */
function paintSettingsResets() {
  Object.entries(SETTINGS_META).forEach(([id, meta]) => {
    if (!meta.writable) return;
    const control = $(id);
    if (!control || control.dataset.resetBound === '1') return;
    control.dataset.resetBound = '1';
    const anchor = control.closest('.settings-control') || control.parentElement;
    if (!anchor) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'settings-reset';
    if (!control.closest('.settings-row') && !control.closest('.settings-field')) btn.classList.add('is-always');
    btn.dataset.resetFor = id;
    btn.title = `恢复默认（${meta.key}）`;
    btn.setAttribute('aria-label', `恢复默认：${meta.key}`);
    btn.textContent = '↺';
    btn.addEventListener('click', () => armSettingsConfirm(btn, '恢复默认', () => settingsApplyDefault(id)));
    anchor.appendChild(btn);
  });
}

/** 每个分区底部的「重置本页」：一次把本页可写项全部回到默认 */
function paintSettingsPageResets() {
  document.querySelectorAll('[data-settings-page]').forEach((section) => {
    if (section.querySelector('.settings-page-reset')) return;
    const page = section.dataset.settingsPage;
    const count = Object.values(SETTINGS_META).filter((meta) => meta.page === page && meta.writable).length;
    if (!count) return;
    const bar = document.createElement('div');
    bar.className = 'settings-page-reset';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.dataset.resetPage = page;
    btn.textContent = '重置本页';
    btn.title = `把本页 ${count} 项设置恢复为默认值`;
    btn.addEventListener('click', () => armSettingsConfirm(btn, `重置本页 ${count} 项`, () => resetSettingsPage(page)));
    bar.appendChild(btn);
    section.appendChild(bar);
  });
}

/* ── 左栏搜索 ──
   索引覆盖「分组名 + 页标题 + 本页所有控件标签」，所以搜「代理」能找到网络页的代理地址、
   搜「通用」也只留下该组——按页名和控件名两套口径都能进。 */
let settingsSearchIndex = null;

function settingsSearchTexts() {
  if (settingsSearchIndex) return settingsSearchIndex;
  const index = new Map();
  SETTINGS_GROUPS.forEach((group) => {
    group.pages.forEach((page) => {
      const section = document.querySelector(`[data-settings-page="${page}"]`);
      const labels = [];
      if (section) {
        section.querySelectorAll('.settings-label,.settings-field > span,.settings-card-title,.settings-page-head').forEach((el) => {
          const text = (el.textContent || '').trim();
          if (text) labels.push(text);
        });
      }
      index.set(page, { group: group.title, title: SETTINGS_TITLES[page] || page, labels });
    });
  });
  settingsSearchIndex = index;
  return index;
}

/** 把命中片段包成 <mark>：页标题命中就标标题，只有控件名命中就补一段标签并标它 */
function settingsHighlight(text, query) {
  const fragment = document.createDocumentFragment();
  const lower = text.toLowerCase();
  const at = query ? lower.indexOf(query) : -1;
  if (at < 0) {
    fragment.append(document.createTextNode(text));
    return fragment;
  }
  const mark = document.createElement('mark');
  mark.textContent = text.slice(at, at + query.length);
  fragment.append(document.createTextNode(text.slice(0, at)), mark, document.createTextNode(text.slice(at + query.length)));
  return fragment;
}

function filterSettingsNav(keyword) {
  const raw = String(keyword || '').trim();
  const query = raw.toLowerCase();
  const index = settingsSearchTexts();
  let visible = 0;
  document.querySelectorAll('#settingsNav [data-settings-target]').forEach((item) => {
    const page = item.dataset.settingsTarget;
    const entry = index.get(page) || { group: '', title: SETTINGS_TITLES[page] || page, labels: [] };
    const hit = !query || `${entry.group} ${entry.title} ${entry.labels.join(' ')}`.toLowerCase().includes(query);
    item.hidden = !hit;
    if (hit) visible += 1;
    item.textContent = '';
    if (query && entry.title.toLowerCase().includes(query)) {
      item.append(settingsHighlight(entry.title, query));
      return;
    }
    item.append(document.createTextNode(entry.title));
    if (!query) return;
    // 页标题没命中、但页里的控件名命中：把那条标签补在条目后面并高亮，读者才知道为什么它还在
    const sub = entry.labels.find((text) => text.toLowerCase().includes(query));
    if (!sub) return;
    const tail = document.createElement('span');
    tail.className = 'settings-nav-hit';
    tail.append(document.createTextNode('· '), settingsHighlight(sub, query));
    item.append(tail);
  });
  document.querySelectorAll('#settingsNav [data-settings-group]').forEach((group) => {
    group.hidden = ![...group.querySelectorAll('[data-settings-target]')].some((item) => !item.hidden);
  });
  return visible;
}

function resetSettingsSearch() {
  const search = $('settingsSearch');
  if (search) search.value = '';
  filterSettingsNav('');
}

/** 设置面板首次打开时补齐徽标 / 说明 / 重置入口，并绑一次交互（重复打开不重复绑） */
let settingsUiReady = false;

function initSettingsUi() {
  settingsSearchIndex = null;
  paintAllSettingsEffects();
  paintSettingsBadges();
  paintSettingsResets();
  paintSettingsPageResets();
  const content = document.querySelector('.settings-content');
  if (content && content.dataset.gateBound !== '1') {
    content.dataset.gateBound = '1';
    content.addEventListener('input', paintSettingsGates);
    content.addEventListener('change', paintSettingsGates);
  }
  paintSettingsGates();
  if (settingsUiReady) return;
  settingsUiReady = true;
  const search = $('settingsSearch');
  if (search) {
    search.addEventListener('input', () => filterSettingsNav(search.value));
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      resetSettingsSearch();
      search.blur();
      event.stopPropagation();
    });
  }
  document.querySelectorAll('[data-settings-group-toggle]').forEach((head) => {
    head.addEventListener('click', () => {
      const group = head.closest('[data-settings-group]');
      if (!group) return;
      const collapsed = group.classList.toggle('collapsed');
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
  });
  // Ctrl+F 只在设置面板开着时接管，其它页的既有快捷键不受影响
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || String(event.key).toLowerCase() !== 'f') return;
    const modal = $('modal');
    if (!modal || !modal.classList.contains('show')) return;
    event.preventDefault();
    if (search) {
      search.focus();
      search.select();
    }
  });
}

/* ── 设置：本机能力 ──
   能力清单来自主进程 info().desktopCapabilities，界面不自己猜状态；
   「自检」直接调主进程跑一次真实动作，耗时与失败原文一起回显。 */
const NP_ICONS = {
  screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/>',
  mouse: '<path d="M6 9a6 6 0 0 1 12 0v6a6 6 0 0 1-12 0Z"/><path d="M12 4v6"/>',
  keyboard: '<rect x="2" y="7" width="20" height="10" rx="2"/><path d="M6 11h.01M10 11h.01M14 11h.01M18 11h.01M7 14h10"/>',
  window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>',
  uia: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/><path d="M11 7h4a2 2 0 0 1 2 2v4"/>',
  clipboard: '<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5V4h6v1M9 11h6M9 15h4"/>',
};

function npIcon(kind) {
  return NP_ICONS[kind] || NP_ICONS.screen;
}

async function renderNativePage() {
  const caps = (state.info && state.info.desktopCapabilities) || { enabled: false, items: [] };
  const toggle = $('npEnabled');
  if (toggle) toggle.checked = caps.enabled === true;
  const grid = $('npGrid');
  if (grid) {
    grid.innerHTML = '';
    (caps.items || []).forEach((item) => {
      const card = document.createElement('div');
      card.className = 'np-card';
      card.dataset.ready = item.ready ? '1' : '0';
      const icon = document.createElement('div');
      icon.className = 'np-ico';
      icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${npIcon(item.kind)}</svg>`;
      const main = document.createElement('div');
      main.className = 'np-main';
      const name = document.createElement('div');
      name.className = 'np-name';
      name.textContent = item.name;
      const badge = document.createElement('span');
      badge.className = 'np-state';
      badge.textContent = item.ready ? '就绪' : '未启用';
      name.appendChild(badge);
      const desc = document.createElement('div');
      desc.className = 'np-desc';
      desc.textContent = item.detail || '';
      main.append(name, desc);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'np-btn';
      btn.textContent = '自检';
      btn.disabled = !item.ready;
      btn.onclick = () => runNativeSelfTest(item.kind, item.name, btn);
      card.append(icon, main, btn);
      grid.appendChild(card);
    });
  }
  await renderMcpCatalog();
}

async function runNativeSelfTest(kind, name, btn) {
  const out = $('npOut');
  if (btn) btn.disabled = true;
  if (out) out.textContent = `正在自检「${name}」…`;
  try {
    const result = await api.desktop.selfTest(kind);
    const line = `[${new Date().toLocaleTimeString()}] ${name}：${result.ok ? '通过' : '失败'} · ${result.ms}ms · ${result.detail}`;
    if (out) out.textContent = line;
    toast(result.ok ? `${name}自检通过` : `${name}自检失败：${result.detail}`);
  } catch (err) {
    if (out) out.textContent = `[${new Date().toLocaleTimeString()}] ${name}：调用失败 · ${err.message}`;
    toast(`自检失败：${err.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function renderMcpCatalog() {
  const list = $('npCatalog');
  if (!list) return;
  let items = [];
  try {
    items = await api.mcp.catalog();
  } catch {
    list.textContent = '预设目录读取失败';
    return;
  }
  list.innerHTML = '';
  items.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'np-row';
    const main = document.createElement('div');
    main.className = 'np-row-main';
    const name = document.createElement('div');
    name.className = 'np-row-name';
    name.textContent = item.name;
    (item.requires || []).forEach((dep) => {
      const tag = document.createElement('span');
      const missing = !item.available;
      tag.className = `np-tag${missing ? ' bad' : ''}`;
      tag.textContent = missing ? `缺 ${dep}` : dep;
      name.appendChild(tag);
    });
    const offline = document.createElement('span');
    offline.className = `np-tag${item.offline ? '' : ' bad'}`;
    offline.textContent = item.offline ? '可离线' : '需联网';
    name.appendChild(offline);
    const desc = document.createElement('div');
    desc.className = 'np-row-desc';
    desc.textContent = item.description;
    main.append(name, desc);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'np-btn';
    btn.textContent = item.available ? '添加' : '缺运行时';
    btn.disabled = !item.available;
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api.mcp.upsert({ id: item.id, name: item.name, command: item.command, args: item.args });
        toast(`已添加 ${item.name}，到「MCP 服务」启停`);
      } catch (err) {
        toast(`添加失败：${err.message}`);
      } finally {
        btn.disabled = false;
      }
    };
    row.append(main, btn);
    list.appendChild(row);
  });
}

async function toggleNativeEnabled(enabled) {
  try {
    const caps = await api.desktop.setEnabled(enabled);
    if (state.info) state.info.desktopCapabilities = caps;
    toast(enabled ? '本机能力已开启' : '本机能力已关闭');
    await renderNativePage();
    const plugins = await api.info();
    if (plugins) state.info = { ...state.info, ...plugins };
    if (typeof renderAssistantPlugins === 'function') renderAssistantPlugins();
  } catch (err) {
    toast(`切换失败：${err.message}`);
  }
}

(() => {
  const npToggle = $('npEnabled');
  if (npToggle) npToggle.addEventListener('change', () => toggleNativeEnabled(npToggle.checked));
})();

function fillSettingsForm() {
  const info = state.info || {};
  $('sVer').textContent = info.version || '-';
  $('sDir').textContent = info.dataDir || '-';
  $('sAccountDir').textContent = info.dataDir || '-';
  $('sPack').value = info.packDir || '';
  $('sOllama').value = info.ollamaUrl || '';
  $('sChatProvider').value = info.chatProvider || 'cloud';
  $('sOllamaModel').value = info.ollamaModel || '';
  $('sComfy').value = info.comfyUrl || '';
  $('sComfyDir').value = info.comfyDir || '';
  $('sLanguage').value = info.language || 'zh-CN';
  $('sTheme').value = info.theme || 'system';
  $('sFloating').checked = info.floatingLayout !== false;
  $('sAiSuggestions').checked = info.aiSuggestions !== false;
  $('sRemoveWatermark').checked = info.removeWatermark !== false;
  $('sCloseBehavior').value = info.closeBehavior || 'ask';
  $('sOpenAtLogin').checked = Boolean(info.openAtLogin);
  $('sTrayEnabled').checked = info.trayEnabled !== false;
  $('sAccountName').value = info.accountName || '本机创作者';
  $('sNetworkMode').value = info.networkMode || 'system';
  $('sProxyUrl').value = info.proxyUrl || '';
  $('sMemoryEnabled').checked = info.memoryEnabled !== false;
  $('sHardwareAcceleration').checked = info.hardwareAcceleration !== false;
  $('sProxyRow').style.display = $('sNetworkMode').value === 'proxy' ? '' : 'none';
  $('sTestMsg').textContent = '';
  $('sGeneralMsg').textContent = '';
  $('sNetworkMsg').textContent = '';
  $('sStorageMsg').textContent = '';
  $('sMemoryMsg').textContent = '';
  $('sAdvancedMsg').textContent = '';
  $('sCvPrefMsg').textContent = '';
  fillCanvasPrefs();
  fillPetSettings();
  renderMemories();
}

/**
 * 能力包面板：models / asr 已从安装包移出，这里按需下载安装。
 * 失败一律显示后端原文，不把"没装上"包装成成功。
 */
async function paintPacks() {
  const box = $('sPacksList');
  if (!box) return;
  if (!api || typeof api.packsList !== 'function') {
    box.textContent = '';
    const row = document.createElement('div');
    row.className = 'settings-row';
    row.textContent = '当前版本不支持能力包管理';
    box.append(row);
    return;
  }
  let list = [];
  try {
    list = (await api.packsList()) || [];
  } catch (err) {
    box.textContent = '读取能力包失败：' + (err && err.message ? err.message : String(err));
    return;
  }
  box.textContent = '';
  if (!list.length) {
    const row = document.createElement('div');
    row.className = 'settings-row';
    row.textContent = '没有登记任何能力包（assets/model-packs.json）';
    box.append(row);
    return;
  }
  list.forEach((pack) => {
    const row = document.createElement('div');
    row.className = 'settings-row';
    const copy = document.createElement('div');
    copy.className = 'settings-copy';
    const label = document.createElement('div');
    label.className = 'settings-label';
    label.textContent = String(pack.title || pack.id);
    const desc = document.createElement('div');
    desc.className = 'settings-desc';
    desc.textContent = `${pack.provides || ''} · 约 ${pack.sizeMB || '?'}MB · ${pack.installed ? '已安装' : '未安装'}`;
    copy.append(label, desc);
    const control = document.createElement('div');
    control.className = 'settings-control';
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = pack.installed ? '已安装' : '下载安装';
    btn.disabled = !!pack.installed;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '下载中…';
      let result = null;
      try {
        result = await api.packsInstall(pack.id);
      } catch (err) {
        result = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      if (result && result.ok) toast(`已安装：${pack.title}`);
      else toast(`安装失败：${(result && result.error) || '未知原因'}`);
      await paintPacks();
    });
    control.append(btn);
    row.append(copy, control);
    box.append(row);
  });
}

/* ── 模板与配方（D2）：本地 JSON 导入导出 ──
   导入失败时主进程一个字节都不写，这里只如实展示它回报的原因，不自己编"可能失败的原因"。 */
async function paintRecipes() {
  const status = $('sRecipesStatus');
  if (!status) return;
  if (!api || typeof api.recipesList !== 'function') {
    status.textContent = '当前版本不支持模板与配方导入导出';
    return;
  }
  try {
    const list = await api.recipesList();
    const templates = Array.isArray(list && list.promptTemplates) ? list.promptTemplates.length : 0;
    const recipes = Array.isArray(list && list.canvasRecipes) ? list.canvasRecipes.length : 0;
    status.textContent = templates || recipes
      ? `当前已导入 ${templates} 个模板、${recipes} 个配方。`
      : '还没有导入过自定义模板或配方。导出的 JSON 只包含你自己加的条目，内置模板不参与导出。';
  } catch (err) {
    status.textContent = '读取失败：' + (err && err.message ? err.message : String(err));
  }
}

async function runRecipeImport() {
  const btn = $('sRecipesImport');
  const status = $('sRecipesStatus');
  if (!api || typeof api.recipesImport !== 'function') return;
  if (btn) btn.disabled = true;
  try {
    const result = await api.recipesImport();
    if (!result || !result.ok) {
      const reason = (result && result.error) || '未知原因';
      if (status) status.textContent = `导入失败（未改动任何配方）：${reason}`;
      toast('导入失败：' + reason);
      return;
    }
    if (status) {
      status.textContent = result.added || result.replaced
        ? `导入完成：新增 ${result.added} 条、覆盖 ${result.replaced} 条；现有 ${result.templates} 个模板、${result.recipes} 个配方。`
        : '这份 JSON 里没有可导入的条目。';
    }
    toast('配方已导入');
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    if (status) status.textContent = '导入失败：' + reason;
    toast('导入失败：' + reason);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runRecipeExport() {
  const btn = $('sRecipesExport');
  const status = $('sRecipesStatus');
  if (!api || typeof api.recipesExport !== 'function') return;
  if (btn) btn.disabled = true;
  try {
    const result = await api.recipesExport();
    if (!result || !result.ok) {
      const reason = (result && result.error) || '未知原因';
      if (status) status.textContent = /取消/.test(reason) ? '已取消导出。' : `导出失败：${reason}`;
      if (!/取消/.test(reason)) toast('导出失败：' + reason);
      return;
    }
    if (status) status.textContent = `已导出 ${result.templates} 个模板、${result.recipes} 个配方：${result.path}`;
    toast('配方已导出');
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    if (status) status.textContent = '导出失败：' + reason;
    toast('导出失败：' + reason);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ── 导出队列（D3）：成片 / 抽帧 / 分享包共用一个串行队列 ──
   失败项停在队列里，可手动重试或跳过；重试与跳过都由主进程执行，这里只按返回值刷新。 */
const EXPORT_STATUS_LABELS = { queued: '排队中', running: '进行中', done: '已完成', error: '失败', skipped: '已跳过' };

async function paintExportQueue() {
  const box = $('cvQueueStatus');
  if (!box) return;
  if (!api || typeof api.exportsList !== 'function') {
    box.textContent = '当前版本不支持导出队列';
    return;
  }
  let jobs = [];
  try {
    jobs = (await api.exportsList()) || [];
  } catch (err) {
    box.textContent = '读取导出队列失败：' + (err && err.message ? err.message : String(err));
    return;
  }
  if (!jobs.length) {
    box.textContent = '暂无导出任务';
    return;
  }
  box.textContent = '';
  jobs.slice(-6).reverse().forEach((job) => {
    const row = document.createElement('div');
    row.className = 'cv-queue-row';
    const label = EXPORT_STATUS_LABELS[job.status] || job.status;
    const tries = job.attempts > 1 ? ` · 第 ${job.attempts} 次尝试` : '';
    const text = document.createElement('span');
    text.textContent = `${job.title} · ${label}${tries}${job.error ? `：${job.error}` : ''}`;
    row.appendChild(text);
    if (job.status === 'error') {
      const retry = document.createElement('button');
      retry.className = 'btn';
      retry.type = 'button';
      retry.textContent = '重试';
      retry.onclick = async () => {
        retry.disabled = true;
        const result = await api.exportsRetry(job.id).catch((err) => ({ ok: false, error: err && err.message ? err.message : String(err) }));
        toast(result && result.ok ? '已重新排队' : '重试失败：' + ((result && result.error) || '该任务已不在队列里'));
        void paintExportQueue();
      };
      const skip = document.createElement('button');
      skip.className = 'btn';
      skip.type = 'button';
      skip.textContent = '跳过';
      skip.onclick = async () => {
        await api.exportsSkip(job.id).catch(() => undefined);
        void paintExportQueue();
      };
      row.append(retry, skip);
    }
    box.appendChild(row);
  });
}

if ($('cvQueueRefresh')) $('cvQueueRefresh').onclick = () => { void paintExportQueue(); };
// 点了导出或打开导出设置后刷新一次队列（导出是异步的，给主进程 500ms 入队时间）
document.addEventListener('click', (event) => {
  if (!event.target.closest) return;
  if (!event.target.closest('#cvExportRun, #cvTlExport, [data-more="exportset"]')) return;
  setTimeout(() => { void paintExportQueue(); }, 500);
});

/* ── 长任务进度（C5）：主进程统一推送（能力包下载/解压、分享包打包…），界面只画这一处 ──
   percent 为 null 时画不确定态（整条半透明），不给假进度条。 */
const TASK_STATE_LABELS = { running: '进行中', done: '完成', error: '失败', cancelled: '已取消' };

function paintTaskProgress(tasks) {
  const box = $('taskProgress');
  if (!box) return;
  const list = Array.isArray(tasks) ? tasks.filter((item) => item && item.state) : [];
  const running = list.filter((item) => item.state === 'running');
  const finished = list.filter((item) => item.state !== 'running').slice(0, 2);
  const rows = [...running, ...finished].slice(0, 3);
  if (!rows.length) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.hidden = false;
  box.textContent = '';
  rows.forEach((task) => {
    const line = document.createElement('div');
    if (rows.length > 1) line.style.marginBottom = '6px';
    const head = document.createElement('div');
    head.textContent = `${task.title || task.key} · ${task.phase || TASK_STATE_LABELS[task.state] || task.state}`;
    line.appendChild(head);
    if (task.state === 'running') {
      const bar = document.createElement('div');
      bar.style.cssText = 'height:4px;border-radius:2px;background:rgba(255,255,255,.18);margin:4px 0;overflow:hidden';
      const fill = document.createElement('div');
      const percent = typeof task.percent === 'number' ? task.percent : null;
      fill.style.cssText = `height:100%;width:${percent === null ? '100%' : `${percent}%`};background:${percent === null ? 'rgba(255,255,255,.3)' : 'var(--accent, #5b8cff)'}`;
      bar.appendChild(fill);
      line.appendChild(bar);
      // 只有主进程声明 cancelable 的任务才给取消按钮，避免"按了没反应"
      if (task.cancelable && typeof api.progressCancel === 'function') {
        const cancel = document.createElement('button');
        cancel.className = 'btn';
        cancel.type = 'button';
        cancel.textContent = '取消';
        cancel.style.cssText = 'margin-top:4px;padding:2px 8px;font-size:11px';
        cancel.onclick = async () => {
          cancel.disabled = true;
          const result = await api.progressCancel(task.key).catch((err) => ({ ok: false, error: err && err.message ? err.message : String(err) }));
          if (!result || !result.ok) toast('取消失败：' + ((result && result.error) || '该任务不可取消或已结束'));
          paintTaskProgress((result && result.tasks) || []);
        };
        line.appendChild(cancel);
      }
    }
    if (task.detail) {
      const detail = document.createElement('div');
      detail.style.cssText = 'opacity:.75';
      detail.textContent = task.detail;
      line.appendChild(detail);
    }
    box.appendChild(line);
  });
}

if (api && typeof api.onProgress === 'function') {
  api.onProgress(paintTaskProgress);
  if (typeof api.progressList === 'function') {
    api.progressList().then(paintTaskProgress).catch(() => undefined);
  }
}

async function openSettings() {
  try {
    state.info = await api.info();
  } catch (err) {
    toast('读取设置失败：' + (err && err.message ? err.message : String(err)));
    return;
  }
  applyAppPreferences();
  fillSettingsForm();
  renderSkinGrid();
  initSettingsUi();
  $('modal').classList.add('show');
  switchSettingsPage(settingsPageCurrent);
  renderApiConfig();
  initModelCards();
  void paintGen3dState();
  void paintWebSearchState();
  void paintPacks();
  if ($('sPacksRefresh')) $('sPacksRefresh').onclick = () => { void paintPacks(); };
  void paintRecipes();
  if ($('sRecipesImport')) $('sRecipesImport').onclick = () => { void runRecipeImport(); };
  if ($('sRecipesExport')) $('sRecipesExport').onclick = () => { void runRecipeExport(); };
  refreshSettingsStats();
}

function closeSettings() {
  $('modal').classList.remove('show');
}

async function persistSettings(payload) {
  const res = await api.saveSettings(payload);
  if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
  state.info = await api.info();
  applyAppPreferences();
  $('userLabel').textContent = (state.info.accountName || '本机创作者') + (state.info.hasKey ? ' · 就绪' : ' · 缺 Key');
  refreshUsage();
  renderHome();
  return state.info;
}

async function savePreference(key, control) {
  const previous = state.info ? state.info[key] : undefined;
  const value = control.type === 'checkbox' ? control.checked : control.value;
  control.disabled = true;
  try {
    const info = await persistSettings({ [key]: value });
    $('sGeneralMsg').textContent = '✓ 已保存并立即应用';
    if (key === 'aiSuggestions' && value) renderSuggestions();
    // 用返回值当场回显：改完主题后 data-theme 与三个控件必须同帧一致，
    // 不能等下次 openSettings() 才纠正，否则界面会先闪一下旧状态
    syncPreferenceControls(info);
  } catch (err) {
    if (control.type === 'checkbox') control.checked = Boolean(previous);
    else control.value = previous || (key === 'theme' ? 'system' : '');
    toast('设置保存失败：' + (err && err.message ? err.message : String(err)));
  } finally {
    control.disabled = false;
  }
}

/** 把偏好类控件按返回值重刷一遍（主题 / 皮肤 / 浮岛是三处联动的，缺一处就会不同步） */
function syncPreferenceControls(info) {
  const data = info || state.info || {};
  const setValue = (id, value) => { if ($(id)) $(id).value = value; };
  const setChecked = (id, value) => { if ($(id)) $(id).checked = Boolean(value); };
  setValue('sLanguage', data.language || 'zh-CN');
  setValue('sTheme', data.theme || 'system');
  setChecked('sFloating', data.floatingLayout !== false);
  setChecked('sAiSuggestions', data.aiSuggestions !== false);
  setChecked('sRemoveWatermark', data.removeWatermark !== false);
  setValue('sCloseBehavior', data.closeBehavior || 'ask');
  setChecked('sOpenAtLogin', Boolean(data.openAtLogin));
  setChecked('sTrayEnabled', data.trayEnabled !== false);
  document.documentElement.dataset.theme = resolvedTheme(data.theme);
  document.documentElement.dataset.skin = SKINS.some((skin) => skin.id === data.skin) ? data.skin : 'gold';
  renderSkinGrid();
}

/* ── 画布偏好：与画布内「⚙ 画布设置」读写同一份 canvasPrefs ── */
const CANVAS_PREF_DEFAULTS = {
  snap: true,
  showGrid: true,
  showEdges: true,
  autosaveMs: 1500,
  defaultGenMode: 'cloud',
  exportDefaults: { ratio: '16:9', fps: 30, duration: 10, quality: 'high', format: 'mp4' },
};

function canvasPrefsOf(info) {
  const raw = (info && info.canvasPrefs) || {};
  return Object.assign({}, CANVAS_PREF_DEFAULTS, raw, {
    exportDefaults: Object.assign({}, CANVAS_PREF_DEFAULTS.exportDefaults, raw.exportDefaults || {}),
  });
}

function fillCanvasPrefs() {
  const prefs = canvasPrefsOf(state.info);
  $('sCvSnap').checked = prefs.snap !== false;
  $('sCvGrid').checked = prefs.showGrid !== false;
  $('sCvEdges').checked = prefs.showEdges !== false;
  $('sCvAutosave').value = prefs.autosaveMs;
  $('sCvGenMode').value = prefs.defaultGenMode === 'local' ? 'local' : 'cloud';
}

async function saveCanvasPrefsPatch(patch, control, revert) {
  const before = state.info ? canvasPrefsOf(state.info) : canvasPrefsOf(null);
  const next = Object.assign({}, before, patch || {});
  next.exportDefaults = Object.assign({}, before.exportDefaults, (patch && patch.exportDefaults) || {});
  if (control) control.disabled = true;
  try {
    const res = await api.saveSettings({ canvasPrefs: next });
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    state.info = await api.info();
    fillCanvasPrefs();
    $('sCvPrefMsg').textContent = '✓ 已保存并立即应用到画布';
    if (window.mcodexCanvas && window.mcodexCanvas.applyPrefs) window.mcodexCanvas.applyPrefs();
  } catch (err) {
    if (state.info) state.info.canvasPrefs = before;
    if (typeof revert === 'function') revert();
    fillCanvasPrefs();
    $('sCvPrefMsg').textContent = '✗ ' + (err && err.message ? err.message : String(err));
    toast('画布偏好保存失败：' + (err && err.message ? err.message : String(err)));
  } finally {
    if (control) control.disabled = false;
  }
}

async function refreshSettingsStats() {
  try {
    const [stats, storage, library] = await Promise.all([
      api.settingsStats(),
      api.settingsStorage(state.current ? state.current.id : undefined),
      api.assetsList(),
    ]);
    $('sRoles').textContent = String(stats.packRoles || 0);
    $('sKnowledge').textContent = (stats.knowledgeFiles || 0) + ' 个 md';
    $('sProjects').textContent = String(storage.projects || 0);
    $('sAssets').textContent = String(storage.assets || 0);
    $('sSize').textContent = typeof storage.bytes === 'number' ? fmtSize(storage.bytes) : (storage.sizeMB || 0) + ' MB';
    $('sProxyFiles').textContent = String(storage.proxyFiles || 0);
    $('sProxySize').textContent = fmtSize(storage.proxyBytes || 0);
    $('sAccountProjects').textContent = (storage.projects || 0) + ' 个项目';
    $('sAssetAll').textContent = String((library.rows || []).length);
    $('sAssetSize').textContent = fmtSize(library.total || 0);
    $('sAssetCurrent').textContent = String(storage.currentAssets || 0);
  } catch (err) {
    $('sStorageMsg').textContent = '读取统计失败：' + (err && err.message ? err.message : String(err));
  }
}

function renderMemories() {
  const memories = (state.info && Array.isArray(state.info.memories)) ? state.info.memories : [];
  $('sMemoryCount').textContent = memories.length + ' 条';
  const list = $('sMemoryList');
  list.innerHTML = '';
  if (!memories.length) {
    const empty = document.createElement('div');
    empty.className = 'settings-desc';
    empty.textContent = '还没有记忆。添加后，只有开启记忆时才会注入模型上下文。';
    list.appendChild(empty);
    return;
  }
  memories.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).forEach((memory) => {
    const row = document.createElement('div');
    row.className = 'memory-item';
    const text = document.createElement('div');
    text.className = 'memory-text';
    text.textContent = memory.text;
    const date = document.createElement('span');
    date.className = 'memory-date';
    date.textContent = memory.updatedAt ? new Date(memory.updatedAt).toLocaleDateString('zh-CN') : '';
    const del = document.createElement('button');
    del.type = 'button';
    del.title = '删除这条记忆';
    del.textContent = '×';
    del.onclick = async () => {
      const res = await api.memoryDelete(memory.id);
      if (!res || !res.ok) return toast((res && res.error) || '删除失败');
      state.info.memories = res.memories || [];
      renderMemories();
      toast('记忆已删除');
    };
    row.append(text, date, del);
    list.appendChild(row);
  });
}

async function refreshUpdates() {
  $('sUpdateStatus').textContent = '正在扫描本地安装包…';
  try {
    const res = await api.settingsUpdates();
    $('sVer').textContent = res.currentVersion || (state.info && state.info.version) || '-';
    $('sBuildType').textContent = res.buildType || '便携版';
    $('sUpdateStatus').textContent = res.message || (res.hasUpdate ? `发现 ${res.latestVersion}` : '暂无更新的本地安装包');
    $('sUpdatePath').textContent = res.latestPath || res.releaseDir || '-';
  } catch (err) {
    $('sUpdateStatus').textContent = '检查失败：' + (err && err.message ? err.message : String(err));
  }
  if (remoteState.checkedAt) paintRemote();
}

/* ── 远程更新：全帧引擎（本体）与专家团（pack）各自独立判定 ── */
const remoteState = { app: null, pack: null, repo: '', checkedAt: '', busy: false };

function paintRemote() {
  const app = remoteState.app;
  const pack = remoteState.pack;
  $('sRemoteRepo').textContent = remoteState.repo ? 'GitHub · ' + remoteState.repo : '-';
  $('sRemoteChecked').textContent = remoteState.checkedAt ? new Date(remoteState.checkedAt).toLocaleString() : '-';
  if (app) {
    $('sRemoteAppVer').textContent = app.latestVersion || '-';
    $('sRemoteAppState').textContent = app.message || (app.hasUpdate ? `发现 ${app.latestVersion}` : '已是最新');
  }
  if (pack) {
    $('sRemotePackVer').textContent = pack.latestVersion || '-';
    $('sRemotePackState').textContent = pack.message || (pack.hasUpdate ? `发现 ${pack.latestVersion}` : '已是最新');
  }
  $('sRemoteDownloadApp').disabled = !(app && app.hasUpdate && app.asset);
  $('sRemoteInstallPack').disabled = !(pack && pack.hasUpdate && pack.asset);
}

async function checkRemoteUpdates(silent) {
  if (remoteState.busy || typeof api.updateCheck !== 'function') return;
  remoteState.busy = true;
  if (!silent) {
    $('sRemoteAppState').textContent = '正在检查远程版本…';
    $('sRemotePackState').textContent = '正在检查远程版本…';
  }
  try {
    const res = await api.updateCheck();
    remoteState.app = res.app || null;
    remoteState.pack = res.pack || null;
    remoteState.repo = res.repo || '';
    remoteState.checkedAt = res.checkedAt || '';
    paintRemote();
    if (silent) {
      const parts = [];
      if (res.app && res.app.hasUpdate) parts.push(`本体 ${res.app.latestVersion}`);
      if (res.pack && res.pack.hasUpdate) parts.push(`专家团 ${res.pack.latestVersion}`);
      if (parts.length) toast(`发现新版本：${parts.join(' / ')}（设置 → 软件更新）`);
    }
  } catch (err) {
    const msg = '检查失败：' + (err && err.message ? err.message : String(err));
    $('sRemoteAppState').textContent = msg;
    $('sRemotePackState').textContent = msg;
  } finally {
    remoteState.busy = false;
  }
}

$('sRemoteCheck').onclick = () => checkRemoteUpdates(false);

$('sRemoteDownloadApp').onclick = async () => {
  $('sRemoteAppState').textContent = '正在下载安装包…';
  $('sRemoteDownloadApp').disabled = true;
  const res = await api.updateDownload();
  if (!res || !res.ok) {
    $('sRemoteAppState').textContent = '下载失败：' + ((res && res.error) || '未知原因');
    $('sRemoteDownloadApp').disabled = false;
    return;
  }
  $('sRemoteAppState').textContent = res.verified
    ? `已下载并校验通过：${res.version}，退出应用后手动覆盖 exe`
    : `已下载：${res.version}，该发布未提供 sha256，无法校验完整性`;
  $('sUpdatePath').textContent = res.path || '-';
  toast('安装包已下载，目录已打开');
};

$('sRemoteInstallPack').onclick = async () => {
  $('sRemotePackState').textContent = '正在下载并安装专家团…';
  $('sRemoteInstallPack').disabled = true;
  const res = await api.packInstall();
  if (!res || !res.ok) {
    $('sRemotePackState').textContent = '专家团更新失败：' + ((res && res.error) || '未知原因');
    $('sRemoteInstallPack').disabled = false;
    return;
  }
  $('sRemotePackState').textContent = `已切到专家团 ${res.version}${res.displayName ? '《' + res.displayName + '》' : ''}${res.warning ? '（' + res.warning + '）' : ''}`;
  toast('专家团已更新');
  await refreshUpdates();
};

// 启动静默检查：只比对版本，有新版才提示，不自动下载
setTimeout(() => { checkRemoteUpdates(true); }, 6000);


async function refreshComfyStatus() {
  $('sComfyState').textContent = '正在检测 ComfyUI…';
  const res = await api.comfyStatus();
  $('sComfyState').textContent = res.running
    ? '✓ ComfyUI 运行中' + (res.started ? '（由全帧引擎启动）' : '')
    : '○ ComfyUI 未就绪' + (res.error ? ' · ' + res.error : '');
}

function coreSettingsPayload() {
  return {
    packDir: $('sPack').value.trim(),
    ollamaUrl: $('sOllama').value.trim(),
    ollamaModel: $('sOllamaModel').value.trim(), chatProvider: $('sChatProvider').value,
    comfyUrl: $('sComfy').value.trim(), comfyDir: $('sComfyDir').value.trim(),
  };
}

async function saveCoreSettings(extra) {
  // 先把这一批会写盘的地址 / 路径过一遍校验：主进程只会回泛化报错，说不清是哪个框填错
  if (!guardSettings(['sPack', 'sOllama', 'sComfy', 'sComfyDir'])) return null;
  const payload = { ...coreSettingsPayload(), ...(extra || {}) };
  await persistSettings(payload);
  state.roles = await api.roles();
  renderRoles();
  renderModelsSummary();
  toast('设置已保存');
}

function refreshUsage() {
  const info = state.info || {};
  $('uModel').textContent = info.model || '-';
  $('uBase').textContent = info.baseUrl || '-';
  $('uRuns').textContent = String(state.runs);
  $('uTools').textContent = String(state.tools);
  $('uDir').textContent = info.projectRoot || '-';
}

/* ── 用量计数：AI 助手与创作编辑器共用 ──
   此前只有创作编辑器那条旧链路会自增，助手聊完回看「用量统计」仍是 0；
   这里订阅助手运行事件，按 run.started 计任务、tool.started 计工具调用，
   计数时若正停在该页就即时刷新，不用等重新进入页面。 */
(function trackAssistantUsage() {
  if (!api.assistant || typeof api.assistant.onRun !== 'function') return;
  const countedRuns = new Set();
  const bump = (runs, tools) => {
    state.runs += runs;
    state.tools += tools;
    const page = $('page-usage');
    if (page && page.classList.contains('active')) refreshUsage();
  };
  api.assistant.onRun((payload) => {
    const event = payload && (payload.event || payload);
    if (!event || !event.type) return;
    if (event.type === 'run.started') {
      // 同一 runId 可能因重连重复下发，用集合去重；缺 runId 时按事件时间戳兜底
      const key = String(payload.runId || event.at || '');
      if (key && countedRuns.has(key)) return;
      if (key) countedRuns.add(key);
      bump(1, 0);
      return;
    }
    if (event.type === 'tool.started') bump(0, 1);
  });
})();

/* ── 事件绑定 ── */
window.__qfPerf && window.__qfPerf.mark('seg:事件绑定');
/* ══ 创意灵感入口（P1）与方向卡（P2）═══════════════════════════
   为什么要收成一个模块：首页 / 创作编辑器 / 空画布三处如果各写一份输入行，
   示例、最近想法、能力门控迟早会漂移（空态与门控已经在别处踩过一次）。
   所以 DOM 只有 #inspireBar 一个，切页时搬到当前宿主；内容全部由下面的状态投影出来，
   生成中途切页回来还能看到同样的卡片流——状态不依赖 DOM 是否在文档里。 */
const INSPIRE_RECENT_KEY = 'mcodex.inspire.recent';
const INSPIRE_RECENT_MAX = 5;
/** 示例只求「让第一次用的人敢点」：四个不同题材，一句一行，能直接改成自己的 */
const INSPIRE_EXAMPLES = [
  '雨夜便利店，两个陌生人交换秘密',
  '外卖员送错一单，救了一场婚礼',
  '老式电梯总停在从未去过的楼层',
  '奶奶的旧收音机每天播明天的新闻',
];
const INSPIRE_STYLES = ['自动', '悬疑', '荒诞喜剧', '温柔治愈', '黑色幽默', '科幻', '纪实'];
const INSPIRE_DURATIONS = ['自动', '30 秒', '60 秒', '90 秒', '120 秒'];
/** 等这么久还没收尾就当成失败：卡在「生成中」比给一句可重试的错更难受 */
const INSPIRE_TIMEOUT_MS = 40000;

const inspire = {
  text: '',
  style: INSPIRE_STYLES[0],
  duration: INSPIRE_DURATIONS[0],
  /** idle | running | done | error */
  status: 'idle',
  directions: [],
  /** 本轮正在累积的方向（收到一条就替换 directions，做到流式出现） */
  next: [],
  degraded: false,
  error: '',
  seed: 0,
  batch: 0,
  sessionId: '',
  buffer: '',
  /** 上一批方向：换一批之后还能退回去 */
  history: [],
  recent: [],
  onPick: null,
  onDirectGenerate: null,
  directGenerate: false,
  canvasOpen: false,
  timer: 0,
  host: null,
  /** 统一入口节点本身：宿主被清空时它会被从文档里摘掉，靠这份引用重新挂回去 */
  bar: null,
};

/**
 * 有没有可用的对话模型。
 * 判据只用现有接口：主进程 studioInfo 的 hasKey 已经涵盖了 .env、自定义 LLM 与 ollama 三种来源；
 * 快照还没到或字段缺失时一律当成「已配置」——宁可多放一次失败，也不要误锁住能用的人。
 */
function inspireModelReady() {
  if (!state.info || typeof state.info.hasKey !== 'boolean') return true;
  return state.info.hasKey;
}

function openInspireModelsPage() {
  const host = window.mcodexAssistantHost;
  if (host && typeof host.openPage === 'function') {
    Promise.resolve(host.openPage('settings', { page: 'models' })).catch(() => {});
    return;
  }
  openSettingsPage('models').catch(() => {});
}

function loadInspireRecent() {
  let list = [];
  try {
    const raw = window.qfPrefs && typeof window.qfPrefs.get === 'function' ? window.qfPrefs.get(INSPIRE_RECENT_KEY) : '';
    const parsed = JSON.parse(raw || '[]');
    if (Array.isArray(parsed)) list = parsed;
  } catch { list = []; }
  const seen = new Set();
  inspire.recent = list
    .map((item) => String(item == null ? '' : item).trim())
    .filter((item) => item && !seen.has(item) && seen.add(item))
    .slice(0, INSPIRE_RECENT_MAX);
}

function pushInspireRecent(text) {
  const idea = String(text || '').trim();
  if (!idea) return;
  // 去重后放最前：同一条想法反复用不该在列表里出现两遍
  inspire.recent = [idea, ...inspire.recent.filter((item) => item !== idea)].slice(0, INSPIRE_RECENT_MAX);
  try {
    if (window.qfPrefs && typeof window.qfPrefs.set === 'function') {
      window.qfPrefs.set(INSPIRE_RECENT_KEY, JSON.stringify(inspire.recent));
    }
  } catch { /* 偏好写失败不影响本轮结果 */ }
  paintInspireRecent();
}

/** 输入框里的当前值优先：用户可能刚改完还没失焦 */
function currentInspireText() {
  const input = $('inspireInput');
  return String((input ? input.value : inspire.text) || '').trim();
}

function fillInspireInput(text) {
  const value = String(text || '');
  inspire.text = value;
  const input = $('inspireInput');
  if (input) {
    input.value = value;
    input.focus();
    // 光标放到末尾而不是全选：用户多半只想在后面补一句
    const end = value.length;
    try { input.setSelectionRange(end, end); } catch { /* 部分输入类型不支持选区 */ }
  }
  paintInspireExamples();
}

/* ── 结构：只建一次，之后所有变化都走 sync/paint，避免每次重绘打断正在输入的焦点 ── */
function buildInspireSkeleton(bar) {
  if (!bar || bar.dataset.ready === '1') return;
  bar.dataset.ready = '1';
  bar.textContent = '';

  const row = document.createElement('div');
  row.className = 'inspire-row';

  const mark = document.createElement('span');
  mark.className = 'inspire-mark';
  mark.textContent = '✦';
  mark.setAttribute('aria-hidden', 'true');

  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'inspireInput';
  input.className = 'inspire-input';
  input.maxLength = 120;
  input.autocomplete = 'off';
  input.placeholder = '说一句你的想法，例如「雨夜便利店，两个陌生人交换秘密」';
  input.setAttribute('aria-label', '一句话想法');
  input.oninput = () => {
    inspire.text = input.value;
    paintInspireExamples();
  };
  input.onkeydown = (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    // Ctrl+Enter 是给熟练用户的捷径：跳过方向直接产出；没开这条路时与回车等价
    if ((event.ctrlKey || event.metaKey) && inspire.directGenerate) {
      void runInspireDirect();
      return;
    }
    void startInspireDirections('new');
  };

  const styleWrap = buildInspireSelect('inspireStyle', '风格', INSPIRE_STYLES, (value) => {
    inspire.style = value;
  });
  const durationWrap = buildInspireSelect('inspireDuration', '时长', INSPIRE_DURATIONS, (value) => {
    inspire.duration = value;
  });

  const go = document.createElement('button');
  go.type = 'button';
  go.id = 'inspireGo';
  go.className = 'btn primary inspire-go';
  go.textContent = '生成方向';
  go.onclick = () => {
    // 置灰态下按钮仍可点：直接把人送到配置页，比「点了没反应」少一次困惑
    if (!inspireModelReady()) {
      toast('未配置模型，先去设置接入对话模型', 'error');
      openInspireModelsPage();
      return;
    }
    void startInspireDirections('new');
  };

  row.append(mark, input, styleWrap, durationWrap, go);

  const note = document.createElement('button');
  note.type = 'button';
  note.id = 'inspireNote';
  note.className = 'inspire-note';
  note.hidden = true;
  note.textContent = '未配置模型 · 去配置';
  note.onclick = () => openInspireModelsPage();

  const examples = document.createElement('div');
  examples.className = 'inspire-examples';
  examples.id = 'inspireExamples';
  INSPIRE_EXAMPLES.forEach((item) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'inspire-chip';
    chip.textContent = item;
    chip.title = item;
    chip.onclick = () => fillInspireInput(item);
    examples.appendChild(chip);
  });

  const recent = document.createElement('div');
  recent.className = 'inspire-recent';
  recent.id = 'inspireRecent';
  recent.hidden = true;

  const cards = document.createElement('div');
  cards.className = 'inspire-cards';
  cards.id = 'inspireCards';
  cards.hidden = true;

  // 进度面板常挂在入口里（默认隐藏）：切页搬运节点时进度跟着一起走，不用在别处再找一个落点
  const progress = document.createElement('div');
  progress.className = 'inspire-progress';
  progress.id = 'inspireProgress';
  progress.hidden = true;

  bar.append(row, note, examples, recent, cards, progress);
}

function buildInspireSelect(id, label, values, onChange) {
  const wrap = document.createElement('label');
  wrap.className = 'inspire-pick';
  const text = document.createElement('span');
  text.textContent = label;
  const select = document.createElement('select');
  select.id = id;
  select.setAttribute('aria-label', label);
  values.forEach((value) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });
  select.value = values[0];
  select.onchange = () => onChange(select.value);
  wrap.append(text, select);
  return wrap;
}

/**
 * 取统一入口节点。
 * 画布空态卡片重建时会 textContent 清空宿主，节点会被从文档里摘掉，
 * 那时 getElementById 找不到它——所以留一份内存引用，重新挂回去即可，
 * 状态都在 inspire 里，不会因为一次重建就丢。
 */
function inspireBarNode() {
  if (inspire.bar) return inspire.bar;
  const inDoc = $('inspireBar');
  if (inDoc) inspire.bar = inDoc;
  return inspire.bar;
}

/**
 * 把一个宿主挂上统一入口：三处入口都调这一个函数，行为因此天然一致。
 * opts.onPick 留给 P3（选中方向 → 三件套产出）；opts.directGenerate 打开 Ctrl+Enter 捷径。
 */
function renderInspireBar(host, opts = {}) {
  const bar = inspireBarNode();
  if (!bar || !host) return null;
  if (typeof opts.onPick === 'function') inspire.onPick = opts.onPick;
  if (typeof opts.onDirectGenerate === 'function') inspire.onDirectGenerate = opts.onDirectGenerate;
  if (typeof opts.directGenerate === 'boolean') inspire.directGenerate = opts.directGenerate;
  buildInspireSkeleton(bar);
  if (bar.parentElement !== host) host.appendChild(bar);
  bar.hidden = false;
  inspire.host = host;
  syncInspireBar();
  return bar;
}

function syncInspireBar() {
  const bar = $('inspireBar');
  if (!bar) return;
  const input = $('inspireInput');
  // 只在没聚焦时回写：否则流式刷新会把正在输入的光标顶走
  if (input && document.activeElement !== input && input.value !== inspire.text) input.value = inspire.text;
  const styleSel = $('inspireStyle');
  if (styleSel && styleSel.value !== inspire.style) styleSel.value = inspire.style;
  const durSel = $('inspireDuration');
  if (durSel && durSel.value !== inspire.duration) durSel.value = inspire.duration;
  paintInspireGate();
  paintInspireExamples();
  paintInspireRecent();
  paintInspireCards();
  // 重新挂到新宿主后照状态重画进度：生成中切页回来看到的仍是同一份进度，不会重跑
  paintInspireProgress();
}

function paintInspireGate() {
  const ready = inspireModelReady();
  const go = $('inspireGo');
  if (go) {
    go.classList.toggle('is-gated', !ready);
    go.setAttribute('aria-disabled', ready ? 'false' : 'true');
    if (ready) delete go.dataset.gated;
    else go.dataset.gated = '1';
  }
  const note = $('inspireNote');
  if (note) note.hidden = ready;
}

function paintInspireExamples() {
  const box = $('inspireExamples');
  if (!box) return;
  // 空输入才给示例：已经写了想法再摆四个例子只会挤占视线
  box.hidden = Boolean(currentInspireText());
}

function paintInspireRecent() {
  const box = $('inspireRecent');
  if (!box) return;
  box.textContent = '';
  if (!inspire.recent.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const label = document.createElement('span');
  label.className = 'inspire-recent-label';
  label.textContent = '最近想法';
  box.appendChild(label);
  inspire.recent.forEach((idea) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'inspire-chip';
    chip.textContent = idea;
    chip.title = idea;
    chip.onclick = () => fillInspireInput(idea);
    box.appendChild(chip);
  });
}

function paintInspireCards() {
  const box = $('inspireCards');
  if (!box) return;
  box.textContent = '';
  const hasCards = inspire.directions.length > 0;
  if (!hasCards && inspire.status === 'idle' && !inspire.error) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  // 第一张还没来时给一条轻量进度：不挡操作、不弹窗，和全站加载态同一套
  if (inspire.status === 'running' && !hasCards) box.appendChild(ui.loading('正在想 3 个方向…'));
  inspire.directions.forEach((direction, index) => box.appendChild(renderInspireCard(direction, index)));
  // 失败只追加一行可重试的说明，已经出现的卡片一张不删
  if (inspire.status === 'error' && inspire.error) {
    box.appendChild(ui.error({
      text: inspire.error,
      retry: () => { void startInspireDirections('retry'); },
    }));
  }
  if (hasCards) box.appendChild(renderInspireFoot());
}

function renderInspireCard(direction, index) {
  const card = document.createElement('div');
  card.className = `inspire-card${inspire.degraded ? ' is-degraded' : ''}`;
  card.dataset.index = String(index);

  const title = document.createElement('div');
  title.className = 'inspire-card-title';
  title.textContent = direction.title || `方向 ${index + 1}`;
  card.appendChild(title);

  if (direction.logline) {
    const logline = document.createElement('div');
    logline.className = 'inspire-card-logline';
    logline.textContent = direction.logline;
    card.appendChild(logline);
  }
  if (direction.beats.length) {
    const list = document.createElement('ul');
    list.className = 'inspire-beats';
    direction.beats.forEach((beat) => {
      const item = document.createElement('li');
      item.textContent = beat;
      list.appendChild(item);
    });
    card.appendChild(list);
  }
  if (direction.output) {
    const output = document.createElement('div');
    output.className = 'inspire-card-output';
    output.textContent = `产出：${direction.output}`;
    card.appendChild(output);
  }

  const acts = document.createElement('div');
  acts.className = 'inspire-card-acts';
  // 降级卡没有结构化字段，动作统一收在卡片流底部的「直接生成」上，不再逐张摆按钮
  if (!inspire.degraded) {
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'btn primary';
    pick.textContent = '选这个';
    pick.dataset.act = 'pick';
    pick.onclick = () => pickInspireDirection(direction);
    const refine = document.createElement('button');
    refine.type = 'button';
    refine.className = 'btn';
    refine.textContent = '再改一句';
    refine.dataset.act = 'refine';
    refine.onclick = () => fillInspireInput(direction.logline || direction.title || '');
    acts.append(pick, refine);
  }
  if (acts.children.length) card.appendChild(acts);
  return card;
}

function renderInspireFoot() {
  const foot = document.createElement('div');
  foot.className = 'inspire-foot';
  const hint = document.createElement('span');
  hint.className = 'inspire-foot-hint';
  hint.textContent = inspire.degraded
    ? '模型没按结构返回，先按纯文本拆成了几张卡'
    : `第 ${Math.max(1, inspire.batch)} 批 · 选一个方向继续`;
  foot.appendChild(hint);

  const reroll = document.createElement('button');
  reroll.type = 'button';
  reroll.className = 'btn';
  reroll.textContent = '换一批';
  reroll.onclick = () => { void startInspireDirections('reroll'); };
  foot.appendChild(reroll);

  // 降级批次只有一个「直接生成」：纯文本卡没有可结构化回填的字段，给多了反而误导
  if (inspire.degraded) {
    const direct = document.createElement('button');
    direct.type = 'button';
    direct.className = 'btn primary';
    direct.textContent = '直接生成';
    direct.onclick = () => { void runInspireDirect(); };
    foot.appendChild(direct);
  }

  // 历史只留最近几批：换一批之后手滑还能退回去，不做全局撤销栈
  if (inspire.history.length) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'btn';
    back.textContent = '回到上一批';
    back.onclick = () => {
      const previous = inspire.history.pop();
      if (!previous) return;
      inspire.directions = previous.directions;
      inspire.degraded = previous.degraded;
      inspire.batch = previous.batch;
      inspire.status = 'done';
      inspire.error = '';
      paintInspireCards();
    };
    foot.appendChild(back);
  }
  return foot;
}

/* ── 方向卡：请求与解析 ── */

function inspirePrompt(text, seed) {
  const style = inspire.style === '自动' ? '不限' : inspire.style;
  const duration = inspire.duration === '自动' ? '不限' : inspire.duration;
  // 严格 schema 是有意的：卡片要按字段渲染，模型多寒暄一句就只能退回纯文本卡。
  // 措辞也有意避开助手的两个前置解析：
  //   1) 动作解析（hermes）：命中「时长 / 字幕 / 导出」这类词会把消息当成时间线指令直接派发，
  //      根本不会走对话模型，方向卡就拿不到 JSON；
  //   2) 自动编排：命中「依次 / 再 / 最后」与「生成 / 改写」这类词的长消息会被升级成编排流程，
  //      而编排需要项目工作区，在首页 / 空画布上会被直接拒绝。
  // 所以时长写成「片长」，也不使用「生成 / 改写 / 依次」这些词。
  return [
    '只输出 JSON，不要解释，也不要 Markdown 代码块。',
    `想法：${text}`,
    `风格：${style}；片长：${duration}`,
    `随机种子：${seed}（换种子要给完全不同的方向）`,
    '按下面的结构返回，必须 3 条：',
    '{"directions":[{"title":"悬疑 · 90 秒","logline":"一句定位","beats":["主角","冲突","落点"],"output":"剧本 + 6 镜分镜"}]}',
    '字段要求：title 带风格与片长；logline 一句 30 字内；beats 刚好 3 条，对应主角 / 冲突 / 落点；output 说明成品是什么。',
  ].join('\n');
}

function normalizeInspireDirections(list) {
  const rows = Array.isArray(list) ? list : [];
  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title == null ? '' : item.title).trim();
    const logline = String(item.logline || item.summary || item.idea || '').trim();
    if (!title && !logline) continue;
    const beats = Array.isArray(item.beats)
      ? item.beats.map((beat) => String(beat == null ? '' : beat).trim()).filter(Boolean).slice(0, 3)
      : [];
    out.push({
      title: title || '未命名方向',
      logline,
      beats,
      output: String(item.output || '').trim(),
    });
    if (out.length >= 3) break;
  }
  return out;
}

/** 找与 open 位置配平的花括号；返回 -1 表示流式还没闭合 */
function matchInspireBrace(text, open) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (!depth) return i;
    }
  }
  return -1;
}

/** 兜底：逐个「花括号配平」的对象试解析，流式未闭合时跳过、继续找下一个 */
function scanInspireDirections(text) {
  const out = [];
  const seen = new Set();
  let index = 0;
  while (index < text.length && out.length < 3) {
    const open = text.indexOf('{', index);
    if (open < 0) break;
    const close = matchInspireBrace(text, open);
    if (close < 0) {
      // 外层对象还没闭合：从下一个 { 继续，先把内层已经完整的对象捡出来
      index = open + 1;
      continue;
    }
    try {
      const parsed = JSON.parse(text.slice(open, close + 1));
      const rows = parsed && Array.isArray(parsed.directions) ? parsed.directions : [parsed];
      for (const direction of normalizeInspireDirections(rows)) {
        const key = `${direction.title}|${direction.logline}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(direction);
        if (out.length >= 3) break;
      }
    } catch { /* 不是合法 JSON：跳过这一段 */ }
    index = close + 1;
  }
  return out;
}

/**
 * 解析模型回复。先尝试「首个 { 到末个 }」整段 JSON；
 * 流式未闭合或整段解析失败时退回逐对象扫描，这样第一张卡能先出现；
 * 完全解析不出来则由调用方降级成纯文本卡——不允许卡在「生成中」。
 */
function parseInspireResponse(raw) {
  const text = String(raw || '');
  if (!text.trim()) return [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1));
      const list = normalizeInspireDirections(data && (data.directions || data.list || data.items));
      if (list.length) return list;
    } catch { /* 落到逐对象扫描 */ }
  }
  return scanInspireDirections(text);
}

/** 降级：按空行切段，首行当标题、其余当定位；段数不足就按行三等分 */
function degradeInspireText(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  let blocks = text.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  if (blocks.length < 2) {
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length >= 3) {
      const size = Math.ceil(lines.length / 3);
      blocks = [lines.slice(0, size), lines.slice(size, size * 2), lines.slice(size * 2)]
        .filter((group) => group.length)
        .map((group) => group.join(' '));
    }
  }
  return blocks.slice(0, 3).map((block, index) => {
    const rows = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const title = String(rows[0] || `方向 ${index + 1}`)
      .replace(/^[#*\-\s]+/, '')
      .replace(/^\d+[.、)]\s*/, '')
      .slice(0, 40);
    return { title, logline: rows.slice(1).join(' '), beats: [], output: '' };
  });
}

function absorbInspireBuffer() {
  const parsed = parseInspireResponse(inspire.buffer);
  if (parsed.length <= inspire.next.length) return;
  // 收到一条就换掉一处：第一张先可点，不必等三张齐
  inspire.next = parsed;
  inspire.directions = parsed.slice();
  inspire.degraded = false;
  paintInspireCards();
}

function finishInspire(kind, message) {
  clearTimeout(inspire.timer);
  inspire.timer = 0;
  const parsed = parseInspireResponse(inspire.buffer);
  if (parsed.length) {
    inspire.next = parsed;
    inspire.directions = parsed.slice();
    inspire.degraded = false;
    inspire.status = 'done';
    inspire.error = '';
    pushInspireRecent(inspire.text);
  } else if (kind === 'done' && inspire.buffer.trim()) {
    // 模型没按结构说：降级成纯文本卡 + 「直接生成」，流程照常往下走
    inspire.directions = degradeInspireText(inspire.buffer);
    inspire.degraded = true;
    inspire.status = 'done';
    inspire.error = '';
    pushInspireRecent(inspire.text);
  } else {
    inspire.status = 'error';
    inspire.error = message || '没拿到方向，可以重试';
    // 已经出现的卡片保持不动，只多一条可重试的失败行
  }
  const go = $('inspireGo');
  if (go) ui.busy(go, false);
  paintInspireCards();
  paintInspireGate();
  if (inspire.status === 'error') toast(inspire.error, 'error');
}

async function ensureInspireSession(text) {
  if (inspire.sessionId) return inspire.sessionId;
  const created = await api.assistant.create({ title: `灵感方向 · ${text.slice(0, 12)}` });
  const id = created && created.id ? String(created.id) : '';
  if (!id) throw new Error('无法创建助手会话');
  inspire.sessionId = id;
  return id;
}

/**
 * 生成三个方向。
 * kind：new=新想法（开新会话）/ reroll=换一批（同输入换种子）/ retry=失败重试
 */
async function startInspireDirections(kind = 'new') {
  if (inspire.status === 'running') {
    toast('正在生成，稍等一下');
    return;
  }
  const text = currentInspireText();
  if (!text) {
    const input = $('inspireInput');
    if (input) input.focus();
    toast('先写一句想法');
    return;
  }
  inspire.text = text;
  if (!inspireModelReady()) {
    toast('未配置模型，先去设置接入对话模型', 'error');
    openInspireModelsPage();
    return;
  }
  if (!api.assistant || typeof api.assistant.send !== 'function') {
    toast('助手尚未就绪，请稍后重试', 'error');
    return;
  }

  // 换一批 / 重试用同一条会话（保留上下文差异很小），新想法另起一条，
  // 免得历史列表里堆一串几乎相同的会话
  if (kind === 'new') inspire.sessionId = '';
  if (inspire.directions.length) {
    inspire.history.push({
      directions: inspire.directions,
      degraded: inspire.degraded,
      batch: inspire.batch,
    });
    if (inspire.history.length > 5) inspire.history.shift();
  }
  if (kind === 'reroll') inspire.seed += 1;
  inspire.batch += 1;
  inspire.status = 'running';
  inspire.error = '';
  inspire.buffer = '';
  inspire.next = [];
  // 上一批已经进了 history（可「回到上一批」），这里先清空旧卡：
  // 否则流式替换时卡片会先少后多，看起来像闪了一下
  inspire.directions = [];
  inspire.degraded = false;
  paintInspireCards();
  paintInspireGate();
  const go = $('inspireGo');
  if (go) ui.busy(go, true, '生成中…');

  clearTimeout(inspire.timer);
  inspire.timer = setTimeout(() => {
    if (inspire.status !== 'running') return;
    finishInspire('timeout', '生成超时，可以重试');
  }, INSPIRE_TIMEOUT_MS);

  try {
    const sessionId = await ensureInspireSession(text);
    const result = await api.assistant.send({
      sessionId,
      projectId: (state.current && state.current.id) || undefined,
      text: inspirePrompt(text, inspire.seed),
      model: 'auto',
      thinking: 'default',
      // 只要一段 JSON，不该停下来等工具审批；manual 反而会把流程卡在「等待允许」
      permission: 'auto',
    });
    if (!result || result.ok === false) throw new Error((result && result.error) || '发送失败');
  } catch (err) {
    finishInspire('error', `生成失败：${errText(err)}`);
  }
}

/** Ctrl+Enter 捷径：跳过方向直接产出（真正的三件套在 P3，这里先把入口接好） */
async function runInspireDirect(direction) {
  const text = currentInspireText();
  if (!text) {
    const input = $('inspireInput');
    if (input) input.focus();
    toast('先写一句想法');
    return;
  }
  const payload = direction || { title: '', logline: text, beats: [], output: '' };
  const handler = inspire.onDirectGenerate
    || (window.qfInspire && typeof window.qfInspire.onDirectGenerate === 'function' ? window.qfInspire.onDirectGenerate : null);
  if (typeof handler === 'function') {
    try {
      const out = handler(payload, inspireContext());
      if (out && typeof out.then === 'function') out.catch((err) => toast(`直接生成失败：${errText(err)}`, 'error'));
    } catch (err) {
      toast(`直接生成失败：${errText(err)}`, 'error');
    }
    return;
  }
  toast('「直接生成剧本 + 分镜」在下一步接入');
}

function inspireContext() {
  return {
    idea: inspire.text,
    style: inspire.style,
    duration: inspire.duration,
    batch: inspire.batch,
    seed: inspire.seed,
    degraded: inspire.degraded,
  };
}

/**
 * 「选这个」：本轮只把方向交给宿主回调（P3 用它产出剧本 / 分镜 / 画布节点）。
 * 回调签名：onPick(direction, context)
 *   direction = { title, logline, beats: string[], output }
 *   context   = { idea, style, duration, batch, seed, degraded }
 */
function pickInspireDirection(direction) {
  const handler = inspire.onPick
    || (window.qfInspire && typeof window.qfInspire.onPick === 'function' ? window.qfInspire.onPick : null);
  if (typeof handler !== 'function') {
    toast('已选中这个方向，「生成剧本 + 分镜」在下一步接入');
    return;
  }
  try {
    const out = handler(direction, inspireContext());
    if (out && typeof out.then === 'function') out.catch((err) => toast(`选这个失败：${errText(err)}`, 'error'));
  } catch (err) {
    toast(`选这个失败：${errText(err)}`, 'error');
  }
}

/* ══ 创意灵感入口（P3）：选中即产出三件套 ═══════════════════════════
   为什么把三段拆成三条独立的段而不是一个大事务：剧本、分镜、画布失败的原因完全不同
   （模型没按结构说 / 等待超时 / 写盘失败），串成一个大事务时任何一段失败都会把
   已经写好的产出一起判死刑，用户看到的是「全没了」。所以每段自己落盘、自己记状态、
   自己可重试，后一段不依赖前一段的内容——画布链路只用方向本身。 */

/** 每段的等待上限：卡在「进行中」比给一句可重试的失败更难受 */
const INSPIRE_ASK_TIMEOUT_MS = 60000;
const INSPIRE_STEP_TEXT = { pending: '待处理', running: '进行中', done: '完成', failed: '失败' };

/**
 * 三件套的运行态。放模块级而不是挂在 DOM 上：切页会把 #inspireBar 搬到别的宿主，
 * 空画布卡重建还会把节点摘掉，进度只要存在 DOM 里就会随一次重建归零。
 * 状态在这里，paintInspireProgress 只负责按状态重画，因此「生成中离开再回来」不丢进度、也不重跑。
 */
const inspireRun = {
  /** idle | running | done */
  status: 'idle',
  projectId: '',
  sessionId: '',
  direction: null,
  context: null,
  /** 结果条上的 N：取 board.json 的真实镜数，不拿模型说的镜数 */
  shots: 0,
  collapsed: false,
  steps: ['script', 'board', 'canvas'].map((key) => ({
    key,
    label: { script: '剧本', board: '分镜', canvas: '画布' }[key],
    status: 'pending',
    error: '',
    /** 同一段连续重试时用来丢弃过期结果，避免旧的一轮把新的一轮覆盖成失败 */
    token: 0,
  })),
};

function inspireRunStep(key) {
  return inspireRun.steps.find((step) => step.key === key) || null;
}

function normalizeInspireDirection(direction, context) {
  const dir = direction && typeof direction === 'object' ? direction : {};
  const beats = Array.isArray(dir.beats)
    ? dir.beats.map((beat) => String(beat == null ? '' : beat).trim()).filter(Boolean).slice(0, 3)
    : [];
  const ctx = context && typeof context === 'object' ? context : inspireContext();
  return {
    title: String(dir.title || '').trim(),
    logline: String(dir.logline || '').trim() || String(ctx.idea || '').trim(),
    beats,
    output: String(dir.output || '').trim(),
    idea: String(ctx.idea || '').trim(),
    style: ctx.style || inspire.style,
    duration: ctx.duration || inspire.duration,
  };
}

/**
 * 没有项目就先建一个。
 * 不复用页面上的 createProject()：那个会弹 askText 取名，而这条路径的约定是「不打断、不弹窗」，
 * 所以直接用默认名（想法前 12 字）建，建完顺手打开——后续三段都要落到这个项目目录里。
 */
async function ensureInspireProject(idea) {
  if (state.current && state.current.id) return state.current;
  const name = String(idea || '').trim().slice(0, 12) || '灵感草稿';
  const meta = await api.createProject(name);
  if (!meta || !meta.id) throw new Error('项目创建失败');
  await loadProjects();
  await openProject(meta.id);
  toast(`已按这句想法建了项目：${meta.name || name}`);
  return meta;
}

/* ── 助手会话：把一轮回复等成一段文本 ──
   三件套里的剧本与分镜都要模型正文，而 api.assistant.send 只负责「发出去」，
   正文与结束信号走 onRun 事件流。这里把「发 + 等这一轮结束」收成一个 Promise，
   并且只认自己那条会话，避免和面板里的对话、方向卡的流式解析互相抢事件。 */
let inspireAskPending = null;

function inspireAsk(sessionId, text) {
  if (!api.assistant || typeof api.assistant.send !== 'function') {
    return Promise.reject(new Error('助手尚未就绪'));
  }
  return new Promise((resolve, reject) => {
    const pending = { sessionId, buffer: '', done: false };
    const settle = (error, content) => {
      if (pending.done) return;
      pending.done = true;
      clearTimeout(timer);
      if (inspireAskPending === pending) inspireAskPending = null;
      if (error) reject(error);
      else resolve(content);
    };
    const timer = setTimeout(() => settle(new Error('等待模型超时，可以重试这一段')), INSPIRE_ASK_TIMEOUT_MS);
    // 事件监听在闭包外面，结算函数必须挂在 pending 上才能被那边取到
    pending.settle = settle;
    inspireAskPending = pending;
    Promise.resolve(api.assistant.send({
      sessionId,
      projectId: inspireRun.projectId || (state.current && state.current.id) || undefined,
      text,
      model: 'auto',
      thinking: 'default',
      // 只要一段正文，不该停下来等工具审批；manual 会把流程卡在「等待允许」
      permission: 'auto',
    }))
      .then((res) => {
        if (!res || res.ok === false) settle(new Error((res && res.error) || '发送失败'));
      })
      .catch((err) => settle(err instanceof Error ? err : new Error(errText(err))));
  });
}

(function listenInspireAsk() {
  if (!api.assistant || typeof api.assistant.onRun !== 'function') return;
  api.assistant.onRun((payload) => {
    const pending = inspireAskPending;
    if (!pending || pending.done) return;
    const event = payload && (payload.event || payload);
    if (!event || !event.type) return;
    const sessionId = String((payload && payload.sessionId) || event.sessionId || '');
    if (sessionId && sessionId !== pending.sessionId) return;
    if (event.type === 'message.delta' || event.type === 'delta') {
      pending.buffer += String(event.text == null ? '' : event.text);
      return;
    }
    if (event.type === 'run.finished') {
      const content = String(event.content || '') || pending.buffer;
      if (event.status === 'error' || event.status === 'cancelled') {
        pending.settle(new Error(content.trim().slice(0, 80) || '模型执行失败'));
        return;
      }
      pending.settle(null, content);
      return;
    }
    if (event.type === 'run.failed' || event.type === 'error') {
      pending.settle(new Error(String(event.text || event.message || '模型执行失败')));
    }
  });
})();

async function ensureInspireRunSession(title) {
  if (inspireRun.sessionId) return inspireRun.sessionId;
  // 剧本与分镜必须同一条会话：分镜要接着剧本的上下文，换会话等于让模型重新猜一遍
  const created = await api.assistant.create({
    projectId: inspireRun.projectId || (state.current && state.current.id) || undefined,
    title: `灵感产出 · ${String(title || '').slice(0, 16) || '未命名'}`,
  });
  const id = created && created.id ? String(created.id) : '';
  if (!id) throw new Error('无法创建助手会话');
  inspireRun.sessionId = id;
  return id;
}

/* ── 三段各自的提示语 ──
   措辞刻意避开两处前置解析，否则请求不会走到对话模型：
     1) hermes 动作解析：命中「时长 / 生图 / 分镜脚本 / 导出」这类词会被当成时间线或出图指令直接派发；
     2) 自动编排升级：命中「依次 / 拆成 / 先…再…最后」再加动作词，长消息会被升级成编排流程，
        而编排需要项目工作区，在首页 / 空画布上直接失败。
   所以这里不用「时长」用「几秒 / 片长」，不用「文生图」用「绘图模型」，不用「依次」「拆分镜」。 */
function inspireScriptPrompt(dir) {
  const style = dir.style === '自动' ? '不限' : dir.style;
  const duration = dir.duration === '自动' ? '不限' : dir.duration;
  return [
    '只输出剧本正文，不要解释，也不要 Markdown 代码块。',
    `想法：${dir.idea || dir.logline}`,
    `方向：${dir.title || '未命名方向'}｜${dir.logline}`,
    dir.beats.length ? `要点：${dir.beats.join('；')}` : '',
    `风格：${style}；片长：${duration}`,
    '格式：每场先一行场景标题（例如「场景 1 · 夜 · 便利店」），随后写人物、动作描述与台词。',
    '总量控制在 6 到 10 个镜头能讲完，只写剧本正文。',
  ].filter(Boolean).join('\n');
}

function inspireBoardPrompt(script) {
  return [
    '只输出 JSON 数组，不要解释，也不要 Markdown 代码块。',
    '剧本正文：',
    String(script || '').slice(0, 8000),
    '按剧本顺序给出 6 到 12 个镜头，数组元素字段如下：',
    'no(镜号数字)、scene(场次)、shotSize(景别，如 特写/中景/远景)、camera(机位与运镜)、',
    'seconds(这个镜头占几秒，0.5-8 的数字)、visual(画面描述，写清人物位置与动作)、',
    'dialogue(台词或旁白，没有就空串)、prompt(可直接给绘图模型的首帧提示词)。',
  ].join('\n');
}

/** 找与 open 位置配平的方括号；返回 -1 表示还没闭合（流式截断或只是文本里的一个 [） */
function matchInspireBracket(text, open) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (!depth) return i;
    }
  }
  return -1;
}

/**
 * 从模型回复里取镜头数组。
 * 为什么不是「首个 [ 到末个 ]」一刀切：助手在交付前缺跑校验时会再跑一轮并把两轮正文拼在一起
 * （runtime.ts 的「补齐校验」），模型两轮说了同一段 JSON 时整段会重复一次，
 * 一刀切会得到 `[…][…]` 这种非法 JSON。这里逐个配平括号试解析，取第一段合法的数组。
 */
function parseInspireShots(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const tryParse = (piece) => {
    try {
      const data = JSON.parse(piece);
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.shots)) return data.shots;
      if (data && Array.isArray(data.list)) return data.list;
    } catch { /* 这一段不是合法 JSON，继续往后找 */ }
    return null;
  };
  const whole = tryParse(text);
  if (whole) return whole;
  let index = text.indexOf('[');
  while (index >= 0 && index < text.length) {
    const close = matchInspireBracket(text, index);
    if (close < 0) break;
    const parsed = tryParse(text.slice(index, close + 1));
    if (parsed) return parsed;
    index = text.indexOf('[', close + 1);
  }
  const objStart = text.indexOf('{');
  const objEnd = text.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) {
    const sliced = tryParse(text.slice(objStart, objEnd + 1));
    if (sliced) return sliced;
  }
  return [];
}

/**
 * 两轮回复一模一样时去掉重复的一半。
 * 同上的「补齐校验」会让正文出现两次；完全相同的重复没有信息量，写进 script.md 只会让人以为生成坏了。
 */
function dedupeRepeatedInspireText(text) {
  const body = String(text || '').trim();
  if (body.length < 40) return body;
  const half = body.length / 2;
  if (!Number.isInteger(half)) return body;
  return body.slice(0, half) === body.slice(half) ? body.slice(0, half).trim() : body;
}

async function produceInspireScript(step) {
  const dir = inspireRun.direction;
  const sessionId = await ensureInspireRunSession(dir.title || dir.logline);
  const content = dedupeRepeatedInspireText(await inspireAsk(sessionId, inspireScriptPrompt(dir)));
  if (!content) throw new Error('模型没有返回剧本正文');
  await api.writeText(inspireRun.projectId, 'script.md', content + '\n');
  step.note = `${content.length} 字`;
}

async function produceInspireBoard(step) {
  const id = inspireRun.projectId;
  // 分镜直接读刚落盘的 script.md：这样「重试这一段」也能拿到真实剧本，不依赖上一段的内存状态
  const script = String(await api.readText(id, 'script.md') || '').trim();
  if (!script) throw new Error('还没有剧本，先完成剧本这一段');
  // 为什么不用 api.produce.start 的拆解：它是「剧本 → 分镜 → 逐镜出图 → 质检 → 重拍 → 导出成片」的整条制片流水线
  // （production.ts），跑一次要几分钟且会自己生出图和成片，没有「只拆分镜」这一档；
  // 这里要的只是 20 秒内拿到一份可编辑分镜，所以复用同一助手会话，字段仍按现有 board.json 对齐。
  const sessionId = await ensureInspireRunSession(inspireRun.direction.title);
  const content = await inspireAsk(sessionId, inspireBoardPrompt(script));
  const list = parseInspireShots(content);
  if (!list.length) {
    const body = String(content || '');
    // 解析失败时说清楚「坏在哪」：括号是否配平、第一段数组能否解析、首尾各是什么。
    // 只报长度和结尾会让人以为是模型没给全，实际常见是两轮正文被拼进了同一段。
    const count = (ch) => body.split(ch).length - 1;
    const start = body.indexOf('[');
    const close = start < 0 ? -1 : matchInspireBracket(body, start);
    const probe = start < 0
      ? '没有 ['
      : close < 0
        ? `从第 ${start} 个字符起的 [ 一直没闭合`
        : (() => {
          try {
            JSON.parse(body.slice(start, close + 1));
            return '首段数组本身可解析（走到这里说明结构不是镜头字段）';
          } catch (err) {
            return `首段数组解析失败：${String((err && err.message) || err).slice(0, 80)}`;
          }
        })();
    throw new Error(`模型没有按结构返回镜头数组（${body.length} 字；方括号 [${count('[')} ]${count(']')}，花括号 {${count('{')} }${count('}')}；${probe}；开头「${body.slice(0, 60)}」结尾「${body.slice(-30)}」）`);
  }
  // 字段照现有 board.json 对齐（与剧本页「AI 拆解分镜」同一条 normalizeShot），不改数据结构
  const rows = list.map((item, index) => normalizeShot(item || {}, index));
  await api.writeText(id, 'board.json', JSON.stringify(rows, null, 2));
  // 分镜页内存里的那份可能还是旧的：下次打开会 loadBoard 重读，这里只同步镜数给结果条
  state.board = rows;
  inspireRun.shots = rows.length;
  step.note = `${rows.length} 镜`;
}

/** 画布页没显示时 getBoundingClientRect 全是 0，用窗口尺寸兜底，保证写进去的 view 仍是「居中」 */
function inspireCanvasViewport() {
  const el = $('cvViewport');
  const rect = el ? el.getBoundingClientRect() : null;
  return {
    w: rect && rect.width > 160 ? rect.width : Math.max(720, Math.round(window.innerWidth * 0.7)),
    h: rect && rect.height > 100 ? rect.height : Math.max(480, Math.round(window.innerHeight * 0.6)),
  };
}

async function produceInspireCanvas(step) {
  const id = inspireRun.projectId;
  if (!id) throw new Error('没有项目');
  const dir = inspireRun.direction;
  let data = {};
  try {
    const raw = await api.readText(id, 'canvas.json');
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch { data = {}; }
  const nodes = Array.isArray(data.nodes) ? data.nodes.slice() : [];
  const edges = Array.isArray(data.edges) ? data.edges.slice() : [];
  // 首镜提示词给「出图」节点：分镜还没产出时退回方向定位，链路本身不因此失败
  let shotPrompt = '';
  try {
    const shots = JSON.parse(await api.readText(id, 'board.json') || '[]');
    if (Array.isArray(shots) && shots[0]) shotPrompt = String(shots[0].prompt || shots[0].visual || '');
  } catch { /* 没有分镜也能画链路 */ }

  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const ids = { text: `n${stamp}t`, image: `n${stamp}i`, video: `n${stamp}v` };
  const widths = { text: 280, image: 280, video: 520 };
  const gap = 60;
  const totalW = widths.text + widths.image + widths.video + gap * 2;
  const maxH = 240;
  // 已有内容时整体落到它们下方，避免新链路盖住别人正在编辑的节点
  const bottom = nodes.reduce((low, node) => Math.max(low, (Number(node.y) || 0) + (Number(node.h) || 200)), 0);
  const y = nodes.length ? Math.round(bottom + 80) : 0;
  const x0 = -Math.round(totalW / 2);
  const z = Math.max(0, ...nodes.map((node) => Number(node.z) || 1));
  const axis = [x0, x0 + widths.text + gap, x0 + widths.text + gap + widths.image + gap];
  const visible = (node) => (typeof node.visible === 'boolean' ? node.visible : (node.visible = true));
  const prompt = shotPrompt || dir.logline || dir.idea;

  const textNode = {
    id: ids.text,
    type: 'text',
    x: axis[0],
    y,
    w: widths.text,
    h: 180,
    z: z + 1,
    text: [dir.title || dir.idea, dir.logline, ...dir.beats.map((beat, index) => `${index + 1}. ${beat}`)]
      .filter(Boolean)
      .join('\n'),
  };
  const imageNode = {
    id: ids.image,
    type: 'image',
    title: '首帧出图',
    prompt,
    model: '',
    ratio: '16:9',
    quality: '2K',
    count: 1,
    style: '',
    color: '',
    comp: '',
    refIds: [],
    seed: '',
    negative: '',
    x: axis[1],
    y,
    w: widths.image,
    h: 200,
    z: z + 2,
  };
  const videoNode = {
    id: ids.video,
    type: 'video',
    title: '成片镜头',
    prompt,
    ratio: '16:9',
    duration: 10,
    resolution: '1080P',
    count: 1,
    // 视频节点吃前一个出图节点的结果，所以 mode 固定 image（text 模式会变成纯文生视频）
    mode: 'image',
    engine: 'direct',
    model: '',
    style: '',
    color: '',
    comp: '',
    rhythm: '',
    camera: '',
    move: '',
    workflow: '',
    workflowName: '',
    frameRefIds: [ids.image],
    x: axis[2],
    y,
    w: widths.video,
    h: maxH,
    z: z + 3,
  };
  [textNode, imageNode, videoNode].forEach(visible);
  nodes.push(textNode, imageNode, videoNode);
  edges.push(
    { id: `e${stamp}a`, from: ids.text, to: ids.image },
    { id: `e${stamp}b`, from: ids.image, to: ids.video },
  );

  // 链路中心对齐到视口中心：链路以 x=0 为中心排布，k=1 时 view 直接是「视口中心 - 链路中心」
  const view = inspireCanvasViewport();
  data.nodes = nodes;
  data.edges = edges;
  if (!Array.isArray(data.groups)) data.groups = [];
  if (!data.mode) data.mode = 'free';
  data.view = {
    x: Math.round(view.w / 2),
    y: Math.round(view.h / 2 - (y + maxH / 2)),
    k: 1,
  };
  await api.writeText(id, 'canvas.json', JSON.stringify(data, null, 2));
  // 画布若已经载入过这个项目，不会自己重读文件：显式 reload，打开画布时新节点一定在
  if (window.mcodexCanvas && typeof window.mcodexCanvas.reload === 'function') {
    Promise.resolve(window.mcodexCanvas.reload()).catch(() => {});
  }
  step.note = '3 个节点';
}

/** 跑一段：自己置状态、自己落盘、失败只标这一段，已完成的产出一个字都不动 */
async function runInspireStep(key) {
  const step = inspireRunStep(key);
  if (!step || step.status === 'running') return;
  if (!inspireRun.projectId) {
    step.status = 'failed';
    step.error = '还没有项目，先写一句想法重新开始';
    paintInspireProgress();
    return;
  }
  const token = step.token + 1;
  step.token = token;
  step.status = 'running';
  step.error = '';
  step.note = '';
  paintInspireProgress();
  try {
    if (key === 'script') await produceInspireScript(step);
    else if (key === 'board') await produceInspireBoard(step);
    else await produceInspireCanvas(step);
    if (step.token !== token) return;
    step.status = 'done';
  } catch (err) {
    if (step.token !== token) return;
    step.status = 'failed';
    step.error = errText(err);
    toast(`「${step.label}」没做完：${step.error}`, 'error');
  }
  paintInspireProgress();
}

/**
 * 三件套主流程：onPick 与 onDirectGenerate 共用这一条。
 * 顺序跑三段而不是并发：分镜要吃剧本、画布要读分镜的首帧提示词，并发只会互相等；
 * 但每段一结束就重画进度，所以「每段完成即可点」是即时生效的，不必等全部结束。
 */
async function runInspirePipeline(direction, context) {
  if (inspireRun.status === 'running') {
    toast('正在产出，进度在入口下方');
    return;
  }
  const dir = normalizeInspireDirection(direction, context);
  if (!dir.idea && !dir.logline) {
    toast('先写一句想法');
    return;
  }
  inspireRun.status = 'running';
  inspireRun.direction = dir;
  inspireRun.context = context && typeof context === 'object' ? context : inspireContext();
  inspireRun.shots = 0;
  inspireRun.sessionId = '';
  inspireRun.projectId = '';
  inspireRun.collapsed = false;
  inspireRun.steps.forEach((step) => {
    step.status = 'pending';
    step.error = '';
    step.note = '';
  });
  paintInspireProgress();
  try {
    const project = await ensureInspireProject(dir.idea || dir.logline);
    inspireRun.projectId = project.id;
  } catch (err) {
    inspireRun.steps.forEach((step) => {
      step.status = 'failed';
      step.error = '项目没建起来';
    });
    inspireRun.status = 'done';
    paintInspireProgress();
    toast(`项目没建起来：${errText(err)}`, 'error');
    return;
  }
  for (const step of inspireRun.steps) {
    await runInspireStep(step.key);
  }
  // 三段都到了终态（可能带失败段）：允许逐段重试，结果条按 board.json 的真实镜数给
  inspireRun.status = 'done';
  paintInspireProgress();
}

/** 结果条上的就地跳转：全部走助手的 openPage，不再让用户自己找侧栏 */
function openInspireArtifact(key) {
  const host = window.mcodexAssistantHost;
  const page = key === 'script' ? 'script' : key === 'board' ? 'board' : 'canvas';
  const projectId = inspireRun.projectId || (state.current && state.current.id) || undefined;
  if (host && typeof host.openPage === 'function') {
    Promise.resolve(host.openPage(page, { projectId })).catch((err) => toast(`打开失败：${errText(err)}`, 'error'));
    return;
  }
  go(page);
}

/**
 * 进度面板：完全由 inspireRun 投影出来。
 * 每次切页回来都会重挂 #inspireBar，重挂后 syncInspireBar → 这里重画一次，
 * 所以进度不依赖「谁还留在页面上」，也不会因为重挂就重跑一遍生成。
 */
function paintInspireProgress() {
  const box = $('inspireProgress');
  if (!box) return;
  if (inspireRun.status === 'idle') {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.hidden = false;
  box.textContent = '';

  const head = document.createElement('div');
  head.className = 'inspire-progress-head';
  const title = document.createElement('span');
  title.className = 'inspire-progress-title';
  const finished = inspireRun.steps.filter((step) => step.status === 'done').length;
  title.textContent = inspireRun.status === 'running'
    ? `正在产出三件套（${finished}/3 完成）`
    : `产出结果（${finished}/3 完成）`;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'btn inspire-progress-toggle';
  toggle.id = 'inspireProgressToggle';
  toggle.textContent = inspireRun.collapsed ? '展开' : '收起';
  toggle.setAttribute('aria-expanded', String(!inspireRun.collapsed));
  toggle.onclick = () => {
    inspireRun.collapsed = !inspireRun.collapsed;
    paintInspireProgress();
  };
  head.append(title, toggle);
  box.appendChild(head);
  if (inspireRun.collapsed) return;

  const list = document.createElement('ul');
  list.className = 'inspire-steps';
  list.id = 'inspireSteps';
  inspireRun.steps.forEach((step) => {
    const row = document.createElement('li');
    row.className = `inspire-step is-${step.status}`;
    row.dataset.step = step.key;
    row.dataset.status = step.status;
    const name = document.createElement('span');
    name.className = 'inspire-step-name';
    name.textContent = step.label;
    const status = document.createElement('span');
    status.className = 'inspire-step-state';
    status.textContent = INSPIRE_STEP_TEXT[step.status] || step.status;
    row.append(name, status);
    if (step.note && step.status === 'done') {
      const note = document.createElement('span');
      note.className = 'inspire-step-note';
      note.textContent = step.note;
      row.appendChild(note);
    }
    if (step.status === 'failed') {
      const why = document.createElement('span');
      why.className = 'inspire-step-error';
      why.textContent = step.error || '这一段没完成';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn inspire-step-retry';
      retry.dataset.act = 'retry';
      retry.dataset.step = step.key;
      retry.textContent = '重试这一段';
      // 只重跑这一段：其它两段的产出和状态保持原样
      retry.onclick = () => {
        ui.busy(retry, true, '重试中…');
        Promise.resolve(runInspireStep(step.key)).finally(() => ui.busy(retry, false));
      };
      row.append(why, retry);
    } else if (step.status === 'done') {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn inspire-step-open';
      open.dataset.act = 'open';
      open.dataset.step = step.key;
      open.textContent = '打开';
      open.onclick = () => openInspireArtifact(step.key);
      row.appendChild(open);
    }
    list.appendChild(row);
  });
  box.appendChild(list);

  if (inspireRun.status === 'done') {
    const result = document.createElement('div');
    result.className = 'inspire-result';
    result.id = 'inspireResult';
    const text = document.createElement('span');
    text.className = 'inspire-result-text';
    // N 取 board.json 的真实镜数：模型说「6 镜」但实际写出 8 条时以文件为准
    text.textContent = inspireRun.shots ? `已生成 ${inspireRun.shots} 镜` : '分镜还没产出';
    result.appendChild(text);
    const acts = [
      ['canvas', '打开画布'],
      ['board', '打开分镜'],
      ['script', '继续改剧本'],
    ];
    acts.forEach(([key, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn inspire-result-act';
      btn.dataset.act = `open-${key}`;
      btn.textContent = label;
      btn.onclick = () => openInspireArtifact(key);
      result.appendChild(btn);
    });
    const canvasStep = inspireRunStep('canvas');
    if (canvasStep && canvasStep.status === 'done') {
      // 如实说清限制：画布节点是外部写盘追加的，画布的撤销栈里没有这一步
      // （载入 canvas.json 时会被 reset 成基线），Ctrl+Z 回不到「没有这条链路」的状态
      const hint = document.createElement('span');
      hint.className = 'inspire-result-hint';
      hint.id = 'inspireUndoHint';
      hint.textContent = '画布节点是写盘追加的，撤销栈里没有这一步：要回退请删掉这条链路的 3 个节点';
      result.appendChild(hint);
    }
    box.appendChild(result);
  }
}

/** 切页时把同一个节点搬到对应宿主：三处入口因此永远是同一份状态 */
function mountInspireForPage(page) {
  if (page === 'home') {
    const host = $('inspireHome');
    if (host) renderInspireBar(host, { directGenerate: true });
    return;
  }
  if (page === 'editor') {
    const host = $('inspireEditor');
    if (host) renderInspireBar(host, { directGenerate: true });
    return;
  }
  if (page === 'canvas' && inspire.canvasOpen) {
    // 画布上只有点过「✦ 说一句想法」才展开；没点过就不搬，免得把别处正在输入的内容搬进浮层
    const host = $('cvInspireHost');
    if (host && host.isConnected) renderInspireBar(host, { directGenerate: true });
  }
}

/* 助手事件：只认自己那条会话，避免和面板里的对话互相污染 */
(function listenInspireRuns() {
  if (!api.assistant || typeof api.assistant.onRun !== 'function') return;
  api.assistant.onRun((payload) => {
    if (inspire.status !== 'running') return;
    const event = payload && (payload.event || payload);
    if (!event || !event.type) return;
    const sessionId = String((payload && payload.sessionId) || event.sessionId || '');
    if (!inspire.sessionId || sessionId !== inspire.sessionId) return;
    if (event.type === 'message.delta' || event.type === 'delta') {
      const piece = String(event.text == null ? '' : event.text);
      if (!piece) return;
      inspire.buffer += piece;
      absorbInspireBuffer();
      return;
    }
    if (event.type === 'run.finished') {
      const content = String(event.content || '');
      // 会话里可能被裁剪过事件，收尾时以完整内容为准
      if (content.length > inspire.buffer.length) inspire.buffer = content;
      finishInspire(event.status === 'error' ? 'error' : 'done', event.status === 'error' ? '生成失败，可以重试' : '');
      return;
    }
    if (event.type === 'run.failed' || event.type === 'error') {
      finishInspire('error', String(event.text || event.message || '生成失败，可以重试'));
    }
  });
})();

/** 给 canvas.js / P3 用的跨脚本约定（同 window.qfPrefs / window.qfThumbs 的用法） */
window.qfInspire = {
  render: renderInspireBar,
  mount: renderInspireBar,
  /** 空画布点「✦ 说一句想法」后展开：把同一个节点挂到画布宿主上 */
  expand(host) {
    inspire.canvasOpen = true;
    return renderInspireBar(host);
  },
  isExpanded: () => inspire.canvasOpen,
  /** P3：选中即产出的唯一入口——「选这个」与 Ctrl+Enter 走同一条流水线 */
  onPick: (direction, context) => runInspirePipeline(direction, context),
  onDirectGenerate: (direction, context) => runInspirePipeline(direction, context),
  getState: () => ({ ...inspire, history: inspire.history.slice() }),
  /** 三件套运行态：门禁脚本据此断言进度与结果条，不需要去翻 DOM 猜 */
  getRun: () => ({
    status: inspireRun.status,
    projectId: inspireRun.projectId,
    shots: inspireRun.shots,
    steps: inspireRun.steps.map((step) => ({ key: step.key, status: step.status, error: step.error })),
  }),
};

function initInspire() {
  loadInspireRecent();
  const host = $('inspireHome');
  if (host) renderInspireBar(host, { directGenerate: true });
}

async function startFromHome() {
  const prompt = $('homePrompt').value.trim();
  if (!prompt) return toast('先写一句想拍的剧');
  if (!state.current) {
    const created = await createProject();
    if (!created) return;
    await openProject(created.id);
  } else {
    go('editor');
  }
  $('edTask').value = prompt;
  $('edTask').focus();
  toast('已带入编辑器，Ctrl+Enter 发送');
}

/** 首页对话模型下拉：候选 = 当前接口可用模型（含接口返回与已配置模型） */
async function openHomeModelMenu() {
  const chip = $('homeModel');
  const menu = $('homeModelMenu');
  if (!menu) return;
  if (!menu.hidden) {
    menu.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    return;
  }
  const current = (state.info && state.info.model) || '';
  menu.innerHTML = '<div class="model-empty">读取模型列表…</div>';
  menu.hidden = false;
  chip.setAttribute('aria-expanded', 'true');
  let models = [];
  try {
    const res = await api.assistant.models();
    models = (res && res.models) || [];
  } catch (err) {
    menu.innerHTML = `<div class="model-empty">读取失败：${err && err.message ? err.message : String(err)}</div>`;
    return;
  }
  if (!models.length) models = [{ id: current || 'deepseek-chat', name: current || 'deepseek-chat' }];
  menu.innerHTML = '';
  for (const model of models) {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(model.id === current));
    item.append(Object.assign(document.createElement('span'), { textContent: model.name || model.id }));
    if (model.description) {
      item.append(Object.assign(document.createElement('span'), { className: 'model-hint', textContent: model.description }));
    }
    item.onclick = () => { void chooseHomeModel(model.id); };
    menu.append(item);
  }
}

async function chooseHomeModel(id) {
  $('homeModelMenu').hidden = true;
  $('homeModel').setAttribute('aria-expanded', 'false');
  try {
    const res = await api.saveSettings({ chatModel: id === 'auto' ? '' : id });
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    state.info = await api.info();
    renderHome();
    toast(`已切换对话模型：${id}`);
  } catch (err) {
    toast('模型切换失败：' + (err && err.message ? err.message : String(err)));
  }
}

if ($('homeModel')) {
  $('homeModel').onclick = (event) => {
    event.stopPropagation();
    void openHomeModelMenu();
  };
  document.addEventListener('click', (event) => {
    const menu = $('homeModelMenu');
    if (!menu || menu.hidden) return;
    if (event.target.closest('#homeModelMenu') || event.target.closest('#homeModel')) return;
    menu.hidden = true;
    $('homeModel').setAttribute('aria-expanded', 'false');
  });
}

$('homeSend').onclick = startFromHome;
$('homeCmd').onclick = () => window.mcodexPalette && window.mcodexPalette.open();
$('homePrompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    startFromHome();
  }
});
$('homeAttach').onclick = async () => {
  let created = state.current;
  if (!created) {
    created = await createProject();
    if (!created) return;
    await openProject(created.id);
  }
  const res = await api.importAssets(created.id);
  toast(`导入 ${res.added} 个素材`);
};
$('homeCanvas').onclick = async () => {
  if (!state.current) {
    const created = await createProject();
    if (!created) return;
    await openProject(created.id);
  }
  go('canvas');
  setTimeout(() => window.mcodexCanvas && window.mcodexCanvas.enter(), 40);
};
$('homeAll').onclick = () => go('projects');

/* ── 项目库：搜索 / 右键菜单 ── */
$('projSearch').addEventListener('input', (e) => {
  projQuery = e.target.value.trim();
  renderProjects();
});

$('projMenu').addEventListener('click', async (e) => {
  const act = e.target.dataset ? e.target.dataset.act : null;
  if (!act || !projMenuId) return;
  const id = projMenuId;
  closeProjMenu();

  if (act === 'open') {
    await openProject(id);
  } else if (act === 'rename') {
    const name = await askText('重命名项目', '新的项目名称');
    if (name === null || !name.trim()) return;
    await api.updateProject(id, { name: name.trim() });
    await loadProjects();
  } else if (act === 'dup') {
    await api.duplicateProject(id);
    await loadProjects();
    toast('已复制项目');
  } else if (act === 'folder') {
    const data = await api.getProject(id);
    if (data.dir) openPath('path', data.dir);
  } else if (act === 'del') {
    const meta = state.projects.find((p) => p.id === id);
    if (!window.confirm(`删除项目「${meta ? meta.name : id}」？本地文件夹会一并删除，不可恢复。`)) return;
    await api.deleteProject(id);
    if (state.current && state.current.id === id) state.current = null;
    await loadProjects();
    toast('项目已删除');
  }
});

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#projMenu')) closeProjMenu();
});

/* ── 编辑器：/ 调角色，@ 引素材 ── */
function hidePalette() {
  $('edPalette').classList.remove('show');
  $('edPalette').innerHTML = '';
}

function insertAtCursor(text) {
  const el = $('edTask');
  const caret = el.selectionStart || 0;
  const before = el.value.slice(0, caret);
  const token = before.match(/[/@][^\s/@]*$/);
  const start = token ? caret - token[0].length : caret;
  el.value = el.value.slice(0, start) + text + el.value.slice(caret);
  const pos = start + text.length;
  el.setSelectionRange(pos, pos);
  el.focus();
}

function showPalette(kind, query) {
  const box = $('edPalette');
  const source = kind === 'role'
    ? (state.roles || []).map((r) => ({ k: r.name || r.id, d: r.profession || (r.lead ? '主理人' : '') }))
    : (state.assets || []).map((a) => ({ k: a.name, d: Math.round(a.size / 1024) + ' KB' }));
  const items = source
    .filter((x) => !query || x.k.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 18);

  if (!items.length) {
    hidePalette();
    return;
  }

  box.innerHTML = '';
  items.forEach((item) => {
    const b = document.createElement('button');
    b.className = 'item';
    b.innerHTML = '<span class="k"></span><span class="d"></span>';
    b.querySelector('.k').textContent = item.k;
    b.querySelector('.d').textContent = item.d;
    b.onclick = () => {
      insertAtCursor(kind === 'role' ? `（以${item.k}身份）` : `@${item.k} `);
      hidePalette();
    };
    box.appendChild(b);
  });
  box.classList.add('show');
}

let suggestionItems = [];
let suggestionIndex = 0;

function hideSuggestions() {
  const box = $('edSuggestions');
  if (!box) return;
  box.classList.remove('show');
  box.querySelectorAll('button').forEach((el) => el.remove());
  suggestionItems = [];
}

function renderSuggestions() {
  const box = $('edSuggestions');
  if (!box || !state.info || state.info.aiSuggestions === false || $('modal').classList.contains('show') || $('edPalette').classList.contains('show')) {
    return hideSuggestions();
  }
  const input = $('edTask');
  const query = input.value.trim().toLowerCase();
  const prefix = state.current ? `针对项目「${state.current.name}」，` : '';
  suggestionItems = HOME_TPL.map((item) => ({ ...item, task: prefix + item.task }))
    .filter((item) => !query || `${item.t} ${item.d} ${item.task}`.toLowerCase().includes(query))
    .slice(0, 4);
  suggestionIndex = Math.min(suggestionIndex, Math.max(0, suggestionItems.length - 1));
  box.querySelectorAll('button').forEach((el) => el.remove());
  if (!suggestionItems.length) {
    box.classList.remove('show');
    return;
  }
  suggestionItems.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = index === suggestionIndex ? 'active' : '';
    button.textContent = item.t + ' · ' + item.d;
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = () => chooseSuggestion(index);
    box.appendChild(button);
  });
  box.classList.add('show');
}

function chooseSuggestion(index) {
  const item = suggestionItems[index];
  if (!item) return;
  $('edTask').value = item.task;
  hideSuggestions();
  $('edTask').focus();
  const end = $('edTask').value.length;
  $('edTask').setSelectionRange(end, end);
}

$('edTask').addEventListener('input', (e) => {
  const el = e.target;
  const before = el.value.slice(0, el.selectionStart || 0);
  const hit = before.match(/([/@])([^\s/@]{0,20})$/);
  if (!hit) {
    hidePalette();
    renderSuggestions();
    return;
  }
  hideSuggestions();
  showPalette(hit[1] === '/' ? 'role' : 'asset', hit[2]);
});
$('edTask').addEventListener('focus', renderSuggestions);
$('edTask').addEventListener('blur', () => setTimeout(hideSuggestions, 100));

$('edTask').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    hidePalette();
    hideSuggestions();
  }
  if (e.key === 'Tab' && $('edSuggestions').classList.contains('show')) {
    e.preventDefault();
    e.stopPropagation();
    chooseSuggestion(suggestionIndex);
  }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && $('edSuggestions').classList.contains('show')) {
    e.preventDefault();
    suggestionIndex = (suggestionIndex + (e.key === 'ArrowDown' ? 1 : -1) + suggestionItems.length) % suggestionItems.length;
    $('edSuggestions').querySelectorAll('button').forEach((el, index) => el.classList.toggle('active', index === suggestionIndex));
  }
});
$('btnNewTop').onclick = async () => {
  const created = await createProject();
  if (created) await openProject(created.id);
};
$('projNew').onclick = async () => {
  const created = await createProject();
  if (created) await openProject(created.id);
};
$('projOpenDir').onclick = () => openPath('data');
$('assetOpenDir').onclick = () => openPath('data');
$('assetSort').addEventListener('change', (e) => {
  assetState.sort = e.target.value;
  drawAssets();
});
$('assetDupes').onclick = runDupes;
$('skillNew').onclick = () => openSkillEditor(null);
$('skillImport').onclick = async () => {
  const list = await api.skillsLibImport();
  if (list && list.length) {
    toast(`已导入 ${list.length} 个技能`);
    renderSkillLib();
  }
};
$('skillOpenDir').onclick = () => api.skillsLibOpen();
$('skSave').onclick = saveSkill;
$('skDelete').onclick = deleteSkill;
$('skClose').onclick = () => {
  $('skillEditor').style.display = 'none';
  skillEditing = null;
};
$('appRun').onclick = runAppAction;
$('appUndo').onclick = undoAppAction;
api.onAppLog((line) => {
  const log = $('appLog');
  log.classList.add('show');
  log.textContent += line.endsWith('\n') ? line : line + '\n';
  log.scrollTop = log.scrollHeight;
});

/* ── 剧本 / 分镜 / 角色库事件 ── */
$('scriptImport').onclick = async () => {
  if (!state.current) return toast('先打开项目');
  const res = await api.importScript(state.current.id);
  if (res) {
    $('scriptText').value = res.text;
    $('scriptMeta').textContent = `${state.current.name} · ${res.text.length} 字 · ${res.name}`;
    syncScriptEmpty();
    toast('剧本已导入');
  }
};
$('scriptText').addEventListener('input', syncScriptEmpty);
$('scriptEmpty').onclick = () => {
  $('scriptEmpty').hidden = true;
  $('scriptText').focus();
};
$('scriptText').addEventListener('blur', syncScriptEmpty);
$('scriptSave').onclick = () => saveScript(false);
$('scriptBreak').onclick = breakScript;
$('boardAdd').onclick = addShot;
$('boardSave').onclick = () => saveBoard(false);
$('boardGenAll').onclick = genAllShots;
$('boardExport').onclick = exportPrompts;
$('libAddChar').onclick = () => addLibraryItem('character');
$('libAddScene').onclick = () => addLibraryItem('scene');
$('libAddProp').onclick = () => addLibraryItem('prop');
$('igAddHttp').onclick = () => addIntegration('http');
$('igAddCli').onclick = () => addIntegration('cli');
$('igAddMcp').onclick = () => addIntegration('mcp');
$('igPluginsDetect').onclick = () => connectLocalTools();

/**
 * 安装/修复小云雀 CLI：走主进程的官方安装指令，日志实时回显。
 * 安装后自动重新探测，成功就直接并入接入列表，用户不用再点一次「接入本机工具」。
 */
const cliInstallBtn = $('igCliInstall');
if (cliInstallBtn) cliInstallBtn.onclick = async () => {
  const btn = cliInstallBtn;
  if (!btn || btn.disabled) return;
  if (!api.cli || typeof api.cli.install !== 'function') {
    toast('当前环境不支持 CLI 安装');
    return;
  }
  const originText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '安装中…';
  let off = null;
  try {
    off = api.cli.onChange((payload) => {
      if (payload && payload.kind === 'log' && payload.line) console.log('[cli]', payload.line.trim());
    });
    const res = await api.cli.install();
    if (res && res.ok) {
      toast(res.status && res.status.found ? `CLI 已就绪（${res.status.version || '版本未知'}）` : '安装完成，但未探测到可执行文件');
      await connectLocalTools();
    } else {
      toast((res && res.error) || '安装失败');
    }
  } catch (error) {
    toast(String((error && error.message) || error));
  } finally {
    try {
      off && off();
    } catch {
      /* 已解绑 */
    }
    btn.disabled = false;
    btn.textContent = originText;
  }
};
api.onIntegrationLog((text) => {
  const out = $('igOut');
  if (!out.classList.contains('show')) return;
  out.textContent += text;
  out.scrollTop = out.scrollHeight;
});

/* ── 音频事件 ── */
$('ttsRun').onclick = runTts;
$('ttsUse').onclick = () => {
  if (!audioState.ttsPath) return;
  if (window.mcodexCanvas && window.mcodexCanvas.setVoiceFile) {
    window.mcodexCanvas.setVoiceFile(audioState.ttsPath, audioState.ttsName);
    toast('已填入成片 A1 配音轨');
  } else {
    toast('先打开画布页');
  }
};
$('asrPick').onclick = pickAsrFile;
$('asrRun').onclick = runAsr;
$('asrSave').onclick = saveAsr;
$('asrUse').onclick = () => {
  if (!audioState.asrRaw) return;
  if (window.mcodexCanvas && window.mcodexCanvas.setSubtitleFile) {
    window.mcodexCanvas.setSubtitleFile(audioState.asrRaw, audioState.asrName);
    toast('已填入成片字幕轨');
  } else {
    toast('先打开画布页');
  }
};
api.onAudioLog((text) => {
  const box = $('audioLog');
  box.classList.add('show');
  box.textContent += text;
  box.scrollTop = box.scrollHeight;
});

/* ── 常驻侧栏助手：保留旧函数名并委托新模块 ── */
function toggleAgent(open) {
  if (!window.mcodexAssistant) return false;
  return window.mcodexAssistant.toggle(open);
}
$('agentToggle').onclick = () => toggleAgent();
api.onSkillLog((text) => {
  const out = $('skillOut');
  if (!out.classList.contains('show')) return;
  out.textContent += text;
  out.scrollTop = out.scrollHeight;
});
api.onAgentLog((text) => agentLog(text));
api.onAgentAsk((payload) => {
  if (window.mcodexAssistant) window.mcodexAssistant.showLegacyAsk(payload);
});
$('btnOpenData').onclick = (event) => openPath('data', undefined, event.currentTarget);
$('academyOpen').onclick = (event) => openPath('pack', undefined, event.currentTarget);
$('edImport').onclick = async () => {
  if (!state.current) return toast('先打开一个项目');
  const res = await api.importAssets(state.current.id);
  toast(`导入 ${res.added} 个文件`);
  await openProject(state.current.id);
};
$('edSend').onclick = sendTask;
$('edTask').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    sendTask();
  }
});
$('sSave').onclick = async () => {
  try {
    const info = await saveCoreSettings();
    if (!info) return;
  } catch (err) { $('sTestMsg').textContent = '✗ ' + (err.message || String(err)); }
};
document.querySelectorAll('[data-settings-target]').forEach((el) => {
  el.onclick = () => switchSettingsPage(el.dataset.settingsTarget);
});
$('sClose').onclick = closeSettings;
[
  ['sLanguage', 'language'], ['sTheme', 'theme'], ['sFloating', 'floatingLayout'],
  ['sAiSuggestions', 'aiSuggestions'], ['sRemoveWatermark', 'removeWatermark'],
  ['sCloseBehavior', 'closeBehavior'], ['sOpenAtLogin', 'openAtLogin'], ['sTrayEnabled', 'trayEnabled'],
].forEach(([id, key]) => {
  $(id).addEventListener('change', () => savePreference(key, $(id)));
});
[['sCvSnap', 'snap'], ['sCvGrid', 'showGrid'], ['sCvEdges', 'showEdges']].forEach(([id, key]) => {
  $(id).addEventListener('change', () => {
    const control = $(id);
    saveCanvasPrefsPatch({ [key]: control.checked }, control, () => {
      control.checked = canvasPrefsOf(state.info)[key] !== false;
    });
  });
});
$('sCvAutosave').addEventListener('change', () => {
  const control = $('sCvAutosave');
  const value = Math.min(10000, Math.max(500, Math.round(Number(control.value) || 1500)));
  control.value = value;
  saveCanvasPrefsPatch({ autosaveMs: value }, control, () => {
    control.value = canvasPrefsOf(state.info).autosaveMs;
  });
});
$('sCvGenMode').addEventListener('change', () => {
  const control = $('sCvGenMode');
  saveCanvasPrefsPatch({ defaultGenMode: control.value }, control, () => {
    control.value = canvasPrefsOf(state.info).defaultGenMode;
  });
});

/* ── 设置：桌面精灵 ──
   配置存在 settings.json 的 pet 字段，保存后主进程立刻应用到精灵窗口；
   位置 x/y 属于运行时拖拽状态，仍留在 pet.json，不在这里出现。 */
const PET_DEFAULTS = {
  enabled: true, size: 128, alwaysOnTop: true, pauseWhenHidden: true, contextMenu: true,
  clickAction: 'greet', dblclickAction: 'float', name: '全崽', greeting: '你好，我是全崽',
};

function petSettingsOf(info) {
  return Object.assign({}, PET_DEFAULTS, (info && info.pet) || {});
}

function fillPetSettings() {
  if (!$('sPetEnabled')) return;
  const pet = petSettingsOf(state.info);
  $('sPetEnabled').checked = pet.enabled !== false;
  $('sPetSize').value = String(pet.size || PET_DEFAULTS.size);
  $('sPetAlwaysOnTop').checked = pet.alwaysOnTop !== false;
  $('sPetPauseHidden').checked = pet.pauseWhenHidden !== false;
  $('sPetContextMenu').checked = pet.contextMenu !== false;
  $('sPetClick').value = pet.clickAction || PET_DEFAULTS.clickAction;
  $('sPetDblclick').value = pet.dblclickAction || PET_DEFAULTS.dblclickAction;
  $('sPetName').value = pet.name || PET_DEFAULTS.name;
  $('sPetGreeting').value = pet.greeting || PET_DEFAULTS.greeting;
  $('sPetMsg').textContent = '';
}

async function savePetPatch(patch, control) {
  const before = petSettingsOf(state.info);
  const next = Object.assign({}, before, patch);
  next.size = Number(next.size) || PET_DEFAULTS.size;
  if (control) control.disabled = true;
  try {
    const res = await api.saveSettings({ pet: next });
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    state.info = await api.info();
    fillPetSettings();
    $('sPetMsg').textContent = '✓ 已保存并立即应用';
  } catch (err) {
    if (state.info) state.info.pet = before;
    fillPetSettings();
    toast('桌面精灵设置保存失败：' + (err && err.message ? err.message : String(err)));
  } finally {
    if (control) control.disabled = false;
  }
}

[['sPetEnabled', 'enabled'], ['sPetAlwaysOnTop', 'alwaysOnTop'], ['sPetPauseHidden', 'pauseWhenHidden'], ['sPetContextMenu', 'contextMenu']].forEach(([id, key]) => {
  $(id).addEventListener('change', () => savePetPatch({ [key]: $(id).checked }, $(id)));
});
[['sPetSize', 'size'], ['sPetClick', 'clickAction'], ['sPetDblclick', 'dblclickAction']].forEach(([id, key]) => {
  $(id).addEventListener('change', () => {
    const value = key === 'size' ? Number($(id).value) : $(id).value;
    savePetPatch({ [key]: value }, $(id));
  });
});
[['sPetName', 'name'], ['sPetGreeting', 'greeting']].forEach(([id, key]) => {
  $(id).addEventListener('change', () => {
    const value = $(id).value.trim();
    if (!value) { $(id).value = petSettingsOf(state.info)[key]; return; }
    savePetPatch({ [key]: value }, $(id));
  });
});
$('sPetReset').onclick = () => {
  api.pet.resetPosition();
  $('sPetMsg').textContent = '✓ 已把精灵移回主屏右下角';
};

// 托盘「桌面精灵设置…」等入口：打开设置中心并切到指定分区
api.onSettingsOpen(async (page) => {
  await openSettings();
  if (page) switchSettingsPage(page);
});

// 桌面精灵对话入口：打开助手面板并预填问候语，只填不发
api.onAssistantPrefill((payload) => {
  toggleAgent(true);
  if (window.mcodexAssistant) window.mcodexAssistant.prefill((payload && payload.text) || '');
});
$('sNetworkMode').addEventListener('change', () => {
  $('sProxyRow').style.display = $('sNetworkMode').value === 'proxy' ? '' : 'none';
});
async function saveNetworkSettings() {
  // 代理地址只在「自定义代理」档位才校验：直连 / 跟随系统时留着旧地址不算错
  if ($('sNetworkMode').value === 'proxy' && !guardSettings(['sProxyUrl'])) return false;
  await persistSettings({ networkMode: $('sNetworkMode').value, proxyUrl: $('sProxyUrl').value.trim() });
  $('sNetworkMsg').textContent = '✓ 网络设置已保存并应用';
  return true;
}
$('sNetworkSave').onclick = async (event) => {
  const btn = event.currentTarget;
  $('sNetworkMsg').textContent = '正在保存…';
  ui.busy(btn, true, '保存中…');
  try {
    if (await saveNetworkSettings()) toast('网络设置已保存并应用');
  } catch (err) {
    $('sNetworkMsg').textContent = '✗ ' + (err.message || String(err));
    toast('网络设置保存失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sNetworkTest').onclick = async (event) => {
  const btn = event.currentTarget;
  $('sNetworkMsg').textContent = '正在保存并测试真实接口…';
  ui.busy(btn, true, '测试中…');
  try {
    if (!(await saveNetworkSettings())) return;
    const res = await api.settingsTest(state.info.hasKey ? 'chat' : 'image');
    $('sNetworkMsg').textContent = (res.ok ? '✓ ' : '✗ ') + res.msg;
    toast((res.ok ? '网络可用：' : '网络测试未通过：') + res.msg, res.ok ? 'ok' : 'error');
  } catch (err) {
    $('sNetworkMsg').textContent = '✗ ' + (err.message || String(err));
    toast('网络测试失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sAccountSave').onclick = async () => {
  try {
    await persistSettings({ accountName: $('sAccountName').value.trim() || '本机创作者' });
    $('sAccountName').value = state.info.accountName;
    $('sAccountMsg').textContent = '✓ 本机资料已保存';
    toast('本机资料已保存');
  } catch (err) { $('sAccountMsg').textContent = '✗ ' + (err.message || String(err)); }
};
$('sAccountOpen').onclick = () => openPath('data');
$('sClearProxies').onclick = async () => {
  if (!window.confirm('确定清理所有项目的代理预览缓存吗？只会删除 proxies 目录中的文件，素材、导出、剧本和画布均会保留。')) return;
  $('sClearProxies').disabled = true;
  $('sStorageMsg').textContent = '正在清理…';
  try {
    const res = await api.clearProxies();
    if (!res || !res.ok) throw new Error((res && res.error) || '清理失败');
    $('sStorageMsg').textContent = `✓ 已删除 ${res.removed || 0} 个缓存文件，释放 ${fmtSize(res.releasedBytes || 0)}`;
    await refreshSettingsStats();
  } catch (err) { $('sStorageMsg').textContent = '✗ ' + (err.message || String(err)); }
  finally { $('sClearProxies').disabled = false; }
};
$('sAssetOpenManager').onclick = () => { closeSettings(); go('assets'); };
$('sAssetRunDupes').onclick = () => { closeSettings(); go('assets'); runDupes(); };
$('sAssetOpenDir').onclick = () => openPath('data');
$('sMemoryEnabled').addEventListener('change', async () => {
  const control = $('sMemoryEnabled');
  const previous = state.info.memoryEnabled;
  control.disabled = true;
  try {
    await persistSettings({ memoryEnabled: control.checked });
    $('sMemoryMsg').textContent = control.checked ? '✓ 记忆已启用，将注入后续请求' : '✓ 记忆已停用，不再注入请求';
  } catch (err) {
    control.checked = Boolean(previous);
    $('sMemoryMsg').textContent = '✗ ' + (err.message || String(err));
  } finally { control.disabled = false; }
});
$('sMemoryAdd').onclick = async () => {
  const text = $('sMemoryInput').value.trim();
  if (!text) return toast('先填写一条记忆');
  $('sMemoryAdd').disabled = true;
  try {
    const res = await api.memoryAdd(text);
    if (!res || !res.ok) throw new Error((res && res.error) || '添加失败');
    state.info.memories = res.memories || [];
    $('sMemoryInput').value = '';
    $('sMemoryMsg').textContent = '✓ 记忆已保存到本机';
    renderMemories();
  } catch (err) { $('sMemoryMsg').textContent = '✗ ' + (err.message || String(err)); }
  finally { $('sMemoryAdd').disabled = false; }
};
$('sMemoryClear').onclick = async () => {
  if (!state.info.memories || !state.info.memories.length) return toast('当前没有记忆');
  if (!window.confirm('确定清空全部本机记忆吗？此操作不可恢复。')) return;
  const res = await api.memoryClear();
  if (!res || !res.ok) return toast((res && res.error) || '清空失败');
  state.info.memories = [];
  renderMemories();
  $('sMemoryMsg').textContent = '✓ 已清空全部记忆';
};
$('sAdvancedSave').onclick = async (event) => {
  const btn = event.currentTarget;
  if (!guardSettings(['sPack', 'sCvAutosave'])) return;
  ui.busy(btn, true, '保存中…');
  try {
    const info = await saveCoreSettings({ hardwareAcceleration: $('sHardwareAcceleration').checked });
    if (!info) return;
    $('sAdvancedMsg').textContent = '✓ 已保存；硬件加速变更将在重启应用后生效';
    paintSettingsGates();
  } catch (err) {
    $('sAdvancedMsg').textContent = '✗ ' + (err.message || String(err));
    toast('高级设置保存失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sComfySave').onclick = async (event) => {
  const btn = event.currentTarget;
  if (!guardSettings(['sComfy', 'sComfyDir'])) return;
  ui.busy(btn, true, '保存中…');
  try {
    const info = await saveCoreSettings();
    if (!info) return;
    $('sComfyState').textContent = '✓ ComfyUI 配置已保存';
    toast('ComfyUI 配置已保存');
  } catch (err) {
    $('sComfyState').textContent = '✗ ' + (err.message || String(err));
    toast('ComfyUI 配置保存失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sCheckUpdates').onclick = refreshUpdates;
$('sOpenRelease').onclick = (event) => openPath('release', undefined, event.currentTarget);
document.querySelectorAll('[data-guide]').forEach((el) => {
  el.onclick = async () => {
    const action = el.dataset.guide;
    closeSettings();
    let project = state.current;
    if (!project) {
      project = await createProject();
      if (!project) return;
      await openProject(project.id);
    } else if (action === 'create') {
      project = await createProject();
      if (!project) return;
      await openProject(project.id);
    }
    if (action === 'canvas') {
      go('canvas');
      setTimeout(() => window.mcodexCanvas && window.mcodexCanvas.enter(), 40);
    } else if (action === 'timeline' || action === 'export') {
      go('timeline');
      if (action === 'export') setTimeout(() => $('tlExport').click(), 80);
    }
  };
});
/* 设置弹窗是最上层浮层：Esc 一律先关它，而不是连带收起下面的面板 */
$('modal').addEventListener('keydown', (e) => {
  if (e.target.closest('.settings-content')) e.stopPropagation();
});
ui.onEscape(() => {
  if (!$('modal').classList.contains('show')) return false;
  closeSettings();
  return true;
});
$('sOpenCfg').onclick = (event) => openPath('config', undefined, event.currentTarget);
$('sOpenData').onclick = (event) => openPath('data', undefined, event.currentTarget);
$('sOpenPack').onclick = (event) => openPath('pack', undefined, event.currentTarget);

/* ── 专家包目录：选择 / 合规校验 / 空目录复制迁移 ── */
$('sPackPick').onclick = async () => {
  const msg = $('sAdvancedMsg');
  try {
    const dir = await api.files.pick($('sPack').value.trim());
    if (!dir) return;
    let res = await api.packApply(dir, false);
    if (res && !res.ok && res.code === 'empty') {
      const roles = (state.info && state.info.packRoles) || 0;
      const knowledge = $('sKnowledge') ? $('sKnowledge').textContent : '';
      const confirmed = window.confirm(
        `该目录为空。\n\n是否把当前专家包（${roles} 个角色 / 知识库 ${knowledge}）复制到：\n${dir}\n\n复制完成后自动切换，原目录保留。`,
      );
      if (!confirmed) return;
      if (msg) msg.textContent = '正在复制专家包…';
      res = await api.packApply(dir, true);
    }
    if (!res || !res.ok) {
      if (msg) msg.textContent = '✗ ' + ((res && res.error) || '切换失败');
      return;
    }
    $('sPack').value = res.dir;
    state.info = await api.info();
    state.roles = await api.roles();
    renderRoles();
    renderModelsSummary();
    await refreshSettingsStats();
    if (msg) {
      msg.textContent = `✓ 已切换到 ${res.dir}（${res.roles} 个角色 / ${res.knowledge} 个知识库` +
        (res.copied ? `，已复制 ${res.files} 个文件` : '') + '）';
    }
    toast('专家包目录已更新');
  } catch (err) {
    if (msg) msg.textContent = '✗ ' + (err && err.message ? err.message : String(err));
  }
};

/* ── 数据目录：扫描盘符 / 切换 / 迁移 / 恢复默认 ── */
let dataRootInfo = null;

async function refreshDataRoot() {
  try {
    const [info, scan] = await Promise.all([api.dataRoot.info(), api.dataRoot.drives()]);
    dataRootInfo = info;
    const dirLine = $('sDataDir');
    if (dirLine) {
      dirLine.textContent = info.pending
        ? `${info.root}  →  ${info.pending}（重启后生效）`
        : `${info.root}（${fmtSize(info.freeBytes || 0)} 可用 / 共 ${fmtSize(info.totalBytes || 0)}）`;
    }
    const restart = $('sDataRestart');
    if (restart) restart.hidden = !info.pending;
    renderDataDrives(scan);
  } catch (err) {
    const msg = $('sDataMsg');
    if (msg) msg.textContent = '读取数据目录信息失败：' + (err && err.message ? err.message : String(err));
    // 磁盘列表是这一步的主产物，读不到就整块空着，读者会以为是没磁盘；给原因 + 重试
    const list = $('sDataDrives');
    if (list) {
      list.textContent = '';
      list.appendChild(ui.error({
        text: '读取数据目录失败：' + (err && err.message ? err.message : String(err)),
        retry: refreshDataRoot,
      }));
    }
  }
}

function renderDataDrives(scan) {
  const list = $('sDataDrives');
  if (!list) return;
  const rows = (scan && scan.drives) || [];
  const recommended = scan && scan.recommended;
  const suggestion = $('sDataSuggestion');
  if (suggestion) suggestion.textContent = (scan && scan.suggestion) || '未检测到可用磁盘';
  list.textContent = '';
  const currentRoot = dataRootInfo ? String(dataRootInfo.root).slice(0, 3).toLowerCase() : '';
  for (const drive of rows) {
    const row = document.createElement('div');
    row.className = 'settings-drive';
    if (recommended && drive.root === recommended.root) row.classList.add('is-recommended');
    if (drive.root.toLowerCase() === currentRoot) row.classList.add('current');
    const root = document.createElement('span');
    root.className = 'drive-root';
    root.textContent = drive.root;
    const space = document.createElement('span');
    space.className = 'drive-space';
    space.textContent = `${fmtSize(drive.freeBytes)} 可用 / 共 ${fmtSize(drive.totalBytes)}`;
    const use = document.createElement('button');
    use.className = 'btn';
    use.textContent = '使用';
    use.dataset.target = drive.target;
    row.append(root, space, use);
    list.appendChild(row);
  }
  if (!rows.length) {
    list.appendChild(ui.empty({
      cls: 'settings-drive-empty',
      title: '未检测到可用磁盘',
      action: { label: '重新检测', onClick: refreshDataRoot },
    }));
  }
}

async function applyDataRoot(dir) {
  const input = String(dir || '').trim();
  if (!input) return;
  const migrate = $('sDataMigrate') ? $('sDataMigrate').checked : true;
  const msg = $('sDataMsg');
  if (msg) msg.textContent = migrate ? '正在复制数据到新目录…' : '正在切换数据目录…';
  const progress = $('sDataProgress');
  if (progress) progress.textContent = '';
  const off = api.dataRoot.onProgress((p) => {
    if (!progress || !p) return;
    progress.textContent = `已复制 ${fmtSize(p.copiedBytes || 0)} / ${fmtSize(p.totalBytes || 0)} · ${p.files || 0} 个文件`;
  });
  try {
    const res = await api.dataRoot.apply(input, migrate);
    if (!res || res.ok === false) {
      if (msg) msg.textContent = '✗ ' + ((res && res.error) || '切换失败');
      return;
    }
    if (msg) {
      msg.textContent = `✓ 已切换到 ${res.root}，重启后生效` +
        (res.files ? `（复制 ${res.files} 个文件 / ${fmtSize(res.bytes || 0)}，改写 ${res.rewritten || 0} 处引用）` : '');
    }
    toast('数据目录已切换，重启后生效');
    await refreshDataRoot();
  } catch (err) {
    if (msg) msg.textContent = '✗ ' + (err && err.message ? err.message : String(err));
  } finally {
    if (typeof off === 'function') off();
  }
}

async function resetDataRoot() {
  const migrate = $('sDataMigrate') ? $('sDataMigrate').checked : true;
  const msg = $('sDataMsg');
  if (msg) msg.textContent = '正在恢复默认目录…';
  const progress = $('sDataProgress');
  if (progress) progress.textContent = '';
  const off = api.dataRoot.onProgress((p) => {
    if (!progress || !p) return;
    progress.textContent = `已复制 ${fmtSize(p.copiedBytes || 0)} / ${fmtSize(p.totalBytes || 0)} · ${p.files || 0} 个文件`;
  });
  try {
    const res = await api.dataRoot.reset(migrate);
    if (!res || res.ok === false) {
      if (msg) msg.textContent = '✗ 恢复默认失败';
      return;
    }
    if (msg) {
      msg.textContent = res.reused
        ? `✓ 已指回默认目录 ${res.root}（原数据仍在），重启后生效`
        : `✓ 已恢复到默认目录 ${res.root}，重启后生效`;
    }
    toast('已恢复默认数据目录，重启后生效');
    await refreshDataRoot();
  } catch (err) {
    if (msg) msg.textContent = '✗ ' + (err && err.message ? err.message : String(err));
  } finally {
    if (typeof off === 'function') off();
  }
}

if ($('sDataChange')) {
  $('sDataChange').onclick = async () => {
    try {
      const picked = await api.dataRoot.pick();
      if (!picked || picked.canceled || !picked.dir) return;
      await applyDataRoot(picked.dir);
    } catch (err) {
      const msg = $('sDataMsg');
      if (msg) msg.textContent = '✗ ' + (err && err.message ? err.message : String(err));
    }
  };
}
if ($('sDataDefault')) $('sDataDefault').onclick = () => resetDataRoot();
if ($('sDataScan')) $('sDataScan').onclick = () => refreshDataRoot();
if ($('sDataRestart')) $('sDataRestart').onclick = () => api.dataRoot.restart();
if ($('sDataDrives')) {
  $('sDataDrives').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-target]');
    if (button) applyDataRoot(button.dataset.target);
  });
}

/* ── 自定义接口配置 ── */
let apiConfigSlots = [];
let apiConfigMap = {};
let apiSlotCurrent = 'image';

async function renderApiConfig() {
  try {
    const data = await api.apiConfigList();
    apiConfigSlots = data.slots || [];
    apiConfigMap = data.configs || {};
  } catch (err) {
    return;
  }
  const sel = $('sApiSlot');
  if (sel && !sel.options.length) {
    apiConfigSlots.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.slot;
      opt.textContent = item.title;
      sel.appendChild(opt);
    });
    sel.value = 'image';
    sel.onchange = () => {
      apiSlotCurrent = sel.value;
      fillApiForm();
    };
  }
  if (sel) apiSlotCurrent = sel.value || 'image';
  fillApiForm();
  fillLlmForm();
  void refreshApiProfileList();
  void renderApiCalls();
}

function fillApiForm() {
  const config = apiConfigMap[apiSlotCurrent] || {};
  const def = apiConfigSlots.find((item) => item.slot === apiSlotCurrent);
  $('sApiDesc').textContent = def ? def.desc : '';
  $('sApiBase').value = config.baseUrl || '';
  $('sApiPath').value = config.path || '';
  $('sApiModel').value = config.model || '';
  $('sApiKey').value = config.apiKey || '';
  $('sApiMethod').value = config.method || 'POST';
  $('sApiHeaders').value = config.headers || '';
  $('sApiExtra').value = config.extra || '';
  $('sApiEnabled').checked = Boolean(config.enabled);
  const isStorage = apiSlotCurrent === 'mediaStorage';
  const fieldLabel = (inputId, text) => {
    const label = $(inputId).closest('.field').querySelector('label');
    if (label) label.textContent = text;
  };
  fieldLabel('sApiBase', isStorage ? 'TOS Endpoint' : '接口地址（Base URL）');
  fieldLabel('sApiModel', isStorage ? 'Bucket' : '模型名');
  fieldLabel('sApiKey', isStorage ? 'AccessKeyId:AccessKeySecret' : '认证密钥');
  fieldLabel('sApiExtra', isStorage ? '存储参数（JSON：region / prefix）' : '附加请求参数（JSON，可选）');
  ['sApiPath', 'sApiMethod', 'sApiHeaders'].forEach((id) => {
    $(id).closest('.field').style.display = isStorage ? 'none' : '';
  });
  $('sApiTest').disabled = isStorage;
  $('sApiTest').title = isStorage ? '素材存储在首次上传参考视频时验证' : '';
  $('sApiMsg').textContent = config.updatedAt
    ? '上次保存：' + config.updatedAt.replace('T', ' ').slice(0, 19)
    : '尚未保存过配置';
}

function fillLlmForm() {
  const config = apiConfigMap.llm || {};
  $('sLlmBase').value = config.baseUrl || '';
  $('sLlmPath').value = config.path || '/chat/completions';
  $('sLlmModel').value = config.model || '';
  $('sLlmKey').value = config.apiKey || '';
  $('sLlmMethod').value = config.method || 'POST';
  $('sLlmHeaders').value = config.headers || '';
  $('sLlmExtra').value = config.extra || '';
  $('sLlmEnabled').checked = Boolean(config.enabled);
  $('sLlmMsg').textContent = config.updatedAt
    ? '上次保存：' + config.updatedAt.replace('T', ' ').slice(0, 19)
    : '尚未保存过配置';
}

function readApiForm(prefix) {
  return {
    baseUrl: $(prefix + 'Base').value.trim(),
    path: $(prefix + 'Path').value.trim(),
    model: $(prefix + 'Model').value.trim(),
    apiKey: $(prefix + 'Key').value.trim(),
    method: $(prefix + 'Method').value,
    headers: $(prefix + 'Headers').value.trim(),
    extra: $(prefix + 'Extra').value.trim(),
    enabled: $(prefix + 'Enabled').checked,
  };
}

async function saveApiConfig(slot, prefix, msgId) {
  const res = await api.apiConfigSave(slot, readApiForm(prefix));
  const box = $(msgId);
  if (!res || !res.ok) {
    box.textContent = '✗ ' + ((res && res.error) || '保存失败');
    toast('接口配置保存失败');
    return false;
  }
  apiConfigMap[slot] = res.config;
  state.info = await api.info();
  applyAppPreferences();
  refreshUsage();
  renderHome();
  box.textContent = '✓ 已保存到本地 settings.json，重启后仍生效' + (res.endpoint ? ' · ' + res.endpoint : '');
  toast('接口配置已保存');
  return true;
}

async function testApiConfig(slot, msgId) {
  const box = $(msgId);
  box.textContent = '测试中…';
  const res = await api.apiConfigTest(slot);
  box.textContent = (res && res.ok ? '✓ ' : '✗ ') + ((res && res.msg) || '测试失败');
}

$('sLlmSave').onclick = () => saveApiConfig('llm', 'sLlm', 'sLlmMsg');
$('sLlmTest').onclick = async () => {
  if (await saveApiConfig('llm', 'sLlm', 'sLlmMsg')) await testApiConfig('llm', 'sLlmMsg');
};
$('sLlmReset').onclick = async () => {
  await api.apiConfigReset('llm');
  const data = await api.apiConfigList();
  apiConfigMap = data.configs || {};
  fillLlmForm();
  toast('LLM 配置已恢复默认');
};
$('sApiSave').onclick = () => saveApiConfig(apiSlotCurrent, 'sApi', 'sApiMsg');
$('sApiTest').onclick = async () => {
  if (await saveApiConfig(apiSlotCurrent, 'sApi', 'sApiMsg')) await testApiConfig(apiSlotCurrent, 'sApiMsg');
};
$('sApiReset').onclick = async () => {
  await api.apiConfigReset(apiSlotCurrent);
  const data = await api.apiConfigList();
  apiConfigMap = data.configs || {};
  fillApiForm();
  toast('该功能接口已恢复默认');
};

/* ── 多模型档案：一个档案 = 一套接口地址 / 路径 / 模型 / 密钥 ──
   旧的单槽位只能存一份，接第二个模型就把第一个覆盖掉；这里改成「列表 + 编辑表单」。
   地址拆分与预览一律走 api.apiEndpoint（与后端同一个 splitEndpoint），界面不再自己拼 /chat/completions。 */
const PROFILE_PURPOSES = [
  ['sPrfPurposeChat', 'chat'],
  ['sPrfPurposeStory', 'storyboard'],
  ['sPrfPurposeVision', 'vision'],
];
const PROFILE_PURPOSE_TEXT = { chat: '对话', storyboard: '分镜', vision: '看图', test: '测试' };
let apiProfiles = [];
let apiProfilesActiveId = '';
let apiProfilesEndpoints = {};
/** 正在编辑的档案 id；空串表示「新建」 */
let apiProfileEditingId = '';

/** 地址 / 路径任一变化后：拆一次、回填一次、刷新「实际请求地址」 */
function syncProfileEndpoint() {
  const baseBox = $('sPrfBase');
  const pathBox = $('sPrfPath');
  if (!baseBox || !pathBox) return;
  const split = api.apiEndpoint.split({ baseUrl: baseBox.value, path: pathBox.value });
  // 地址框可以随时写回：粘贴完整接入地址后要立刻看到「地址 / 路径」被拆开。
  // 路径框正在输入时不写回，否则清空后会立刻被补成默认路径，光标跟着跳到末尾。
  if (baseBox.value.trim() && baseBox.value !== split.baseUrl) baseBox.value = split.baseUrl;
  if (pathBox !== document.activeElement && pathBox.value !== split.path) pathBox.value = split.path;
  $('sPrfEndpoint').textContent = '实际请求地址：' + (api.apiEndpoint.resolve(split) || '（先填接口地址）');
}

/** 把某条档案填进表单；profile 为空 = 新建 */
function fillProfileForm(profile) {
  apiProfileEditingId = profile ? profile.id : '';
  $('sPrfName').value = profile ? profile.name || '' : '';
  $('sPrfBase').value = profile ? profile.baseUrl || '' : '';
  $('sPrfPath').value = (profile && profile.path) || '/chat/completions';
  $('sPrfModel').value = profile ? profile.model || '' : '';
  $('sPrfKey').value = profile ? profile.apiKey || '' : '';
  $('sPrfCompat').value = profile && profile.compat === 'minimal' ? 'minimal' : 'openai';
  const purposes = profile && Array.isArray(profile.purposes) && profile.purposes.length ? profile.purposes : ['chat'];
  PROFILE_PURPOSES.forEach(([id, key]) => { $(id).checked = purposes.includes(key); });
  $('sPrfEnabled').checked = profile ? Boolean(profile.enabled) : true;
  $('sPrfDelete').disabled = !profile;
  syncProfileEndpoint();
  $('sPrfMsg').textContent = profile
    ? '正在编辑：' + (profile.name || profile.baseUrl)
    : '新建档案：填好下面的字段后点「保存档案」';
}

function readProfileForm() {
  const split = api.apiEndpoint.split({ baseUrl: $('sPrfBase').value, path: $('sPrfPath').value });
  const purposes = PROFILE_PURPOSES.filter(([id]) => $(id).checked).map(([, key]) => key);
  const profile = {
    name: $('sPrfName').value.trim(),
    baseUrl: split.baseUrl,
    path: split.path,
    model: $('sPrfModel').value.trim(),
    apiKey: $('sPrfKey').value.trim(),
    compat: $('sPrfCompat').value === 'minimal' ? 'minimal' : 'openai',
    // 一个用途都没勾时按对话处理，与后端 normalize 的默认保持一致
    purposes: purposes.length ? purposes : ['chat'],
    enabled: $('sPrfEnabled').checked,
  };
  if (apiProfileEditingId) profile.id = apiProfileEditingId;
  return profile;
}

function profileTag(text, bad) {
  const tag = document.createElement('span');
  tag.className = 'np-tag' + (bad ? ' bad' : '');
  tag.textContent = text;
  return tag;
}

function profileRowButton(text, onclick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'np-btn';
  btn.textContent = text;
  btn.onclick = onclick;
  return btn;
}

async function refreshApiProfileList() {
  const list = $('sApiProfileList');
  if (!list) return;
  let data = null;
  try {
    data = await api.apiProfiles.list();
  } catch (err) {
    list.textContent = '档案读取失败：' + errText(err);
    return;
  }
  apiProfiles = (data && data.profiles) || [];
  apiProfilesActiveId = (data && data.activeProfileId) || '';
  apiProfilesEndpoints = (data && data.endpoints) || {};
  const stateBadge = $('sApiProfileState');
  if (stateBadge) stateBadge.textContent = apiProfiles.length ? `共 ${apiProfiles.length} 条` : '未配置';
  // 正在编辑的档案被删掉后，表单不能停留在已经不存在的数据上
  if (apiProfileEditingId && !apiProfiles.some((item) => item.id === apiProfileEditingId)) fillProfileForm(null);
  list.innerHTML = '';
  if (!apiProfiles.length) {
    const empty = document.createElement('div');
    empty.className = 'np-row-desc';
    empty.textContent = '还没有档案：点下方新建，可同时保存多个模型接口';
    list.appendChild(empty);
    return;
  }
  apiProfiles.forEach((profile) => {
    const active = profile.id === apiProfilesActiveId;
    const row = document.createElement('div');
    row.className = 'np-row';
    const main = document.createElement('div');
    main.className = 'np-row-main';
    const name = document.createElement('div');
    name.className = 'np-row-name';
    if (active) {
      const flag = document.createElement('span');
      flag.className = 'settings-badge ok';
      flag.textContent = '当前使用';
      name.appendChild(flag);
    }
    const nameText = document.createElement('span');
    nameText.textContent = profile.name || profile.baseUrl;
    name.appendChild(nameText);
    name.appendChild(profileTag(profile.enabled ? '已启用' : '已停用', !profile.enabled));
    (profile.purposes || []).forEach((purpose) => name.appendChild(profileTag(PROFILE_PURPOSE_TEXT[purpose] || purpose, false)));
    const desc = document.createElement('div');
    desc.className = 'np-row-desc';
    desc.textContent = [
      profile.provider,
      profile.model || '未填模型',
      apiProfilesEndpoints[profile.id] || '（地址待补）',
    ].filter(Boolean).join(' · ');
    main.append(name, desc);
    row.append(main);
    row.appendChild(profileRowButton('编辑', () => {
      fillProfileForm(profile);
      $('sPrfName').focus();
    }));
    row.appendChild(profileRowButton('测试', async () => {
      $('sPrfMsg').textContent = '测试中…';
      const res = await api.apiProfiles.test(profile.id);
      // 后端已带状态码与耗时，原样显示不改写
      $('sPrfMsg').textContent = (res && res.msg) || '测试失败';
      await renderApiCalls();
    }));
    if (active) {
      const current = profileRowButton('已是当前', () => {});
      current.disabled = true;
      row.appendChild(current);
    } else {
      row.appendChild(profileRowButton('设为当前', async () => {
        const res = await api.apiProfiles.setActive(profile.id);
        if (!res || !res.ok) {
          toast((res && res.error) || '设为当前失败');
          return;
        }
        await refreshApiProfileList();
        toast('已切换当前档案：' + (profile.name || profile.baseUrl));
      }));
    }
    row.appendChild(profileRowButton('删除', async () => {
      const label = profile.name || profile.baseUrl;
      if (!confirm(`删除模型档案「${label}」？只删本机配置，不影响服务商那边。`)) return;
      const res = await api.apiProfiles.remove(profile.id);
      if (!res || !res.ok) {
        toast((res && res.error) || '删除失败');
        return;
      }
      await refreshApiProfileList();
      state.info = await api.info();
      applyAppPreferences();
      refreshUsage();
      toast('模型档案已删除');
    }));
    list.appendChild(row);
  });
}

async function saveApiProfile() {
  const box = $('sPrfMsg');
  box.textContent = '保存中…';
  let res = null;
  try {
    res = await api.apiProfiles.save(readProfileForm());
  } catch (err) {
    res = { ok: false, error: errText(err) };
  }
  if (!res || !res.ok) {
    box.textContent = '✗ ' + ((res && res.error) || '保存失败');
    toast('模型档案保存失败');
    return false;
  }
  await refreshApiProfileList();
  if (res.profile) fillProfileForm(res.profile);
  box.textContent = '✓ 已保存 · 实际请求地址 ' + (res.endpoint || '（未填写）');
  toast('模型档案已保存');
  state.info = await api.info();
  applyAppPreferences();
  refreshUsage();
  return true;
}

/* ── 调用记录：只读元数据，用来排查「到底发出去了没有」 ── */
async function renderApiCalls() {
  const list = $('sApiCallsList');
  if (!list) return;
  let data = null;
  try {
    data = await api.apiCalls.list({ limit: 50 });
  } catch (err) {
    list.textContent = '调用记录读取失败：' + errText(err);
    return;
  }
  const dirBox = $('sApiCallsDir');
  if (dirBox) dirBox.textContent = data && data.dir ? '记录目录：' + data.dir : '';
  const records = (data && data.records) || [];
  list.innerHTML = '';
  if (!records.length) {
    const empty = document.createElement('div');
    empty.className = 'np-row-desc';
    empty.textContent = '还没有调用记录：发一次对话，或点档案行的「测试」后回来刷新';
    list.appendChild(empty);
    return;
  }
  records.forEach((record) => {
    const row = document.createElement('div');
    row.className = 'np-row';
    const main = document.createElement('div');
    main.className = 'np-row-main';
    const head = document.createElement('div');
    head.className = 'np-row-name';
    const time = document.createElement('span');
    time.textContent = String(record.at || '').replace('T', ' ').slice(0, 19) || '未知时间';
    const model = document.createElement('span');
    model.textContent = record.model || record.profileName || '未知模型';
    head.append(time, model);
    head.appendChild(profileTag(PROFILE_PURPOSE_TEXT[record.purpose] || record.purpose || '对话', false));
    head.appendChild(profileTag(record.status ? 'HTTP ' + record.status : '无响应', !record.ok));
    const desc = document.createElement('div');
    desc.className = 'np-row-desc';
    const parts = [
      record.profileName,
      record.host,
      Number.isFinite(record.ms) ? record.ms + ' ms' : '',
      record.stream ? '流式' : '非流式',
    ].filter(Boolean);
    if (record.usage && Number.isFinite(record.usage.total)) {
      parts.push(`tokens ${record.usage.total}（${record.usage.prompt} + ${record.usage.completion}）`);
    }
    desc.textContent = parts.join(' · ');
    main.append(head, desc);
    if (!record.ok) {
      const why = document.createElement('div');
      why.className = 'test-msg settings-err';
      why.textContent = [record.errorCode, record.errorBrief].filter(Boolean).join(' · ') || '调用失败（无更多信息）';
      main.appendChild(why);
    }
    row.appendChild(main);
    list.appendChild(row);
  });
}

$('sPrfBase').addEventListener('input', syncProfileEndpoint);
$('sPrfBase').addEventListener('blur', syncProfileEndpoint);
$('sPrfPath').addEventListener('input', syncProfileEndpoint);
$('sPrfPath').addEventListener('blur', syncProfileEndpoint);
$('sPrfSave').onclick = () => saveApiProfile();
$('sPrfNew').onclick = () => {
  fillProfileForm(null);
  $('sPrfName').focus();
  toast('已清空表单，可以新建档案');
};
$('sPrfTest').onclick = async () => {
  if (!apiProfileEditingId) {
    $('sPrfMsg').textContent = '先保存档案，再测试连通';
    return;
  }
  const box = $('sPrfMsg');
  box.textContent = '测试中…';
  const res = await api.apiProfiles.test(apiProfileEditingId);
  // 后端已带状态码与耗时，原样显示不改写
  box.textContent = (res && res.msg) || '测试失败';
  await renderApiCalls();
};
$('sPrfDelete').onclick = async () => {
  if (!apiProfileEditingId) return;
  const label = $('sPrfName').value.trim() || $('sPrfBase').value.trim() || '未命名档案';
  if (!confirm(`删除模型档案「${label}」？只删本机配置，不影响服务商那边。`)) return;
  const res = await api.apiProfiles.remove(apiProfileEditingId);
  if (!res || !res.ok) {
    toast((res && res.error) || '删除失败');
    return;
  }
  fillProfileForm(null);
  await refreshApiProfileList();
  state.info = await api.info();
  applyAppPreferences();
  refreshUsage();
  toast('模型档案已删除');
};
$('sApiCallsRefresh').onclick = () => { void renderApiCalls(); };
$('sApiCallsClear').onclick = async () => {
  if (!confirm('清空全部调用记录？只删本机日志，不影响任何配置。')) return;
  const res = await api.apiCalls.clear();
  toast(res && res.removed ? `已清空 ${res.removed} 条调用记录` : '调用记录本来就是空的');
  await renderApiCalls();
};
fillProfileForm(null);

/* ── 模型接入：服务商模板与卡片 ── */
window.__qfPerf && window.__qfPerf.mark('seg:模型接入');
const modelPresets = { llm: [], image: [], video: [], tts: [], asr: [], music: [] };
let modelPresetsLoaded = false;
let modelPresetsError = '';

const MODEL_CARD_FIELDS = {
  chat: { kind: 'llm', preset: 'sChatPreset', datalist: 'dlChatModels', model: 'sChatModel', key: 'sChatKey', keyLink: 'sChatKeyLink', status: 'sChatStatus', save: 'sChatSaveTest' },
  image: { kind: 'image', preset: 'sImagePreset', datalist: 'dlImageModels', model: 'sImageModel', key: 'sImageKey', keyLink: 'sImageKeyLink', status: 'sImageStatus', save: 'sImageSaveTest' },
  video: { kind: 'video', preset: 'sVideoPreset', datalist: 'dlVideoModels', model: 'sVideoModel', key: 'sVideoKey', keyLink: '', status: 'sVideoStatus', save: 'sVideoSaveTest' },
  tts: { kind: 'tts', preset: 'sTtsPreset', datalist: '', model: 'sTtsModel', key: 'sTtsKey', keyLink: '', status: 'sTtsStatus', save: 'sTtsSave' },
  music: { kind: 'music', preset: 'sMusicPreset', datalist: '', model: 'sMusicModel', key: 'sMusicKey', keyLink: '', status: 'sMusicStatus', save: 'sMusicSave' },
};

function errText(err) {
  return err && err.message ? err.message : String(err);
}

function setStatus(id, ok, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('settings-ok', ok === true);
  el.classList.toggle('settings-err', ok === false);
}

async function loadModelPresets() {
  if (modelPresetsLoaded) return modelPresets;
  Object.keys(modelPresets).forEach((kind) => { modelPresets[kind] = []; });
  try {
    if (typeof api.modelProviders !== 'function') throw new Error('当前版本不支持读取内置服务商模板');
    const res = await api.modelProviders();
    const list = res && Array.isArray(res.presets) ? res.presets : [];
    list.forEach((preset) => {
      const kind = preset && preset.kind;
      if (modelPresets[kind]) modelPresets[kind].push(preset);
    });
    modelPresetsLoaded = true;
    modelPresetsError = '';
  } catch (err) {
    modelPresetsError = errText(err);
    setStatus('sModelsSummary', false, '读取服务商模板失败：' + modelPresetsError);
  }
  return modelPresets;
}

function matchPresetByBase(kind, baseUrl) {
  const target = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  if (!target) return null;
  const list = modelPresets[kind] || [];
  for (let i = 0; i < list.length; i++) {
    const base = String(list[i].baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    if (!base) continue;
    if (target === base || target.indexOf(base + '/') === 0) return list[i];
  }
  return null;
}

function pickPreset(kind, baseUrl) {
  const matched = matchPresetByBase(kind, baseUrl);
  if (matched) return matched;
  if (!String(baseUrl || '').trim()) {
    const local = (modelPresets[kind] || []).find((preset) => !String(preset.baseUrl || '').trim());
    if (local) return local;
  }
  return null;
}

function currentPreset(kind, selectId) {
  const select = $(selectId);
  const value = select ? select.value : '';
  if (!value || value === 'custom') return null;
  return (modelPresets[kind] || []).find((preset) => preset.id === value) || null;
}

function fillPresetSelect(selectId, kind, preset) {
  const select = $(selectId);
  if (!select) return;
  select.innerHTML = '';
  (modelPresets[kind] || []).forEach((item) => {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.name;
    select.appendChild(opt);
  });
  const custom = document.createElement('option');
  custom.value = 'custom';
  custom.textContent = '自定义';
  select.appendChild(custom);
  select.value = preset ? preset.id : 'custom';
}

function fillModelDatalist(datalistId, models) {
  const list = datalistId ? $(datalistId) : null;
  if (!list) return;
  list.innerHTML = '';
  (models || []).forEach((model) => {
    const opt = document.createElement('option');
    opt.value = model;
    list.appendChild(opt);
  });
}

const MODEL_HINT_TEXT = '当前模型不在推荐列表，可继续使用';

function noteModelHint(statusId, preset, model) {
  const el = $(statusId);
  if (!el) return;
  const value = String(model || '').trim();
  const models = preset ? (preset.models || []) : [];
  if (preset && value && models.length && models.indexOf(value) === -1) {
    setStatus(statusId, null, MODEL_HINT_TEXT);
  } else if (el.textContent === MODEL_HINT_TEXT) {
    setStatus(statusId, null, '');
  }
}

function syncKeyLink(btnId, preset) {
  const btn = btnId ? $(btnId) : null;
  if (!btn) return;
  const url = preset && preset.keyUrl ? String(preset.keyUrl) : '';
  const usable = /^https?:\/\//i.test(url);
  btn.disabled = !usable;
  btn.dataset.url = usable ? url : '';
  btn.title = usable ? '在浏览器打开：' + url : '该服务商未提供跳转地址';
}

function openKeyLink(btnId) {
  const btn = btnId ? $(btnId) : null;
  const url = btn ? btn.dataset.url || '' : '';
  if (!url) return toast('该服务商未提供跳转地址');
  if (typeof api.openExternal !== 'function') return toast('当前版本不支持打开外部链接');
  api.openExternal(url);
}

function onPresetChanged(name) {
  const ids = MODEL_CARD_FIELDS[name];
  const preset = currentPreset(ids.kind, ids.preset);
  fillModelDatalist(ids.datalist, preset ? preset.models : []);
  const modelInput = $(ids.model);
  if (modelInput) {
    const models = preset ? (preset.models || []) : [];
    modelInput.value = models.length ? models[0] : '';
    modelInput.placeholder = models.length ? '选择推荐值或直接输入' : ((preset && preset.modelHint) || '直接输入模型名');
  }
  if (ids.keyLink) syncKeyLink(ids.keyLink, preset);
  if (name === 'chat' && preset) {
    $('sLlmBase').value = preset.baseUrl || '';
    $('sLlmPath').value = preset.path || '';
  }
  if (name === 'tts' && preset) {
    $('sTtsBase').value = preset.baseUrl || '';
  }
  if (name === 'music') {
    $('sMusicBase').value = preset ? (preset.baseUrl || '') : '';
    $('sMusicPath').value = preset ? (preset.path || '') : '';
  }
  if (name === 'image') {
    const row = $('sImageBaseRow');
    if (row) row.style.display = preset ? 'none' : '';
    if (!preset && !$('sImageBase').value.trim() && state.info) $('sImageBase').value = state.info.imageBaseUrl || '';
  }
  noteModelHint(ids.status, preset, modelInput ? modelInput.value : '');
}

function joinEndpoint(baseUrl, path) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const suffix = String(path || '').trim();
  if (!suffix) return base;
  return base + (suffix.charAt(0) === '/' ? suffix : '/' + suffix);
}

async function refreshAfterModelSave() {
  try {
    state.info = await api.info();
  } catch (err) {
    return;
  }
  applyAppPreferences();
  refreshUsage();
  renderHome();
  renderModelsSummary();
}

function renderModelsSummary() {
  const el = $('sModelsSummary');
  if (!el) return;
  const info = state.info || {};
  const llm = apiConfigMap.llm || {};
  const chatBase = llm.baseUrl || info.baseUrl || '';
  const chatModel = llm.model || info.model || '';
  const chatPreset = matchPresetByBase('llm', chatBase);
  const chatName = chatPreset ? chatPreset.name : (chatBase ? '自定义' : '未配置');
  const imagePreset = matchPresetByBase('image', info.imageBaseUrl || '');
  const imageName = imagePreset ? imagePreset.name : (info.imageBaseUrl ? '自定义' : '未配置');
  let text;
  if (!chatBase && !info.imageBaseUrl) {
    text = '尚未配置，选择下方模板即可';
  } else {
    text = [
      `对话：${chatName}${chatModel ? ' · ' + chatModel : ''}`,
      `图片：${imageName}${info.imageModel ? ' · ' + info.imageModel : ''}`,
      '语音：本地 Edge-TTS',
    ].join(' · ');
  }
  if (modelPresetsError) text = `服务商模板不可用：${modelPresetsError}；${text}`;
  setStatus('sModelsSummary', modelPresetsError ? false : null, text);
}

function renderSpeechLangs(langs) {
  const box = $('sSpeechLangs');
  if (!box) return;
  const defs = [
    { locale: 'kk-KZ', label: '哈萨克语' },
    { locale: 'mn-MN', label: '蒙古语' },
    { locale: 'ko-KR', label: '朝鲜语' },
    { locale: 'zh-HK', label: '粤语' },
    { locale: 'ug-CN', label: '维吾尔语', cloud: true },
    { locale: 'bo-CN', label: '藏语', subtitle: true },
  ];
  box.innerHTML = '';
  defs.forEach((def) => {
    const found = (langs || []).find((item) => item && (item.locale === def.locale || item.label === def.label));
    const count = found && found.count ? found.count : 0;
    const chip = document.createElement('span');
    chip.className = 'speech-lang' + (count ? ' ok' : (def.cloud || def.subtitle ? ' cloud' : ''));
    chip.textContent = def.label;
    const mark = document.createElement('em');
    mark.textContent = count ? `可用 ${count}` : (def.subtitle ? '字幕可用 · 配音需云端' : '需云端');
    chip.appendChild(mark);
    box.appendChild(chip);
  });
}

const MINORITY_VOICE_LANGS = ['哈萨克语', '蒙古语', '朝鲜语', '粤语'];
const MINORITY_SAMPLES = {
  'kk-KZ': 'Сәлеметсіз бе! Бұл дауыс сынағы.',
  'mn-MN': 'Сайн байна уу! Энэ бол дууны туршилт.',
  'ko-KR': '안녕하세요. 음성 테스트입니다.',
  'zh-HK': '你好，呢個係粵語配音測試。',
};

/** 模型接入页的小语种音色下拉：只列哈萨克语 / 蒙古语 / 朝鲜语 / 粤语 */
function renderSpeechVoices() {
  const select = $('sSpeechVoice');
  if (!select) return;
  const voices = (audioState.voices || []).filter((voice) => MINORITY_VOICE_LANGS.includes(ttsLangLabel(voice)));
  const previous = select.value;
  select.innerHTML = '';
  if (!voices.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无小语种音色（点刷新音色）';
    select.appendChild(opt);
    return;
  }
  MINORITY_VOICE_LANGS.forEach((label) => {
    const group = document.createElement('optgroup');
    group.label = label;
    voices.filter((voice) => ttsLangLabel(voice) === label).forEach((voice) => {
      const opt = document.createElement('option');
      opt.value = voice.id;
      opt.textContent = voice.name;
      group.appendChild(opt);
    });
    if (group.children.length) select.appendChild(group);
  });
  if (previous && voices.some((voice) => voice.id === previous)) select.value = previous;
}

async function trySpeechVoice() {
  const select = $('sSpeechVoice');
  const voice = select ? select.value : '';
  if (!voice) return setStatus('sSpeechMsg', false, '✗ 请先选择一个小语种音色');
  const locale = voice.split('-').slice(0, 2).join('-');
  setStatus('sSpeechMsg', true, '正在合成试听…');
  try {
    const res = await api.ttsSpeak({ text: MINORITY_SAMPLES[locale] || '这是一段配音试听。', voice });
    if (!res || !res.ok) throw new Error((res && res.error) || '合成失败');
    setStatus('sSpeechMsg', true, `✓ 已生成 ${res.name}（保存在数据目录 audio）`);
    toast('试听音频已生成：' + res.name);
  } catch (err) {
    setStatus('sSpeechMsg', false, '✗ ' + errText(err));
  }
}

async function renderSpeechState(refresh) {
  const stateEl = $('sSpeechState');
  let data = null;
  try {
    data = await fetchTtsVoices(Boolean(refresh));
  } catch (err) {
    if (stateEl) setStatus('sSpeechState', false, '本地音色读取失败：' + errText(err));
    const box = $('sSpeechLangs');
    if (box) box.innerHTML = '';
    return;
  }
  audioState.voices = data.voices;
  audioState.langs = data.langs;
  const mappedLabels = new Set((data.voices || []).map((voice) => ttsLangLabel(voice)));
  const langs = data.langs.length ? data.langs : countVoiceLangs(data.voices);
  if (stateEl) {
    if (!data.voices.length) {
      setStatus('sSpeechState', false, '本地音色表为空：请检查本机 Python 与 edge-tts 依赖');
    } else {
      setStatus('sSpeechState', true,
        `本地 Edge-TTS 可用音色 ${data.voices.length} 个 / 覆盖 ${mappedLabels.size} 类语言（含哈萨克语、蒙古语、朝鲜语、粤语）；`
        + `字幕识别：本地 whisper（中 / 哈 / 蒙 / 藏 / 朝）；音色表来源：${data.source === 'edge' ? '在线目录' : '内置兜底'}`);
    }
  }
  renderSpeechLangs(langs);
  renderSpeechVoices();
}

async function renderToolsState() {
  const el = $('sToolsState');
  if (!el) return;
  try {
    const items = await api.integrationsList();
    const list = Array.isArray(items) ? items : [];
    const cli = list.filter((item) => item.type === 'cli').length;
    const mcp = list.filter((item) => item.type === 'mcp').length;
    el.textContent = `已接入 ${list.length} 个（CLI ${cli} / MCP ${mcp}）`;
  } catch (err) {
    el.textContent = '读取扩展接入失败：' + errText(err);
  }
}

/** 视觉模型提示行：留空时说明会沿用哪个对话模型，配了就说清实际走哪个模型。
 *  为什么要说：纯文本模型（deepseek-flash 之类）拿到图片会直接报错，用户得先知道回落目标才能判断该怎么配。 */
function paintVisionHint(fallbackModel) {
  const hint = $('sVisionHint');
  const input = $('sVisionModel');
  if (!hint || !input) return;
  const picked = input.value.trim();
  hint.textContent = picked
    ? `已指定视觉模型 ${picked}：看图 / 看视频画面走这个模型，接口地址与 Key 沿用上面的对话模型。`
    : `未配置：助手看图、看视频画面会沿用对话模型${fallbackModel ? `（${fallbackModel}）` : ''}；纯文本模型不支持图片输入，会如实报「不支持图片输入」。`;
}

async function initModelCards() {
  await loadModelPresets();
  const info = state.info || {};
  try {
    const data = await api.apiConfigList();
    apiConfigSlots = data.slots || apiConfigSlots;
    apiConfigMap = data.configs || {};
  } catch (err) {
    // 读取失败时沿用上次缓存的配置，控件仍可编辑
  }

  const llm = apiConfigMap.llm || {};
  // 未单独配置自定义 LLM 时，用当前实际生效的接口（来自 .env / 默认值）回填，避免卡片显示“自定义 + 空”
  const llmBase = String(llm.baseUrl || '').trim() || String(info.baseUrl || '');
  const llmModel = String(llm.model || '').trim() || String(info.model || '');
  const llmPath = String(llm.path || '').trim() || '/chat/completions';
  const chatPreset = pickPreset('llm', llmBase);
  fillPresetSelect('sChatPreset', 'llm', chatPreset);
  fillModelDatalist('dlChatModels', chatPreset ? chatPreset.models : []);
  $('sChatModel').value = llmModel;
  $('sChatKey').value = '';
  $('sChatKey').placeholder = (llm.apiKey || info.hasKey) ? '已保存（留空则不修改）' : ((chatPreset && chatPreset.keyHint) || 'sk-...');
  syncKeyLink('sChatKeyLink', chatPreset);
  $('sVisionModel').value = String(info.visionModel || '');
  paintVisionHint(llmModel);
  if ($('sLlmBase') && !$('sLlmBase').value.trim()) {
    $('sLlmBase').value = llmBase;
    $('sLlmPath').value = llmPath;
  }

  const imagePreset = pickPreset('image', info.imageBaseUrl || '');
  fillPresetSelect('sImagePreset', 'image', imagePreset);
  fillModelDatalist('dlImageModels', imagePreset ? imagePreset.models : []);
  $('sImageModel').value = info.imageModel || '';
  $('sImageKey').value = '';
  $('sImageKey').placeholder = info.hasImageKey ? '已保存（留空则不修改）' : ((imagePreset && imagePreset.keyHint) || 'sk-...');
  syncKeyLink('sImageKeyLink', imagePreset);
  if ($('sImageBase')) {
    $('sImageBase').value = info.imageBaseUrl || '';
    $('sImageBaseRow').style.display = imagePreset ? 'none' : '';
  }

  const videoSlot = ['video', 'videoKling', 'videoHappywan'].find((slot) => {
    const cfg = apiConfigMap[slot];
    return cfg && String(cfg.baseUrl || '').trim();
  }) || 'video';
  const video = apiConfigMap[videoSlot] || {};
  const videoPreset = pickPreset('video', video.baseUrl || '');
  fillPresetSelect('sVideoPreset', 'video', videoPreset);
  fillModelDatalist('dlVideoModels', videoPreset ? videoPreset.models : []);
  $('sVideoModel').value = video.model || '';
  $('sVideoKey').value = '';
  $('sVideoKey').placeholder = video.apiKey ? '已保存（留空则不修改）' : ((videoPreset && videoPreset.keyHint) || 'sk-...');

  const tts = apiConfigMap.tts || {};
  const ttsPreset = pickPreset('tts', tts.baseUrl || '');
  fillPresetSelect('sTtsPreset', 'tts', ttsPreset);
  $('sTtsModel').value = tts.model || '';
  $('sTtsBase').value = tts.baseUrl || '';
  $('sTtsKey').value = '';
  $('sTtsKey').placeholder = tts.apiKey ? '已保存（留空则不修改）' : 'sk-...';

  const music = apiConfigMap.music || {};
  const musicPreset = pickPreset('music', music.baseUrl || '');
  fillPresetSelect('sMusicPreset', 'music', musicPreset);
  $('sMusicModel').value = music.model || '';
  $('sMusicBase').value = music.baseUrl || '';
  $('sMusicPath').value = music.path || '/audio/generations';
  $('sMusicKey').value = '';
  $('sMusicKey').placeholder = music.apiKey ? '已保存（留空则不修改）' : 'sk-...';

  setStatus('sChatStatus', null, '');
  setStatus('sImageStatus', null, '');
  setStatus('sVideoStatus', null, '');
  setStatus('sTtsStatus', null, '');
  setStatus('sMusicStatus', null, music.baseUrl
    ? '已配置云端音乐：' + (music.model || '未填模型')
    : '未配置：画布与音频页用本机 ComfyUI 音乐工作流');
  noteModelHint('sChatStatus', chatPreset, llmModel);
  noteModelHint('sImageStatus', imagePreset, info.imageModel);
  noteModelHint('sVideoStatus', videoPreset, video.model);

  renderModelsSummary();
  renderSpeechState(false);
  renderToolsState();
}

async function saveChatCard() {
  const ids = MODEL_CARD_FIELDS.chat;
  const preset = currentPreset('llm', ids.preset);
  const baseUrl = preset ? (preset.baseUrl || '') : $('sLlmBase').value.trim();
  const path = preset ? (preset.path || '') : $('sLlmPath').value.trim();
  const model = $('sChatModel').value.trim();
  const savedKey = (apiConfigMap.llm && apiConfigMap.llm.apiKey) || '';
  const key = $('sChatKey').value.trim() || savedKey;
  if (!baseUrl) return setStatus(ids.status, false, '✗ 请先选择服务商模板，或在高级区填写接口地址');
  if (!preset && !guardSettings(['sLlmBase'])) return;
  const btn = $(ids.save);
  if (btn) btn.disabled = true;
  setStatus(ids.status, null, '保存中…');
  try {
    const res = await api.apiConfigSave('llm', { baseUrl, path, model, apiKey: key, enabled: true });
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    apiConfigMap.llm = res.config || { ...(apiConfigMap.llm || {}), baseUrl, path, model, apiKey: key, enabled: true };
    // 视觉模型跟对话模型存同一张卡片：它只是换一个支持图片输入的 model 名，接口与 Key 都是同一套
    await persistSettings({ visionModel: $('sVisionModel').value.trim() });
    paintVisionHint(model);
    $('sLlmBase').value = baseUrl;
    $('sLlmPath').value = path;
    $('sChatKey').value = '';
    $('sChatKey').placeholder = '已保存（留空则不修改）';
    await refreshAfterModelSave();
    setStatus(ids.status, null, '已保存，正在测试连通…');
    const test = await api.apiConfigTest('llm');
    if (test && test.ok) {
      setStatus(ids.status, true, '✓ 已保存并连通 · ' + joinEndpoint(baseUrl, path));
      toast('对话模型已保存并连通');
    } else {
      setStatus(ids.status, false, '✗ ' + ((test && test.msg) || '连通测试失败'));
      toast('对话模型已保存，但连通测试未通过：' + ((test && test.msg) || '未知原因'), 'error');
    }
  } catch (err) {
    setStatus(ids.status, false, '✗ ' + errText(err));
    toast('对话模型保存失败：' + errText(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveImageCard() {
  const ids = MODEL_CARD_FIELDS.image;
  const preset = currentPreset('image', ids.preset);
  const customBase = $('sImageBase') ? $('sImageBase').value.trim() : '';
  const baseUrl = preset ? (preset.baseUrl || '') : (customBase || String((state.info && state.info.imageBaseUrl) || ''));
  const model = $('sImageModel').value.trim();
  const key = $('sImageKey').value.trim();
  if (!baseUrl) return setStatus(ids.status, false, '✗ 请先选择服务商模板，或填写接口地址');
  if (!preset && !guardSettings(['sImageBase'])) return;
  if (!model) return setStatus(ids.status, false, '✗ 请填写图片模型名');
  const btn = $(ids.save);
  if (btn) btn.disabled = true;
  setStatus(ids.status, null, '保存中…');
  try {
    const payload = { imageBaseUrl: baseUrl, imageModel: model };
    if (key) payload.imageKey = key;
    await persistSettings(payload);
    $('sImageKey').value = '';
    $('sImageKey').placeholder = state.info.hasImageKey ? '已保存（留空则不修改）' : 'sk-...';
    renderModelsSummary();
    setStatus(ids.status, null, '已保存，正在测试…');
    const test = await api.settingsTest('image');
    const ok = Boolean(test && test.ok);
    setStatus(ids.status, ok, (ok ? '✓ ' : '✗ ') + ((test && test.msg) || '测试失败'));
    toast((ok ? '图片模型已保存并连通' : '图片模型已保存，但测试未通过：' + ((test && test.msg) || '未知原因')), ok ? 'ok' : 'error');
  } catch (err) {
    setStatus(ids.status, false, '✗ ' + errText(err));
    toast('图片模型保存失败：' + errText(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveSlotCard(name) {
  const ids = MODEL_CARD_FIELDS[name];
  const preset = currentPreset(ids.kind, ids.preset);
  // 视频按服务商落在不同槽位（方舟 / 可灵 / HappyWan），其余功能仍按 kind 存
  const slot = (preset && preset.slot) || ids.kind;
  const saved = apiConfigMap[slot] || {};
  const baseUrl = preset
    ? (preset.baseUrl || '')
    : (name === 'tts' ? $('sTtsBase').value.trim() : (name === 'music' ? $('sMusicBase').value.trim() : String(saved.baseUrl || '')));
  const path = name === 'music' && !preset
    ? ($('sMusicPath').value.trim() || String(saved.path || ''))
    : (preset ? (preset.path || '') : String(saved.path || ''));
  const model = $(ids.model).value.trim();
  const key = $(ids.key).value.trim() || String(saved.apiKey || '');
  if (!baseUrl) return setStatus(ids.status, false, '✗ 请先选择服务商模板，或填写接口地址');
  if (!preset && name === 'tts' && !guardSettings(['sTtsBase'])) return;
  if (!preset && name === 'music' && !guardSettings(['sMusicBase', 'sMusicPath'])) return;
  const btn = ids.save ? $(ids.save) : null;
  if (btn) btn.disabled = true;
  setStatus(ids.status, null, '保存中…');
  try {
    const res = await api.apiConfigSave(slot, { baseUrl, path, model, apiKey: key, enabled: true });
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    apiConfigMap[slot] = res.config || { ...saved, baseUrl, path, model, apiKey: key, enabled: true };
    $(ids.key).value = '';
    $(ids.key).placeholder = '已保存（留空则不修改）';
    await refreshAfterModelSave();
    setStatus(ids.status, true, '✓ 已保存；' + (name === 'video'
      ? `当前服务商写入「${apiConfigMap[slot].label || slot}」槽位，画布视频节点可按模型直连`
      : (name === 'music'
        ? '已写入音乐槽位：画布「文字生音乐」与音频页「配乐」将优先走云端'
        : '当前版本仍使用本地 Edge-TTS，接入后生效')));
    toast(`${name === 'video' ? '视频接口' : (name === 'music' ? '云端音乐' : '云端语音')}已保存`);
    paintSettingsGates();
  } catch (err) {
    setStatus(ids.status, false, '✗ ' + errText(err));
    toast('模型接口保存失败：' + errText(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

[['chat', 'sChatPreset'], ['image', 'sImagePreset'], ['video', 'sVideoPreset'], ['tts', 'sTtsPreset'], ['music', 'sMusicPreset']].forEach((pair) => {
  const select = $(pair[1]);
  if (select) select.onchange = () => onPresetChanged(pair[0]);
});
$('sChatKeyLink').onclick = () => openKeyLink('sChatKeyLink');
$('sVisionModel').addEventListener('input', () => paintVisionHint($('sChatModel').value.trim()));
$('sImageKeyLink').onclick = () => openKeyLink('sImageKeyLink');
$('sChatSaveTest').onclick = saveChatCard;
$('sImageSaveTest').onclick = saveImageCard;
$('sVideoSaveTest').onclick = () => saveSlotCard('video');
$('sMusicSave').onclick = () => saveSlotCard('music');

/* 桌面操控权限：分级策略、白名单、急停热键都写进 settings.json，保存后即时生效 */
function desktopPolicyApi() {
  return window.studio && typeof window.studio.desktopPolicy === 'function' ? window.studio.desktopPolicy : null;
}

function splitProcessList(value) {
  return String(value || '')
    .split(/[,，\n;；]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function paintDesktopSafety(res) {
  const badge = $('sDeskBadge');
  const status = $('sDeskStatus');
  if (!res) return;
  const tripped = Boolean(res.killSwitch && res.killSwitch.tripped);
  if (badge) {
    badge.textContent = tripped ? '已急停' : (res.allowAll ? '全放行' : '仅白名单');
    badge.className = 'settings-badge' + (tripped ? ' error' : (res.allowAll ? '' : ' ok'));
  }
  if ($('sDeskMode')) $('sDeskMode').value = res.allowAll ? 'allow' : 'strict';
  if ($('sDeskHotkey') && document.activeElement !== $('sDeskHotkey')) $('sDeskHotkey').value = res.hotkey || '';
  if ($('sDeskAllowlist') && document.activeElement !== $('sDeskAllowlist')) {
    $('sDeskAllowlist').value = (res.allowlist || []).join(', ');
  }
  if ($('sDeskDeny') && document.activeElement !== $('sDeskDeny')) {
    $('sDeskDeny').value = (res.denyProcesses || []).join(', ');
  }
  if ($('sDeskProtect')) $('sDeskProtect').value = res.protectSensitive === false ? 'off' : 'on';
  if (status) {
    const hotkeyState = res.hotkeyRegistered ? '热键已生效' : '热键未生效';
    const auditWrites = res.audit && typeof res.audit.writes === 'number' ? res.audit.writes : 0;
    const modeLabel = res.interactionMode === 'foreground' ? '前台模式' : '后台静默';
    const budget = res.budget || {};
    const quota = `${budget.maxActions ?? 20} 动作 / ${Math.round((budget.maxWallMs ?? 60000) / 1000)}s`;
    const idle = res.idleExitSeconds ?? 30;
    status.textContent = tripped
      ? `已急停：${res.killSwitch.reason || '手动触发'}`
      : `${res.hotkey || '—'}（${hotkeyState}）· ${modeLabel} · 配额 ${quota} · 审计 ${auditWrites} 条 · 通道 ${res.backend || '—'} · 宿主空闲 ${idle}s 退出`;
    status.classList.toggle('error', tripped);
  }
}

async function paintDesktopPolicy() {
  const call = desktopPolicyApi();
  const status = $('sDeskStatus');
  if (!call) {
    if (status) status.textContent = '桌面权限配置不可用（preload 未暴露 desktopPolicy）';
    return null;
  }
  try {
    const res = await call({ op: 'status' });
    paintDesktopSafety(res);
    // 运行模式与配额：让用户能直接看到「现在是后台静默还是前台」
    const interact = $('sDeskInteract');
    if (interact && res && res.interactionMode) interact.value = res.interactionMode;
    const maxActions = $('sDeskMaxActions');
    if (maxActions && res && res.budget) maxActions.value = String(res.budget.maxActions ?? '');
    const maxWall = $('sDeskMaxWall');
    if (maxWall && res && res.budget) maxWall.value = String(Math.round((res.budget.maxWallMs ?? 60000) / 1000));
    const yieldSel = $('sDeskYield');
    if (yieldSel && res && typeof res.yieldToUser === 'boolean') yieldSel.value = res.yieldToUser ? 'on' : 'off';
    return res;
  } catch (err) {
    if (status) status.textContent = '读取失败：' + (err && err.message ? err.message : String(err));
    return null;
  }
}

$('sDeskSave').onclick = async () => {
  const call = desktopPolicyApi();
  const status = $('sDeskStatus');
  if (!call) return;
  if (status) status.textContent = '正在保存…';
  try {
    const res = await call({
      op: 'save',
      allowAll: $('sDeskMode').value === 'allow',
      allowlist: splitProcessList($('sDeskAllowlist').value),
      denyProcesses: splitProcessList($('sDeskDeny').value),
      protectSensitive: $('sDeskProtect').value === 'on',
      hotkey: $('sDeskHotkey').value.trim(),
      interactionMode: $('sDeskInteract').value === 'foreground' ? 'foreground' : 'background',
      maxActions: Number($('sDeskMaxActions').value) || undefined,
      maxWallSeconds: Number($('sDeskMaxWall').value) || undefined,
      yieldToUser: $('sDeskYield').value !== 'off',
    });
    paintDesktopSafety(res);
    if (status) {
      status.textContent = res && res.hotkeyState && res.hotkeyState.ok === false
        ? `已保存，但热键无效：${res.hotkeyState.error || '注册失败'}`
        : '已保存，立即生效';
      status.classList.toggle('error', Boolean(res && res.hotkeyState && res.hotkeyState.ok === false));
    }
  } catch (err) {
    if (status) status.textContent = '保存失败：' + (err && err.message ? err.message : String(err));
  }
};

$('sDeskTrip').onclick = async () => {
  const call = desktopPolicyApi();
  if (!call) return;
  paintDesktopSafety(await call({ op: 'trip' }));
};

$('sDeskReset').onclick = async () => {
  const call = desktopPolicyApi();
  if (!call) return;
  paintDesktopSafety(await call({ op: 'reset' }));
};

void paintDesktopPolicy();

/* 联网检索：写进 dataDir/websearch.json，助手工具 web_search 直接读这份配置 */
function webSearchApi() {
  return window.studio && typeof window.studio.webSearchConfig === 'function' ? window.studio.webSearchConfig : null;
}

function webProviderLabel(providers, id) {
  const hit = (providers || []).find((item) => item.id === id);
  return hit ? hit.label : (id || '未知');
}

async function paintWebSearchState() {
  const call = webSearchApi();
  const status = $('sWebStatus');
  const badge = $('sWebBadge');
  if (!call) {
    if (status) status.textContent = '联网检索配置不可用（preload 未暴露 webSearchConfig）';
    return null;
  }
  let res = null;
  try {
    res = await call({ op: 'status' });
  } catch (err) {
    if (status) status.textContent = '读取失败：' + (err && err.message ? err.message : String(err));
    return null;
  }
  const providers = (res && res.providers) || [];
  const picked = (res && res.current && res.current.provider) || '';
  const select = $('sWebProvider');
  if (select && providers.length) {
    select.innerHTML = providers
      .map((item) => `<option value="${item.id}">${item.label}</option>`)
      .join('');
    select.value = providers.some((item) => item.id === picked) ? picked : (res && res.effective) || 'bing';
  }
  const hasKey = Boolean(res && res.current && res.current.apiKey);
  if ($('sWebKey')) {
    $('sWebKey').placeholder = hasKey ? `已保存 ${res.key || ''}（留空则不修改）` : '免 Key 引擎无需填写';
  }
  if (badge) {
    badge.textContent = hasKey ? '已配 Key' : '免 Key';
    badge.className = 'settings-badge' + (hasKey ? ' ok' : '');
  }
  if (status) {
    status.textContent = `当前生效：${webProviderLabel(providers, res && res.effective)}${hasKey ? '' : '（无需 Key）'}`;
    status.classList.remove('error');
  }
  return res;
}

$('sWebSave').onclick = async () => {
  const call = webSearchApi();
  const status = $('sWebStatus');
  if (!call) {
    if (status) status.textContent = '联网检索配置不可用（preload 未暴露 webSearchConfig）';
    return;
  }
  const payload = { op: 'save', provider: $('sWebProvider').value };
  const key = $('sWebKey').value.trim();
  if (key) payload.apiKey = key;
  $('sWebSave').disabled = true;
  try {
    const res = await call(payload);
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    if ($('sWebKey')) $('sWebKey').value = '';
    if (status) {
      status.textContent = res.status || '已保存';
      status.classList.remove('error');
    }
    await paintWebSearchState();
    if (status && res.status) status.textContent = res.status;
  } catch (err) {
    if (status) {
      status.textContent = '保存失败：' + (err && err.message ? err.message : String(err));
      status.classList.add('error');
    }
  } finally {
    $('sWebSave').disabled = false;
  }
};

$('sWebClear').onclick = async () => {
  const call = webSearchApi();
  const status = $('sWebStatus');
  if (!call) return;
  try {
    const res = await call({ op: 'save', provider: $('sWebProvider').value, clearKey: true });
    if (!res || !res.ok) throw new Error((res && res.error) || '清除失败');
    await paintWebSearchState();
    if (status) {
      status.textContent = '已清除 Key，回到免 Key 引擎';
      status.classList.remove('error');
    }
  } catch (err) {
    if (status) {
      status.textContent = '清除失败：' + (err && err.message ? err.message : String(err));
      status.classList.add('error');
    }
  }
};

/* 3D 生成（云端）：写进 dataDir/gen3d.json，3D-BOX 节点的「云端 · …」模型直接走这条通道 */
function gen3dApi() {
  const api3d = window.studio && window.studio.box3d;
  return api3d && typeof api3d.gen3d === 'function' ? api3d.gen3d : null;
}

async function paintGen3dState() {
  const call = gen3dApi();
  const status = $('sGen3dStatus');
  if (!call) {
    if (status) status.textContent = '云端 3D 通道不可用（preload 未暴露 gen3d）';
    return null;
  }
  let res = null;
  try {
    res = await call('status', {});
  } catch (err) {
    if (status) status.textContent = '读取失败：' + (err && err.message ? err.message : String(err));
    return null;
  }
  const providers = (res && res.providers) || [];
  const ready = providers.filter((item) => item.configured);
  const badge = $('sGen3dBadge');
  if (badge) {
    badge.textContent = ready.length ? `${ready.length}/${providers.length} 已配置` : '未配置';
    badge.className = 'settings-badge' + (ready.length ? ' ok' : '');
  }
  const picked = providers.find((item) => item.provider === $('sGen3dProvider').value) || providers[0] || {};
  if ($('sGen3dBase')) $('sGen3dBase').placeholder = picked.baseUrl || '留空用默认地址';
  if ($('sGen3dKey')) $('sGen3dKey').placeholder = picked.configured ? `已保存 ${picked.key || ''}（留空则不修改）` : '未配置';
  if ($('sGen3dWorkflow')) $('sGen3dWorkflow').value = picked.workflow || '';
  if (status) {
    status.textContent = ready.length
      ? `已就绪：${ready.map((item) => item.label).join(' / ')}`
      : '尚未配置：3D-BOX 选云端模型时会如实提示缺 Key';
    status.classList.remove('error');
  }
  return providers;
}

$('sGen3dProvider').onchange = () => { void paintGen3dState(); };
$('sGen3dSave').onclick = async () => {
  const call = gen3dApi();
  const status = $('sGen3dStatus');
  if (!call) {
    if (status) status.textContent = '云端 3D 通道不可用（preload 未暴露 gen3d）';
    return;
  }
  const provider = $('sGen3dProvider').value;
  const payload = { provider };
  const key = $('sGen3dKey').value.trim();
  if (key) payload.key = key;
  const baseUrl = $('sGen3dBase').value.trim();
  if (baseUrl) payload.baseUrl = baseUrl;
  const workflow = $('sGen3dWorkflow').value.trim();
  if (workflow) payload.workflow = workflow;
  $('sGen3dSave').disabled = true;
  try {
    const res = await call('config', payload);
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    const saved = (res.providers || []).find((item) => item.provider === provider) || {};
    if (status) {
      status.textContent = saved.configured
        ? `已保存（Key ${saved.key || '已写入'}）`
        : `已保存配置，但仍未就绪：${saved.note || '检查 Key / 工作流'}`;
      status.classList.toggle('error', !saved.configured);
    }
    $('sGen3dKey').value = '';
    // 画布卡片里的模型下拉有 15s 缓存，发个事件让它重拉
    document.dispatchEvent(new CustomEvent('mcodex:gen3d-config'));
    await paintGen3dState();
    // 保存结果要留在状态行里：paintGen3dState 只回整体就绪情况
    if (status) {
      status.textContent = saved.configured
        ? `已保存（Key ${saved.key || '已写入'}）· ${status.textContent}`
        : `已保存配置，但仍未就绪：${saved.note || '检查 Key / 工作流'}`;
      status.classList.toggle('error', !saved.configured);
    }
  } catch (err) {
    if (status) {
      status.textContent = '保存失败：' + (err && err.message ? err.message : String(err));
      status.classList.add('error');
    }
  } finally {
    $('sGen3dSave').disabled = false;
  }
};

$('sTtsSave').onclick = () => saveSlotCard('tts');
$('sSpeechGo').onclick = () => { closeSettings(); go('audio'); };
$('sSpeechTry').onclick = () => trySpeechVoice();
$('sToolsGo').onclick = () => { closeSettings(); go('integrations'); };
$('sSpeechRefresh').onclick = async () => {
  $('sSpeechRefresh').disabled = true;
  setStatus('sSpeechState', null, '正在刷新音色…');
  try {
    await renderSpeechState(true);
    renderTtsLangFilter();
    renderTtsVoices();
  } finally {
    $('sSpeechRefresh').disabled = false;
  }
};
/* ── 模型接入：类型选择 → 详情 ──
   入口只保留「对话模型 / 生成模型」两张卡，具体表单留在同页子视图里，
   控件 id 与保存、测试逻辑全部沿用原实现，切换只控制显隐。 */
function showModelsView(view) {
  const hub = $('modelsHub');
  const detail = $('modelsDetail');
  if (!hub || !detail) return;
  const entering = Boolean(view);
  hub.hidden = entering;
  detail.hidden = !entering;
  if (entering) {
    const title = $('modelsDetailTitle');
    if (title) title.textContent = view === 'chat' ? '对话模型' : '生成模型';
    detail.querySelectorAll('[data-models-group]').forEach((card) => {
      card.hidden = card.dataset.modelsGroup !== view;
    });
  }
  const content = document.querySelector('.settings-content');
  if (content) content.scrollTop = 0;
}
document.querySelectorAll('[data-models-enter]').forEach((el) => {
  el.onclick = () => showModelsView(el.dataset.modelsEnter);
});
if ($('modelsBack')) $('modelsBack').onclick = () => showModelsView('');

let modelsAdvancedLoaded = false;
$('sModelsAdvanced').addEventListener('toggle', () => {
  if (modelsAdvancedLoaded || !$('sModelsAdvanced').open) return;
  modelsAdvancedLoaded = true;
  renderApiConfig();
});

$('sTestOllama').onclick = async (event) => {
  const btn = event.currentTarget;
  $('sTestMsg').textContent = '测试中…';
  ui.busy(btn, true, '测试中…');
  try {
    const res = await api.settingsTest('ollama');
    $('sTestMsg').textContent = (res.ok ? '✓ ' : '✗ ') + res.msg;
    toast((res.ok ? 'Ollama 可用：' : 'Ollama 测试未通过：') + res.msg, res.ok ? 'ok' : 'error');
  } catch (err) {
    $('sTestMsg').textContent = '✗ ' + errText(err);
    toast('Ollama 测试失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sTestComfy').onclick = async (event) => {
  const btn = event.currentTarget;
  if (!guardSettings(['sComfy', 'sComfyDir'])) return;
  $('sComfyState').textContent = '正在保存并测试…';
  ui.busy(btn, true, '测试中…');
  try {
    const info = await saveCoreSettings();
    if (!info) return;
    const res = await api.settingsTest('comfy');
    $('sComfyState').textContent = (res.ok ? '✓ ' : '✗ ') + res.msg;
    toast((res.ok ? 'ComfyUI 可用：' : 'ComfyUI 测试未通过：') + res.msg, res.ok ? 'ok' : 'error');
  } catch (err) {
    $('sComfyState').textContent = '✗ ' + errText(err);
    toast('ComfyUI 测试失败：' + errText(err), 'error');
  } finally {
    ui.busy(btn, false);
  }
};
$('sComfyStart').onclick = async () => {
  $('sComfyState').textContent = '正在保存并启动…';
  try { await saveCoreSettings(); }
  catch (err) { $('sComfyState').textContent = '✗ ' + (err.message || String(err)); return; }
  const res = await api.comfyStart();
  $('sComfyState').textContent = (res.ok ? '✓ ' : '✗ ') + (res.msg || res.error);
  if (res.ok) {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const st = await api.comfyStatus();
      if (st.running) {
        $('sComfyState').textContent = '✓ ComfyUI 已就绪';
        return;
      }
    }
    $('sComfyState').textContent = '已启动，但 60 秒内未就绪，请看 ComfyUI 控制台';
  }
};
$('sComfyStop').onclick = async () => {
  await api.comfyStop();
  $('sComfyState').textContent = '已停止';
};
$('modal').addEventListener('click', (e) => {
  if (e.target === $('modal')) closeSettings();
});

/* ── 审批 ── */
api.onAsk((payload) => {
  $('askQ').textContent = payload.question.trim();
  $('ask-bar').classList.add('show');
  const answer = (value) => {
    api.answer(payload.id, value);
    $('ask-bar').classList.remove('show');
  };
  $('askYes').onclick = () => answer('y');
  $('askAll').onclick = () => answer('a');
  $('askNo').onclick = () => answer('');
});

api.onLog((text) => {
  appendChat(text);
  if (!$('page-editor').classList.contains('active')) {
    // 非编辑器页面时也给个提示，避免以为卡住
    toast('Agent 有新输出');
  }
});

/* ── 启动 ── */
renderIgTemplates();
(async () => {
  state.info = await api.info();
  applyAppPreferences();
  state.roles = await api.roles();
  if (!state.info.hasKey) {
    toast('未检测到 API Key，请在 .env 配置');
  }
  const accountName = state.info.accountName || '本机创作者';
  $('userLabel').textContent = accountName + (state.info.hasKey ? ' · 就绪' : ' · 缺 Key');
  await loadProjects();
  renderTools();
  renderAcademy();
  renderRoles();
  refreshUsage();
  updateAgentCtx();
  // 灵感入口的能力门控依赖 hasKey，所以等 info 落地后再挂，避免先闪一下「未配置模型」
  initInspire();
})();

/* ── 预设与模板（对齐参照画布） ── */
const presetState = { data: null, loading: null, error: '', search: '', kind: 'all', bindId: '' };

const PRESET_BIND_SLOTS = [
  { value: 'llm', label: 'llm 对话' },
  { value: 'image', label: 'image 图片' },
  { value: 'video', label: 'video 视频' },
  { value: 'tts', label: 'tts 配音' },
  { value: 'asr', label: 'asr 识别' },
  { value: 'comfy', label: 'comfy 本地工作流' },
];

const PRESET_KIND_LABELS = { image: '图片', video: '视频', audio: '音频', template: '模板', llm: 'LLM 服务商' };

function presetBindings() {
  const raw = state.info && state.info.presetBindings;
  return raw && typeof raw === 'object' ? raw : {};
}

function presetDefaultsValue() {
  const base = {
    imagePresetId: '', imageRatio: '1:1', imageCount: 1, videoPresetId: '',
    videoDuration: 5, audioPresetId: '', musicPresetId: '', templateId: '',
  };
  const raw = state.info && state.info.presetDefaults;
  return raw && typeof raw === 'object' ? Object.assign(base, raw) : base;
}

function presetBindLabel(binding) {
  if (!binding) return '未绑定';
  if (binding.kind === 'provider') {
    const slot = PRESET_BIND_SLOTS.find((item) => item.value === binding.ref);
    return '已绑定 → ' + (slot ? slot.label : binding.ref);
  }
  if (binding.kind === 'comfy') return '已绑定 → 工作流 ' + binding.ref;
  return '已绑定 → ' + (binding.note || '自定义');
}

function loadPresets() {
  if (presetState.data) return Promise.resolve(presetState.data);
  if (presetState.loading) return presetState.loading;
  presetState.loading = (async () => {
    try {
      if (typeof api.presets !== 'function') throw new Error('当前版本不支持读取预设目录');
      presetState.data = (await api.presets()) || {};
      presetState.error = '';
    } catch (err) {
      presetState.data = presetState.data || {};
      presetState.error = errText(err);
    } finally {
      presetState.loading = null;
    }
    return presetState.data;
  })();
  return presetState.loading;
}

function renderPresetStats() {
  const el = $('psStats');
  if (!el) return;
  const data = presetState.data || {};
  if (presetState.error) {
    el.textContent = '读取预设目录失败：' + presetState.error;
    return;
  }
  const images = (data.image || []).length;
  const videos = (data.video || []).length;
  const audios = (data.audio || []).length;
  const templates = (data.promptTemplates || []).length;
  el.textContent = `图片 ${images} · 视频 ${videos} · 音频 ${audios} · 模板 ${templates}`;
}

function fillPresetDefaultControls() {
  const data = presetState.data || {};
  const current = presetDefaultsValue();
  const fill = (id, emptyLabel, items, value) => {
    const select = $(id);
    if (!select) return;
    select.innerHTML = '';
    select.appendChild(new Option(emptyLabel, ''));
    items.forEach((item) => select.appendChild(new Option(item.label, item.value)));
    select.value = Array.from(select.options).some((opt) => opt.value === value) ? value : '';
  };
  fill('psDefImage', '跟随当前图片服务商',
    (data.image || []).map((p) => ({ value: p.id, label: p.displayName || p.id })), current.imagePresetId);
  fill('psDefVideo', '跟随 ComfyUI 当前工作流',
    (data.video || []).map((p) => ({ value: p.id, label: p.displayName || p.id })), current.videoPresetId);
  fill('psDefAudio', '跟随本地 Edge-TTS',
    (data.audio || []).map((p) => ({ value: p.id, label: `${p.displayName || p.id}（${(p.kinds || []).join('/')}）` })), current.audioPresetId);
  fill('psDefMusic', '不指定',
    (data.audio || []).filter((p) => (p.kinds || []).includes('music')).map((p) => ({ value: p.id, label: p.displayName || p.id })), current.musicPresetId);
  fill('psDefTemplate', '不指定',
    (data.promptTemplates || []).map((t) => ({ value: t.id, label: t.name || t.id })), current.templateId);
  const ratio = $('psDefRatio');
  if (ratio) ratio.value = Array.from(ratio.options).some((opt) => opt.value === String(current.imageRatio)) ? String(current.imageRatio) : '1:1';
  const count = $('psDefCount');
  if (count) count.value = String(current.imageCount || 1);
  const duration = $('psDefDuration');
  if (duration) duration.value = String(current.videoDuration || 5);
  setStatus('psDefaultsMsg', null, '');
}

async function savePresetDefault(key, control) {
  const previous = presetDefaultsValue();
  const raw = control.value;
  const value = key === 'imageCount' || key === 'videoDuration' ? (Number(raw) || previous[key]) : raw;
  control.disabled = true;
  try {
    const next = Object.assign({}, previous, { [key]: value });
    const res = await api.saveSettings({ presetDefaults: next });
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    if (state.info) state.info.presetDefaults = next;
    setStatus('psDefaultsMsg', true, '已保存');
  } catch (err) {
    setStatus('psDefaultsMsg', false, '保存失败：' + errText(err));
    control.value = String(previous[key]);
  } finally {
    control.disabled = false;
  }
}

function allPresetRows() {
  const data = presetState.data || {};
  const rows = [];
  const aliasText = (aliases) => (Array.isArray(aliases) && aliases.length ? '别名：' + aliases.join(' / ') : '');
  const searchOf = (parts) => parts.filter(Boolean).join(' ').toLowerCase();

  (data.image || []).forEach((p) => {
    const aliases = Array.isArray(p.aliases) ? p.aliases : [];
    rows.push({
      id: p.id, kind: 'image', name: p.displayName || p.id, provider: p.provider || '', aliases,
      params: [
        (p.ratios || []).length ? '比例 ' + p.ratios.join(' / ') : '',
        (p.sizes || []).length ? '尺寸 ' + p.sizes.join(' / ') : '',
        p.paramsSource === 'generic' ? '通用参数' : '',
      ].filter(Boolean).join(' · '),
      search: searchOf([p.id, p.displayName, p.provider, aliases.join(' ')]),
    });
  });
  (data.video || []).forEach((p) => {
    const aliases = Array.isArray(p.aliases) ? p.aliases : [];
    rows.push({
      id: p.id, kind: 'video', name: p.displayName || p.id, provider: p.provider || '', aliases,
      params: [
        (p.durations || []).length ? '时长 ' + p.durations.map((d) => `${d}s`).join(' / ') : '',
        (p.ratios || []).length ? '比例 ' + p.ratios.join(' / ') : '',
      ].filter(Boolean).join(' · '),
      search: searchOf([p.id, p.displayName, p.provider, aliases.join(' ')]),
    });
  });
  (data.audio || []).forEach((p) => {
    rows.push({
      id: p.id, kind: 'audio', name: p.displayName || p.id, provider: p.provider || '', aliases: [],
      params: [
        (p.kinds || []).length ? '类型 ' + p.kinds.join(' / ') : '',
        (p.durations || []).length ? '时长 ' + p.durations.map((d) => `${d}s`).join(' / ') : '',
      ].filter(Boolean).join(' · '),
      search: searchOf([p.id, p.displayName, p.provider, (p.kinds || []).join(' ')]),
    });
  });
  (data.promptTemplates || []).forEach((t) => {
    rows.push({
      id: t.id, kind: 'template', name: t.name || t.id, provider: t.group || '', aliases: [],
      params: [
        t.suggestRatio ? '建议比例 ' + t.suggestRatio : '',
        (t.placeholders || []).length ? '占位 ' + t.placeholders.length + ' 个' : '',
      ].filter(Boolean).join(' · '),
      search: searchOf([t.id, t.name, t.group, t.desc]),
    });
  });
  (data.llmProviders || []).forEach((p) => {
    const modes = Array.isArray(p.modes) ? p.modes : [];
    rows.push({
      id: p.id, kind: 'llm', name: p.name || p.id, provider: 'LLM 服务商', aliases: modes.map((m) => m.id),
      params: modes.length ? '接入模式 ' + modes.map((m) => m.title || m.id).join(' / ') : '',
      search: searchOf([p.id, p.name, modes.map((m) => [m.id, m.title, m.baseUrl].filter(Boolean).join(' ')).join(' ')]),
    });
  });
  return rows;
}

function renderPresetList(rows) {
  const list = $('psList');
  if (!list) return;
  const source = rows || allPresetRows();
  const keyword = presetState.search.trim().toLowerCase();
  const kind = presetState.kind;
  const visible = source.filter((row) => {
    if (kind !== 'all' && row.kind !== kind) return false;
    if (!keyword) return true;
    return row.search.includes(keyword);
  });
  list.innerHTML = '';
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'ps-empty';
    empty.textContent = '没有匹配的预设';
    list.appendChild(empty);
    return;
  }
  const bindings = presetBindings();
  visible.forEach((row) => {
    const wrap = document.createElement('div');
    wrap.className = 'ps-row';
    const main = document.createElement('div');
    main.className = 'ps-row-main';
    const nameEl = document.createElement('div');
    nameEl.className = 'ps-row-name';
    nameEl.textContent = row.name;
    const tag = document.createElement('span');
    tag.className = 'ps-row-tag';
    tag.textContent = PRESET_KIND_LABELS[row.kind] || row.kind;
    nameEl.appendChild(tag);
    const meta = document.createElement('div');
    meta.className = 'ps-row-meta';
    meta.textContent = [
      row.provider,
      row.aliases && row.aliases.length ? '别名：' + row.aliases.join(' / ') : '',
      row.params,
    ].filter(Boolean).join(' · ');
    main.append(nameEl, meta);
    const binding = bindings[row.id];
    const badge = document.createElement('span');
    badge.className = 'ps-badge' + (binding ? ' bound' : '');
    badge.textContent = presetBindLabel(binding);
    badge.title = binding && binding.note ? binding.note : badge.textContent;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = '绑定';
    btn.onclick = () => openPresetBind(row.id);
    wrap.append(main, badge, btn);
    list.appendChild(wrap);
  });
}

function renderPresetTemplates() {
  const grid = $('psTemplates');
  if (!grid) return;
  const templates = (presetState.data && presetState.data.promptTemplates) || [];
  grid.innerHTML = '';
  if (!templates.length) {
    const empty = document.createElement('div');
    empty.className = 'ps-empty';
    empty.textContent = presetState.error ? '读取模板失败：' + presetState.error : '没有读取到提示词模板';
    grid.appendChild(empty);
    return;
  }
  templates.forEach((tpl) => {
    const card = document.createElement('div');
    card.className = 'ps-tpl-card';
    const name = document.createElement('div');
    name.className = 'ps-tpl-name';
    name.textContent = tpl.name || tpl.id;
    const group = document.createElement('span');
    group.className = 'ps-tpl-group';
    group.textContent = tpl.group || '模板';
    name.appendChild(group);
    const desc = document.createElement('div');
    desc.className = 'ps-tpl-desc';
    desc.textContent = tpl.desc || '';
    const body = document.createElement('pre');
    body.className = 'ps-tpl-body';
    body.textContent = tpl.prompt || '';
    const acts = document.createElement('div');
    acts.className = 'ps-tpl-acts';
    const peek = document.createElement('button');
    peek.type = 'button';
    peek.className = 'btn';
    peek.textContent = '预览';
    peek.onclick = () => {
      const open = body.classList.toggle('show');
      peek.textContent = open ? '收起' : '预览';
    };
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn';
    copy.textContent = '复制';
    copy.onclick = () => copyPresetText(tpl.prompt || '');
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'btn primary';
    use.textContent = '去画布使用';
    use.onclick = () => useTemplateInCanvas(tpl);
    acts.append(peek, copy, use);
    card.append(name, desc, body, acts);
    grid.appendChild(card);
  });
}

function copyPresetText(text) {
  const value = String(text || '');
  if (!value.trim()) return toast('这个模板没有正文');
  const fallback = () => {
    const area = document.createElement('textarea');
    area.value = value;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    area.remove();
    toast(ok ? '已复制模板正文' : '复制失败，请点「预览」后手动选择正文');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(() => toast('已复制模板正文')).catch(fallback);
    return;
  }
  fallback();
}

function useTemplateInCanvas(tpl) {
  const text = String((tpl && tpl.prompt) || '').trim();
  if (!text) return toast('这个模板没有正文');
  window.__pendingTemplate = text;
  closeSettings();
  go('canvas');
  setTimeout(() => window.mcodexCanvas && window.mcodexCanvas.enter(), 40);
  toast('模板已填入画布提示词');
}

function syncPresetBindKind() {
  const kind = $('psBindKind').value;
  $('psBindRefRow').style.display = kind === 'provider' ? '' : 'none';
  $('psBindRefTextRow').style.display = kind === 'comfy' ? '' : 'none';
}

function openPresetBind(presetId) {
  const row = allPresetRows().find((item) => item.id === presetId);
  presetState.bindId = presetId;
  $('psBindTarget').textContent = row
    ? `${row.name}（${PRESET_KIND_LABELS[row.kind] || row.kind}${row.provider ? ' · ' + row.provider : ''}）`
    : presetId;
  const binding = presetBindings()[presetId];
  $('psBindKind').value = binding && binding.kind ? binding.kind : 'provider';
  $('psBindNote').value = binding && binding.note ? binding.note : '';
  const ref = $('psBindRef');
  ref.innerHTML = '';
  PRESET_BIND_SLOTS.forEach((slot) => ref.appendChild(new Option(slot.label, slot.value)));
  const slotValue = binding && binding.kind === 'provider' ? binding.ref : 'image';
  ref.value = PRESET_BIND_SLOTS.some((slot) => slot.value === slotValue) ? slotValue : 'image';
  $('psBindRefText').value = binding && binding.kind === 'comfy' ? binding.ref : '';
  syncPresetBindKind();
  setStatus('psBindMsg', null, '');
  $('psBindModal').classList.add('show');
}

async function savePresetBind() {
  const id = presetState.bindId;
  if (!id) return;
  const kind = $('psBindKind').value;
  const ref = kind === 'provider'
    ? $('psBindRef').value
    : (kind === 'comfy' ? $('psBindRefText').value.trim() : '');
  if (kind === 'comfy' && !ref) {
    setStatus('psBindMsg', false, '请填写 ComfyUI 工作流文件名（不含路径）');
    return;
  }
  $('psBindSave').disabled = true;
  setStatus('psBindMsg', null, '保存中…');
  try {
    const res = await api.presetBind(id, kind, ref, $('psBindNote').value.trim());
    if (!res || res.ok === false) throw new Error((res && res.error) || '绑定失败');
    if (state.info) state.info.presetBindings = res.bindings || {};
    $('psBindModal').classList.remove('show');
    renderPresetList();
    renderMusicSection();
    toast('绑定已保存');
  } catch (err) {
    setStatus('psBindMsg', false, '✗ ' + errText(err));
  } finally {
    $('psBindSave').disabled = false;
  }
}

async function renderPresetsPage() {
  await loadPresets();
  renderPresetStats();
  fillPresetDefaultControls();
  renderPresetList();
  renderPresetTemplates();
}

/* ── 音频页：配乐 ── */
const musicState = { workflowName: '', workflowText: '', outputPath: '', outputName: '' };
let musicPresetsLoading = false;

async function ensureMusicPresets() {
  if (presetState.data || musicPresetsLoading) return;
  musicPresetsLoading = true;
  try {
    await loadPresets();
  } finally {
    musicPresetsLoading = false;
  }
  renderMusicSection();
}

function musicPresetList() {
  const data = presetState.data || {};
  return (data.audio || []).filter((item) => Array.isArray(item.kinds) && item.kinds.includes('music'));
}

function renderMusicSection() {
  const select = $('muPreset');
  if (!select) return;
  const list = musicPresetList();
  const previous = select.value;
  select.innerHTML = '';
  if (!list.length) {
    select.appendChild(new Option(presetState.data ? '未读取到音乐预设' : '正在读取音乐预设…', ''));
  } else {
    list.forEach((item) => select.appendChild(new Option(item.displayName || item.id, item.id)));
    const preferred = previous || presetDefaultsValue().musicPresetId;
    if (preferred && Array.from(select.options).some((opt) => opt.value === preferred)) select.value = preferred;
  }
  renderMusicBind();
}

function renderMusicBind() {
  const select = $('muPreset');
  if (!select) return;
  const make = $('muMake');
  const use = $('muUse');
  if (use && !musicState.outputPath) {
    use.style.display = 'none';
    use.disabled = true;
  }
  const id = select.value;
  const binding = id ? presetBindings()[id] : null;
  if (!binding) {
    $('muBind').textContent = '未绑定：配乐需 ComfyUI 音乐工作流或自备接口';
    make.disabled = true;
    return;
  }
  if (binding.kind === 'comfy') {
    $('muBind').textContent = '已绑定 ComfyUI 工作流：' + binding.ref;
    make.disabled = false;
    return;
  }
  make.disabled = true;
  if (binding.kind === 'provider') {
    if (binding.ref === 'music') {
      $('muBind').textContent = '已绑定云端音乐槽位：生成直接走云端接口';
      make.disabled = false;
    } else {
      $('muBind').textContent = `已绑定接入槽位（${binding.ref}）：该槽位不是音乐槽位，请改绑到「音乐 / 音效生成」`;
    }
  } else {
    $('muBind').textContent = '已绑定自定义备注：' + (binding.note || '—') + '（暂无调用入口）';
  }
}

async function runMusicMake() {
  const projectId = state.current ? state.current.id : null;
  if (!projectId) return toast('先打开一个项目');
  const presetId = $('muPreset').value;
  if (!presetId) return toast('先选择音乐预设');
  const binding = presetBindings()[presetId];
  if (!binding) return;
  const style = $('muStyle').value;
  const durationText = $('muDuration').value;
  const lyrics = $('muLyrics').checked;
  if (binding.kind === 'provider') {
    if (binding.ref !== 'music') {
      $('muStatus').textContent = `该绑定槽位不是音乐槽位（${binding.ref}）：请改绑到「音乐 / 音效生成」`;
      return;
    }
    $('muMake').disabled = true;
    $('muStatus').textContent = '已提交云端音乐接口，等待产出…';
    try {
      const res = await api.audioGenerate({
        projectId,
        prompt: `${style}${lyrics ? ' · 带歌词' : ''}`,
        seconds: Number(durationText) || undefined,
        kind: 'music',
      });
      if (res && res.ok) {
        musicState.outputPath = res.raw || res.path || '';
        musicState.outputName = res.name || res.path || '';
        $('muStatus').textContent = `已生成：${musicState.outputName}（云端${res.model ? ' ' + res.model : ''}）`;
        if (musicState.outputPath) {
          $('muUse').style.display = '';
          $('muUse').disabled = false;
        }
      } else {
        $('muStatus').textContent = '生成失败：' + ((res && res.error) || '未知错误');
      }
    } catch (err) {
      $('muStatus').textContent = '生成失败：' + errText(err);
    } finally {
      $('muMake').disabled = false;
      renderMusicBind();
    }
    return;
  }
  if (binding.kind !== 'comfy') return;
  const prompt = `${style} · ${durationText} 秒${lyrics ? ' · 带歌词' : ''}`;
  let text = musicState.workflowName === binding.ref ? musicState.workflowText : '';
  if (!text) {
    const picked = await api.pickComfyWorkflow();
    if (!picked) {
      $('muStatus').textContent = `已取消：需要选择工作流文件 ${binding.ref}`;
      return;
    }
    if (picked.name !== binding.ref) {
      $('muStatus').textContent = `选择的工作流与绑定不一致（绑定 ${binding.ref}，选择 ${picked.name}）`;
      return;
    }
    text = picked.text || '';
    musicState.workflowName = picked.name;
    musicState.workflowText = text;
    if (!text) {
      $('muStatus').textContent = '工作流文件为空：' + picked.name;
      return;
    }
  }
  $('muMake').disabled = true;
  $('muStatus').textContent = '已提交 ComfyUI 工作流，等待产出…';
  try {
    const res = await api.comfyRun({ projectId, workflow: text, prompt });
    if (res && res.ok) {
      const item = (res.items || []).find((entry) => entry && entry.path);
      musicState.outputPath = item ? item.path : '';
      musicState.outputName = item ? (item.name || item.path) : '';
      $('muStatus').textContent = item
        ? '已生成：' + musicState.outputName
        : '已提交任务，ComfyUI 未返回文件路径';
      if (item) {
        $('muUse').style.display = '';
        $('muUse').disabled = false;
      }
    } else {
      $('muStatus').textContent = '生成失败：' + ((res && res.error) || '未知错误');
    }
  } catch (err) {
    $('muStatus').textContent = '生成失败：' + errText(err);
  } finally {
    $('muMake').disabled = false;
    renderMusicBind();
  }
}

if ($('psSearch')) {
  $('psSearch').addEventListener('input', (e) => {
    presetState.search = e.target.value || '';
    renderPresetList();
  });
}
if ($('psKind')) {
  $('psKind').onchange = () => {
    presetState.kind = $('psKind').value;
    renderPresetList();
  };
}
[
  ['psDefImage', 'imagePresetId'], ['psDefRatio', 'imageRatio'], ['psDefCount', 'imageCount'],
  ['psDefVideo', 'videoPresetId'], ['psDefDuration', 'videoDuration'],
  ['psDefAudio', 'audioPresetId'], ['psDefMusic', 'musicPresetId'], ['psDefTemplate', 'templateId'],
].forEach(([id, key]) => {
  const control = $(id);
  if (control) control.onchange = () => savePresetDefault(key, control);
});
if ($('psBindKind')) $('psBindKind').onchange = syncPresetBindKind;
if ($('psBindSave')) $('psBindSave').onclick = savePresetBind;
if ($('psBindCancel')) $('psBindCancel').onclick = () => $('psBindModal').classList.remove('show');
if ($('psBindModal')) {
  $('psBindModal').addEventListener('click', (e) => {
    if (e.target === $('psBindModal')) $('psBindModal').classList.remove('show');
  });
  $('psBindModal').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      $('psBindModal').classList.remove('show');
    }
  });
}
if ($('muPreset')) {
  $('muPreset').onchange = () => {
    musicState.outputPath = '';
    musicState.outputName = '';
    const use = $('muUse');
    if (use) {
      use.style.display = 'none';
      use.disabled = true;
    }
    $('muStatus').textContent = '';
    renderMusicBind();
  };
}
if ($('muMake')) $('muMake').onclick = runMusicMake;
if ($('muUse')) {
  $('muUse').onclick = () => {
    if (!musicState.outputPath) return;
    go('timeline');
    toast('配乐已就绪：' + musicState.outputName + '，请在时间线音频轨手动加入');
  };
}
if ($('muBindGo')) {
  $('muBindGo').onclick = async () => {
    await openSettings();
    switchSettingsPage('presets');
  };
}

/* ── 列表页共用工具（常驻 MCP / 目录授权 / 下载与诊断） ──
   页面模板一律走 cmdEsc 转义，避免服务名、路径、错误信息里的尖括号破坏结构 */

function cmdEsc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function cmdTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ── 常驻 MCP ── */

const MCP_STATUS_TEXT = { stopped: '已停止', starting: '启动中', ready: '就绪', error: '错误' };
const MCP_STATUS_CLASS = { ready: ' ok', error: ' danger' };
let mcpBound = false;

function mcpNode(item) {
  const badge = MCP_STATUS_CLASS[item.status] || '';
  const tools = item.tools || [];
  const chips = tools.slice(0, 12).map(
    (tool) => `<span class="mcp-tool" title="${cmdEsc(tool.description || '')}">${cmdEsc(tool.name)}</span>`,
  );
  if (tools.length > 12) chips.push(`<span class="mcp-tool">+${tools.length - 12}</span>`);
  const meta = [
    item.pid ? `pid ${item.pid}` : '',
    tools.length ? `${tools.length} 个工具` : '',
    item.restarts ? `重连 ${item.restarts} 次` : '',
  ].filter(Boolean).join(' · ');
  return `<div class="cmd-item${item.status === 'error' ? ' danger' : ''}">
    <div class="cmd-item-top">
      <span class="cmd-badge${badge}">${MCP_STATUS_TEXT[item.status] || item.status}</span>
      <span class="cmd-meta">${cmdEsc(item.name)}</span>
      <span class="cmd-meta" style="margin-top:0;margin-left:auto">${meta}</span>
    </div>
    <div class="cmd-code" title="${cmdEsc(item.command)}">${cmdEsc(item.command)}</div>
    ${item.error ? `<div class="cmd-meta">${cmdEsc(item.error)}</div>` : ''}
    ${tools.length ? `<div class="mcp-tools">${chips.join('')}</div>` : ''}
    <div class="cmd-meta mcp-test-result"></div>
    <div class="cmd-ops">
      ${item.enabled
        ? `<button class="btn" data-mcp="toggle" data-id="${item.id}" data-enabled="0">停用</button>`
        : `<button class="btn" data-mcp="toggle" data-id="${item.id}" data-enabled="1">启用</button>`}
      <button class="btn" data-mcp="restart" data-id="${item.id}">重启</button>
      <button class="btn" data-mcp="test" data-id="${item.id}">测试连接</button>
      <button class="btn danger" data-mcp="remove" data-id="${item.id}">删除</button>
    </div>
  </div>`;
}

async function renderMcp() {
  if (!api.mcp) return;
  const listBox = $('mcpList');
  let list = [];
  try {
    list = await api.mcp.list();
  } catch (err) {
    $('mcpCount').textContent = '0';
    listBox.textContent = '';
    listBox.appendChild(ui.error({
      text: '读取常驻服务失败：' + (err && err.message ? err.message : String(err)),
      retry: renderMcp,
    }));
    // 容器级事件绑定与本次读取无关，失败时也要挂上，否则重试成功后再也点不动
    mcpBind();
    return;
  }
  $('mcpCount').textContent = String(list.length);
  if (list.length) {
    listBox.innerHTML = list.map(mcpNode).join('');
  } else {
    listBox.textContent = '';
    listBox.appendChild(ui.empty({
      title: '还没有常驻服务，右侧填一条命令即可拉起',
      desc: '常驻服务启动后会把工具清单注入给 Agent，可随时停用或测试连接',
      action: { label: '去填写命令', primary: true, onClick: () => $('mcpCommand').focus() },
    }));
  }
  mcpBind();
}

function mcpBind() {
  if (mcpBound || !api.mcp) return;
  mcpBound = true;

  $('mcpList').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-mcp]');
    if (!btn) return;
    const { mcp: action, id: targetId, enabled } = btn.dataset;
    // 诊断结果要留在行里供对照，不能走后面的 renderMcp 整体重绘
    if (action === 'test') {
      await mcpTestRow(btn, targetId);
      return;
    }
    btn.disabled = true;
    try {
      if (action === 'toggle') await api.mcp.toggle(targetId, enabled === '1');
      else if (action === 'restart') await api.mcp.restart(targetId);
      else if (action === 'remove') await api.mcp.remove(targetId);
    } catch (err) {
      toast('操作失败：' + (err?.message || err), 'error');
    } finally {
      await renderMcp();
    }
  });

  $('mcpSave').addEventListener('click', async (event) => {
    const name = $('mcpName').value.trim();
    const command = $('mcpCommand').value.trim();
    const args = $('mcpArgs').value.trim();
    const token = $('mcpToken').value.trim();
    if (!name || !command) {
      toast('名称与启动命令必填', 'info');
      return;
    }
    const btn = event.currentTarget;
    ui.busy(btn, true, '启动中…');
    try {
      const saved = await api.mcp.upsert({ name, command, args, token, enabled: true });
      // upsert 只落配置，显式 toggle(true) 才真正拉起会话
      await api.mcp.toggle(saved.id, true);
      $('mcpName').value = '';
      $('mcpCommand').value = '';
      $('mcpArgs').value = '';
      $('mcpToken').value = '';
      toast('已保存并启动 ' + saved.name);
    } catch (err) {
      toast('保存失败：' + (err?.message || err), 'error');
    } finally {
      ui.busy(btn, false);
    }
    await renderMcp();
  });

  $('mcpOpenDir').addEventListener('click', () => api.mcp.openDir());

  // 导入小云雀便携包：主进程负责弹选择框、解压、写配置并拉起，这里只管按钮状态
  const importBundleBtn = $('mcpImportBundle');
  if (importBundleBtn) {
    importBundleBtn.addEventListener('click', async () => {
      if (importBundleBtn.disabled) return;
      ui.busy(importBundleBtn, true, '导入中…');
      try {
        const res = await api.mcp.importBundle({});
        if (res && res.ok) {
          toast('小云雀 MCP 已导入并启动');
          await renderMcp();
        } else {
          toast((res && res.error) || '导入失败', 'error');
        }
      } catch (err) {
        toast('导入失败：' + ((err && err.message) || err), 'error');
      } finally {
        ui.busy(importBundleBtn, false);
      }
    });
  }

  api.mcp.onChange(() => {
    const page = $('page-mcp');
    if (page && page.classList.contains('active')) renderMcp();
  });
}

/**
 * 测试连接：按已保存的原始配置临时起一次会话，握手 + tools/list 后立刻关闭。
 * 不动常驻会话、不改配置，因此可以在服务「错误」状态下直接用来定位问题。
 */
async function mcpTestRow(btn, id) {
  const row = btn.closest('.cmd-item');
  const slot = row ? row.querySelector('.mcp-test-result') : null;
  const setSlot = (text) => {
    if (!slot) return;
    slot.textContent = text;
    slot.style.color = '';
  };
  // 失败时不再只塞一行红字：原因 + 原地重试，省得读者自己去翻日志
  const setFailure = (text) => {
    if (!slot) return;
    slot.textContent = '';
    slot.appendChild(ui.error({ text, retry: () => mcpTestRow(btn, id) }));
  };
  ui.busy(btn, true, '测试中…');
  setSlot('正在握手…');
  try {
    const res = await api.mcp.test({ id });
    const ok = Boolean(res && res.ok);
    const tools = (res && res.tools) || [];
    if (ok) {
      setSlot(`握手成功，${tools.length} 个工具${tools.length ? '：' + tools.slice(0, 6).join(' / ') : ''}`);
      toast(`连接正常（${tools.length} 个工具）`);
    } else {
      const reason = (res && res.error) || '未知原因';
      setFailure(`测试失败：${reason}`);
      toast('测试失败，原因见该服务下方', 'error');
    }
  } catch (err) {
    const reason = (err && err.message) || String(err);
    setFailure('测试失败：' + reason);
    toast('测试失败：' + reason, 'error');
  } finally {
    ui.busy(btn, false);
  }
}

/* ── 目录授权 ── */

const GRANT_MODE_TEXT = { ro: '只读', rw: '读写' };
let grantBound = false;

function grantNode(item) {
  const expires = item.expiresAt ? `至 ${cmdTime(item.expiresAt)}` : '永久';
  return `<div class="cmd-item">
    <div class="cmd-item-top">
      <span class="cmd-badge${item.mode === 'rw' ? ' ok' : ''}">${GRANT_MODE_TEXT[item.mode] || item.mode}</span>
      <span class="cmd-meta">命中 ${item.hits || 0} 次 · ${expires}</span>
    </div>
    <div class="cmd-code" title="${cmdEsc(item.path)}">${cmdEsc(item.path)}</div>
    <div class="cmd-ops"><button class="btn danger" data-grant="revoke" data-id="${item.id}">撤销</button></div>
  </div>`;
}

async function renderGrants() {
  if (!api.files) return;
  const listBox = $('grantList');
  let policy = null;
  try {
    policy = await api.files.policy();
  } catch (err) {
    $('grantCount').textContent = '0';
    listBox.textContent = '';
    listBox.appendChild(ui.error({
      text: '读取授权列表失败：' + (err && err.message ? err.message : String(err)),
      retry: renderGrants,
    }));
    grantBind();
    return;
  }
  const grants = policy.grants || [];
  $('grantCount').textContent = String(grants.length);
  if (grants.length) {
    listBox.innerHTML = grants.map(grantNode).join('');
  } else {
    listBox.textContent = '';
    listBox.appendChild(ui.empty({
      title: '没有额外授权的目录',
      desc: 'Agent 默认只能读写工作区，其它目录要在这里显式授权',
      action: { label: '选择目录', primary: true, onClick: () => $('grantPick').click() },
    }));
  }
  $('grantMode').value = policy.mode || 'granted';
  grantBind();
}

function grantBind() {
  if (grantBound || !api.files) return;
  grantBound = true;

  $('grantList').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-grant]');
    if (!btn) return;
    btn.disabled = true;
    try {
      await api.files.revoke(btn.dataset.id);
    } catch (err) {
      toast('撤销失败：' + (err?.message || err));
    } finally {
      await renderGrants();
    }
  });

  $('grantMode').addEventListener('change', async (event) => {
    try {
      await api.files.mode(event.target.value);
      toast('访问档位已切换');
    } catch (err) {
      toast('切换失败：' + (err?.message || err));
    }
    await renderGrants();
  });

  $('grantPick').addEventListener('click', async () => {
    const picked = await api.files.pick();
    if (picked) $('grantPath').value = picked;
  });

  $('grantAdd').addEventListener('click', async (event) => {
    const target = $('grantPath').value.trim();
    if (!target) {
      toast('请填写目录路径', 'info');
      return;
    }
    const btn = event.currentTarget;
    ui.busy(btn, true, '授权中…');
    try {
      await api.files.grant(target, $('grantAccess').value, Number($('grantTtl').value) || 0);
      $('grantPath').value = '';
      toast('已授权');
    } catch (err) {
      toast('授权失败：' + (err?.message || err), 'error');
    } finally {
      ui.busy(btn, false);
    }
    await renderGrants();
  });

  $('grantClear').addEventListener('click', async () => {
    await api.files.revokeAll();
    toast('授权已清空');
    await renderGrants();
  });

  api.files.onChange(() => {
    const page = $('page-grants');
    if (page && page.classList.contains('active')) renderGrants();
  });
}

/* ── 下载与诊断 ── */

const DL_STATUS_TEXT = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
};
const DL_FILL_CLASS = { done: ' done', error: ' error', cancelled: ' error' };
let dlBound = false;
let dlTimer = 0;

function dlSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
  if (n >= 1024) return Math.round(n / 1024) + 'KB';
  return n + 'B';
}

function dlNode(item) {
  const percent = Number(item.percent) || 0;
  const ops = [];
  if (item.status === 'running' || item.status === 'queued') {
    ops.push(`<button class="btn" data-dl="pause" data-id="${item.id}">暂停</button>`);
  }
  if (item.status === 'paused') {
    ops.push(`<button class="btn" data-dl="resume" data-id="${item.id}">继续</button>`);
  }
  if (item.status === 'error') {
    ops.push(`<button class="btn" data-dl="resume" data-id="${item.id}">重试</button>`);
  }
  if (item.status === 'done') {
    ops.push(`<button class="btn" data-dl="reveal" data-id="${item.id}">定位文件</button>`);
  }
  if (item.status !== 'done' && item.status !== 'cancelled') {
    ops.push(`<button class="btn danger" data-dl="cancel" data-id="${item.id}">取消</button>`);
  }
  const badge = item.status === 'done' ? ' ok' : item.status === 'error' ? ' danger' : '';
  return `<div class="cmd-item">
    <div class="cmd-item-top">
      <span class="cmd-badge${badge}">${DL_STATUS_TEXT[item.status] || item.status}</span>
      <span class="cmd-code" title="${cmdEsc(item.url)}">${cmdEsc(item.name)}</span>
    </div>
    <div class="cmd-meta">${dlSize(item.bytes)}${item.total ? ' / ' + dlSize(item.total) : ''} · ${percent}%</div>
    ${item.error ? `<div class="cmd-meta cmd-error">失败原因：${cmdEsc(item.error)}</div>` : ''}
    <div class="dl-bar"><div class="dl-fill${DL_FILL_CLASS[item.status] || ''}" style="width:${Math.min(100, Math.max(0, percent))}%"></div></div>
    ${ops.length ? `<div class="cmd-ops">${ops.join('')}</div>` : ''}
  </div>`;
}

function diagPerfNode(perf) {
  if (!perf) return '<div class="cmd-empty">状态不可用</div>';
  const rows = [
    ['应用版本', `${perf.runtime.app} · Electron ${perf.runtime.electron}`],
    ['运行时长', `${perf.uptimeSec} 秒`],
    ['内存', `RSS ${perf.memory.rss}MB / Heap ${perf.memory.heapUsed}MB`],
    ['系统', `${perf.system.platform} · ${perf.system.cpus} 核 · 可用 ${perf.system.freeMem}MB`],
    ['轨迹条数', String(perf.traceLines)],
  ];
  return `<div class="cmd-item">${rows
    .map(([key, value]) => `<div class="diag-kv"><span>${key}</span><b>${cmdEsc(value)}</b></div>`)
    .join('')}</div>`;
}

function diagTraceNode(entry) {
  const time = cmdTime(entry.at);
  if (entry.kind === 'note') {
    return `<div class="diag-line">${time} · 标记 · ${cmdEsc(entry.note || '')}</div>`;
  }
  const calls = (entry.toolCalls || []).join(' ');
  const text = entry.text ? ' · ' + cmdEsc(String(entry.text).slice(0, 80)) : '';
  return `<div class="diag-line">${time} · 第 ${entry.turn ?? '?'} 回合${calls ? ' · ' + cmdEsc(calls) : ''}${text}</div>`;
}

async function renderDownloads() {
  if (!api.downloads) return;
  let data = null;
  try {
    data = await Promise.all([
      api.downloads.list(),
      api.diag.perf(),
      api.diag.trace(20),
      api.local ? api.local.capabilities() : Promise.resolve(null),
      api.local ? api.local.storage() : Promise.resolve(null),
    ]);
  } catch (err) {
    ['dlList', 'diagPerf', 'localCaps', 'diagTrace'].forEach((id) => {
      const box = $(id);
      if (box) box.textContent = '';
    });
    $('dlList').appendChild(ui.error({
      text: '读取下载队列失败：' + (err && err.message ? err.message : String(err)),
      retry: renderDownloads,
    }));
    return;
  }
  const [items, perf, trace, caps, storage] = data;
  $('dlCount').textContent = String(items.length);
  const dlBox = $('dlList');
  if (items.length) {
    dlBox.innerHTML = items.map(dlNode).join('');
  } else {
    dlBox.textContent = '';
    dlBox.appendChild(ui.empty({
      title: '队列为空',
      desc: '把文件地址贴到上方输入框，支持断点续传与取消清理',
      action: { label: '填写下载地址', primary: true, onClick: () => $('dlUrl').focus() },
    }));
  }
  $('diagPerf').innerHTML = diagPerfNode(perf);
  $('localCaps').innerHTML = localCapsNode(caps, storage);
  $('diagCount').textContent = String(trace.length);
  const traceBox = $('diagTrace');
  if (trace.length) {
    traceBox.innerHTML = trace.slice().reverse().map(diagTraceNode).join('');
  } else {
    traceBox.textContent = '';
    traceBox.appendChild(ui.empty({
      title: '还没有轨迹',
      desc: '助手的每次调用都会在这里留下本机记录，不对外上报',
      action: { label: '记录一条标记', onClick: () => $('diagMark').click() },
    }));
  }
  dlBind();
}

function localCapsNode(caps, storage) {
  if (!caps) return '<div class="cmd-empty">能力信息不可用</div>';
  const enabled = Object.entries(caps.features || {})
    .filter(([, value]) => value === true)
    .map(([key]) => key);
  const rows = [
    ['版本', `${caps.version} · Electron ${caps.runtime.electron}`],
    ['平台', caps.runtime.platform],
    ['已启用', enabled.join(' / ') || '—'],
    ['计数', `MCP ${caps.counts.mcpServers} 服务 / ${caps.counts.mcpTools} 工具 · 授权 ${caps.counts.grants}`],
    ['存储', storage ? `${dlSize(storage.totalBytes)}（${(storage.buckets || []).map((b) => b.name + ' ' + dlSize(b.bytes)).join(' · ')}）` : '—'],
  ];
  return `<div class="cmd-item">${rows
    .map(([key, value]) => `<div class="diag-kv"><span>${key}</span><b>${cmdEsc(value)}</b></div>`)
    .join('')}</div>`;
}

function dlSchedule() {
  const page = $('page-downloads');
  if (!page || !page.classList.contains('active')) return;
  if (dlTimer) return;
  dlTimer = setTimeout(() => {
    dlTimer = 0;
    renderDownloads();
  }, 250);
}

function dlBind() {
  if (dlBound || !api.downloads) return;
  dlBound = true;

  $('dlList').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-dl]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const { dl: action, id } = btn.dataset;
      if (action === 'pause') await api.downloads.pause(id);
      else if (action === 'resume') await api.downloads.resume(id);
      else if (action === 'cancel') await api.downloads.cancel(id);
      else if (action === 'reveal') await api.downloads.reveal(id);
    } catch (err) {
      toast('操作失败：' + (err?.message || err));
    } finally {
      await renderDownloads();
    }
  });

  $('dlAdd').addEventListener('click', async (event) => {
    const url = $('dlUrl').value.trim();
    if (!url) {
      toast('请填写下载地址', 'info');
      return;
    }
    const btn = event.currentTarget;
    ui.busy(btn, true, '添加中…');
    try {
      await api.downloads.enqueue(url);
      $('dlUrl').value = '';
    } catch (err) {
      toast('添加失败：' + (err?.message || err), 'error');
    } finally {
      ui.busy(btn, false);
    }
    await renderDownloads();
  });

  $('dlUrl').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('dlAdd').click();
  });

  $('dlOpenDir').addEventListener('click', () => api.downloads.openDir());
  $('diagOpenDir').addEventListener('click', () => api.diag.openDir());

  $('diagMark').addEventListener('click', async () => {
    await api.diag.mark('手动标记 · ' + new Date().toLocaleString());
    toast('已记录标记');
    await renderDownloads();
  });

  $('diagExport').addEventListener('click', async () => {
    try {
      const res = await api.diag.export();
      toast('报告已导出：' + String(res.file || '').split(/[\\/]/).pop());
    } catch (err) {
      toast('导出失败：' + (err?.message || err));
    }
    await renderDownloads();
  });

  api.downloads.onChange(() => dlSchedule());

  const localBtn = (id, run) => {
    const el = $(id);
    if (!el || !api.local) return;
    el.addEventListener('click', async () => {
      try {
        const res = await run();
        if (res && res.ok === false) toast(`失败：${res.error || '未知错误'}`);
      } catch (err) {
        toast('操作失败：' + (err?.message || err));
      }
      await renderDownloads();
    });
  };

  localBtn('localClearCache', async () => {
    const res = await api.local.clearCache();
    toast(`缓存已清理（${res.entries} 项）`);
    return res;
  });
  localBtn('localClearLogs', async () => {
    const res = await api.local.clearLogs();
    toast(`日志已清理（${res.removed} 个文件）`);
    return res;
  });
  localBtn('localClearTemp', async () => {
    const res = await api.local.clearTemp();
    toast(`临时文件已清理（${res.removed} 个）`);
    return res;
  });
  localBtn('localNotify', async () => {
    const res = await api.local.notify('全帧引擎', '通知通道工作正常');
    toast(res.ok ? '已发送系统通知' : `通知不可用：${res.error || ''}`);
    return res;
  });
}

/* ── 一键成片：协同作业与学习进化 ── */
const PD_STAGES = [['script', '剧本'], ['board', '分镜'], ['images', '生图'], ['quality', '质检'], ['retry', '重拍'], ['timeline', '时间线'], ['export', '导出'], ['learn', '学习']];
let pdBound = false;
let pdVideoPath = '';
let pdLogCount = 0;

function pdEnsureStages() {
  const box = $('pdStages');
  if (!box || box.childElementCount) return;
  for (const [id, label] of PD_STAGES) {
    const el = document.createElement('span');
    el.className = 'pd-stage';
    el.dataset.stage = id;
    el.textContent = label;
    box.appendChild(el);
  }
}

function pdMarkStage(stage) {
  const idx = PD_STAGES.findIndex(([id]) => id === stage);
  document.querySelectorAll('#pdStages .pd-stage').forEach((el) => {
    const i = PD_STAGES.findIndex(([id]) => id === el.dataset.stage);
    el.classList.toggle('done', idx > -1 && i < idx);
    el.classList.toggle('active', i === idx);
  });
}

function pdLog(message) {
  const box = $('pdLog');
  if (!box) return;
  const line = document.createElement('div');
  line.className = 'pd-item';
  line.textContent = String(message || '');
  box.appendChild(line);
  pdLogCount += 1;
  if (pdLogCount > 200) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

async function renderProduce() {
  pdEnsureStages();
  if (!pdBound) {
    pdBound = true;
    api.produce.onProgress((p) => {
      if (!p) return;
      if (p.stage !== 'log') pdMarkStage(p.stage);
      if (p.message) pdLog((p.role ? `[${p.role}] ` : '') + p.message);
      if (p.stage === 'done' || p.stage === 'error' || p.stage === 'cancelled') setTimeout(renderProduce, 300);
    });
  }
  const status = await api.produce.status();
  if (status && status.stage) pdMarkStage(status.stage);
  const result = status && status.result;
  const roles = (result && result.state && result.state.roles) || [];
  $('pdRoleCount').textContent = String(roles.length);
  const roleBox = $('pdRoles');
  roleBox.innerHTML = '';
  if (!roles.length) {
    roleBox.appendChild(ui.empty({
      title: '开始制片后，这里会显示编剧 / 分镜 / 评审角色的协同记录与经验召回',
      desc: '先在左侧写好剧本或一句创意，再点右上「开始制片」',
      action: { label: '开始制片', primary: true, onClick: () => $('pdStart').click() },
    }));
  }
  for (const role of roles) {
    const item = document.createElement('div');
    item.className = 'pd-item';
    const title = document.createElement('b');
    title.textContent = `${role.stage} · ${role.roleName || '通用 Agent'}（${role.mode}）`;
    const meta = document.createElement('div');
    meta.className = 'pd-dim';
    meta.textContent = `召回经验 ${role.recalled || 0} 条 · ${role.summary || ''}`;
    item.append(title, meta);
    roleBox.appendChild(item);
  }
  const shots = (result && result.shots) || [];
  $('pdShotCount').textContent = String(shots.length);
  const shotBox = $('pdShots');
  shotBox.innerHTML = '';
  for (const shot of shots) {
    const item = document.createElement('div');
    item.className = 'pd-item';
    item.textContent = `镜 ${shot.no} · `;
    const st = document.createElement('span');
    st.className = shot.failed ? 'pd-bad' : 'pd-good';
    st.textContent = shot.failed ? '未通过（已跳过）' : '通过';
    item.appendChild(st);
    shotBox.appendChild(item);
  }
  pdVideoPath = (result && result.video) || '';
  $('pdOpenVideo').hidden = !pdVideoPath;
  $('pdOpenReport').hidden = !(result && result.projectId);
  await refreshLearnPanel(result && result.learn);
}

async function refreshLearnPanel(latest) {
  try {
    const stats = await api.learn.stats();
    const box = $('pdLearn');
    box.innerHTML = '';
    const rows = [
      `累计作业 ${stats.runs} 次 · 平均一次通过率 ${Math.round((stats.avgFirstPassRate || 0) * 100)}% · 平均重拍 ${stats.avgRetries || 0} 次`,
      `进化候选 ${stats.candidates} 个待采纳 · 已常驻 ${stats.adopted} 个`,
    ];
    if (latest) rows.push(`本次：新增候选 ${latest.candidates || 0} 个 · 黄金样本 ${latest.golden || 0} 条`);
    for (const text of rows) {
      const item = document.createElement('div');
      item.className = 'pd-item';
      item.textContent = text;
      box.appendChild(item);
    }
  } catch (err) {
    /* 统计读不到时不再静默：学习成效是这块面板的唯一内容，空着等于没做完 */
    const box = $('pdLearn');
    if (box) {
      box.innerHTML = '';
      box.appendChild(ui.error({
        text: '读取学习成效失败：' + (err && err.message ? err.message : String(err)),
        retry: () => refreshLearnPanel(latest),
      }));
    }
  }
}

async function pdEnsureProject() {
  if (state.current && state.current.id) return state.current.id;
  const created = await createProject();
  return created ? created.id : null;
}

/* 按钮下方常驻提示：toast 只有 1.8 秒，前置条件不满足时必须留下可见记录 */
function setProduceHint(text, busy) {
  const el = $('pdHint');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
  el.classList.toggle('is-busy', Boolean(busy));
}

if ($('pdStart')) {
  $('pdStart').onclick = async () => {
    if ($('pdStart').disabled) return;
    // 先建项目再开跑：这段时间按钮必须有反馈，否则连点会重复起两个作业
    ui.busy($('pdStart'), true, '启动中…');
    try {
      const projectId = await pdEnsureProject();
      if (!projectId) {
        setProduceHint('已取消：一键成片需要先有一个项目，请先在「项目」里新建或打开', false);
        return;
      }
      const res = await api.produce.start({
        projectId,
        script: $('pdScript').value.trim(),
        instruction: $('pdInstruction').value.trim(),
      });
      if (!res || res.ok === false) {
        const reason = (res && res.error) || '无法开始制片';
        setProduceHint(reason, false);
        toast(reason, 'error');
        return;
      }
      setProduceHint('');
      $('pdLog').innerHTML = '';
      pdLogCount = 0;
      pdMarkStage('script');
      toast('制片已开始');
    } catch (err) {
      const reason = `制片启动失败：${(err && err.message) || err}`;
      setProduceHint(reason, false);
      toast(reason, 'error');
    } finally {
      ui.busy($('pdStart'), false);
    }
  };
}
if ($('pdCancel')) $('pdCancel').onclick = () => api.produce.cancel();
if ($('pdCheck')) {
  $('pdCheck').onclick = async () => {
    if ($('pdCheck').disabled) return;
    const projectId = await pdEnsureProject();
    if (!projectId) return setProduceHint('已取消：质检需要先有一个项目，请先在「项目」里新建或打开', false);
    ui.busy($('pdCheck'), true, '质检中…');
    setProduceHint('正在读取分镜并逐镜质检，请稍候', true);
    try {
      const res = await api.produce.check(projectId);
      if (!res || res.ok === false) {
        const reason = (res && res.error) || '质检失败';
        setProduceHint(reason, false);
        return toast(reason);
      }
      const report = res.report;
      $('pdOpenReport').hidden = false;
      const box = $('pdShots');
      box.innerHTML = '';
      $('pdShotCount').textContent = String(report.total);
      const issuesByNo = {};
      for (const issue of report.issues) (issuesByNo[issue.no] = issuesByNo[issue.no] || []).push(issue.detail);
      for (let no = 1; no <= report.total; no += 1) {
        const item = document.createElement('div');
        item.className = 'pd-item';
        item.textContent = `镜 ${no} · ${issuesByNo[no] ? issuesByNo[no].join('；') : '通过'}`;
        box.appendChild(item);
      }
      setProduceHint('');
      toast(`质检完成：${report.total} 镜，${report.issues.length} 项问题`);
    } catch (err) {
      const reason = `质检失败：${(err && err.message) || err}`;
      setProduceHint(reason, false);
      toast(reason, 'error');
    } finally {
      ui.busy($('pdCheck'), false);
    }
  };
}
if ($('pdOpenVideo')) $('pdOpenVideo').onclick = () => { if (pdVideoPath) openPath('path', pdVideoPath); };
if ($('pdOpenReport')) {
  $('pdOpenReport').onclick = () => {
    if (state.current) openPath('path', `${state.info.projectRoot}/${state.current.id}/quality.md`);
  };
}
if ($('sComfyDirPick')) {
  $('sComfyDirPick').onclick = async () => {
    try {
      const picked = await api.files.pick($('sComfyDir').value.trim());
      if (!picked) return;
      $('sComfyDir').value = picked;
      await saveCoreSettings();
      toast(`ComfyUI 目录已设为 ${picked}`);
    } catch (err) {
      toast(`选择目录失败：${(err && err.message) || err}`);
    }
  };
}
if ($('homeProduce')) {
  $('homeProduce').onclick = () => {
    const prompt = $('homePrompt').value.trim();
    go('produce');
    if (prompt) $('pdScript').value = prompt;
  };
}

/* ── 学习进化候选 ── */
async function renderLearnCandidates() {
  const box = $('learnCandList');
  if (!box) return;
  try {
    const [list, stats] = await Promise.all([api.learn.candidates(), api.learn.stats()]);
    $('learnStatsLine').textContent = `作业 ${stats.runs} 次 · 一次通过率 ${Math.round((stats.avgFirstPassRate || 0) * 100)}% · 候选 ${stats.candidates} · 已常驻 ${stats.adopted}`;
    box.innerHTML = '';
    if (!list.length) {
      box.appendChild(ui.empty({
        title: '暂无候选；同类修正成功 3 次后会自动生成，采纳才会常驻',
        desc: '采纳后会写进技能库，下一轮作业直接生效',
        action: { label: '查看技能库', onClick: () => $('skillLibGrid').scrollIntoView({ block: 'start', behavior: 'smooth' }) },
      }));
      return;
    }
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'pd-item';
      const title = document.createElement('b');
      title.textContent = `${item.name}（${item.desc}）`;
      const body = document.createElement('div');
      body.className = 'pd-dim';
      body.textContent = item.body || '';
      const ops = document.createElement('div');
      ops.className = 'cmd-ops';
      const adopt = document.createElement('button');
      adopt.className = 'btn primary';
      adopt.textContent = '采纳';
      adopt.onclick = async () => {
        await api.learn.adopt(item.id);
        renderLearnCandidates();
        renderSkillLib();
        toast('已采纳为常驻技能');
      };
      const dismiss = document.createElement('button');
      dismiss.className = 'btn';
      dismiss.textContent = '忽略';
      dismiss.onclick = async () => {
        await api.learn.dismiss(item.id);
        renderLearnCandidates();
      };
      ops.append(adopt, dismiss);
      row.append(title, body, ops);
      box.appendChild(row);
    }
  } catch (err) {
    /* 读取失败不阻塞技能页，但要留痕：进化候选读不到时给出原因与重试 */
    box.innerHTML = '';
    box.appendChild(ui.error({
      text: '读取进化候选失败：' + (err && err.message ? err.message : String(err)),
      retry: renderLearnCandidates,
    }));
  }
}

/* ── Ctrl+K 命令面板：页面与常用动作统一入口，界面因此可以精简 ── */
(() => {
  const ACTIONS = [
    { label: '新建画布', hint: '操作', run: () => $('cvNewCanvasBtn')?.click() },
    { label: '全部画布', hint: '操作', run: () => $('cvAllCanvasBtn')?.click() },
    { label: '3D-BOX 三维预览', hint: '操作', run: () => $('cv3DBox')?.click() },
    { label: '全部功能面板', hint: '操作', run: () => $('cvAllFunc')?.click() },
    { label: '画布搜索', hint: '操作', run: () => $('cvTbSearch')?.click() },
    { label: '节点列表', hint: '操作', run: () => $('cvNodesBtn')?.click() },
    { label: '版本管理', hint: '操作', run: () => $('cvVersion')?.click() },
    { label: '生成历史', hint: '操作', run: () => $('cvTbHistory')?.click() },
    { label: '素材广场', hint: '操作', run: () => $('cvAssetSquare')?.click() },
    { label: '发布与分享', hint: '操作', run: () => $('cvPublish')?.click() },
    { label: '资产与缓存', hint: '操作', run: () => go('assets') },
    { label: '打开数据目录', hint: '操作', run: () => $('btnOpenData')?.click() },
    { label: '快捷键说明', hint: '操作', run: () => $('cvShortcutBtn')?.click() },
    // 命令：也可直接在面板里输入 / 开头快速定位
    { label: '切换对话模型', hint: '命令 /model', aliases: ['/model'], run: () => { void openHomeModelMenu(); } },
    { label: '打开设置', hint: '命令 /settings', aliases: ['/settings'], run: () => openSettings() },
    { label: '桌面精灵设置', hint: '命令 /pet', aliases: ['/pet'], run: () => { openSettings(); switchSettingsPage('pet'); } },
    { label: '回到首页', hint: '命令 /home', aliases: ['/home'], run: () => go('home') },
    { label: '打开画布', hint: '命令 /canvas', aliases: ['/canvas'], run: () => go('canvas') },
  ];

  let panel = null;
  let input = null;
  let listEl = null;
  let items = [];
  let cursor = 0;

  const pageItems = () => [...document.querySelectorAll('#nav .nav-item[data-page]')].map((btn) => {
    const page = btn.dataset.page;
    return {
      label: String(btn.textContent || '').replace(/\s+/g, '').trim(),
      hint: '页面',
      run: () => (page === 'settings' ? openSettings() : go(page)),
    };
  });

  function render() {
    const q = input.value.trim().toLowerCase();
    items = [...pageItems(), ...ACTIONS].filter((it) => {
      if (!q) return true;
      if (it.label.toLowerCase().includes(q)) return true;
      return (it.aliases || []).some((alias) => alias.startsWith(q));
    });
    cursor = 0;
    listEl.innerHTML = '';
    if (!items.length) {
      listEl.innerHTML = '<div class="cvp-empty">没有匹配项</div>';
      return;
    }
    items.forEach((it, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `cvp-row${index === 0 ? ' on' : ''}`;
      const name = document.createElement('span');
      name.textContent = it.label;
      const hint = document.createElement('em');
      hint.textContent = it.hint;
      row.append(name, hint);
      row.onclick = () => { close(); it.run(); };
      listEl.appendChild(row);
    });
  }

  function move(step) {
    if (!items.length) return;
    cursor = (cursor + step + items.length) % items.length;
    [...listEl.children].forEach((el, i) => el.classList.toggle('on', i === cursor));
  }

  function run() {
    const item = items[cursor];
    close();
    if (!item) return;
    item.run();
    // 命令类给出执行反馈，避免“点了没反应”的错觉
    if (String(item.hint || '').startsWith('命令')) toast(`已执行：${item.label}`);
  }

  function build() {
    if (panel) return;
    panel = document.createElement('div');
    panel.id = 'cvPalette';
    panel.innerHTML = '<div class="cvp-box"><input id="cvpInput" placeholder="搜索页面或操作：Enter 执行 · ↑↓ 选择 · Esc 关闭" autocomplete="off" /><div class="cvp-list" id="cvpList"></div></div>';
    document.body.appendChild(panel);
    input = panel.querySelector('#cvpInput');
    listEl = panel.querySelector('#cvpList');
    input.addEventListener('input', render);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { close(); return; }
      if (event.key === 'ArrowDown') { event.preventDefault(); move(1); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); return; }
      if (event.key === 'Enter') { event.preventDefault(); run(); }
    });
    panel.addEventListener('mousedown', (event) => { if (event.target === panel) close(); });
  }

  function open() {
    build();
    panel.classList.add('show');
    input.value = '';
    render();
    input.focus();
  }

  function close() {
    if (panel) panel.classList.remove('show');
  }

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      open();
    }
  });

  // 面板打开时 Esc 一律关闭，不依赖焦点是否落在输入框；走统一栈保证它比设置弹窗更靠上
  ui.onEscape(() => {
    if (!panel || !panel.classList.contains('show')) return false;
    close();
    return true;
  });

  /* 图标按钮补 aria-label：自绘控件只有 title 时读屏念不出名字。
     统一在启动时从这里补，不必逐个改上百个按钮的标记。 */
  document.querySelectorAll('button[title]:not([aria-label])').forEach((btn) => {
    const label = String(btn.getAttribute('title') || '').trim();
    if (label) btn.setAttribute('aria-label', label);
  });
  /* 窄窗只留图标时，侧栏靠 title 悬停提示补回文字语义 */
  document.querySelectorAll('#nav .nav-item').forEach((btn) => {
    const text = String(btn.textContent || '').replace(/\s+/g, '');
    if (text && !btn.getAttribute('title')) btn.title = text;
  });

  // 供首页「命令」入口复用同一套命令面板
  window.mcodexPalette = { open };

  // 首屏可交互：等两帧再打点，确保首帧已绘制（DOMContentLoaded 只代表 DOM 就绪，不代表可见）
  if (api && typeof api.perfMark === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      api.perfMark('first-interactive').catch(() => undefined);
    }));
  }
})();

