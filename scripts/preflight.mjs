/**
 * 打包/推送前置检查（preflight）
 *
 * 治的是今天真实踩到的两个坑：
 *   ① 打包 EPERM：release/win-unpacked/QuanFrame.exe 正被运行中的实例占用，
 *      electron-builder 跑到一半才失败，白等五分钟。
 *   ② 推送空转：github.com 解析到的地址不可达（api.github.com 却正常），
 *      git push 每次卡 21 秒后才报错，连试几次都一样。
 *
 * 用法：
 *   npm run preflight          全量检查
 *   npm run preflight:pack     只查打包条件（dist:app 之前会自动跑这个）
 *   npm run preflight:push     只查推送条件
 *
 * 退出码：0 = 可以继续；1 = 存在阻塞项（会打印可执行的建议）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const onlyPack = args.has('--pack');
const onlyPush = args.has('--push');
const doPack = onlyPack || (!onlyPack && !onlyPush);
const doPush = onlyPush || (!onlyPack && !onlyPush);

const blocking = [];
const warnings = [];

const ok = (text) => console.log(`  ✓ ${text}`);
const hintLines = (hint) => String(hint).split('\n').forEach((line) => console.log(`    → ${line}`));
const bad = (text, hint) => {
  console.log(`  ✗ ${text}`);
  if (hint) hintLines(hint);
  blocking.push(text);
};
const warn = (text, hint) => {
  console.log(`  ! ${text}`);
  if (hint) hintLines(hint);
  warnings.push(text);
};

function sh(cmd, cmdArgs, options = {}) {
  try {
    return { ok: true, out: execFileSync(cmd, cmdArgs, { encoding: 'utf8', windowsHide: true, ...options }).trim() };
  } catch (err) {
    return { ok: false, out: String(err.stdout || ''), error: err.message };
  }
}

/* ───────────── 打包条件 ───────────── */

function checkPack() {
  console.log('\n[打包] 进程占用');
  const list = sh('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='QuanFrame.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"]);
  let procs = [];
  if (list.ok && list.out && list.out !== 'null') {
    try {
      const parsed = JSON.parse(list.out);
      procs = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      procs = [];
    }
  }
  if (!procs.length) {
    ok('没有 QuanFrame.exe 在运行，release/win-unpacked 可覆盖');
  } else {
    const mine = procs.filter((p) => /--remote-debugging-port/.test(String(p.CommandLine || '')));
    const user = procs.filter((p) => !/--remote-debugging-port/.test(String(p.CommandLine || '')));
    const desc = procs.map((p) => `PID ${p.ProcessId}`).join(', ');
    if (user.length) {
      bad(`有 ${procs.length} 个实例占用 exe（${desc}），其中 ${user.length} 个看起来是手动启动的`, [
        '先确认不是正在使用的窗口，再关闭它们：',
        '  powershell -NoProfile -Command "Get-Process QuanFrame | Stop-Process"',
        '或者打包到别的目录：npx electron-builder --win portable --config.directories.output=release-tmp',
      ].join('\n'));
    } else {
      bad(`有 ${procs.length} 个调试实例占用 exe（${desc}），像是门禁/核验残留`, [
        '可直接结束：',
        '  powershell -NoProfile -Command "Get-Process QuanFrame | Stop-Process"',
      ].join('\n'));
    }
  }

  console.log('\n[打包] 磁盘与依赖');
  const root = process.cwd();
  const driveName = path.parse(root).root.replace(/[:\\/]/g, '');
  const free = (() => {
    // PowerShell 的 Get-PSDrive 要的是盘符本身（F），不能带冒号
    const r = sh('powershell', ['-NoProfile', '-Command', `(Get-PSDrive -Name '${driveName}').Free`]);
    return r.ok ? Number(r.out) : NaN;
  })();
  if (Number.isFinite(free)) {
    const gb = free / 1024 ** 3;
    if (gb < 1.5) bad(`磁盘剩余 ${gb.toFixed(2)}GB，打包 + 安装包至少要 1.5GB`, '清理 F 盘的临时目录（F:\\DevCache 或 release-* 旧产物）后重试');
    else ok(`磁盘剩余 ${gb.toFixed(1)}GB`);
  } else {
    warn('读不到磁盘剩余空间，跳过该项');
  }

  if (fs.existsSync(path.join(root, 'node_modules', 'electron-builder'))) ok('node_modules 与 electron-builder 就位');
  else bad('node_modules 里没有 electron-builder', '先执行 npm install');

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const model = path.join(root, 'assets', 'silero-vad', 'silero_vad.onnx');
  if (fs.existsSync(model)) ok(`语音检测模型随包就位（${(fs.statSync(model).size / 1024 / 1024).toFixed(1)}MB）`);
  else warn('assets/silero-vad/silero_vad.onnx 缺失', '智能切分会退回 ffmpeg 兜底，确认这是有意为之');
  const wasm = path.join(root, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm');
  if (fs.existsSync(wasm)) ok('wasm 推理运行时产物存在');
  else bad('缺 node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', 'npm install onnxruntime-web 后重试，否则安装包里的语音检测不可用');
  console.log(`  · 当前版本：${pkg.version}`);
}

/* ───────────── 推送条件 ───────────── */

function probe(host, ipOverride, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = https.request(
      {
        host: ipOverride || host,
        servername: host,
        port: 443,
        path: '/',
        method: 'HEAD',
        timeout: timeoutMs,
        headers: { Host: host, 'User-Agent': 'quanframe-preflight' },
      },
      (res) => {
        res.resume();
        resolve({ ok: true, status: res.statusCode, ms: Date.now() - started });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`超时 ${timeoutMs}ms`));
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message, ms: Date.now() - started }));
    req.end();
  });
}

