/**
 * 应用适配器门禁（P3）
 *
 * 只做无副作用校验：加载、列表、describe 展开、参数缺失报错、probe 不匹配拒绝。
 * 不执行任何真实界面动作（run 的成功路径需要真实应用配合，另有人工验证）。
 *
 * 用法：npm run verify:desktop-flow
 */
import fs from 'node:fs';
import path from 'node:path';
import { AdapterRegistry } from '../src/desktop/adapters.ts';
import { createFlowTools } from '../src/tools/flow.ts';
import { DesktopPolicy } from '../src/desktop/desktopPolicy.ts';
import { DesktopControl } from '../src/desktop/desktopControl.ts';

const root = path.resolve(import.meta.dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const registry = new AdapterRegistry(path.join(root, 'adapters'));
registry.load();
const list = registry.list();
check('适配器目录可加载', list.length >= 2, list.map((item) => item.id).join(','));
check('加载无告警', registry.loadErrors().length === 0, registry.loadErrors().join('；'));

const notepad = registry.get('notepad');
check('记事本适配器声明了写入动作', Boolean(notepad?.actions.write_text), Object.keys(notepad?.actions ?? {}).join(','));
check('按进程名可反查适配器', registry.matchTarget('Notepad.exe', '无标题 - 记事本')?.id === 'notepad',
  String(registry.matchTarget('Notepad', '')?.id));
check('按进程名反查资源管理器（它的标题是文件夹名，不能靠标题匹配）',
  registry.matchTarget('explorer.exe', 'C:\\Downloads')?.id === 'explorer',
  String(registry.matchTarget('explorer.exe', 'C:\\Downloads')?.id));
check('资源管理器适配器用进程探测', (registry.get('explorer')?.probe?.process ?? []).includes('explorer'),
  JSON.stringify(registry.get('explorer')?.probe ?? {}));
check('记事本适配器用进程探测（标题随系统语言变化）',
  (registry.get('notepad')?.probe?.process ?? []).includes('notepad'), JSON.stringify(registry.get('notepad')?.probe ?? {}));
check('写入动作首步按 role 定位文档区', Boolean(registry.get('notepad')?.actions.write_text.steps[0]?.find?.role),
  JSON.stringify(registry.get('notepad')?.actions.write_text.steps[0] ?? {}));
check('新建文件夹前先聚焦列表视图（否则 ctrl+shift+n 被地址栏吃掉）',
  registry.get('explorer')?.actions.new_folder.steps[0]?.find?.automationId === 'listview',
  JSON.stringify(registry.get('explorer')?.actions.new_folder.steps[0] ?? {}));
check('地址栏跳转先全选再输入（避免路径拼接）',
  (registry.get('explorer')?.actions.open_path.steps ?? []).some((step) => step.keys === 'ctrl+a'),
  JSON.stringify((registry.get('explorer')?.actions.open_path.steps ?? []).map((step) => step.keys ?? step.type)));

// describe 展开：占位符必须被替换，且不允许把 {{text}} 原样留下
const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-flow-${Date.now()}`,
});
try {
  const flowTools = createFlowTools(control, registry, { policy: new DesktopPolicy() });
  const flow = flowTools[0];

  const listed = await flow.run({ op: 'list' }, {});
  check('list 输出适配器与动作', String(listed).includes('notepad') && String(listed).includes('write_text'), String(listed).split('\n')[0].slice(0, 60));

  const described = await flow.run({ op: 'describe', adapter: 'notepad', action: 'write_text', params: { text: '你好，全帧引擎' } }, {});
  check('describe 展开步骤并替换占位符', String(described).includes('你好，全帧引擎') && !String(described).includes('{{text}}'),
    String(described).split('\n')[0]);

  const missing = await flow.run({ op: 'describe', adapter: 'notepad', action: 'write_text', params: {} }, {});
  check('缺参数时明确报错', String(missing).includes('缺少必填参数'), String(missing).slice(0, 40));

  const unknown = await flow.run({ op: 'run', adapter: 'nope', action: 'x' }, {});
  check('未知适配器报错并列出可用项', String(unknown).includes('没有适配器') && String(unknown).includes('notepad'), String(unknown).slice(0, 60));

  // probe 不匹配：当前前台窗口不是记事本时必须拒绝，不执行任何步骤
  const info = await control.run('sys.info');
  const foregroundTitle = String(info.foreground?.title ?? '');
  const refused = await flow.run({ op: 'run', adapter: 'notepad', action: 'write_text', params: { text: 'SHOULD-NOT-TYPE' } }, {});
  check('probe 不匹配时拒绝执行',
    foregroundTitle.includes('记事本') || foregroundTitle.includes('Notepad') ? String(refused).startsWith('适配器') : String(refused).includes('已拒绝执行'),
    `${foregroundTitle.slice(0, 24)} → ${String(refused).split('\n').join(' | ').slice(0, 90)}`);

  // 适配器文件必须是合法 JSON（打包前就能发现坏文件）
  const files = fs.readdirSync(path.join(root, 'adapters')).filter((name) => name.endsWith('.json'));
  let invalid = 0;
  for (const file of files) {
    try {
      JSON.parse(fs.readFileSync(path.join(root, 'adapters', file), 'utf8'));
    } catch {
      invalid += 1;
    }
  }
  check('适配器文件都是合法 JSON', invalid === 0, `${files.length} 个文件`);
} finally {
  control.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 无残留时忽略 */
  }
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log(`失败项：${failed.map((item) => item.name).join('；')}`);
  process.exitCode = 1;
}
