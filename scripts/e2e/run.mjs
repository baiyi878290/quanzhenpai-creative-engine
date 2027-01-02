/**
 * 渲染层 E2E 门禁（卡片 7）
 *
 * 用 playwright-core 通过 CDP 附加到真实 Electron，点真实按钮、填真实表单，
 * 断言的不只是「界面有没有渲染」，而是「这一步有没有真的生效」。
 *
 * 5 条主链路：
 *   ① 接口配置：粘贴完整模型地址 → 保存 → 测试，必须给出明确结果（成功或可读失败）
 *   ② 画布：新建项目 → 加节点 → 删除节点，节点数必须真的增减
 *   ③ 分镜表：加一镜 → 改字段 → 落盘，重载后仍在（查磁盘上的 board.json，不查内存）
 *   ④ 素材缩略图：4K 图走 media:thumb 出小图且命中缓存，越界路径/非图片必须被拒
 *   ⑤ 导出：打开导出面板 → 无片段时点导出必须明确拒绝，不许静默失败
 *
 * 明确不覆盖（如实交代，别把它当成全量回归）：
 *   - 真实成片导出（需要素材与编码，本门禁只验入口与前置校验）
 *   - 任何依赖外部模型服务的成功路径（没有可用 Key，只验失败可读）
 *
 * 跑法：npm run e2e（先 npm run build:app）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createReporter, launchApp, sleep } from './harness.mjs';

const PROJECT_NAME = 'E2E 门禁项目';
const VISUAL_TEXT = 'E2E 画面描述：雨夜霓虹街道，主角逆光站立';

/** 等一个条件成立（页面内求值），超时抛错 */
async function waitFor(page, expression, options = {}) {
  const timeout = options.timeout ?? 15000;
  const label = options.label || expression;
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await page.evaluate(expression);
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(150);
  }
  throw new Error(`等待「${label}」超时（${timeout}ms），最后结果：${JSON.stringify(last)}`);
}

/** 侧栏切页（settings 是独立视图，不走 .page.active） */
async function gotoPage(page, id) {
  await page.click(`.nav-item[data-page="${id}"]`);
  await page.waitForSelector(`#page-${id}.active`, { timeout: 15000 });
}

/** 造一张真 4K PNG 当缩略图输入（ffmpeg 生成，失败则抛错而不是静默跳过） */
function make4kImage(target) {
  try {
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-f', 'lavfi',
      '-i', 'gradients=size=3840x2160:c0=0x0f2027:c1=0x2c5364:type=linear',
      '-frames:v', '1', target,
    ], { stdio: 'ignore', timeout: 60000 });
  } catch (err) {
    throw new Error(`生成 4K 测试图失败（需要 ffmpeg）：${err.message}`);
  }
  if (!fs.existsSync(target) || fs.statSync(target).size <= 0) throw new Error('4K 测试图没有生成出来');
  return fs.statSync(target).size;
}

const report = createReporter();
const app = await launchApp({ bootTimeoutMs: 90000 });

