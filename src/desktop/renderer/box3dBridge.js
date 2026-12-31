window.__qfPerf && window.__qfPerf.mark('start:box3dbridge');
/* 3D-BOX 请求桥（渲染层）
 *
 * 主进程发 op → 这里串行执行 QFrame3D.dispatch → 按 id 回传。
 * 串行的原因：AI 运镜与用户手动拖拽都在改同一份视角状态，并发执行会互相覆盖；
 * 排队保证「指令提交顺序 = 生效顺序」，回传结果也能对上各自那一刻的状态。
 *
 * 自动打开放在这一侧：用户按 Esc 关窗只有页面知道，主进程记账必然失真。
 */
(() => {
  const api = window.studio && window.studio.box3d;
  // 旧 preload 没有这个命名空间：静默退出，不影响画布
  if (!api || typeof api.onRequest !== 'function') return;

  /** 除 open / close 外的指令在窗口关闭时先自动打开，助手不用先手动点一次 */
  let chain = Promise.resolve();
  let queued = 0;
  let running = 0;
  let total = 0;

  /** 这些指令不需要场景：模型索引只读磁盘清单，不该为了查一次就开窗 */
  const NO_AUTO_OPEN = new Set(['open', 'close', 'model.list']);

  const view = () => document.getElementById('cv3DView');
  /**
   * 浮层显示 ≠ 渲染器在场：直接 dispatch('close')、上下文丢失等情况会让两者不同步。
   * 以渲染层状态为准，避免「看起来开着、其实指令全部落空」。
   */
  const isOpen = () => {
    if (!view() || !view().classList.contains('show')) return false;
    try {
      return Boolean(window.QFrame3D && window.QFrame3D.state && window.QFrame3D.state.open);
    } catch {
      return false;
    }
  };
  const rendererReady = () => Boolean(window.QFrame3D && typeof window.QFrame3D.dispatch === 'function');

  function stateOf() {
    try {
      return window.QFrame3D.state || {};
    } catch {
      return {};
    }
  }

  function errorOf(err) {
    return err && err.message ? err.message : String(err);
  }

  /** 走画布门面打开浮层：只有经过门面，视口才有布局尺寸、机位下拉才会刷新 */
  function openViaFacade() {
    const canvasApi = window.mcodexCanvas;
    if (canvasApi && typeof canvasApi.open3D === 'function') canvasApi.open3D();
    else window.QFrame3D.dispatch('open');
    return isOpen();
  }

  /** 指令执行前确保窗口打开；失败时给出可读原因，不假装成功 */
  function ensureOpen() {
    if (isOpen()) return { ok: true, reused: true };
    if (!openViaFacade()) return { ok: false, error: '3D-BOX 打开失败，请查看画布提示' };
    return { ok: true, reused: false };
  }

  async function run(op, params) {
    if (!rendererReady()) return { ok: false, error: '3D 渲染层未载入（box3d.bundle.js）' };
    if (!op) return { ok: false, error: '缺少 3D 操作名' };
    if (op === 'open') {
      return openViaFacade()
        ? { ok: true, ...stateOf() }
        : { ok: false, error: '3D-BOX 打开失败，请查看画布提示' };
    }
    if (op === 'close') {
      const canvasApi = window.mcodexCanvas;
      if (canvasApi && typeof canvasApi.close3D === 'function') canvasApi.close3D();
      else window.QFrame3D.dispatch('close');
      return isOpen() ? { ok: false, error: '3D-BOX 关闭失败' } : { ok: true, open: false };
    }
    let autoOpened = false;
    if (!isOpen() && !NO_AUTO_OPEN.has(op)) {
      const opened = ensureOpen();
      if (!opened.ok) return opened;
      autoOpened = !opened.reused;
    }
    const result = await window.QFrame3D.dispatch(op, params || {});
    const shaped = result && typeof result === 'object' ? result : { ok: Boolean(result) };
    return autoOpened ? { ...shaped, autoOpened: true } : shaped;
  }

  /**
   * 处理一条请求：永远返回 promise 且永不 reject。
   * 主进程只按 result.ok 分支，所以这里把异常也折成 { ok:false, error }。
   */
  function handle(payload) {
    const id = Number(payload && payload.id);
    const op = String((payload && payload.op) || '');
    const params = payload && payload.params && typeof payload.params === 'object' ? payload.params : {};
    queued += 1;
    total += 1;
    chain = chain.then(async () => {
      queued -= 1;
      running += 1;
      let result;
      try {
        // 建模指令可能是异步的（model.export 要把 GLB 交给主进程落盘）
        result = await run(op, params);
      } catch (err) {
        result = { ok: false, error: errorOf(err) };
        console.error('[box3d] 指令执行失败：', op, errorOf(err));
      } finally {
        running -= 1;
      }
      // id 不是有限数说明不是主进程发来的请求（例如页面内直接调用），原文不回传
      if (Number.isFinite(id)) {
        try {
          api.reply(id, result);
        } catch (err) {
          console.error('[box3d] 回传失败：', errorOf(err));
        }
      }
      return result;
    });
    return chain;
  }

  api.onRequest((payload) => {
    void handle(payload);
  });

  // 供画布与验证脚本读：handle 就是主进程走的那条路径
  window.mcodexBox3D = {
    handle,
    isOpen,
    ready: rendererReady,
    stats: () => ({ total, queued, running }),
  };
})();
window.__qfPerf && window.__qfPerf.mark('end:box3dbridge');
