/**
 * 团队工作台渲染层
 *
 * 约束：
 * - CSP 禁内联脚本与内联 style，这里一律 createElement + textContent + class 切换；
 * - 所有数据来自 qz:team:* IPC，写操作后以主进程返回的完整状态回填，界面不自己造数据；
 * - 团队对话直连模型（不挂 agent 工具），流式文本由 qz:team:event 推送。
 */
(function () {
  'use strict';

  var api = window.quanzai;
  if (!api) {
    document.body.textContent = 'preload 未加载，无法启动团队工作台';
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  var VIEW_TITLE = {
    chat: '团队助理',
    tasks: '任务总览',
    artifacts: '产物空间',
    flow: 'Agent Flow',
  };
  var VIEW_SUB = {
    chat: '跟进你的所有任务',
    tasks: '团队里所有任务的进展',
    artifacts: '团队产出的文档、代码与文件',
    flow: '任务在团队里怎么流转',
  };
  var SOURCES = ['由我发起', '全部成员'];
  var MODES = ['Auto', 'Manual'];
  var KIND_LABEL = { doc: '文档', code: '代码', file: '文件' };

  var S = {
    state: null,
    info: null,
    view: 'chat',
    tab: 'work',
    member: 'assistant',
    teamOpen: true,
    streamEl: null,
    runId: null,
    busy: false,
    capDraft: null,
    dialog: null,
    toastTimer: null,
  };

  // ── DOM 小工具 ──

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function show(node, on) {
    if (node) node.classList.toggle('is-hidden', !on);
  }

  /** 主进程的错误被包成「qz:xxx 失败：原文」，这里剥掉包装只留原文 */
  function errText(err) {
    var text = err && err.message ? String(err.message) : String(err);
    return text.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '');
  }

  var toastEl = null;
  function toast(text) {
    if (!toastEl) {
      toastEl = el('div', 't-toast');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add('is-on');
    if (S.toastTimer) clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () {
      toastEl.classList.remove('is-on');
    }, 2800);
  }

  function st() {
    return S.state || { members: [], tasks: [], artifacts: [], messages: [], repo: null, filter: {}, im: {}, capability: {} };
  }

  function findMember(id) {
    var list = st().members || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function fmtTime(iso) {
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var pad = function (n) {
      return n < 10 ? '0' + n : String(n);
    };
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  // ── 数据同步 ──

  function apply(state) {
    if (state && typeof state === 'object') S.state = state;
    render();
  }

  function refresh() {
    return api.teamState().then(apply);
  }

  function save(patch) {
    return api.teamSave(patch).then(apply);
  }

  // ── 弹层 ──

  function openDialog(opts) {
    S.dialog = opts;
    $('tDialogTitle').textContent = opts.title;
    var input = $('tDialogInput');
    input.value = opts.value || '';
    input.placeholder = opts.placeholder || '';
    show(input, opts.input !== false);
    show($('tDialog'), true);
    if (opts.input !== false) {
      input.focus();
      if (input.select) input.select();
    }
  }

  function closeDialog() {
    S.dialog = null;
    show($('tDialog'), false);
  }

  function submitDialog() {
    var opts = S.dialog;
    if (!opts) return;
    var value = opts.input === false ? '' : $('tDialogInput').value.trim();
    if (opts.input !== false && !value) {
      toast('内容不能为空');
      return;
    }
    closeDialog();
    Promise.resolve()
      .then(function () {
        return opts.onOk(value);
      })
      .catch(function (err) {
        toast(errText(err));
      });
  }

  function openMenu(anchor, items) {
    var pop = $('tMenuPop');
    clear(pop);
    for (var i = 0; i < items.length; i++) {
      (function (item) {
        var btn = el('button', 't-menu-item', item.label);
        btn.addEventListener('click', function () {
          closeMenu();
          Promise.resolve()
            .then(item.run)
            .catch(function (err) {
              toast(errText(err));
            });
        });
        pop.appendChild(btn);
      })(items[i]);
    }
    pop.setAttribute('data-anchor', anchor);
    show(pop, true);
  }

  function closeMenu() {
    show($('tMenuPop'), false);
  }

  // ── 左栏 ──

  function renderLeft() {
    var s = st();
    $('tBrandName').textContent = s.name || 'AgentTeam';
    $('tOwner').textContent = s.owner || '未登录';
    $('tPlan').textContent = s.plan || 'Free';

    var pinned = s.pinned !== false;
    show($('tPinBody'), pinned);
    $('tPinHead').setAttribute('aria-expanded', pinned ? 'true' : 'false');
    $('tPinnedAssistant').classList.toggle('is-active', S.view === 'chat' && S.member === 'assistant');

    var others = (s.members || []).filter(function (m) {
      return m.id !== 'assistant';
    });

    var body = $('tTeamBody');
    clear(body);
    for (var i = 0; i < others.length; i++) {
      (function (member) {
        var row = el('div', 't-team-item');
        row.setAttribute('tabindex', '0');
        if (S.view === 'chat' && S.member === member.id) row.classList.add('is-active');

        row.appendChild(el('span', 't-team-avatar'));
        var text = el('span', 't-team-text');
        text.appendChild(el('span', 't-team-name', member.name));
        text.appendChild(el('span', 't-team-sub', member.role + (member.online ? ' · 在线' : ' · 离线')));
        row.appendChild(text);

        var del = el('button', 't-team-del', '×');
        del.title = '移出团队';
        del.addEventListener('click', function (event) {
          event.stopPropagation();
          api
            .teamRemoveMember(member.id)
            .then(function (state) {
              if (S.member === member.id) S.member = 'assistant';
              apply(state);
              toast('已把「' + member.name + '」移出团队');
            })
            .catch(function (err) {
              toast(errText(err));
            });
        });
        row.appendChild(del);

        row.addEventListener('click', function () {
          S.member = member.id;
          S.view = 'chat';
          render();
        });
        row.addEventListener('keydown', function (event) {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            S.member = member.id;
            S.view = 'chat';
            render();
          }
        });

        body.appendChild(row);
      })(others[i]);
    }

    show(body, S.teamOpen);
    $('tTeamHead').setAttribute('aria-expanded', S.teamOpen ? 'true' : 'false');
    show($('tTeamEmpty'), others.length === 0 && S.teamOpen);

    var navs = $('tNav').querySelectorAll('.t-nav-item');
    for (var n = 0; n < navs.length; n++) {
      navs[n].classList.toggle('is-active', navs[n].getAttribute('data-view') === S.view);
    }
  }

  // ── 中栏 ──

  function renderMessages() {
    var box = $('tMessages');
    clear(box);
    var messages = st().messages || [];
    for (var i = 0; i < messages.length; i++) {
      var msg = messages[i];
      var cls = 't-msg t-msg-user';
      if (msg.role !== 'user') {
        cls = String(msg.text).indexOf('本轮失败：') === 0 ? 't-msg t-msg-error' : 't-msg t-msg-assistant';
      }
      box.appendChild(el('div', cls, msg.text));
    }
    // 流式气泡是活节点，重绘时挂回末尾，避免后续 delta 写到已脱离文档的节点里
    if (S.streamEl) box.appendChild(S.streamEl);
    box.scrollTop = box.scrollHeight;
  }

  function renderTasks(box) {
    var s = st();
    var head = el('div', 't-view-head');
    head.appendChild(el('span', 't-view-title', '任务总览'));
    var add = el('button', 't-btn', '新增任务');
    add.addEventListener('click', function () {
      openDialog({
        title: '新增任务',
        placeholder: '一句话描述要做的事',
        onOk: function (value) {
          return api.teamAddTask(value).then(apply);
        },
      });
    });
    head.appendChild(add);
    box.appendChild(head);

    var tasks = s.tasks || [];
    box.appendChild(el('p', 't-view-sub', '共 ' + tasks.length + ' 个任务 · 点状态可以直接切换'));

    if (!tasks.length) {
      var empty = el('div', 't-empty');
      empty.appendChild(el('div', 't-empty-ico', '▦'));
      empty.appendChild(el('p', 't-empty-title', '还没有任务'));
      empty.appendChild(el('p', 't-empty-sub', '在下方输入框说一句，或点右上角「新增任务」'));
      box.appendChild(empty);
      return;
    }

    var order = { doing: 0, todo: 1, done: 2 };
    var sorted = tasks.slice().sort(function (a, b) {
      var left = order[a.status] === undefined ? 1 : order[a.status];
      var right = order[b.status] === undefined ? 1 : order[b.status];
      return left - right;
    });

    for (var i = 0; i < sorted.length; i++) {
      (function (task) {
        var row = el('div', 't-row');
        var main = el('div', 't-row-main');
        main.appendChild(el('div', 't-row-title', task.title));
        main.appendChild(el('div', 't-row-sub', fmtTime(task.createdAt)));
        row.appendChild(main);

        var chip = el('button', 't-status', task.status === 'doing' ? '进行中' : task.status === 'done' ? '已完成' : '待开始');
        if (task.status === 'doing') chip.classList.add('t-status-doing');
        chip.title = '点击切换状态';
        chip.addEventListener('click', function () {
          var next = task.status === 'todo' ? 'doing' : task.status === 'doing' ? 'done' : 'todo';
          var list = (st().tasks || []).map(function (item) {
            return item.id === task.id ? { id: item.id, title: item.title, status: next, createdAt: item.createdAt } : item;
          });
          save({ tasks: list }).catch(function (err) {
            toast(errText(err));
          });
        });
        row.appendChild(chip);
        box.appendChild(row);
      })(sorted[i]);
    }
  }

  function renderArtifacts(box) {
    var s = st();
    var head = el('div', 't-view-head');
    head.appendChild(el('span', 't-view-title', '产物空间'));
    var add = el('button', 't-btn', '登记产物');
    add.addEventListener('click', function () {
      openDialog({
        title: '登记产物',
        placeholder: '产物名称，例如 团队规范.md',
        onOk: function (value) {
          return api.teamAddArtifact(value, 'doc').then(apply);
        },
      });
    });
    head.appendChild(add);
    box.appendChild(head);

    var artifacts = s.artifacts || [];
    box.appendChild(el('p', 't-view-sub', '共 ' + artifacts.length + ' 个产物 · 本版本只登记名称，不搬运文件'));

    if (!artifacts.length) {
      var empty = el('div', 't-empty');
      empty.appendChild(el('div', 't-empty-ico', '▤'));
      empty.appendChild(el('p', 't-empty-title', '产物空间还是空的'));
      empty.appendChild(el('p', 't-empty-sub', 'Agent 产出的文档、代码可以先登记在这里'));
      box.appendChild(empty);
      return;
    }

    for (var i = 0; i < artifacts.length; i++) {
      var art = artifacts[i];
      var row = el('div', 't-row');
      var main = el('div', 't-row-main');
      main.appendChild(el('div', 't-row-title', art.name));
      main.appendChild(el('div', 't-row-sub', fmtTime(art.createdAt)));
      row.appendChild(main);
      row.appendChild(el('span', 't-status', KIND_LABEL[art.kind] || '文档'));
      box.appendChild(row);
    }
  }

  function renderFlow(box) {
    var s = st();
    var head = el('div', 't-view-head');
    head.appendChild(el('span', 't-view-title', 'Agent Flow'));
    box.appendChild(head);
    box.appendChild(el('p', 't-view-sub', '本版本是静态分工图，不代表实时调度顺序'));

    var members = s.members || [];
    var assistant = null;
    var others = [];
    for (var i = 0; i < members.length; i++) {
      if (members[i].id === 'assistant') assistant = members[i];
      else others.push(members[i]);
    }

    function node(name, role) {
      var row = el('div', 't-row');
      row.appendChild(el('span', 't-team-avatar'));
      var main = el('div', 't-row-main');
      main.appendChild(el('div', 't-row-title', name));
      main.appendChild(el('div', 't-row-sub', role));
      row.appendChild(main);
      return row;
    }

    box.appendChild(node(s.owner || '我', '需求提出'));
    box.appendChild(el('div', 't-flow-arrow', '↓'));
    if (assistant) box.appendChild(node(assistant.name, assistant.role + ' · 拆任务、分派、汇总'));
    for (var j = 0; j < others.length; j++) {
      box.appendChild(el('div', 't-flow-arrow', '↓'));
      box.appendChild(node(others[j].name, others[j].role + ' · 执行子任务'));
    }
    if (!others.length) {
      box.appendChild(el('p', 't-hint', '还没有其他 Agent，点左栏 Agent 团队标题旁的「＋」创建'));
    }
  }

  function renderCenter() {
    var s = st();
    var isChat = S.view === 'chat';
    var member = findMember(S.member);

    show($('tMessages'), isChat);
    show($('tComposer'), isChat);
    show($('tView'), !isChat);
    // 仓库引导卡片只属于对话视图，切到列表视图时必须收起，否则会顶在列表下方
    show($('tRepoCard'), isChat && !s.repo && !s.repoCardSkipped);

    $('tChatTitle').textContent = member ? member.name : VIEW_TITLE.chat;
    $('tChatSub').textContent = isChat
      ? S.member === 'assistant'
        ? VIEW_SUB.chat
        : '消息由团队助理代为回复'
      : VIEW_SUB[S.view];

    if (!isChat) {
      renderView();
      return;
    }

    renderMessages();
    $('tRepoLabel').textContent = s.repo ? s.repo.name : '关联代码仓库';
  }

  function renderView() {
    var box = $('tView');
    clear(box);
    if (S.view === 'tasks') renderTasks(box);
    else if (S.view === 'artifacts') renderArtifacts(box);
    else renderFlow(box);
  }

  // ── 右栏 ──

  function panelTitle(text) {
    var node = el('p', 't-panel-title', text);
    return node;
  }

  function panelRow(title, sub) {
    var row = el('div', 't-row');
    var main = el('div', 't-row-main');
    main.appendChild(el('div', 't-row-title', title));
    if (sub) main.appendChild(el('div', 't-row-sub', sub));
    row.appendChild(main);
    return row;
  }

  function switchRow(label, on, onToggle) {
    var row = el('div', 't-switch-row');
    row.appendChild(el('span', null, label));
    var sw = el('button', 't-switch' + (on ? ' is-on' : ''));
    sw.setAttribute('aria-pressed', on ? 'true' : 'false');
    sw.addEventListener('click', onToggle);
    row.appendChild(sw);
    return row;
  }

  function renderWorkPanel(box) {
    var s = st();
    var all = s.filter && s.filter.source === '全部成员';
    var members = s.members || [];
    var tasks = s.tasks || [];

    box.appendChild(panelTitle('关联仓库'));
    box.appendChild(panelRow(s.repo ? s.repo.name : '未关联', s.repo ? s.repo.path : '点「关联代码仓库」选一个目录'));

    box.appendChild(panelTitle('成员'));
    if (all) {
      for (var i = 0; i < members.length; i++) {
        box.appendChild(panelRow(members[i].name, members[i].role + (members[i].online ? ' · 在线' : ' · 离线')));
      }
    } else {
      box.appendChild(panelRow('团队助理', 'Super Agent · 当前视图只看我发起的工作'));
    }

    var doing = 0;
    var todo = 0;
    var done = 0;
    for (var t = 0; t < tasks.length; t++) {
      if (tasks[t].status === 'doing') doing++;
      else if (tasks[t].status === 'done') done++;
      else todo++;
    }

    box.appendChild(panelTitle('任务'));
    box.appendChild(panelRow(doing + ' 进行中 · ' + todo + ' 待开始 · ' + done + ' 已完成', '共 ' + tasks.length + ' 个'));

    box.appendChild(panelTitle('其他'));
    box.appendChild(panelRow((s.artifacts || []).length + ' 个产物', (s.messages || []).length + ' 条消息'));
    box.appendChild(panelRow('执行模式：' + ((s.filter && s.filter.mode) || 'Auto'), 'IM：' + ((s.im && s.im.connected) ? '已连接' : '未连接')));
  }

  /** 能力配置的未保存草稿：开关一按就重绘，草稿放在这里才不会被重绘冲掉 */
  function capDraft() {
    if (!S.capDraft) {
      var cap = st().capability || { model: '', temperature: 0.2, tools: {} };
      var tools = cap.tools || {};
      S.capDraft = {
        model: cap.model || '',
        temperature: String(typeof cap.temperature === 'number' ? cap.temperature : 0.2),
        web: tools.web === true,
        shell: tools.shell === true,
      };
    }
    return S.capDraft;
  }

  /** 把输入框里的当前值写回草稿，避免重绘丢掉用户刚敲的内容 */
  function captureCap() {
    var draft = capDraft();
    var modelInput = document.getElementById('tCapModel');
    var tempInput = document.getElementById('tCapTemp');
    if (modelInput) draft.model = modelInput.value;
    if (tempInput) draft.temperature = tempInput.value;
    return draft;
  }

  function renderCapabilityPanel(box) {
    var draft = capDraft();

    box.appendChild(panelTitle('模型'));

    var modelField = el('label', 't-field');
    modelField.appendChild(el('span', 't-field-label', '模型名'));
    var modelInput = el('input', 't-dialog-input');
    modelInput.id = 'tCapModel';
    modelInput.value = draft.model;
    modelInput.placeholder = '留空表示沿用编码窗口的模型';
    modelField.appendChild(modelInput);

    var tempField = el('label', 't-field');
    tempField.appendChild(el('span', 't-field-label', '温度'));
    var tempInput = el('input', 't-dialog-input');
    tempInput.id = 'tCapTemp';
    tempInput.value = draft.temperature;
    tempInput.placeholder = '0.2';
    tempField.appendChild(tempInput);

    box.appendChild(modelField);
    box.appendChild(tempField);

    box.appendChild(
      switchRow('允许联网检索', draft.web, function () {
        var next = captureCap();
        next.web = !next.web;
        renderPanel();
      }),
    );
    box.appendChild(
      switchRow('允许执行终端命令', draft.shell, function () {
        var next = captureCap();
        next.shell = !next.shell;
        renderPanel();
      }),
    );

    var foot = el('div', 't-dialog-foot');
    var saveBtn = el('button', 't-btn', '保存');
    saveBtn.addEventListener('click', function () {
      var next = captureCap();
      var temperature = Number(String(next.temperature).trim());
      if (!isFinite(temperature) || temperature < 0 || temperature > 2) {
        toast('温度需要是 0 到 2 之间的数字');
        return;
      }
      save({
        capability: {
          model: String(next.model).trim(),
          temperature: temperature,
          tools: { web: next.web, shell: next.shell },
        },
      })
        .then(function () {
          S.capDraft = null;
          toast('能力配置已保存');
        })
        .catch(function (err) {
          toast(errText(err));
        });
    });
    foot.appendChild(saveBtn);
    box.appendChild(foot);
    box.appendChild(el('p', 't-hint', '本版本只记录这些开关，不会真的开启联网或终端；真正的工具权限在编码窗口里生效。'));
  }

  function renderSpecPanel(box) {
    var s = st();
    box.appendChild(panelTitle('团队规范'));
    var field = el('label', 't-field');
    var area = el('textarea', 't-textarea');
    area.value = s.spec || '';
    area.placeholder = '写清楚团队怎么分工、产出什么格式、遇到分歧怎么定';
    field.appendChild(area);
    box.appendChild(field);

    var foot = el('div', 't-dialog-foot');
    var saveBtn = el('button', 't-btn', '保存');
    saveBtn.addEventListener('click', function () {
      save({ spec: area.value })
        .then(function () {
          toast('团队规范已保存');
        })
        .catch(function (err) {
          toast(errText(err));
        });
    });
    foot.appendChild(saveBtn);
    box.appendChild(foot);
    box.appendChild(el('p', 't-hint', '规范会随团队数据一起存在本地 team.json，最多 8000 字。'));
  }

  function renderComputerPanel(box) {
    var info = S.info || {};
    box.appendChild(panelTitle('环境'));
    box.appendChild(panelRow('全崽 v' + (info.version || '未知'), '渲染进程只读展示，不能直接操作本机文件'));
    box.appendChild(panelRow(info.hasKey ? '模型已配置' : '模型未配置', info.hasKey ? '团队对话可用' : '点「设置」填 Base URL 与 API Key'));
    box.appendChild(panelRow('数据目录', info.userData || '未知'));
    box.appendChild(panelRow('工作区', info.workspace || '未打开'));
    box.appendChild(el('p', 't-hint', '终端、文件写入与补丁确认都在编码窗口完成；团队视图只负责组队、分派与对话。'));
  }

  function renderPanel() {
    var box = $('tPanel');
    clear(box);
    if (S.tab === 'work') renderWorkPanel(box);
    else if (S.tab === 'capability') renderCapabilityPanel(box);
    else if (S.tab === 'spec') renderSpecPanel(box);
    else renderComputerPanel(box);
  }

  function renderRight() {
    var s = st();
    $('tTeamOwner').textContent = s.name || '未命名团队';
    $('tImLabel').textContent = s.im && s.im.connected ? '✓ IM 已连接' : '⇄ IM 连接';

    var dot = $('tOnlineDot');
    var online = Boolean(S.info && S.info.hasKey);
    dot.classList.toggle('is-off', !online);
    dot.title = online ? '模型已配置' : '模型未配置';

    var tabs = $('tTabs').querySelectorAll('.t-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('is-active', tabs[i].getAttribute('data-tab') === S.tab);
    }

    $('tFilterSourceLabel').textContent = (s.filter && s.filter.source) || SOURCES[0];
    $('tFilterModeLabel').textContent = (s.filter && s.filter.mode) || MODES[0];

    renderPanel();
  }

  function render() {
    renderLeft();
    renderCenter();
    renderRight();
    renderSendState();
  }

  // ── 对话 ──

  function renderSendState() {
    var btn = $('tSend');
    btn.textContent = S.busy ? '■' : '↑';
    btn.title = S.busy ? '停止本轮' : '发送（Enter）';
  }

  function ensureStream() {
    if (S.streamEl) return S.streamEl;
    S.streamEl = el('div', 't-msg t-msg-assistant');
    $('tMessages').appendChild(S.streamEl);
    return S.streamEl;
  }

  function onEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'delta') {
      var bubble = ensureStream();
      bubble.textContent += payload.text || '';
      var box = $('tMessages');
      box.scrollTop = box.scrollHeight;
      return;
    }
    if (payload.type === 'done') {
      S.busy = false;
      S.streamEl = null;
      S.runId = null;
      refresh().catch(function (err) {
        toast(errText(err));
      });
      if (payload.ok === false) toast('本轮失败：' + (payload.error || '未知错误'));
    }
  }

  function send() {
    var box = $('tInput');
    var text = (box.value || '').trim();
    if (!text) {
      toast('先说一句要做什么');
      return;
    }
    if (S.busy) {
      toast('上一轮还在生成，先点停止');
      return;
    }
    box.value = '';
    S.busy = true;
    renderSendState();
    api
      .teamChat(text)
      .then(function (res) {
        S.runId = res && res.runId ? res.runId : null;
        return refresh();
      })
      .catch(function (err) {
        S.busy = false;
        S.streamEl = null;
        renderSendState();
        toast(errText(err));
      });
  }

  function stop() {
    if (!S.runId) {
      S.busy = false;
      renderSendState();
      return;
    }
    api
      .teamCancel(S.runId)
      .then(function () {
        toast('已请求停止');
      })
      .catch(function (err) {
        toast(errText(err));
      });
  }

  // ── 事件绑定 ──

  function bindMenus() {
    $('tMenuFile').addEventListener('click', function () {
      openMenu('file', [
        {
          label: '新建 Agent',
          run: function () {
            return newAgent();
          },
        },
        {
          label: '关联代码仓库',
          run: function () {
            return pickRepo();
          },
        },
        {
          label: '重新显示引导卡片',
          run: function () {
            return save({ repoCardSkipped: false });
          },
        },
        {
          label: '关闭窗口',
          run: function () {
            return api.winClose();
          },
        },
      ]);
    });

    $('tMenuEdit').addEventListener('click', function () {
      openMenu('edit', [
        {
          label: '清空输入框',
          run: function () {
            $('tInput').value = '';
          },
        },
        {
          label: '复制团队名称',
          run: function () {
            return copyText(st().name || 'AgentTeam');
          },
        },
        {
          label: '重置对话',
          run: function () {
            openDialog({
              title: '重置对话？开场白之外的记录会消失',
              input: false,
              onOk: function () {
                return save({ messages: [] }).then(function () {
                  toast('对话已重置');
                });
              },
            });
          },
        },
      ]);
    });

    $('tMenuView').addEventListener('click', function () {
      openMenu('view', [
        {
          label: '任务总览',
          run: function () {
            S.view = 'tasks';
            render();
          },
        },
        {
          label: '产物空间',
          run: function () {
            S.view = 'artifacts';
            render();
          },
        },
        {
          label: 'Agent Flow',
          run: function () {
            S.view = 'flow';
            render();
          },
        },
        {
          label: '回到对话',
          run: function () {
            S.view = 'chat';
            render();
          },
        },
        {
          label: '显示 / 隐藏右栏',
          run: function () {
            document.querySelector('.t-body').classList.toggle('is-nopanel');
          },
        },
      ]);
    });

    $('tMenuHelp').addEventListener('click', function () {
      openMenu('help', [
        {
          label: '快捷键',
          run: function () {
            toast('Enter 发送 · Shift + Enter 换行');
          },
        },
        {
          label: '视觉规范',
          run: function () {
            toast('视觉令牌在 team.tokens.css，规范见 docs/visual-spec.md');
          },
        },
        {
          label: '关于',
          run: function () {
            toast('团队工作台 · 全崽 v' + ((S.info && S.info.version) || '未知'));
          },
        },
      ]);
    });

    document.addEventListener('click', function (event) {
      var pop = $('tMenuPop');
      if (pop.classList.contains('is-hidden')) return;
      if (pop.contains(event.target)) return;
      if (event.target.closest && event.target.closest('.t-menu')) return;
      closeMenu();
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () {
        toast('已复制：' + text);
      });
    }
    toast('当前环境不支持剪贴板');
    return Promise.resolve();
  }

  function newAgent() {
    openDialog({
      title: '新建 Agent',
      placeholder: '给 Agent 起个名字，例如 前端工程师',
      onOk: function (value) {
        return api.teamAddMember(value).then(function (state) {
          apply(state);
          toast('已创建「' + value + '」');
        });
      },
    });
  }

  function pickRepo() {
    return api.teamPickRepo().then(function (res) {
      if (!res) return;
      if (res.state) S.state = res.state;
      render();
      toast(res.canceled ? '没有选择仓库' : '已关联 ' + (res.state && res.state.repo ? res.state.repo.name : '仓库'));
    });
  }

  function bindChrome() {
    $('tWinMin').addEventListener('click', function () {
      api.winMinimize();
    });
    $('tWinMax').addEventListener('click', function () {
      api.winMaximize();
    });
    $('tWinClose').addEventListener('click', function () {
      api.winClose();
    });

    $('tBrand').addEventListener('click', function () {
      openDialog({
        title: '修改团队名称',
        value: st().name || '',
        placeholder: '团队名称',
        onOk: function (value) {
          return save({ name: value }).then(function () {
            toast('团队名称已更新');
          });
        },
      });
    });

    $('tPanelBtn').addEventListener('click', function () {
      document.querySelector('.t-body').classList.toggle('is-nopanel');
    });

    $('tSettings').addEventListener('click', function () {
      S.tab = 'capability';
      render();
      toast('模型连接在编码窗口的「设置」里，这里只记录团队偏好');
    });
  }

  function bindLeft() {
    $('tPinnedAssistant').addEventListener('click', function () {
      S.member = 'assistant';
      S.view = 'chat';
      render();
    });

    $('tPinHead').addEventListener('click', function () {
      save({ pinned: !(st().pinned !== false) }).catch(function (err) {
        toast(errText(err));
      });
    });

    $('tTeamHead').addEventListener('click', function () {
      S.teamOpen = !S.teamOpen;
      renderLeft();
    });

    $('tAddAgent').addEventListener('click', newAgent);

    var navs = $('tNav').querySelectorAll('.t-nav-item');
    for (var i = 0; i < navs.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          S.view = btn.getAttribute('data-view');
          render();
        });
      })(navs[i]);
    }
  }

  function bindCenter() {
    $('tPickRepo').addEventListener('click', function () {
      pickRepo().catch(function (err) {
        toast(errText(err));
      });
    });

    $('tSkipRepo').addEventListener('click', function () {
      save({ repoCardSkipped: true }).catch(function (err) {
        toast(errText(err));
      });
    });

    $('tPlus').addEventListener('click', function () {
      toast('当前版本还不支持附件上传');
    });

    $('tMic').addEventListener('click', function () {
      toast('当前版本还不支持语音输入');
    });

    $('tSend').addEventListener('click', function () {
      if (S.busy) stop();
      else send();
    });

    $('tInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    });
  }

  function bindRight() {
    var tabs = $('tTabs').querySelectorAll('.t-tab');
    for (var i = 0; i < tabs.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          S.tab = btn.getAttribute('data-tab');
          renderRight();
        });
      })(tabs[i]);
    }

    $('tFilterSource').addEventListener('click', function () {
      var current = (st().filter && st().filter.source) || SOURCES[0];
      var next = SOURCES[(SOURCES.indexOf(current) + 1) % SOURCES.length];
      save({ filter: { source: next, mode: (st().filter && st().filter.mode) || 'Auto' } }).catch(function (err) {
        toast(errText(err));
      });
    });

    $('tFilterMode').addEventListener('click', function () {
      var current = (st().filter && st().filter.mode) || MODES[0];
      var next = MODES[(MODES.indexOf(current) + 1) % MODES.length];
      save({ filter: { source: (st().filter && st().filter.source) || SOURCES[0], mode: next } })
        .then(function () {
          toast('执行模式记为 ' + next + '（本版本只记录偏好，不改变 Agent 行为）');
        })
        .catch(function (err) {
          toast(errText(err));
        });
    });

    $('tIm').addEventListener('click', function () {
      var connected = Boolean(st().im && st().im.connected);
      save({ im: { connected: !connected, channel: connected ? '未连接' : '本地模拟通道' } }).catch(function (err) {
        toast(errText(err));
      });
    });

    $('tExpand').addEventListener('click', function () {
      api.winMaximize();
    });

    $('tMore').addEventListener('click', function () {
      openMenu('more', [
        {
          label: '重新显示引导卡片',
          run: function () {
            return save({ repoCardSkipped: false }).then(function () {
              S.view = 'chat';
              render();
              toast('已重新显示引导卡片');
            });
          },
        },
        {
          label: '记一条产物',
          run: function () {
            api.teamAddArtifact('团队工作台截图', 'file').then(apply);
          },
        },
        {
          label: '关于',
          run: function () {
            toast('团队工作台 · 全崽 v' + ((S.info && S.info.version) || '未知'));
          },
        },
      ]);
    });
  }

  function bindDialog() {
    $('tDialogCancel').addEventListener('click', closeDialog);
    $('tDialogOk').addEventListener('click', submitDialog);
    $('tDialogInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitDialog();
      } else if (event.key === 'Escape') {
        closeDialog();
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        closeMenu();
        if (S.dialog) closeDialog();
      }
    });
  }

  function boot() {
    bindChrome();
    bindMenus();
    bindLeft();
    bindCenter();
    bindRight();
    bindDialog();
    api.onTeamEvent(onEvent);

    Promise.all([api.teamState(), api.appInfo()])
      .then(function (res) {
        S.state = res[0];
        S.info = res[1];
        render();
      })
      .catch(function (err) {
        toast('加载团队数据失败：' + errText(err));
      });
  }

  boot();
})();
