/* UI 偏好读写：优先走主进程快照（window.studio.prefGet/prefSet），localStorage 仅作兜底。
   背景：file:// 源下 localStorage 首次访问在本机实测同步阻塞 5.6 秒（旧 profile 尤甚），
   导航折叠、面板宽度这类几 KB 的偏好不值得为它卡住首屏。 */
(function () {
  const bridge = window.studio;
  const hasBridge = !!(bridge && typeof bridge.prefGet === 'function' && typeof bridge.prefSet === 'function');

  function fallbackGet(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }
  function fallbackSet(key, value) {
    try { window.localStorage.setItem(key, String(value)); } catch { /* 兜底失败不影响功能 */ }
  }

  window.qfPrefs = {
    get(key) { return hasBridge ? bridge.prefGet(String(key)) : fallbackGet(key); },
    set(key, value) { if (hasBridge) bridge.prefSet(String(key), String(value)); else fallbackSet(key, value); },
  };
})();
