/**
 * 远程更新门禁：验证「本体 / 专家团」两条通道的判定逻辑。
 * 全程本地 mock，不联网、不落盘真实安装包；失败即非零退出。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkChannel,
  compareVersions,
  downloadVerified,
  normalizeReleases,
  parseVersion,
  readManifest,
} from '../src/desktop/updater.ts';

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

/* ── 1. 版本比较 ── */
check('0.50.0 高于 0.49.0', () => assert.ok(compareVersions('0.50.0', '0.49.0') > 0));
check('0.49.10 高于 0.49.9（按数字而非字符串）', () => assert.ok(compareVersions('0.49.10', '0.49.9') > 0));
check('0.50.0-beta.1 低于 0.50.0', () => assert.ok(compareVersions('0.50.0-beta.1', '0.50.0') < 0));
check('v 前缀与相等版本比较为 0', () => assert.equal(compareVersions('v0.49.0', '0.49.0'), 0));
check('非法版本号解析为 null', () => assert.equal(parseVersion('latest'), null));

/* ── 2. 发布列表收敛 ── */
const rawReleases = [
  {
    tag_name: 'v0.50.0',
    name: 'QuanFrame 0.50.0',
    body: '本体更新说明',
    draft: false,
    prerelease: false,
    published_at: '2027-01-01T10:00:00Z',
    assets: [
      { name: 'app-manifest.json', size: 200, browser_download_url: 'https://example.test/app-manifest.json' },
      { name: 'QuanFrame 0.50.0.exe', size: 90_000_000, browser_download_url: 'https://example.test/QuanFrame%200.50.0.exe' },
    ],
  },
  {
    tag_name: 'pack-v0.3.2',
    name: '专家团 0.3.2',
    body: '专家团更新说明',
    draft: false,
    prerelease: false,
    published_at: '2026-12-20T10:00:00Z',
    assets: [
      { name: 'pack-manifest.json', size: 120, browser_download_url: 'https://example.test/pack-manifest.json' },
      { name: 'pack-v0.3.2.zip', size: 2_000_000, browser_download_url: 'https://example.test/pack-v0.3.2.zip' },
    ],
  },
  { tag_name: 'v0.51.0-beta.1', name: 'beta', draft: false, prerelease: true, assets: [] },
  { tag_name: 'v9.9.9', name: 'draft', draft: true, prerelease: false, assets: [] },
];
const releases = normalizeReleases(rawReleases);

check('normalizeReleases 丢掉 web 端多余字段并保留资产地址', () => {
  assert.equal(releases.length, 4);
  assert.equal(releases[0].assets[1].url, 'https://example.test/QuanFrame%200.50.0.exe');
});
check('空/非法载荷不抛错', () => {
  assert.deepEqual(normalizeReleases(null), []);
  assert.deepEqual(normalizeReleases({}), []);
});

/* ── 3. manifest 解析 ── */
check('manifest 缺 version 视为无效', () => assert.equal(readManifest('{"notes":"x"}'), null));
check('manifest 非法 JSON 视为无效', () => assert.equal(readManifest('not json'), null));

const manifests = new Map([
  ['app-manifest.json', JSON.stringify({ version: '0.50.0', notes: '本体说明', file: 'QuanFrame 0.50.0.exe', sha256: 'A'.repeat(64) })],
  ['pack-manifest.json', JSON.stringify({ version: '0.3.2', notes: '专家团说明', file: 'pack-v0.3.2.zip', sha256: 'b'.repeat(64) })],
]);
const readAssetText = async (_entry, asset) => manifests.get(asset.name) ?? null;

/* ── 4. 本体通道 ── */
const appCheck = await checkChannel({ channel: 'app', currentVersion: '0.49.0', releases, readAssetText });
check('本体：manifest 版本优先于 tag', () => {
  assert.equal(appCheck.latestVersion, '0.50.0');
  assert.equal(appCheck.hasUpdate, true);
  assert.equal(appCheck.verified, true);
});
check('本体：资产按 manifest.file 精确命中而不是瞎捡第一个', () => {
  assert.equal(appCheck.asset.name, 'QuanFrame 0.50.0.exe');
  assert.equal(appCheck.asset.sha256, 'a'.repeat(64));
});

const appNoManifest = await checkChannel({
  channel: 'app',
  currentVersion: '0.49.0',
  releases: normalizeReleases([rawReleases[0]]).map((entry) => ({ ...entry, assets: [entry.assets[1]] })),
  readAssetText,
});
check('本体：发布没带 manifest 时回落到 tag + 第一个 exe，并标注未校验', () => {
  assert.equal(appNoManifest.latestVersion, '0.50.0');
  assert.equal(appNoManifest.verified, false);
  assert.match(appNoManifest.message, /未提供 sha256/);
});

const appUpToDate = await checkChannel({ channel: 'app', currentVersion: '0.50.0', releases, readAssetText });
check('本体：同版本不算更新', () => {
  assert.equal(appUpToDate.hasUpdate, false);
  assert.match(appUpToDate.message, /已是最新/);
});

