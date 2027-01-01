/* 缩略图懒加载（B3）
   预设画廊一次会建上百张卡片，视频节点首帧、素材缩略图也各自带一张图；
   全部立刻开始解码，就是在首屏抢一条网络/解码队列，滚动时反而卡。
   这里统一入口：
   - 元素进入视口附近（rootMargin 300px）才开始加载；
   - 800ms 兜底：面板隐藏、元素还没挂进 DOM 时 IntersectionObserver 不会回调，
     兜底保证"最迟 800ms 一定开始加载"，不会出现永久空白；
   - 没有 IntersectionObserver 的环境直接加载，功能优先。
   独立外部脚本，因为页面 CSP 是 script-src 'self'，内联脚本会被拒绝执行。 */
(() => {
  const ROOT_MARGIN = '300px';
  const FALLBACK_MS = 800;

  let observer = null;
  // 用可替换的 WeakMap：clear() 时整体换新，已排队的 IntersectionObserver 回调就成了空操作，
  // 不会把图加载到已销毁的节点上
  let pending = new WeakMap();
  const timers = new Set();
  let loaded = 0;
  let deferred = 0;

  function ensureObserver() {
    if (observer || typeof IntersectionObserver !== 'function') return observer;
    observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        fire(entry.target);
      });
    }, { rootMargin: ROOT_MARGIN, threshold: 0 });
    return observer;
  }

  function fire(el) {
    const run = pending.get(el);
    pending.delete(el);
    if (observer) observer.unobserve(el);
    if (!run) return;
    loaded += 1;
    try {
      run();
    } catch (err) {
      // 单张图失败不影响其它卡片：交回调用方自己的失败回退链
      console.error('[lazy-thumbs] 加载回调失败', err);
    }
  }

  /**
   * 视口附近才执行 run（通常是给 img 设 src）。
   * @returns {boolean} 是否被延后（false = 已经立刻执行）
   */
  function observe(el, run, options = {}) {
    if (!el || typeof run !== 'function') return false;
    const io = ensureObserver();
    if (!io) {
      loaded += 1;
      run();
      return false;
    }
    pending.set(el, run);
    deferred += 1;
    io.observe(el);
    const timeout = Number(options.timeout === undefined ? FALLBACK_MS : options.timeout);
    if (timeout > 0 && typeof setTimeout === 'function') {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fire(el);
      }, timeout);
      timers.add(timer);
    }
    return true;
  }

  /** 便捷入口：给 <img> 设 src */
  function setSrc(el, src, options) {
    if (!el) return false;
    return observe(el, () => {
      el.src = src;
    }, options);
  }

  /** 切项目/清空画布时调用：断开所有观察并清掉兜底定时器，避免回调打到已销毁的节点上 */
  function clear() {
    if (observer) observer.disconnect();
    observer = null;
    pending = new WeakMap();
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();
  }

  function stats() {
    return { loaded, deferred, timers: timers.size };
  }

  window.qfThumbs = { observe, setSrc, clear, stats };
})();
