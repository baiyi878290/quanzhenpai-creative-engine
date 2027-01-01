(function () {
  'use strict';

  var api = window.quanzai;
  if (!api) {
    document.body.textContent = 'preload 未加载，无法启动全崽';
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  var state = {
    sessionId: null,
    runId: null,
    streaming: null,
    toolEls: new Map(),
    patches: [],
    selected: new Set(),
    busy: false,
    editorRel: null,
    preview: null,
    marketUrl: null,
  };

  function setStatus(text) {
    $('qzStatus').textContent = text || '';
  }

  function setBusy(busy) {
    state.busy = busy;
    $('qzSend').disabled = busy;
    $('qzStop').disabled = !busy;
    setStatus(busy ? '运行中…' : '');
  }

  function messages() {
    return $('qzMessages');
  }

  function scrollBottom() {
    var box = messages();
    box.scrollTop = box.scrollHeight;
  }

  function appendBubble(role, text) {
    var el = document.createElement('div');
    el.className = 'qz-msg qz-msg-' + role;
    el.textContent = text;
    messages().appendChild(el);
    scrollBottom();
    return el;
  }

  function appendNotice(level, text) {
    var el = document.createElement('div');
    el.className = 'qz-msg qz-msg-notice' + (level === 'error' ? ' qz-msg-error' : '');
    el.textContent = text;
    messages().appendChild(el);
    scrollBottom();
    return el;
  }

  function appendTool(callId, name, args) {
    var box = document.createElement('div');
    box.className = 'qz-tool';

    var head = document.createElement('div');
    head.className = 'qz-tool-head';
    var title = document.createElement('span');
    title.textContent = '工具 · ' + name;
    var mark = document.createElement('span');
    mark.textContent = '运行中…';
    head.appendChild(title);
    head.appendChild(mark);

    var body = document.createElement('pre');
    body.className = 'qz-tool-body qz-hidden';
    body.textContent = JSON.stringify(args || {}, null, 2);

    head.addEventListener('click', function () {
      body.classList.toggle('qz-hidden');
    });

    box.appendChild(head);
    box.appendChild(body);
    messages().appendChild(box);
    scrollBottom();

    state.toolEls.set(callId, { mark: mark, body: body });
  }

  function finishTool(callId, ok, output, durationMs) {
    var entry = state.toolEls.get(callId);
    if (!entry) return;
    entry.mark.textContent = (ok ? '完成' : '失败') + ' · ' + durationMs + 'ms';
    entry.mark.className = ok ? 'qz-tool-ok' : 'qz-tool-fail';
    entry.body.textContent = String(output || '');
    entry.body.classList.remove('qz-hidden');
    scrollBottom();
  }

  function diffLines(diff) {
    var wrap = document.createElement('pre');
    wrap.className = 'qz-diff';
    var lines = String(diff || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line === '') continue;
      var row = document.createElement('div');
      var cls = 'qz-dline';
      if (line.indexOf('@@') === 0) cls += ' qz-d-hunk';
      else if (line.indexOf('+++') === 0 || line.indexOf('---') === 0) cls += ' qz-d-meta';
      else if (line.charAt(0) === '+') cls += ' qz-d-add';
      else if (line.charAt(0) === '-') cls += ' qz-d-del';
      row.className = cls;
      row.textContent = line;
      wrap.appendChild(row);
    }
    return wrap;
  }

  function renderPatches() {
    var box = $('qzPatches');
    box.textContent = '';
    $('qzPatchCount').textContent = String(state.patches.length);

    state.patches.forEach(function (patch) {
      var card = document.createElement('div');
      card.className = 'qz-patch';

      var head = document.createElement('div');
      head.className = 'qz-patch-head';

      var check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = state.selected.has(patch.id);
      check.addEventListener('change', function () {
        if (check.checked) state.selected.add(patch.id);
        else state.selected.delete(patch.id);
      });

      var name = document.createElement('span');
      name.className = 'qz-patch-name';
      name.textContent = patch.relPath;

      var stat = document.createElement('span');
      stat.className = 'qz-patch-stat';
      stat.textContent =
        (patch.kind === 'create' ? '新建 ' : patch.kind === 'delete' ? '删除 ' : '修改 ') +
        '+' + patch.added + ' -' + patch.removed;

      head.appendChild(check);
      head.appendChild(name);
      head.appendChild(stat);
      card.appendChild(head);
      card.appendChild(diffLines(patch.diff));
      box.appendChild(card);
    });
  }

  function applyPatchResult(result) {
    if (result && result.patches) {
      state.patches = result.patches;
      var alive = new Set(result.patches.map(function (p) { return p.id; }));
      state.selected.forEach(function (id) {
        if (!alive.has(id)) state.selected.delete(id);
      });
      renderPatches();
    }
  }

  function nodeEl(node, depth) {
    var el = document.createElement('div');
    el.className = 'qz-node ' + (node.type === 'dir' ? 'qz-node-dir' : 'qz-node-file');
    if (depth > 0) el.classList.add('qz-node-indent');
    el.textContent = (node.type === 'dir' ? '▸ ' : '· ') + node.name;
    el.dataset.rel = node.rel;
    el.dataset.type = node.type;
    el.dataset.depth = String(depth);
    return el;
  }

  async function openFile(rel) {
    // P2：文件不再往对话里贴全文，而是进编辑器，补全与「存入补丁」都在那里
    await openEditor(rel);
  }

  async function expandDir(el) {
    if (el.dataset.loaded === '1') {
      el.dataset.loaded = '0';
      var rel = el.dataset.rel;
      var kids = $('qzTree').querySelectorAll('[data-parent="' + rel + '"]');
      kids.forEach(function (kid) { kid.remove(); });
      return;
    }
    var depth = Number(el.dataset.depth || 0) + 1;
    var children = await api.workspaceTree(el.dataset.rel);
    var anchor = el;
    children.forEach(function (child) {
      var kid = nodeEl(child, depth);
      kid.dataset.parent = el.dataset.rel;
      anchor.after(kid);
      anchor = kid;
      bindNode(kid);
    });
    el.dataset.loaded = '1';
  }

  function bindNode(el) {
    el.addEventListener('click', function () {
      if (el.dataset.type === 'dir') void expandDir(el);
      else void openFile(el.dataset.rel);
    });
  }

  function renderTree(nodes) {
    var box = $('qzTree');
    box.textContent = '';
    (nodes || []).forEach(function (node) {
      var el = nodeEl(node, 0);
      box.appendChild(el);
      bindNode(el);
    });
  }

  function renderSessions(list) {
    var box = $('qzSessionList');
    box.textContent = '';
    (list || []).forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'qz-session' + (item.id === state.sessionId ? ' qz-session-active' : '');

      var title = document.createElement('span');
      title.textContent = item.title;
      var count = document.createElement('span');
      count.textContent = String(item.messageCount);

      row.appendChild(title);
      row.appendChild(count);
      row.addEventListener('click', function () {
        void loadSession(item.id);
      });
      box.appendChild(row);
    });
  }

  async function refreshSessions() {
    renderSessions(await api.sessionList());
  }

  async function loadSession(id) {
    var session = await api.sessionGet(id);
    if (!session) return;
    state.sessionId = session.id;
    state.streaming = null;
    state.toolEls.clear();
    messages().textContent = '';
    (session.messages || []).forEach(function (message) {
      if (message.toolCalls && message.toolCalls.length) {
        message.toolCalls.forEach(function (call) {
          appendTool(call.id, call.name, call.args);
          finishTool(call.id, call.ok, call.output, call.durationMs);
        });
      }
      if (message.role === 'notice') appendNotice('info', message.text);
      else if (message.text) appendBubble(message.role, message.text);
    });
    await refreshSessions();
    var patches = await api.patchList();
    state.patches = patches;
    state.selected.clear();
    renderPatches();
  }

  async function newSession() {
    var session = await api.sessionCreate({});
    state.sessionId = session.id;
    state.streaming = null;
    state.toolEls.clear();
    messages().textContent = '';
    await refreshSessions();
  }

  function onRunEvent(event) {
    if (!event || !event.type) return;

    if (event.type === 'delta') {
      if (!state.streaming) state.streaming = appendBubble('assistant', '');
      state.streaming.textContent += event.text;
      scrollBottom();
      return;
    }

    if (event.type === 'tool.started') {
      appendTool(event.callId, event.name, event.args);
      return;
    }

    if (event.type === 'tool.finished') {
      finishTool(event.callId, event.ok, event.output, event.durationMs);
      return;
    }

    if (event.type === 'patch') {
      state.patches = event.patches || [];
      renderPatches();
      setStatus(state.patches.length + ' 个文件待确认');
      return;
    }

    if (event.type === 'stage') {
      var stageText = '▸ ' + stageLabel(event.stage) + '（' + event.model + '）' + (event.status === 'done' ? ' 完成' : ' 开始');
      var row = document.createElement('div');
      row.className = 'qz-stage';
      var head = document.createElement('span');
      head.className = 'qz-stage-strong';
      head.textContent = stageText;
      row.appendChild(head);
      if (event.status === 'done' && event.text) {
        var body = document.createElement('div');
        body.textContent = String(event.text).slice(0, 400);
        row.appendChild(body);
      }
      messages().appendChild(row);
      scrollBottom();
      return;
    }

    if (event.type === 'notice') {
      appendNotice(event.level === 'error' ? 'error' : 'info', event.text);
      return;
    }

    if (event.type === 'done') {
      if (!state.streaming && event.text) appendBubble('assistant', event.text);
      state.streaming = null;
      state.runId = null;
      setBusy(false);
      if (!event.ok) appendNotice('error', event.error || '本轮失败（无错误详情）');
      else if (event.usage) setStatus('token ' + event.usage.total + (event.usage.estimated ? '（估算）' : ''));
      else setStatus('已完成');
      void refreshSessions();
    }
  }

  async function send() {
    var input = $('qzInput');
    var text = input.value.trim();
    if (!text || state.busy) return;
    input.value = '';
    await sendText(text);
  }

  /** 发送一条消息（对话与「验证失败回灌」共用同一条链路） */
  async function sendText(text) {
    if (state.busy) return;
    if (!state.sessionId) await newSession();

    appendBubble('user', text);
    state.streaming = null;
    setBusy(true);
    try {
      var run = await api.chatSend(state.sessionId, text, $('qzOrchestrate').checked === true);
      state.runId = run.runId;
    } catch (err) {
      setBusy(false);
      appendNotice('error', String(err && err.message ? err.message : err));
    }
  }

  /** 主进程错误被包成「qz:xxx 失败：原文」，这里剥掉包装只留原文 */
  function errText(err) {
    return String(err && err.message ? err.message : err)
      .replace(/^Error invoking remote method '[^']*':\s*/, '')
      .replace(/^Error:\s*/, '');
  }

  /**
   * 一键验证：先让主进程判断能不能验（有未审补丁 / 没探测到命令都如实拒绝），
   * 失败时把主进程给的提示词直接发回模型继续修，不在渲染层重复拼提示文本。
   */
  async function runVerify() {
    if (state.busy) {
      setStatus('先等这一轮跑完再验证');
      return;
    }
    setStatus('验证中…');
    try {
      var result = await api.verifyRun({});
      if (!result || !result.ran) {
        var reason = (result && result.reason) || '无法验证';
        setStatus(reason);
        appendNotice('info', reason);
        return;
      }
      if (result.ok) {
        setStatus('验证通过：' + result.command + '（' + result.durationMs + 'ms）');
        appendNotice('info', '验证通过：' + result.command);
        return;
      }
      setStatus('验证失败：' + result.command);
      appendNotice('error', '验证失败（' + result.command + '，exit=' + result.code + '），已把报错交给模型修复：\n' + result.output);
      if (result.repairPrompt) await sendText(result.repairPrompt);
    } catch (err) {
      var text = errText(err);
      setStatus('验证失败：' + text);
      appendNotice('error', text);
    }
  }

  async function stop() {
    if (!state.runId) return;
    try {
      await api.chatCancel(state.runId);
      setStatus('已请求停止');
    } catch (err) {
      appendNotice('error', String(err && err.message ? err.message : err));
    }
  }

  async function acceptSelected(all) {
    var ids = all
      ? state.patches.map(function (p) { return p.id; })
      : Array.from(state.selected);
    if (!ids.length) {
      setStatus('先勾选要接受的补丁');
      return;
    }
    var result = await api.patchAccept(ids);
    applyPatchResult(result);
    state.selected.clear();
    renderPatches();
    var written = (result.written || []).length;
    var failed = result.failed || [];
    var rolled = result.rolledBack || [];
    if (failed.length) {
      setStatus(
        '写入失败：' + failed[0].path + ' ' + failed[0].error +
          (rolled.length ? '；已自动回滚 ' + rolled.length + ' 个文件，磁盘保持原样' : ''),
      );
      failed.forEach(function (item) { appendNotice('error', '写入失败 ' + item.path + '：' + item.error); });
      if (rolled.length) appendNotice('info', '已自动回滚：' + rolled.join('、'));
    } else {
      setStatus('已写入 ' + written + ' 个文件');
    }
  }

  async function rejectSelected() {
    var ids = Array.from(state.selected);
    if (!ids.length) {
      setStatus('先勾选要拒绝的补丁');
      return;
    }
    var result = await api.patchReject(ids);
    applyPatchResult(result);
    state.selected.clear();
    renderPatches();
    setStatus('已拒绝 ' + result.rejected + ' 个补丁');
  }

  function pluginStatusText(plugin) {
    if (plugin.status === 'ok') return '可用';
    if (plugin.status === 'incompatible') return '版本不兼容';
    return '清单有误';
  }

  function stageLabel(stage) {
    return stage === 'plan' ? '规划阶段' : stage === 'code' ? '编码阶段' : stage === 'review' ? '审查阶段' : String(stage);
  }

  function renderPlugins(list) {
    var box = $('qzPlugins');
    box.textContent = '';
    if (!list || !list.length) {
      var empty = document.createElement('div');
      empty.className = 'qz-plugin-empty';
      empty.textContent = '还没有插件。点「打开插件目录」把插件文件夹放进去，再重开设置。';
      box.appendChild(empty);
      return;
    }
    list.forEach(function (plugin) {
      var row = document.createElement('div');
      row.className = 'qz-plugin-row';

      var main = document.createElement('div');
      main.className = 'qz-plugin-main';

      var title = document.createElement('div');
      title.className = 'qz-plugin-title';
      var name = document.createElement('span');
      name.textContent = plugin.name + ' v' + plugin.version;
      var status = document.createElement('span');
      status.className = plugin.status === 'ok' ? '' : plugin.status === 'incompatible' ? 'qz-plugin-warn' : 'qz-plugin-bad';
      status.textContent = '· ' + pluginStatusText(plugin);
      title.appendChild(name);
      title.appendChild(status);

      var meta = document.createElement('div');
      meta.className = 'qz-plugin-meta';
      var bits = [];
      if (plugin.tools && plugin.tools.length) bits.push('工具：' + plugin.tools.join('、'));
      var perm = plugin.permissions || {};
      bits.push('fs:' + (perm.fs || 'none'));
      if (perm.shell) bits.push('shell:允许');
      if (perm.net && perm.net.length) bits.push('net:' + perm.net.length + ' 个域');
      if (plugin.reason) bits.push(plugin.reason);
      meta.textContent = bits.join(' · ');

      main.appendChild(title);
      main.appendChild(meta);

      if (plugin.commands && plugin.commands.length) {
        var cmds = document.createElement('div');
        cmds.className = 'qz-plugin-cmds';
        plugin.commands.forEach(function (command) {
          var btn = document.createElement('button');
          btn.className = 'qz-mini';
          btn.textContent = command.title;
          btn.title = command.prompt.slice(0, 120);
          btn.addEventListener('click', function () {
            // 只填入输入框，不自动发送：发出去就花钱，必须由用户按发送
            closeSettings();
            $('qzInput').value = command.prompt;
            $('qzInput').focus();
            setStatus('已填入插件命令：' + command.title + '（确认后按发送）');
          });
          cmds.appendChild(btn);
        });
        main.appendChild(cmds);
      }

      var toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = Boolean(plugin.enabled);
      toggle.disabled = plugin.status !== 'ok';
      toggle.addEventListener('change', function () {
        void (async function () {
          try {
            var next = await api.pluginsToggle(plugin.id, toggle.checked);
            renderPlugins(next);
            setStatus('插件「' + plugin.name + '」已' + (toggle.checked ? '启用' : '停用'));
          } catch (err) {
            toggle.checked = !toggle.checked;
            setStatus('切换失败：' + String(err && err.message ? err.message : err));
          }
        })();
      });

      row.appendChild(main);
      row.appendChild(toggle);
      box.appendChild(row);
    });
  }

  async function refreshPlugins() {
    try {
      renderPlugins(await api.pluginsList());
    } catch (err) {
      setStatus('读取插件失败：' + String(err && err.message ? err.message : err));
    }
  }

  function openSettings() {
    $('qzSettings').classList.remove('qz-hidden');
    void refreshPlugins();
    void refreshMcp();
    void (async function () {
      var settings = await api.settingsGet();
      $('qzBaseUrl').value = settings.llm.baseUrl || '';
      $('qzModel').value = settings.llm.model || '';
      $('qzTemperature').value = String(settings.llm.temperature);
      $('qzApiKey').value = '';
      $('qzApiKey').placeholder = settings.hasKey ? '已保存 ' + settings.apiKeyMasked + '（留空表示不修改）' : '粘贴 API Key';
      var roles = settings.roles || {};
      $('qzRolePlan').value = roles.plan || '';
      $('qzRoleCode').value = roles.code || '';
      $('qzRoleReview').value = roles.review || '';
      $('qzNotify').checked = settings.notify === true;
      $('qzSettingsHint').textContent = settings.importedFrom ? '已从 ' + settings.importedFrom + ' 导入' : '';
    })();
  }

  function closeSettings() {
    $('qzSettings').classList.add('qz-hidden');
  }

  async function saveSettings() {
    var patch = {
      llm: {
        baseUrl: $('qzBaseUrl').value.trim(),
        apiKey: $('qzApiKey').value.trim(),
        model: $('qzModel').value.trim(),
        temperature: Number($('qzTemperature').value || 0.2),
      },
      // 角色留空即跟随主模型，所以空串照原样保存，不在渲染层做「等于主模型」的猜测
      roles: {
        plan: $('qzRolePlan').value.trim(),
        code: $('qzRoleCode').value.trim(),
        review: $('qzRoleReview').value.trim(),
      },
      notify: $('qzNotify').checked,
    };
    try {
      var next = await api.settingsSave(patch);
      $('qzApiKey').value = '';
      $('qzApiKey').placeholder = next.hasKey ? '已保存 ' + next.apiKeyMasked + '（留空表示不修改）' : '粘贴 API Key';
      $('qzSettingsHint').textContent = '已保存';
    } catch (err) {
      $('qzSettingsHint').textContent = '保存失败：' + String(err && err.message ? err.message : err);
    }
  }

  async function testSettings() {
    $('qzSettingsHint').textContent = '测试中…';
    var result = await api.settingsTest();
    $('qzSettingsHint').textContent = result.ok ? '连接正常（HTTP ' + result.status + '）' : '连接失败：' + (result.error || '未知错误');
  }

  async function chooseWorkspace() {
    try {
      var picked = await api.workspaceChoose();
      if (picked.canceled) return;
      $('qzWorkspace').textContent = picked.root;
      renderTree(picked.tree);
      state.patches = [];
      state.selected.clear();
      renderPatches();
      await newSession();
      setStatus('已打开工作区：' + picked.name + (picked.kinds.length ? '（' + picked.kinds.join('/') + '）' : ''));
    } catch (err) {
      appendNotice('error', String(err && err.message ? err.message : err));
    }
  }

  // ── P2：编辑器 + 行内补全 + 符号搜索 ──

  function editorArea() {
    return $('qzEditorArea');
  }

  function showEditor(on) {
    $('qzEditor').classList.toggle('qz-hidden', !on);
    // 编辑器与对话在同一列：打开编辑器时把对话收起，避免抢同一块高度
    messages().classList.toggle('qz-hidden', on);
  }

  function lineOffset(text, line) {
    var target = Math.max(1, Number(line) || 1);
    var offset = 0;
    for (var i = 1; i < target; i++) {
      var next = text.indexOf('\n', offset);
      if (next < 0) return text.length;
      offset = next + 1;
    }
    return offset;
  }

  async function openEditor(rel, line) {
    try {
      var file = await api.workspaceRead(rel);
      state.editorRel = rel;
      $('qzEditorPath').textContent = rel + (file.truncated ? '（较大，已截断）' : '');
      $('qzEditorMode').textContent = '';
      var area = editorArea();
      area.value = file.content;
      discardPreview();
      showEditor(true);
      area.focus();
      if (line) {
        var at = lineOffset(area.value, line);
        area.setSelectionRange(at, at);
        area.scrollTop = Math.max(0, (Number(line) - 6) * 18);
      }
    } catch (err) {
      appendNotice('error', errText(err));
    }
  }

  function closeEditor() {
    showEditor(false);
    state.editorRel = null;
    discardPreview();
  }

  function discardPreview() {
    state.preview = null;
    $('qzPreview').classList.add('qz-hidden');
    $('qzPreviewBody').textContent = '';
  }

  async function requestCompletion() {
    var rel = state.editorRel;
    if (!rel) return;
    var area = editorArea();
    var value = area.value;
    var at = area.selectionStart || 0;
    $('qzEditorMode').textContent = '补全中…';
    try {
      var result = await api.completeRequest(rel, value.slice(0, at), value.slice(at));
      if (!result) {
        $('qzEditorMode').textContent = '';
        return;
      }
      // 降级要显式标注：用户得知道当前不是 FIM 直出，而是上下文补全
      $('qzEditorMode').textContent = result.note || (result.mode === 'fim' ? 'FIM 直出' : '上下文补全');
      if (!result.ok || !result.text) {
        if (result.error) {
          setStatus('补全失败：' + result.error);
          appendNotice('error', '补全失败：' + result.error);
        }
        return;
      }
      state.preview = { text: result.text, at: at };
      $('qzPreviewBody').textContent = result.text;
      $('qzPreview').classList.remove('qz-hidden');
    } catch (err) {
      $('qzEditorMode').textContent = '';
      var text = errText(err);
      setStatus('补全失败：' + text);
      appendNotice('error', '补全失败：' + text);
    }
  }

  function acceptPreview() {
    if (!state.preview) return;
    var area = editorArea();
    var value = area.value;
    var at = Math.min(state.preview.at, value.length);
    var inserted = state.preview.text;
    area.value = value.slice(0, at) + inserted + value.slice(at);
    var caret = at + inserted.length;
    area.focus();
    area.setSelectionRange(caret, caret);
    discardPreview();
    setStatus('已插入补全');
  }

  async function stageEditor() {
    var rel = state.editorRel;
    if (!rel) return;
    try {
      var result = await api.fileStage(rel, editorArea().value);
      applyPatchResult(result);
      setStatus('已存入待确认队列：' + rel);
    } catch (err) {
      setStatus('存入失败：' + errText(err));
    }
  }

  var symbolTimer = null;

  async function runSymbolSearch() {
    var box = $('qzSymbolList');
    var query = $('qzSymbolInput').value.trim();
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!query) return;
    try {
      var result = await api.symbolsSearch(query, 20);
      var hits = (result && result.hits) || [];
      if (!hits.length) {
        var empty = document.createElement('div');
        empty.className = 'qz-plugin-empty';
        empty.textContent = '没有匹配的符号';
        box.appendChild(empty);
        return;
      }
      hits.forEach(function (hit) {
        var row = document.createElement('div');
        row.className = 'qz-symbol';
        row.dataset.rel = hit.relPath;
        row.dataset.line = String(hit.line);
        var name = document.createElement('span');
        name.textContent = hit.name;
        var kind = document.createElement('span');
        kind.className = 'qz-symbol-kind';
        kind.textContent = hit.kind;
        var where = document.createElement('span');
        where.className = 'qz-symbol-path';
        where.textContent = hit.relPath + ':' + hit.line;
        row.appendChild(name);
        row.appendChild(kind);
        row.appendChild(where);
        row.addEventListener('click', function () { void openEditor(hit.relPath, hit.line); });
        box.appendChild(row);
      });
      if (result.truncated) {
        var tip = document.createElement('div');
        tip.className = 'qz-plugin-empty';
        tip.textContent = '索引已截断（文件过多），结果可能不全';
        box.appendChild(tip);
      }
    } catch (err) {
      var fail = document.createElement('div');
      fail.className = 'qz-plugin-empty';
      fail.textContent = errText(err);
      box.appendChild(fail);
    }
  }

  // ── P4：市场 ──

  function marketTag(text) {
    var el = document.createElement('span');
    el.className = 'qz-market-tag';
    el.textContent = text;
    return el;
  }

  async function fetchMarket(quiet) {
    var url = $('qzMarketUrl').value.trim();
    var box = $('qzMarketList');
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!url) {
      if (!quiet) setStatus('先填市场索引地址');
      return;
    }
    if (!quiet) setStatus('拉取市场索引…');
    try {
      var result = await api.marketIndex(url);
      if (!result || !result.ok) {
        setStatus('市场索引不可用：' + ((result && result.errors) || []).join('；'));
        return;
      }
      state.marketUrl = url;
      renderMarket(result.entries || []);
      if (!quiet) setStatus('市场条目 ' + (result.entries || []).length + ' 个');
    } catch (err) {
      setStatus('拉取失败：' + errText(err));
    }
  }

  function renderMarket(entries) {
    var box = $('qzMarketList');
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!entries.length) {
      var empty = document.createElement('div');
      empty.className = 'qz-plugin-empty';
      empty.textContent = '索引里没有插件';
      box.appendChild(empty);
      return;
    }
    entries.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'qz-market-row';
      var title = document.createElement('div');
      title.className = 'qz-plugin-title';
      var name = document.createElement('span');
      name.textContent = item.entry.name + ' v' + item.entry.version;
      title.appendChild(name);
      title.appendChild(marketTag(item.trusted ? '发布者已信任' : '发布者未信任'));
      if (!item.signatureOk) title.appendChild(marketTag('签名无效'));

      var meta = document.createElement('div');
      meta.className = 'qz-plugin-meta';
      meta.textContent =
        (item.entry.description || '（无说明）') +
        ' · 指纹 ' + item.fingerprint +
        (item.signatureReason ? ' · ' + item.signatureReason : '');

      var acts = document.createElement('div');
      acts.className = 'qz-market-acts';
      if (!item.trusted) {
        var trust = document.createElement('button');
        trust.className = 'qz-mini';
        trust.textContent = '信任此发布者';
        trust.addEventListener('click', function () { void trustPublisher(item); });
        acts.appendChild(trust);
      }
      var install = document.createElement('button');
      install.className = 'qz-mini';
      install.textContent = '安装';
      install.addEventListener('click', function () { void installFromMarket(item); });
      acts.appendChild(install);

      row.appendChild(title);
      row.appendChild(meta);
      row.appendChild(acts);
      box.appendChild(row);
    });
  }

  async function trustPublisher(item) {
    try {
      var result = await api.marketTrust(item.entry.publisherKey, item.entry.name);
      if (!result || !result.ok) {
        setStatus('信任失败：' + ((result && result.errors) || []).join('；'));
        return;
      }
      setStatus('已信任发布者：' + result.fingerprint);
      if (state.marketUrl) await fetchMarket();
    } catch (err) {
      setStatus('信任失败：' + errText(err));
    }
  }

  async function installFromMarket(item) {
    if (!state.marketUrl) return;
    setStatus('安装中：' + item.entry.id);
    try {
      var result = await api.marketInstall(state.marketUrl, item.entry.id);
      if (!result || !result.ok) {
        setStatus('安装失败：' + ((result && result.errors) || []).join('；'));
        return;
      }
      renderPlugins(await api.pluginsList());
      // 刷新列表时不要覆盖「已安装」这条状态，否则用户看不到安装结果
      await fetchMarket(true);
      setStatus('已安装：' + result.id);
    } catch (err) {
      setStatus('安装失败：' + errText(err));
    }
  }

  // ── MCP：服务器状态 ──

  function renderMcp(view) {
    var box = $('qzMcpList');
    while (box.firstChild) box.removeChild(box.firstChild);
    var servers = (view && view.servers) || [];
    if (!servers.length) {
      var empty = document.createElement('div');
      empty.className = 'qz-plugin-empty';
      empty.textContent = '还没有可用的 MCP 服务器：点「打开 mcp.json」，按 docs/mcp.md 的格式加一台，再点「重新加载」。';
      box.appendChild(empty);
      return;
    }
    servers.forEach(function (server) {
      var row = document.createElement('div');
      row.className = 'qz-plugin-row';
      var main = document.createElement('div');
      main.className = 'qz-plugin-main';

      var title = document.createElement('div');
      title.className = 'qz-plugin-title';
      var name = document.createElement('span');
      name.textContent = server.id;
      var status = document.createElement('span');
      status.className = server.status === 'ready' ? '' : server.status === 'error' ? 'qz-plugin-bad' : 'qz-plugin-warn';
      status.textContent = '· ' + (server.disabled ? '已停用' : server.status === 'ready' ? '就绪（' + server.tools.length + ' 个工具）' : '启动失败');
      title.appendChild(name);
      title.appendChild(status);

      var meta = document.createElement('div');
      meta.className = 'qz-plugin-meta';
      var bits = [server.command];
      if (server.serverInfo && server.serverInfo.name) bits.push('服务：' + server.serverInfo.name + ' v' + server.serverInfo.version);
      if (server.error) bits.push(server.error);
      meta.textContent = bits.join(' · ');

      main.appendChild(title);
      main.appendChild(meta);
      row.appendChild(main);
      box.appendChild(row);
    });
  }

  async function refreshMcp() {
    try {
      renderMcp(await api.mcpServers());
    } catch (err) {
      var fail = document.createElement('div');
      fail.className = 'qz-plugin-empty';
      fail.textContent = '读取 MCP 状态失败：' + errText(err);
      $('qzMcpList').appendChild(fail);
    }
  }

  function bindEditor() {
    $('qzComplete').addEventListener('click', function () { void requestCompletion(); });
    $('qzStage').addEventListener('click', function () { void stageEditor(); });
    $('qzEditorClose').addEventListener('click', closeEditor);
    $('qzPreviewAccept').addEventListener('click', acceptPreview);
    $('qzPreviewDiscard').addEventListener('click', discardPreview);

    editorArea().addEventListener('keydown', function (event) {
      if (event.key === 'Tab' && state.preview) {
        event.preventDefault();
        acceptPreview();
        return;
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void requestCompletion();
        return;
      }
      if (event.key === 'Escape') {
        discardPreview();
      }
    });

    $('qzSymbolInput').addEventListener('input', function () {
      if (symbolTimer) clearTimeout(symbolTimer);
      symbolTimer = setTimeout(function () { void runSymbolSearch(); }, 250);
    });
  }

  function bindWorkspaceEvents() {
    // 工作区可能由别的入口打开（脚本 / 门禁 / 以后的会话恢复），收到广播就自己对齐
    api.onWorkspaceChanged(function (payload) {
      if (!payload || !payload.root) return;
      $('qzWorkspace').textContent = payload.root;
      renderTree(payload.tree || []);
      state.patches = [];
      state.selected.clear();
      renderPatches();
      closeEditor();
    });

    // 外部改了文件：节流后刷新树；正在编辑的文件被外部改动时说清风险，不偷偷覆盖
    var touchedTimer = null;
    api.onWorkspaceTouched(function (payload) {
      if (!payload || !payload.paths || !payload.paths.length) return;
      if (state.editorRel && payload.paths.indexOf(state.editorRel) >= 0) {
        $('qzEditorMode').textContent = '该文件已在外部被修改：保存会覆盖外部改动';
      }
      if (touchedTimer) return;
      touchedTimer = setTimeout(function () {
        touchedTimer = null;
        api.workspaceTree('.').then(function (tree) {
          renderTree(tree);
        }).catch(function () {
          // 树刷新失败不打扰用户，下一次变更会再试
        });
      }, 600);
    });
  }

  function bind() {
    $('qzOpen').addEventListener('click', function () { void chooseWorkspace(); });
    $('qzRefreshTree').addEventListener('click', function () {
      var active = $('qzWorkspace').textContent;
      if (!active || active === '未打开工作区') return;
      void (async function () {
        try {
          renderTree(await api.workspaceTree('.'));
        } catch (err) {
          appendNotice('error', String(err && err.message ? err.message : err));
        }
      })();
    });
    $('qzNewSession').addEventListener('click', function () { void newSession(); });
    // 团队工作台：第二个视图，独立窗口打开，不影响当前编码会话
    $('qzTeam').addEventListener('click', function () {
      void api.teamOpen().catch(function (err) {
        setStatus('打开团队工作台失败：' + String(err && err.message ? err.message : err));
      });
    });
    $('qzSend').addEventListener('click', function () { void send(); });
    $('qzStop').addEventListener('click', function () { void stop(); });
    $('qzAccept').addEventListener('click', function () { void acceptSelected(false); });
    $('qzAcceptAll').addEventListener('click', function () { void acceptSelected(true); });
    $('qzReject').addEventListener('click', function () { void rejectSelected(); });
    $('qzSettingsBtn').addEventListener('click', openSettings);
    $('qzVerify').addEventListener('click', function () { void runVerify(); });
    $('qzMarketFetch').addEventListener('click', function () { void fetchMarket(); });
    $('qzMcpOpen').addEventListener('click', function () {
      void (async function () {
        try {
          var result = await api.mcpOpenConfig();
          setStatus(result.error ? '打开 mcp.json 失败：' + result.error : '已打开：' + result.configFile);
        } catch (err) {
          setStatus('打开 mcp.json 失败：' + errText(err));
        }
      })();
    });
    $('qzMcpReload').addEventListener('click', function () {
      void (async function () {
        setStatus('重新加载 MCP…');
        try {
          var result = await api.mcpReload();
          renderMcp(result);
          var ready = (result.servers || []).filter(function (item) { return item.status === 'ready'; }).length;
          var errors = (result.errors || []).concat(result.skipped || []);
          setStatus('MCP：' + ready + ' 台就绪，工具 ' + result.toolCount + ' 个' + (errors.length ? '；' + errors.join('；') : ''));
        } catch (err) {
          setStatus('重新加载 MCP 失败：' + errText(err));
        }
      })();
    });
    api.onPluginsChanged(function () { void refreshPlugins(); });
    bindEditor();
    bindWorkspaceEvents();
    $('qzSettingsClose').addEventListener('click', closeSettings);
    $('qzSettingsSave').addEventListener('click', function () { void saveSettings(); });
    $('qzSettingsTest').addEventListener('click', function () { void testSettings(); });
    $('qzPluginsInstall').addEventListener('click', function () {
      void (async function () {
        try {
          var result = await api.pluginsPickInstall();
          if (!result || result.canceled) return;
          if (!result.ok) {
            setStatus('安装失败：' + (result.errors || []).join('；'));
            return;
          }
          renderPlugins(await api.pluginsList());
          setStatus('已安装插件：' + result.id);
        } catch (err) {
          setStatus('安装失败：' + errText(err));
        }
      })();
    });
    $('qzPluginsDir').addEventListener('click', function () {
      void (async function () {
        try {
          var result = await api.pluginsOpenDir();
          setStatus(result.error ? '打开插件目录失败：' + result.error : '插件目录：' + result.dir);
        } catch (err) {
          setStatus('打开插件目录失败：' + String(err && err.message ? err.message : err));
        }
      })();
    });
    $('qzInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void send();
      }
    });
    api.onRunEvent(onRunEvent);
  }

  async function boot() {
    bind();
    try {
      var info = await api.appInfo();
      if (!info.hasKey) appendNotice('info', '还没有配置模型：点右上角「设置」填 Base URL 与 API Key，或先在模型设置里「测试连接」。');
      if (info.workspace) $('qzWorkspace').textContent = info.workspace;
      await refreshSessions();
      var patches = await api.patchList();
      state.patches = patches;
      renderPatches();
      await refreshPlugins();
    } catch (err) {
      appendNotice('error', String(err && err.message ? err.message : err));
    }
  }

  void boot();
})();