try {
  const { page } = app;

  // 渲染层未捕获异常：任何一条链路跑完都不许出现
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  /* ── 前置：新建并打开项目（后面三条链路都依赖它） ── */
  await gotoPage(page, 'projects');
  await page.click('#projNew');
  await page.waitForSelector('#askInput', { timeout: 10000 });
  await page.fill('#askInput', PROJECT_NAME);
  await page.click('#askOk');

  const projects = await waitFor(
    page,
    `(async () => {
      const list = await window.studio.projects();
      const hit = list.find((item) => item.name === ${JSON.stringify(PROJECT_NAME)});
      return hit ? hit.id : '';
    })()`,
    { label: '项目创建完成', timeout: 20000 },
  );
  const projectDir = path.join(app.dataDir, 'projects', projects);

  // 新建后应用会自动把项目打开到编辑器页，等它真正成为当前项目再继续
  await waitFor(
    page,
    `(() => { const cur = window.mcodexAssistantHost.getCurrentProject(); return cur && cur.id === ${JSON.stringify(projects)}; })()`,
    { label: '项目已打开为当前项目', timeout: 20000 },
  );

  /* ── ① 接口配置：粘贴完整模型地址 → 保存 → 测试 ── */
  await report.run('① 接口配置：粘贴完整地址 → 保存 → 测试有明确反馈', async () => {
    // 设置是独立弹窗（#modal.show 会盖住整页），进去后必须再关掉才能继续点侧栏
    await page.click('.nav-item[data-page="settings"]');
    await page.waitForSelector('#modal.modal.show', { timeout: 15000 });
    await page.click('button[data-settings-target="models"]');
    await page.waitForSelector('section[data-settings-page="models"].active', { timeout: 10000 });
    // 「模型接入」先选类型：对话模型子页里才有手改接口地址
    await page.click('button[data-models-enter="chat"]');
    await page.waitForSelector('#modelsDetail:not([hidden])', { timeout: 10000 });
    if (!(await page.locator('#sModelsAdvanced').evaluate((el) => el.open))) {
      await page.click('#sModelsAdvanced summary');
    }
    await page.waitForSelector('#sLlmBase', { state: 'visible', timeout: 10000 });

    // 用本机 9 端口：没有服务在监听，连通测试会立刻失败——正好验证「失败也要说清楚」
    await page.fill('#sLlmBase', 'http://127.0.0.1:9/v1');
    await page.fill('#sLlmModel', 'e2e-probe');
    await page.click('#sLlmSave');
    const savedMsg = await waitFor(
      page,
      `(() => { const el = document.querySelector('#sLlmMsg'); const t = el ? el.textContent.trim() : ''; return t.includes('已保存') ? t : ''; })()`,
      { label: '保存成功反馈', timeout: 20000 },
    );
    // 粘贴完整地址不能被拼成 //v1：这是上一轮修过的双斜杠问题，这里守住
    if (/\/\/v1/.test(savedMsg)) throw new Error(`地址被拼出双斜杠：${savedMsg}`);
    if (!savedMsg.includes('127.0.0.1:9/v1')) throw new Error(`保存反馈里没有完整地址：${savedMsg}`);

    await page.click('#sLlmTest');
    const testedMsg = await waitFor(
      page,
      `(() => {
        const el = document.querySelector('#sLlmMsg');
        const t = el ? el.textContent.trim() : '';
        return t && !t.includes('已保存') && !t.includes('测试中') ? t : '';
      })()`,
      { label: '连通测试反馈', timeout: 45000 },
    );
    if (testedMsg.replace(/^[✓✗]\s*/, '').length < 2) throw new Error(`测试只回了一个符号，没有原因：${testedMsg}`);

    await page.click('#sClose');
    await page.waitForSelector('#modal.modal.show', { state: 'detached', timeout: 10000 }).catch(() => {});
    return `保存：${savedMsg.slice(0, 34)}；测试：${testedMsg.slice(0, 44)}`;
  });

  /* ── ② 画布节点增删 ── */
  await report.run('② 画布：加节点 → 删除，节点数真的增减', async () => {
    await gotoPage(page, 'canvas');
    await waitFor(page, `!!window.mcodexCanvas`, { label: '画布模块加载', timeout: 20000 });
    // 侧栏切页不会自动 enter（openProjectToView 才会），这里显式进入，等价于用户从项目卡片进来
    await page.evaluate(() => window.mcodexCanvas.enter());
    await sleep(800);
    const before = await page.locator('.cv-node').count();

    await page.click('#cvAddText');
    await waitFor(page, `document.querySelectorAll('.cv-node').length === ${before + 1}`, {
      label: `节点数 ${before} → ${before + 1}`,
      timeout: 15000,
    });
    // 新增的文本节点会进入编辑态，先退出；删除走节点右键菜单（真实用户路径，不依赖快捷键焦点）
    await page.keyboard.press('Escape');
    const node = page.locator('.cv-node').last();
    await node.click({ button: 'right' });
    await page.waitForSelector('#cvMenu.show', { timeout: 10000 });
    await page.click('#cvMenu button[data-act="del"]');
    await waitFor(page, `document.querySelectorAll('.cv-node').length === ${before}`, {
      label: `删除后节点数回到 ${before}`,
      timeout: 15000,
    });
    return `节点 ${before} → ${before + 1} → ${before}`;
  });

  /* ── ③ 分镜表字段级修改 + 真实落盘 ── */
  await report.run('③ 分镜表：加一镜 → 改字段 → 落盘，重载后仍在', async () => {
    await gotoPage(page, 'board');
    await page.click('#boardAdd');
    // 空表也有一行占位（colSpan=9），必须等到真正 9 列的镜头行
    await waitFor(
      page,
      `(() => {
        const tr = document.querySelector('#boardTable tbody tr');
        return tr && tr.children.length >= 9;
      })()`,
      { label: '分镜表出现 1 个镜头行（9 列）', timeout: 15000 },
    );
    const cell = page.locator('#boardTable tbody tr').first().locator('td').nth(5);
    await cell.click();
    await cell.fill(VISUAL_TEXT);
    // scheduleBoardSave 是 800ms 防抖
    await sleep(1600);

    const boardFile = path.join(projectDir, 'board.json');
    if (!fs.existsSync(boardFile)) throw new Error(`分镜没有落盘：${boardFile} 不存在`);
    const rows = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
    if (!Array.isArray(rows) || !rows.length) throw new Error('board.json 是空的');
    if (rows[0].visual !== VISUAL_TEXT) throw new Error(`board.json 里的画面字段是「${rows[0].visual}」，不是刚填的内容`);

    // 重载页面后仍在：读的是磁盘，不是内存状态。
    // 重载不会自动恢复「当前项目」，所以先回项目页重新打开（这也是用户的真实路径）。
    await page.reload();
    await page.waitForSelector('.nav-item[data-page="home"]', { timeout: 30000 });
    await gotoPage(page, 'projects');
    const card = page.locator('#projGrid button.proj', { hasText: PROJECT_NAME }).first();
    await card.waitFor({ state: 'visible', timeout: 20000 });
    await card.click();
    await waitFor(
      page,
      `(() => { const cur = window.mcodexAssistantHost.getCurrentProject(); return cur && cur.id === ${JSON.stringify(projects)}; })()`,
      { label: '重载后重新打开项目', timeout: 20000 },
    );
    await gotoPage(page, 'board');
    await waitFor(
      page,
      `(() => {
        const tr = document.querySelector('#boardTable tbody tr');
        return tr && tr.children.length >= 9;
      })()`,
      { label: '重载后分镜表恢复出镜头行', timeout: 20000 },
    );
    const text = (await page.locator('#boardTable tbody tr').first().locator('td').nth(5).textContent()) || '';
    if (text.trim() !== VISUAL_TEXT) throw new Error(`重载后单元格是「${text.trim()}」`);
    return `落盘字段长度=${VISUAL_TEXT.length}，重载后一致`;
  });

  /* ── ④ 素材缩略图链路（本轮卡片 6 的界面级验证） ── */
  await report.run('④ 缩略图：4K 图出小图 + 命中缓存 + 越界/非图片被拒', async () => {
    const assetsDir = path.join(projectDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const source = path.join(assetsDir, 'e2e-4k.png');
    const sourceBytes = make4kImage(source);
    const fileUrl = `file:///${source.replace(/\\/g, '/')}`;

    const first = await page.evaluate(
      (payload) => window.studio.mediaThumb({ id: payload.id, file: payload.file, maxEdge: 640 }),
      { id: projects, file: fileUrl },
    );
    if (!first || !first.ok) throw new Error(`首次生成失败：${first && (first.code || first.error)}`);
    if (first.cached !== false) throw new Error('首次生成却报告命中缓存');
    if (!String(first.url || '').startsWith('file:///')) throw new Error(`返回的不是小图路径：${first.url}`);
    const thumbPath = String(first.url).replace(/^file:\/\/\//, '').replace(/\//g, path.sep);
    if (!fs.existsSync(thumbPath)) throw new Error('缩略图没有真正落盘');
    const thumbBytes = fs.statSync(thumbPath).size;
    if (thumbBytes >= sourceBytes) throw new Error(`缩略图 ${thumbBytes} 字节，没有比原图 ${sourceBytes} 更小`);

    const second = await page.evaluate(
      (payload) => window.studio.mediaThumb({ id: payload.id, file: payload.file, maxEdge: 640 }),
      { id: projects, file: fileUrl },
    );
    if (!second || !second.ok || second.cached !== true) throw new Error('第二次没有命中缓存');

    // 越界路径：项目目录外的图片必须被拒
    const outside = await page.evaluate(
      (payload) => window.studio.mediaThumb({ id: payload.id, file: payload.file }),
      { id: projects, file: 'file:///C:/Windows/Web/Wallpaper/Windows/img0.jpg' },
    );
    if (!outside || outside.ok || !/项目目录内/.test(String(outside.error || ''))) {
      throw new Error(`越界路径没有被拒：${JSON.stringify(outside)}`);
    }

    // 非图片：必须报不支持，而不是硬算出一张图
    const notImage = path.join(assetsDir, 'e2e-note.txt');
    fs.writeFileSync(notImage, 'x', 'utf8');
    const rejected = await page.evaluate(
      (payload) => window.studio.mediaThumb({ id: payload.id, file: payload.file }),
      { id: projects, file: `file:///${notImage.replace(/\\/g, '/')}` },
    );
    if (!rejected || rejected.ok) throw new Error('非图片文件被当成了可缩略图');
    if (!/不支持|图片/.test(String(rejected.error || ''))) throw new Error(`非图片的报错不可读：${rejected.error}`);

    return `原图 ${(sourceBytes / 1024).toFixed(0)}KB → 缩略图 ${(thumbBytes / 1024).toFixed(0)}KB，二次命中缓存`;
  });

  /* ── ⑤ 导出：面板可打开，无片段时必须明确拒绝 ── */
  await report.run('⑤ 导出：面板打开 + 无片段时明确拒绝（不静默）', async () => {
    await gotoPage(page, 'canvas');
    await page.evaluate(() => window.mcodexCanvas.enter());
    await sleep(500);
    await page.click('#cvTbMore');
    await page.waitForSelector('#cvMoreMenu.show', { timeout: 10000 });
    await page.click('#cvMoreMenu button[data-more="export"]');
    await page.waitForSelector('#cvExportPanel.show', { timeout: 10000 });

    const nodes = await page.locator('.cv-node').count();
    const listText = (await page.locator('#expList').textContent()) || '';
    if (nodes === 0 && !/没有图片或视频节点/.test(listText)) {
      throw new Error(`空画布没有提示：${listText.slice(0, 60)}`);
    }

    await page.click('#cvExportRun');
    const toast = await waitFor(
      page,
      `(() => { const el = document.querySelector('#toast'); const t = el ? el.textContent.trim() : ''; return t.includes('没有可导出的片段') || t.includes('先打开') ? t : ''; })()`,
      { label: '导出被明确拒绝', timeout: 15000 },
    );
    return `面板已开，${nodes} 个节点，提示：${toast.slice(0, 40)}`;
  });

  /* ── ⑥ 渲染层不能有未捕获异常 ── */
  await report.run('⑥ 全程无渲染层未捕获异常', async () => {
    if (pageErrors.length) throw new Error(`${pageErrors.length} 条：${pageErrors.slice(0, 3).join(' | ')}`);
    return '0 条';
  });
} finally {
  await app.close();
}

report.summary();
