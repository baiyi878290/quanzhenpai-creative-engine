/* 交互帧合并（S3）：把「一帧只需要算一次」的重活按 key 合并进同一个 requestAnimationFrame。
   指针/滚轮事件的频率远高于刷新率（触控板可达 1000Hz），每来一个事件就整层重建
   （连线 SVG 全量重建、分组框、小地图 canvas 重绘）等于把同一帧的预算重复花在同一份结果上。
   规则：同 key 的多次调度只保留最后一次；不同 key 各自执行；
   执行顺序按首次调度先后（Map 保序），因此「先改视图再改节点」这类依赖不会被颠倒。
   独立成文件而不是内联脚本：页面 CSP 为 script-src 'self'，内联脚本会被拒绝执行。 */
(() => {
  const tasks = new Map();
  let raf = 0;

  function flush() {
    raf = 0;
    if (!tasks.size) return;
    // 先摘出再执行：任务内部再次 schedule 时属于下一帧，不会被本帧重复执行
    const pending = [...tasks.values()];
    tasks.clear();
    pending.forEach((task) => {
      try {
        task();
      } catch (err) {
        console.error('[frame-batch] 帧任务失败', err);
      }
    });
  }

  function schedule(key, task) {
    if (typeof task !== 'function') return;
    tasks.set(key, task);
    if (raf) return;
    raf = requestAnimationFrame(flush);
  }

  window.qfFrame = {
    schedule,
    flush,
    /** 待执行的任务 key，按执行顺序排列 */
    pending: () => [...tasks.keys()],
    /** 是否有任务等待下一帧 */
    busy: () => tasks.size > 0,
  };
})();