const appMissingBinary = await checkChannel({
  channel: 'app',
  currentVersion: '0.49.0',
  releases: normalizeReleases([{ ...rawReleases[0], assets: [rawReleases[0].assets[0]] }]),
  readAssetText,
});
check('本体：有新版本但没挂 exe 时明确报错，不假装可更新', () => {
  assert.equal(appMissingBinary.ok, false);
  assert.match(appMissingBinary.error, /缺少安装包/);
});

const onlyPrerelease = await checkChannel({
  channel: 'app',
  currentVersion: '0.49.0',
  releases: normalizeReleases([rawReleases[2], rawReleases[3]]),
  readAssetText,
});
check('本体：草稿与预发布不参与更新判定', () => {
  assert.equal(onlyPrerelease.hasUpdate, false);
  assert.match(onlyPrerelease.message, /还没有可用的已发布版本/);
});

/* ── 5. 专家团通道 ── */
const packCheck = await checkChannel({ channel: 'pack', currentVersion: '0.3.1', releases, readAssetText });
check('专家团：挑带 pack manifest 的发布，不被「只发本体」的新 tag 挡住', () => {
  assert.equal(packCheck.latestVersion, '0.3.2');
  assert.equal(packCheck.hasUpdate, true);
  assert.equal(packCheck.asset.name, 'pack-v0.3.2.zip');
});

const packNoManifest = await checkChannel({
  channel: 'pack',
  currentVersion: '0.3.1',
  releases: normalizeReleases([rawReleases[0]]),
  readAssetText,
});
check('专家团：没有 pack 包时如实说明并保持当前版本', () => {
  assert.equal(packNoManifest.hasUpdate, false);
  assert.match(packNoManifest.message, /没有附带专家团包/);
});

const packCurrent = await checkChannel({ channel: 'pack', currentVersion: '0.3.2', releases, readAssetText });
check('两条通道各自判定，互不影响', () => {
  assert.equal(appCheck.hasUpdate, true);
  assert.equal(packCurrent.hasUpdate, false);
});

const packBrokenManifest = await checkChannel({
  channel: 'pack',
  currentVersion: '0.3.1',
  releases: normalizeReleases([rawReleases[1]]),
  readAssetText: async () => '{"notes":"缺版本号"}',
});
check('专家团：manifest 读不出内容时跳过，不改动当前专家团', () => {
  assert.equal(packBrokenManifest.hasUpdate, false);
  assert.match(packBrokenManifest.message, /manifest 读不出来/);
});

/* ── 6. 下载与校验 ── */
const tmpDir = path.join(process.cwd(), '.tmp-verify-updater');
fs.mkdirSync(tmpDir, { recursive: true });

async function runDownload(caseName, sha256, expected) {
  const dest = path.join(tmpDir, `case-${caseName}.bin`);
  const removed = [];
  let downloaded = false;
  const result = await downloadVerified(
    {
      download: async (url, target) => {
        downloaded = true;
        assert.equal(url, 'https://example.test/QuanFrame%200.50.0.exe');
        fs.writeFileSync(target, 'payload');
      },
      sha256: async () => sha256,
      remove: async (target) => { removed.push(target); fs.rmSync(target, { force: true }); },
    },
    { ...appCheck, asset: { ...appCheck.asset, sha256: expected } },
    dest,
  );
  return { result, removed, downloaded };
}

{
  const { result, downloaded } = await runDownload('match', 'a'.repeat(64), 'a'.repeat(64));
  check('校验值一致才判定安装包可用', () => {
    assert.equal(downloaded, true);
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
  });
}

{
  const { result, removed } = await runDownload('mismatch', 'c'.repeat(64), 'a'.repeat(64));
  check('校验不一致时删掉坏文件并原文报错', () => {
    assert.equal(result.ok, false);
    assert.match(result.error, /校验不通过：期望 aaaaaaaa/);
    assert.equal(removed.length, 1);
    assert.equal(fs.existsSync(removed[0]), false);
  });
}

{
  const { result } = await runDownload('nosha', 'a'.repeat(64), '');
  check('发布未给 sha256 时明确「无法校验」而不是假装校验通过', () => {
    assert.equal(result.ok, true);
    assert.equal(result.verified, false);
    assert.match(result.error, /无法证明文件完整性/);
  });
}

{
  const result = await downloadVerified(
    {
      download: async () => { throw new Error('HTTP 502：bad gateway'); },
      sha256: async () => '',
      remove: async () => undefined,
    },
    appCheck,
    path.join(tmpDir, 'unused.bin'),
  );
  check('下载失败原文透传', () => {
    assert.equal(result.ok, false);
    assert.match(result.error, /HTTP 502：bad gateway/);
  });
}

fs.rmSync(tmpDir, { recursive: true, force: true });

/* ── 7. 源码里不能有硬编码凭据 ── */
check('更新模块不含硬编码 GitHub token', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/desktop/updater.ts'), 'utf8');
  assert.equal(/gh[pousr]_[A-Za-z0-9]{16,}/.test(source), false);
  assert.equal(/github_pat_[A-Za-z0-9_]{20,}/.test(source), false);
});

console.log(`\nPASS ${pass} / FAIL ${fail}`);
if (fail > 0) process.exitCode = 1;
