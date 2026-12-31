/**
 * 审计 / 回滚 / 急停 门禁（P2 剩余三项）
 *
 *  1. 审计：写操作落 JSONL，输入文本只留长度与哈希，不落原文
 *  2. 回滚：删除/移动后能用 runId 完整还原
 *  3. 急停：置位后写操作被拒、只读仍可用，reset 后恢复
 *
 * 全部在临时目录里做，不碰用户文件、不注入输入。
 * 用法：npm run verify:desktop-safety
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopAudit } from '../src/desktop/audit.ts';
import { FileRollback } from '../src/desktop/rollback.ts';
import { DesktopKillSwitch } from '../src/desktop/killSwitch.ts';
import { DesktopPolicy } from '../src/desktop/desktopPolicy.ts';
import { createComputerTools } from '../src/tools/computer.ts';
import { createFileTools } from '../src/tools/file.ts';
import { DesktopControl } from '../src/desktop/desktopControl.ts';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qframe-safety-'));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

// ---------- 1. 审计 ----------
const auditFile = path.join(tmp, 'desktop-audit.jsonl');
const audit = new DesktopAudit(auditFile);
audit.record({ action: 'type', risk: 'write-low', ok: true, textLength: 11, textHash: 'abc123', process: 'notepad' });
audit.record({ action: 'click', risk: 'deny', decision: 'deny', ok: false, note: '敏感窗口' });
const lines = audit.tail(5);
check('审计落盘为 JSONL', fs.existsSync(auditFile) && lines.length === 2, `${lines.length} 条`);
check('审计包含动作/风险/结果', lines[0]?.action === 'type' && lines[0]?.risk === 'write-low' && lines[0]?.ok === true, JSON.stringify(lines[0]).slice(0, 80));
check('审计不落输入原文', !JSON.stringify(lines).includes('QFRAME') && lines[0]?.textLength === 11 && lines[0]?.textHash === 'abc123',
  `textLength=${String(lines[0]?.textLength)} hash=${String(lines[0]?.textHash)}`);

// ---------- 2. 回滚 ----------
const workRoot = path.join(tmp, 'work');
fs.mkdirSync(path.join(workRoot, 'docs'), { recursive: true });
fs.writeFileSync(path.join(workRoot, 'docs', 'a.txt'), 'original-a', 'utf8');
fs.writeFileSync(path.join(workRoot, 'docs', 'b.txt'), 'original-b', 'utf8');
const rollback = new FileRollback(path.join(tmp, 'backups'));
const fileTools = createFileTools(rollback, audit);
const fileTool = fileTools[0];
const ctx = { root: workRoot };

const deleted = await fileTool.run({ op: 'delete', from: 'docs/a.txt' }, ctx);
const deletedRun = String(deleted).match(/(?:快照在|runId) ([a-z0-9-]+)/i)?.[1] ?? '';
check('删除后文件确实消失', !fs.existsSync(path.join(workRoot, 'docs', 'a.txt')), deleted.split('（')[0]);
check('删除返回可回滚的 runId', deletedRun.startsWith('run-'), deletedRun);

const moved = await fileTool.run({ op: 'move', from: 'docs/b.txt', to: 'docs/sub/b.txt' }, ctx);
const movedRun = String(moved).match(/runId ([a-z0-9-]+)/i)?.[1] ?? '';
check('移动生效', fs.existsSync(path.join(workRoot, 'docs', 'sub', 'b.txt')), moved.split('（')[0]);

const restoredDelete = await fileTool.run({ op: 'rollback', runId: deletedRun }, ctx);
check('回滚删除：内容完整还原', fs.existsSync(path.join(workRoot, 'docs', 'a.txt'))
  && fs.readFileSync(path.join(workRoot, 'docs', 'a.txt'), 'utf8') === 'original-a', String(restoredDelete).split('\n')[0]);

const restoredMove = await fileTool.run({ op: 'rollback', runId: movedRun }, ctx);
check('回滚移动：文件回到原位', fs.existsSync(path.join(workRoot, 'docs', 'b.txt'))
  && !fs.existsSync(path.join(workRoot, 'docs', 'sub', 'b.txt')), String(restoredMove).split('\n').join(' | ').slice(0, 200));

const escaped = await fileTool.run({ op: 'delete', from: '../../outside.txt' }, ctx);
check('越界路径被拒绝', String(escaped).includes('不在工作区'), String(escaped).slice(0, 40));

// ---------- 3. 急停 ----------
const killSwitch = new DesktopKillSwitch();
const control = new DesktopControl(path.join(root, 'scripts', 'desktop', 'desktop-control.ps1'), {
  mode: 'auto',
  hostPath: path.join(root, 'resources', 'native', 'QFrame.DesktopHost.exe'),
  pipeName: `qframe-safety-${Date.now()}`,
  // 急停验证要走到真实写动作才看得懂拒绝原因，用前台模式
  interactionMode: 'foreground',
});
try {
  const tools = createComputerTools(control, new DesktopPolicy(), { audit, killSwitch });
  const act = tools.find((tool) => tool.schema.function.name === 'computer_act');
  const app = tools.find((tool) => tool.schema.function.name === 'computer_app');

  killSwitch.trip('门禁测试');
  const blockedAct = await act.run({ actions: [{ type: 'click', x: 5, y: 5 }] }, {});
  check('急停后写操作被拒绝', String(blockedAct).includes('已急停'), String(blockedAct).slice(0, 50));
  const allowedRead = await app.run({ op: 'list' }, {});
  check('急停后只读仍可用', typeof allowedRead === 'string' && !allowedRead.includes('已急停'), String(allowedRead).split('\n')[0].slice(0, 40));
  const blockedApp = await app.run({ op: 'focus', hwnd: 1 }, {});
  check('急停后 app 写操作被拒绝', String(blockedApp).includes('已急停'), String(blockedApp).slice(0, 40));

  const reset = await app.run({ op: 'reset_killswitch' }, {});
  check('reset 后急停解除', killSwitch.tripped === false && String(reset).includes('已解除'), String(reset));

  // 看门狗：连续 3 次失败自动急停
  const watchdog = new DesktopKillSwitch();
  watchdog.noteResult(false);
  watchdog.noteResult(false);
  check('两次失败不触发看门狗', watchdog.tripped === false);
  watchdog.noteResult(false);
  check('连续三次失败触发看门狗', watchdog.tripped === true, watchdog.detail.reason);

  const killed = audit.tail(50).filter((item) => item.action === 'killswitch.reset');
  check('急停与恢复都进审计', killed.length >= 1, `${killed.length} 条`);
} finally {
  control.dispose();
  try {
    const { execFileSync } = await import('node:child_process');
    execFileSync('taskkill', ['/IM', 'QFrame.DesktopHost.exe', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 无残留时忽略 */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log(`失败项：${failed.map((item) => item.name).join('；')}`);
  process.exitCode = 1;
}
