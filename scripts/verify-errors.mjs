/**
 * 错误分类门禁（C2）
 *
 * 前 12 条跑 errors.ts 的真实逻辑：分类命中、优先级、原文不改写、重试判定、未命中落 unknown。
 * 后 3 条是静态断言：三个模块确实改用 errorText 取原文，没有继续各写一套。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyError, errorText, errorWithHint } from '../src/desktop/errors.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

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

check('errorText 覆盖 Error / 字符串 / 带 message 的对象 / 其他值', () => {
  assert.equal(errorText(new Error('炸了')), '炸了');
  assert.equal(errorText('直接是文本'), '直接是文本');
  assert.equal(errorText({ message: '对象里的消息' }), '对象里的消息');
  assert.equal(errorText(42), '42');
});

check('未配置类：不可重试，并给出设置页提示', () => {
  const hit = classifyError(new Error('音乐接口未配置：请先填写地址与密钥'));
  assert.equal(hit.code, 'not-configured');
  assert.equal(hit.retryable, false);
  assert.match(hit.hint, /设置/);
  assert.match(hit.message, /未配置/, 'message 必须是原文，不能被改写');
});

check('鉴权类优先于通用 HTTP：401 不给「重试就好」', () => {
  const hit = classifyError('HTTP 401：invalid api key');
  assert.equal(hit.code, 'unauthorized');
  assert.equal(hit.retryable, false);
});

check('限流类可重试，且不与 429 之外的状态码混淆', () => {
  assert.equal(classifyError('HTTP 429 Too Many Requests').code, 'rate-limit');
  assert.equal(classifyError('HTTP 429 Too Many Requests').retryable, true);
  assert.equal(classifyError('HTTP 500 Internal Server Error').code, 'http');
  assert.equal(classifyError('HTTP 500 Internal Server Error').retryable, true);
});

check('超时与网络类可重试', () => {
  assert.equal(classifyError('fetch failed: ETIMEDOUT').code, 'timeout');
  assert.equal(classifyError('connect ECONNREFUSED 127.0.0.1:8080').code, 'network');
  assert.equal(classifyError('connect ECONNREFUSED 127.0.0.1:8080').retryable, true);
});

check('校验类保留期望/实际值原文，并允许重下一次', () => {
  const hit = classifyError(new Error('校验不通过：期望 abc，实际 def（文件已删除）'));
  assert.equal(hit.code, 'checksum');
  assert.equal(hit.retryable, true);
  assert.match(hit.message, /期望 abc，实际 def/);
});

check('后台静默限制单独成一类，提示切前台', () => {
  const hit = classifyError('后台静默模式不允许 click（会抢占焦点）');
  assert.equal(hit.code, 'needs-foreground');
  assert.equal(hit.retryable, false);
  assert.match(hit.hint, /前台/);
});

check('解析失败不可重试（重试还是同一份坏数据）', () => {
  assert.equal(classifyError('接口返回的不是 JSON：<html>502</html>').code, 'parse');
  assert.equal(classifyError('接口返回的不是 JSON：<html>502</html>').retryable, false);
});

check('资源缺失单独成一类', () => {
  assert.equal(classifyError('发布 v0.50.0 缺少安装包（.exe）').code, 'not-found');
});

check('拿不准落 unknown，且不谎称可重试', () => {
  const hit = classifyError(new Error('某种没见过的奇怪错误'));
  assert.equal(hit.code, 'unknown');
  assert.equal(hit.retryable, false);
  assert.equal(hit.hint, '', 'unknown 不编造提示');
  assert.equal(hit.message, '某种没见过的奇怪错误');
});

check('errorWithHint 只在有提示时追加括号说明', () => {
  assert.match(errorWithHint('HTTP 429 限流'), /（.+）$/);
  assert.equal(errorWithHint(new Error('没见过的错误')), '没见过的错误');
});

check('分类结果结构完整（code / message / hint / retryable 四件套）', () => {
  const hit = classifyError(new Error('任意'));
  assert.deepEqual(Object.keys(hit).sort(), ['code', 'hint', 'message', 'retryable']);
  assert.equal(typeof hit.hint, 'string');
  assert.equal(typeof hit.retryable, 'boolean');
});

check('updater / audioProviders / desktopControl 都改用 errorText 取原文', () => {
  for (const rel of ['src/desktop/updater.ts', 'src/desktop/audioProviders.ts', 'src/desktop/desktopControl.ts']) {
    const src = read(rel);
    assert.match(src, /from '\.\/errors\.js'/, `${rel} 没有引入 errors.ts`);
    assert.ok(!/\(err as Error\)\.message/.test(src), `${rel} 仍在自己拼 err.message`);
  }
});

check('分类器不改写底层原文（三处原文仍保持各自口径）', () => {
  assert.match(read('src/desktop/updater.ts'), /校验不通过：期望/);
  assert.match(read('src/desktop/audioProviders.ts'), /音频下载失败 HTTP/);
  assert.match(read('src/desktop/desktopControl.ts'), /NEEDS_FOREGROUND/);
});

check('errors.ts 不依赖任何桌面模块（可独立测试）', () => {
  const src = read('src/desktop/errors.ts');
  assert.ok(!/from '\.\/(?!errors)/.test(src), 'errors.ts 不应反向依赖其它桌面模块');
  assert.ok(!/electron/.test(src), 'errors.ts 不应依赖 electron');
});

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
if (fail) process.exit(1);
