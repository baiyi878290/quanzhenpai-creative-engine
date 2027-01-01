/* 撤销栈（B4）：条数上限 + 字节上限 + 内容去重。
   原来的写法是「数组 push，超过 60 条 shift()」，只限制条数不限制体积：
   大画布一次快照就可能几 MB，60 条叠起来能把渲染进程堆到几百 MB，越用越卡。
   这里两条线都守住：条数（默认 40）与估算字节（默认 8MB，按 JSON 字符数 ×2 计）。
   独立成文件的原因同 frame-batch.js：页面 CSP 是 script-src 'self'，内联脚本会被拒绝，
   同时这样门禁可以在 vm 里直接跑这份真实代码。 */
(() => {
  const DEFAULTS = { maxEntries: 40, maxBytes: 8 * 1024 * 1024 };

  /** 字节估算：JS 字符串按 UTF-16 计，1 字符 ≈ 2 字节；够用来防爆，不追求精确 */
  function sizeOf(snapshot) {
    return typeof snapshot === 'string' ? snapshot.length * 2 : 0;
  }

  function create(options = {}) {
    const maxEntries = Math.max(2, Number(options.maxEntries) || DEFAULTS.maxEntries);
    const maxBytes = Math.max(64 * 1024, Number(options.maxBytes) || DEFAULTS.maxBytes);
    return { list: [], index: -1, bytes: 0, maxEntries, maxBytes, dropped: 0 };
  }

  /** 撤销之后又产生新操作：丢弃前面的重做分支 */
  function dropRedoBranch(stack) {
    if (stack.index >= stack.list.length - 1) return;
    for (let i = stack.index + 1; i < stack.list.length; i += 1) stack.bytes -= sizeOf(stack.list[i]);
    stack.list.length = stack.index + 1;
  }

  /** 守两条线：先按条数、再按体积；永远保留当前条目，否则撤销会把自己删掉 */
  function enforce(stack) {
    while (stack.list.length > 1) {
      const overEntries = stack.list.length > stack.maxEntries;
      const overBytes = stack.bytes > stack.maxBytes;
      if (!overEntries && !overBytes) break;
      // 只能从最旧的一端丢，且当前指向的那条不丢
      if (stack.index <= 0) break;
      const removed = stack.list.shift();
      stack.bytes -= sizeOf(removed);
      stack.index -= 1;
      stack.dropped += 1;
    }
  }

  /** 压入一帧快照；内容与当前相同时不占条目（拖拽/点击常产生同样的状态） */
  function push(stack, snapshot) {
    if (typeof snapshot !== 'string' || !snapshot) return false;
    if (stack.list[stack.index] === snapshot) return false;
    dropRedoBranch(stack);
    stack.list.push(snapshot);
    stack.bytes += sizeOf(snapshot);
    stack.index = stack.list.length - 1;
    enforce(stack);
    return true;
  }

  /** 重置为单帧（打开另一个画布时用） */
  function reset(stack, snapshot) {
    stack.list = typeof snapshot === 'string' && snapshot ? [snapshot] : [];
    stack.index = stack.list.length - 1;
    stack.bytes = stack.list.reduce((total, item) => total + sizeOf(item), 0);
    stack.dropped = 0;
    return stack;
  }

  function current(stack) {
    return stack.index >= 0 && stack.index < stack.list.length ? stack.list[stack.index] : null;
  }

  function canUndo(stack) {
    return stack.index > 0;
  }

  function canRedo(stack) {
    return stack.index < stack.list.length - 1;
  }

  function undo(stack) {
    if (!canUndo(stack)) return null;
    stack.index -= 1;
    return stack.list[stack.index];
  }

  function redo(stack) {
    if (!canRedo(stack)) return null;
    stack.index += 1;
    return stack.list[stack.index];
  }

  function stats(stack) {
    return { entries: stack.list.length, index: stack.index, bytes: stack.bytes, dropped: stack.dropped };
  }

  window.qfHistory = { create, push, reset, current, undo, redo, canUndo, canRedo, stats, sizeOf };
})();
