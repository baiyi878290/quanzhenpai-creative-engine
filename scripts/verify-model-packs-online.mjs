/**
 * 能力包发布链门禁（S1 收尾）：验证「从 Release URL 下载 → 校验 → 解压 → 可被识别为已安装」
 * 这条真实路径，以及上传脚本的前置校验（不联网）。
 *
 * 下载链路不 mock：用 node:http 起本地服务当「Release」，真实走 fetch → sha256 → 落盘 → 解压。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { downloadPackZip, isPackInstalled, loadPackRegistry, packDir, packStates } from '../src/desktop/modelPacks.ts';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

const root = path.join(os.tmpdir(), `qf-packs-online-${Date.now()}`);
const dataDir = path.join(root, 'userData');
const staging = path.join(root, 'staging');
fs.mkdirSync(path.join(staging, 'faster-whisper-small'), { recursive: true });
fs.writeFileSync(path.join(staging, 'faster-whisper-small', 'config.json'), '{"model":"small"}\n', 'utf8');
fs.writeFileSync(path.join(staging, 'faster-whisper-small', 'model.bin'), Buffer.from('fake-model-bytes'), 'utf8');

// 用系统自带 Compress-Archive 产出一个真实的 zip（不引第三方库）
const zipPath = path.join(root, 'small-pack.zip');
execFileSync(
  'powershell',
  ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${staging}\\*' -DestinationPath '${zipPath}' -Force`],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
const zipBytes = fs.readFileSync(zipPath);
const zipSha = createHash('sha256').update(zipBytes).digest('hex');

// 本地「Release」服务：/ok.zip 正常、/bad.zip 内容被篡改、/missing.zip 404
const tampered = Buffer.from(zipBytes);
tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff;

const server = http.createServer((req, res) => {
  const url = (req.url || '').split('?')[0];
  if (url === '/ok.zip') {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(zipBytes.length) });
    res.end(zipBytes);
    return;
  }
  if (url === '/bad.zip') {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(tampered.length) });
    res.end(tampered);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const manifest = path.join(process.cwd(), 'assets', 'model-packs.json');
const packs = loadPackRegistry(manifest);
const asr = packs.find((pack) => pack.id === 'asr');
const asrDir = packDir(dataDir, 'asr');

try {
  await checkAsync('真实下载：2xx + sha256 一致 → 落盘且字节完全相同', async () => {
    const target = path.join(root, 'ok.zip');
    const progress = [];
    const outcome = await downloadPackZip({ ...asr, url: `${base}/ok.zip`, sha256: zipSha }, target, undefined, (info) => progress.push(info));
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.bytes, zipBytes.length);
    assert.deepEqual(fs.readFileSync(target), zipBytes);
    assert.ok(progress.length > 0, '应至少回调一次进度');
    assert.equal(progress[progress.length - 1].total, zipBytes.length, 'content-length 应被识别为总长');
  });

  await checkAsync('内容被篡改：校验不通过且不落盘', async () => {
    const target = path.join(root, 'bad.zip');
    const outcome = await downloadPackZip({ ...asr, url: `${base}/bad.zip`, sha256: zipSha }, target);
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /校验不通过/);
    assert.equal(fs.existsSync(target), false, '校验失败绝不能留下文件');
  });

  await checkAsync('URL 404：错误里带 HTTP 状态码', async () => {
    const outcome = await downloadPackZip({ ...asr, url: `${base}/missing.zip`, sha256: zipSha }, path.join(root, 'none.zip'));
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /HTTP 404/);
  });

  check('未装前 packStates 如实报未安装', () => {
    const state = packStates(dataDir, packs).find((item) => item.id === 'asr');
    assert.equal(state.installed, false);
  });

  check('解压到 packDir 后 isPackInstalled 变为 true（安装完成的判定口径）', () => {
    fs.mkdirSync(asrDir, { recursive: true });
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${asrDir}' -Force`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    assert.equal(isPackInstalled(dataDir, asr), true);
    assert.ok(fs.existsSync(path.join(asrDir, 'faster-whisper-small', 'model.bin')), '解压后应有模型文件');
    assert.equal(packStates(dataDir, packs).find((item) => item.id === 'asr').installed, true);
  });

  // ── 上传脚本：只跑 dry-run，验证前置校验是否真的拦得住 ──
  const runUpload = (extra = []) =>
    execFileSync(process.execPath, [path.join('scripts', 'upload-packs.mjs'), '--dry-run', ...extra], {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  check('上传前置校验：清单里三个包都能对上产物的 sha256', () => {
    const output = runUpload();
    assert.match(output, /完成 3 个，失败 0 个/, output);
    for (const pack of packs) assert.ok(output.includes(pack.file), `输出里应提到 ${pack.file}`);
  });

  check('上传前置校验：--only 只处理一个包', () => {
    const output = runUpload(['--only=ort']);
    assert.match(output, /完成 1 个，失败 0 个/, output);
  });

  check('上传前置校验：清单 sha256 被改动时拒绝上传', () => {
    const copy = path.join(root, 'bad-manifest.json');
    const doctored = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    doctored.packs[0].sha256 = 'deadbeef'.repeat(8);
    fs.writeFileSync(copy, JSON.stringify(doctored), 'utf8');
    // 用临时工作目录跑，避免动到真清单
    const workDir = path.join(root, 'upload-work');
    fs.mkdirSync(path.join(workDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(workDir, 'release', 'packs'), { recursive: true });
    fs.mkdirSync(path.join(workDir, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join('scripts', 'upload-packs.mjs'), path.join(workDir, 'scripts', 'upload-packs.mjs'));
    fs.copyFileSync(copy, path.join(workDir, 'assets', 'model-packs.json'));
    for (const pack of doctored.packs) {
      const src = path.join('release', 'packs', pack.file);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(workDir, 'release', 'packs', pack.file));
    }
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [path.join('scripts', 'upload-packs.mjs'), '--dry-run'], {
        cwd: workDir,
        encoding: 'utf8',
        env: { ...process.env, GH_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      status = err.status ?? 1;
      stderr = String(err.stderr || '');
    }
    assert.equal(status, 1, 'sha256 不一致时退出码应为 1');
    assert.match(stderr, /sha256 与清单不一致/, stderr);
  });

  check('上传前置校验：无 token 时真上传会明确拒绝（不假装成功）', () => {
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [path.join('scripts', 'upload-packs.mjs'), '--only=ort'], {
        encoding: 'utf8',
        env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      status = err.status ?? 1;
      stderr = String(err.stderr || '');
    }
    assert.equal(status, 1, '没有凭据时不应返回 0');
    assert.match(stderr, /缺少 GH_TOKEN/, stderr);
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // 占用中交给系统
  }
}

console.log(`\nPASS ${pass} / FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
