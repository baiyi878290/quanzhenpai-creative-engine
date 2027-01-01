/**
 * 示例插件入口。
 * 约定：导出 run(tool, args, ctx)，返回字符串（或可 JSON 化的对象）。
 * 这里跑在独立子进程里，拿不到主进程对象，ctx 只会有清单里声明允许的内容。
 */
exports.run = async function run(tool, args, ctx) {
  if (tool !== 'hello_world') {
    throw new Error('未知工具：' + tool);
  }
  const who = String((args && args.who) || '').trim() || '世界';
  const root = ctx && ctx.root ? ctx.root : '未提供（本插件声明 fs: none）';
  return '你好，' + who + '！来自插件 com.quanzai.hello；工作区：' + root;
};
