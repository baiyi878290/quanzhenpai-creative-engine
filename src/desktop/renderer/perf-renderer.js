/* 首屏分段度量（必须走外部脚本：页面 CSP 是 script-src 'self'，内联脚本会被直接拒绝执行）。
   记录每段脚本开始执行的时间点，用来定位启动卡在哪一段。 */
(function () {
  const t0 = performance.now();
  window.__qfPerf = {
    t0,
    marks: [],
    mark(name) { this.marks.push([String(name), Math.round(performance.now() - t0)]); },
    flush() {
      const bridge = window.studio;
      if (!bridge || typeof bridge.perfMark !== 'function') return;
      this.marks
        .forEach(([name, at]) => { bridge.perfMark('phase:' + name + '@' + at).catch(() => undefined); });
    },
  };
  window.__qfPerf.mark('start:html');
  // 统一在 load 之后 flush：load 一定晚于所有同步脚本执行完，数据才完整
  window.addEventListener('load', () => {
    setTimeout(() => { window.__qfPerf.flush(); }, 0);
  });
})();
