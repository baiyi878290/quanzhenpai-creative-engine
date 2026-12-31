/**
 * 桌面分级策略门禁（P2）
 *
 * 纯逻辑断言 + 一次真实工具的拦截验证（不注入任何输入）：
 *  1. 系统关键进程：读放行、写拒绝
 *  2. 敏感窗口：输入类拒绝、点击类按写操作放行
 *  3. 白名单：配置后白名单外进程被拒绝，白名单内放行
 *  4. 工具接线：computer_act 在策略拒绝时不执行动作，直接返回拦截文案
 *
 * 用法：npm run verify:desktop-policy
 */
import path from 'node:path';
import { DesktopControl } from '../src/desktop/desktopControl.ts';
import { DesktopPolicy } from '../src/desktop/desktopPolicy.ts';
import { createComputerTools } from '../src/tools/computer.ts';

const root = path.resolve(import.meta.dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const policy = new DesktopPolicy();

// 1. 系统关键进程
check('系统进程允许读', policy.evaluate('screen.capture', { process: 'lsass' }).allowed, policy.evaluate('screen.capture', { process: 'lsass' }).reason);
const lsassWrite = policy.evaluate('click', { process: 'lsass', title: 'Windows 安全' });
check('系统进程拒绝写', !lsassWrite.allowed && lsassWrite.risk === 'deny', lsassWrite.reason);
check('系统进程识别不区分大小写与 .exe', !policy.evaluate('type', { process: 'LSASS.EXE' }).allowed);

// 2. 敏感窗口
const bankType = policy.evaluate('type', { process: 'chrome', title: '招商银行个人网银 - 密码登录' });
check('敏感窗口拒绝输入', !bankType.allowed && bankType.risk === 'deny', bankType.reason);
const bankClick = policy.evaluate('click', { process: 'chrome', title: '招商银行个人网银' });
check('敏感窗口的点击仍按写操作处理', bankClick.allowed && bankClick.risk === 'write-low', bankClick.reason);
const pwdManager = policy.evaluate('set_value', { process: '1Password', title: '1Password' });
check('密码管理器拒绝写入', !pwdManager.allowed, pwdManager.reason);
const normalType = policy.evaluate('type', { process: 'notepad', title: '无标题 - 记事本' });
check('普通窗口输入放行', normalType.allowed && normalType.risk === 'write-low', normalType.reason);

// 3. 白名单
const strict = new DesktopPolicy({ allowAll: false, allowlist: ['notepad.exe', 'code'] });
check('白名单内放行（忽略 .exe 后缀）', strict.evaluate('click', { process: 'Notepad' }).allowed);
check('白名单内放行（code）', strict.evaluate('click', { process: 'Code' }).allowed);
const outside = strict.evaluate('click', { process: 'chrome', title: '普通网页' });
check('白名单外拒绝', !outside.allowed, outside.reason);
check('白名单不影响只读动作', strict.evaluate('window.list', { process: 'chrome' }).allowed);
check('配置名单后端建议 allowAll=false', new DesktopPolicy({ allowlist: ['notepad'], allowAll: false }).evaluate('click', { process: 'x' }).allowed === false);

// 4. 拒绝名单与高风险分级
const denyList = new DesktopPolicy({ denyProcesses: ['steam'] });
check('拒绝名单生效', !denyList.evaluate('click', { process: 'Steam' }).allowed, denyList.evaluate('click', { process: 'Steam' }).reason);
const highClose = policy.evaluate('close', { process: 'notepad', title: '文档.txt - 记事本' });
check('关窗属高风险且需确认', highClose.allowed && highClose.risk === 'write-high' && highClose.needsConfirmation, highClose.reason);
const systemHotkey = policy.evaluate('key', { process: 'notepad', keys: 'alt+f4' });
check('系统级组合键提升为高风险', systemHotkey.risk === 'write-high' && systemHotkey.needsConfirmation, systemHotkey.reason);
const normalHotkey = policy.evaluate('key', { process: 'notepad', keys: 'ctrl+s' });
check('普通组合键不升级', normalHotkey.risk === 'write-low', normalHotkey.reason);

// 5. 工具接线：策略拒绝时必须不执行动作
const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-policy-${Date.now()}`,
  // 这里测的是分级策略本身（含真实点击链路），用前台模式；后台静默的拦截另由 verify:desktop-bg 覆盖
  interactionMode: 'foreground',
});
try {
  const blockedTools = createComputerTools(control, new DesktopPolicy({ allowAll: false, allowlist: ['__none__'] }));
  const act = blockedTools.find((tool) => tool.schema.function.name === 'computer_act');
  const refused = await act.run({ actions: [{ type: 'click', x: 10, y: 10 }] }, {});
  check('computer_act 在策略拒绝时不执行动作', String(refused).includes('被拦截') && String(refused).includes('白名单'),
    String(refused).split('\n')[0].slice(0, 80));

  const openTools = createComputerTools(control, new DesktopPolicy());
  const actOpen = openTools.find((tool) => tool.schema.function.name === 'computer_act');
  const emptyActions = await actOpen.run({ actions: [] }, {});
  check('computer_act 空动作仍走参数校验', String(emptyActions).includes('actions 为空'), String(emptyActions).slice(0, 40));

  const appTool = openTools.find((tool) => tool.schema.function.name === 'computer_app');
  const listed = await appTool.run({ op: 'list' }, {});
  check('computer_app list 不受策略影响', typeof listed === 'string' && !listed.startsWith('失败'), String(listed).split('\n')[0].slice(0, 40));

  // 设置页接线：静态断言，防止卡片/通道/处理器三处漂移
  const fs = await import('node:fs');
  const html = fs.readFileSync(path.join(root, 'src', 'desktop', 'renderer', 'studio.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'src', 'desktop', 'renderer', 'studio.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'desktop', 'preload.ts'), 'utf8');
  const channels = fs.readFileSync(path.join(root, 'src', 'desktop', 'bridge', 'channels.ts'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'desktop', 'main.ts'), 'utf8');
  check('设置页有桌面权限卡片', ['sDeskMode', 'sDeskAllowlist', 'sDeskDeny', 'sDeskHotkey', 'sDeskSave', 'sDeskTrip', 'sDeskReset']
    .every((id) => html.includes(`id="${id}"`)));
  check('渲染层绑定了保存/急停/解除', ['paintDesktopPolicy', "op: 'save'", "op: 'trip'", "op: 'reset'"]
    .every((token) => renderer.includes(token)));
  check('preload 暴露 desktopPolicy', preload.includes('desktopPolicy:') && preload.includes('CH_IPC.settingsDesktopPolicy'));
  check('通道与主进程处理器已接线', channels.includes("settings:desktop-policy") && main.includes('ipcMain.handle(CH_IPC.settingsDesktopPolicy'));
  check('主进程会按设置重新注册热键', main.includes('function applyDesktopHotkey') && main.includes('applyDesktopHotkey();'));
} finally {
  control.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 无残留时非零退出，忽略 */
  }
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log(`失败项：${failed.map((item) => item.name).join('；')}`);
  process.exitCode = 1;
}