async function checkPush() {
  console.log('\n[推送] 远端连通性');
  const gitHub = await probe('github.com');
  const api = await probe('api.github.com');
  // 今天实测可用的备用地址：直接指定 IP 时 github.com 是通的，说明是解析问题
  const byIp = gitHub.ok ? null : await probe('github.com', '140.82.121.4');

  if (gitHub.ok) {
    ok(`github.com 可达（${gitHub.status}，${gitHub.ms}ms）`);
  } else if (api.ok && byIp && byIp.ok) {
    bad(`github.com 不可达，但 api.github.com 正常、直连 140.82.121.4 也正常`, [
      '结论：不是断网，是 github.com 被解析到了不可用地址（DNS 污染）。三种办法：',
      '  1) 直接重试几次，解析有时会恢复（实测第 3 次成功过）',
      '  2) 在 C:\\Windows\\System32\\drivers\\etc\\hosts 增加一行：140.82.121.4 github.com（需管理员）',
      '  3) 若本机有代理，配置 git config --local http.proxy http://127.0.0.1:<端口>',
    ].join('\n'));
  } else if (api.ok) {
    bad('github.com 不可达（api.github.com 正常）', '可能有防火墙只放行部分域名；先换网络或代理再推');
  } else {
    bad('github.com 与 api.github.com 都不可达', '本机网络中断或代理未开启；恢复后再执行 git push');
  }

  if (gitHub.ok) {
    const ahead = sh('git', ['rev-list', '--count', 'engine/main..HEAD']);
    if (ahead.ok) {
      const count = Number(ahead.out);
      if (count > 0) ok(`本地领先 engine/main ${count} 个提交，可以推送`);
      else ok('本地与 engine/main 一致，无需推送');
    } else {
      warn('读不到本地与远端的差异（可能还没 fetch 过）', '先 git fetch engine main');
    }
  }

  console.log('\n[推送] 工作区');
  const status = sh('git', ['status', '--porcelain']);
  const lines = status.ok ? status.out.split('\n').filter(Boolean) : [];
  const ignored = lines.filter((line) => /scripts\/kd-/.test(line));
  const others = lines.filter((line) => !/scripts\/kd-/.test(line));
  if (!others.length) {
    const note = ignored.length ? `（另有 ${ignored.length} 个 scripts/kd-* 历史文件按约定不入库）` : '';
    ok(`工作区干净${note}`);
  } else {
    warn(`有 ${others.length} 个未提交改动`, others.slice(0, 5).map((line) => `  ${line}`).join('\n'));
  }
}

/* ───────────── 执行 ───────────── */

console.log(`全帧引擎 preflight${onlyPack ? '（仅打包）' : onlyPush ? '（仅推送）' : ''}`);
if (doPack) checkPack();
if (doPush) await checkPush();

console.log('');
if (blocking.length) {
  console.log(`阻塞项 ${blocking.length} 个，先处理后重试。`);
  process.exitCode = 1;
} else {
  console.log(`通过${warnings.length ? `（提醒 ${warnings.length} 条）` : ''}。`);
}
