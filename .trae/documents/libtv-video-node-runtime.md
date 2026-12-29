# 视频节点能力增强（对标 LibTV 视频节点）

## 一、目标与范围

对画布 `type: 'video'` 节点做整体增强，覆盖：**视频源解析、多格式适配、生成流式进度、完整自定义播放控制、错误处理与降级、向后兼容、CDP 端到端测试、优化说明文档**。

已确认的三项决策：
1. 范围 = 视频节点整体（节点播放器 + 卡片参数与命令体系）
2. 播放控制 = 完整自定义控制条（替代浏览器原生 `controls`）
3. 测试形式 = `scripts/verify-video-node.mjs` CDP 端到端脚本

不改动：图片/文本/音频等其他节点、LibTV 相关会员与云端能力、ComfyUI 工作流内部逻辑。

## 二、现状分析（已核实）

| 能力 | 现状 | 位置 |
| --- | --- | --- |
| 视频渲染 | 有 `node.src` 时挂原生 `<video controls>` + 一个播放遮罩 | `canvas.js` L2867-L2891 |
| 播放遮罩 | 点击后 `hidden`，播放结束/暂停不复位 | 同上 |
| 尺寸适配 | `loadedmetadata` 只记录节点尺寸，不按视频比例调整 | L2872-L2875 |
| 无视频时 | 显示「尝试：首尾帧生成视频 / 首帧生成视频」入口 | L2893-L2917 |
| 生成链路 | 串行 `count` 循环 → `api.videoGenerate` → 成功后建节点 | `canvas.js` L3756-L3866 |
| 主进程生成 | 建任务 + 每 5s 轮询 + 10 分钟上限 + 写 `exports/video-*.mp4` | `main.ts` L2689-L2760+ |
| 进度反馈 | 无（只有「正在生成 1/2…」文本），无取消 | `canvas.js` L3798 |
| 失败处理 | 仅记录 `firstError` 最后 toast，无重试 | L3863-L3865 |
| 格式 | 播放依赖 Chromium；ComfyUI 允许 `mp4/webm/gif/mov/mkv` | `canvas.js` L3839 |
| 文件识别 | `VIDEO_FILE_SRC_RE = /\.(mp4|mov|webm|mkv|avi|m4v)$/i` | L1491 |
| 打开外部 | 主进程已有 `shell.openPath`（`payload.which === 'path'`） | `main.ts` L672 |
| 另存为 | **无** `showSaveDialog` | — |
| 资源面板 | 已有视频识别与缩略图 | L6728、L6975、L7437-L7455 |
| 测试 | 仓库无测试目录，历史验证走 `%TEMP%` 下的 CDP 脚本 | — |

## 三、改动清单

### 1）`src/desktop/renderer/canvas.js` —— 视频节点数据与播放器

**1.1 新增可选字段（旧数据零迁移，缺省即默认值）**

```js
// 在视频节点创建处（L2696-L2728）与 normalizeVideoNode 中补齐
node.srcKind   // 'file' | 'url'，默认按 /^https?:/ 推断
node.poster    // 封面地址（首帧缩略 / 生成首帧），缺省用首帧引用
node.fps       // 逐帧步长，默认 24
node.videoMeta // { w, h, duration, size, mime } 播放后写入
node.playback  // { muted, loop, rate, volume } 记住用户上次偏好
node.genState  // { stage, percent, message, taskId, startedAt } 生成中临时态
node.genError  // 上次失败原因（字符串）
```

新增 `normalizeVideoNode(node)`：为该节点所有新字段填默认值，在 `enter()` 载入 canvas.json 时对所有 video 节点调用一次（不进 undo 历史，与既有 `videoGen → video` 迁移同处）。

**1.2 重写 `videoNodePreview(node)` 的播放器分支**

- `<video playsinline preload="metadata">`，移除 `controls`。
- 尺寸：`loadedmetadata` 后按 `videoMeta` 比例调整节点高度（宽固定取 `cv.sizes` 当前宽），写入 `node.videoMeta`，调用 `drawEdges()` + `positionEditorCards()`。
- 默认态：显示 `poster`（无 poster 用节点渐变占位）+ 大播放三角遮罩。
- 交互：单击视频 = 播放/暂停；双击 = 全屏；鼠标移入 800ms 内控制条常显，移出 1.6s 后自动隐藏（暂停/结束时常显）。
- 播放结束：`loop=false` 时恢复遮罩；`loop=true` 时继续。

**1.3 新增自定义控制条 `.cv-vid-bar`**（在 `videoNodePreview` 内构建，事件绑定到 node）

| 控件 | 行为 |
| --- | --- |
| 播放/暂停 | `video.play()/pause()`，图标切换 |
| 进度条 | `input[type=range]` + 缓冲层；`input` 时 seek，拖动中暂停 `timeupdate` 回写 |
| 时间码 | `mm:ss / mm:ss` |
| 音量 | 静音按钮 + 悬浮滑块（0~1），写回 `node.playback.volume/muted` |
| 循环 | 切换 `video.loop`，写回 `node.playback.loop` |
| 倍速 | 循环 0.5 → 1 → 1.5 → 2，写回 `rate` |
| 逐帧 | `±1/node.fps` 秒（Shift 键 ±10 帧），暂停态生效 |
| 全屏 | `video.requestFullscreen()` |
| 另存为 | `api.mediaSaveAs({ file: node.src 的本地路径 })` |

控制条所有事件 `stopPropagation()`，避免触发节点拖拽与画布平移。

**1.4 新增格式适配 `videoSourceInfo(node)`**

```js
// 扩展名 → mime；gif 走图片分支
const VIDEO_MIME = { mp4:'video/mp4', m4v:'video/mp4', webm:'video/webm',
  mov:'video/quicktime', mkv:'video/x-matroska', avi:'video/x-msvideo' };
```

- `gif` → `<img>` 直接展示，不出控制条。
- 其余用 `document.createElement('video').canPlayType(mime)` 判定：
  - `probably` / `maybe` → 正常播放器
  - `''` 或播放触发 `error` → 降级卡：显示 `poster`（无则渐变）+ 文案「此格式（mkv）无法在应用内播放」+ 两个按钮「用系统播放器打开」（`api.openPath`）与「在文件夹中显示」。
- 播放 `error` 事件（解码失败/文件缺失）→ 同一降级卡，文案区分「文件不存在或已移动」/「解码失败」。

**1.5 生成链路增强 `runVideoGenerator`**

- 订阅进度：`const off = api.onVideoProgress((p) => …)`；`p.id === node.id` 时更新 `node.genState = p`，刷新状态行（`stage` 文案映射：`queued 排队中` / `running 生成中` / `downloading 下载中` / `done 完成`）+ 节点内细进度条（`--p` 变量），按钮文案 `生成中 42%`；结束时 `off()`。
- 单任务重试：`maxRetry = 1`，失败后 `await sleep(1500)` 重试一次；两次都失败写入 `node.genError` 并在状态行显示「失败：<原因>」，卡片出现「重试」按钮（复用同参数）。
- 取消：生成中按钮变「取消」，点击 `api.videoCancel(node.id)`；循环每步检查 `cv.running.has(node.id)` 的 aborted 标记，取消后保留已产出结果并 toast「已取消」。
- 超时：主进程 10 分钟上限透传为错误 `任务超时（10 分钟）`，不再吞掉成「未知错误」。

### 2）`src/desktop/renderer/canvas.js` —— 视频编辑卡片

- 状态行下方新增**进度条**（`.cv-vid-progress`，宽 100%，`--p` 驱动），生成中可见。
- 有 `node.src` 时，卡片顶部新增**视频信息行**：`1920×1080 · 00:10 · 8.4MB · mp4`，右侧「另存为」「用系统播放器打开」小按钮。
- 生成失败时展示错误条 + 「重试」按钮（调用 `runVideoGenerator` 同参数）。
- 命令/参数非法值给出就地校验（现有 `VIDEO_MODES` / `VIDEO_RESOLUTIONS` L958-L963 不变，仅把越界值提示从 toast 改为状态行内联提示，避免刷屏）。
- 卡片字段读写全部沿用现有键名（`prompt/ratio/duration/resolution/count/mode/engine/model/style/color/comp/rhythm/camera/move/workflow/frameRefIds`），不新增参数项。

### 3）`src/desktop/renderer/studio.html` —— 样式

新增（命名沿用 `.cv-vid-*`）：

```css
.cv-vid-bar            /* 控制条容器：绝对定位底部、渐变遮罩、hover 显隐 */
.cv-vid-bar button     /* 32px 图标按钮 */
.cv-vid-seek           /* 进度条：4px 轨道 + 缓冲层 + 白色播放头 */
.cv-vid-time           /* 时间码 11px 等宽 */
.cv-vid-vol            /* 音量悬浮滑块 */
.cv-vid-fallback       /* 降级卡：居中图标 + 文案 + 两个按钮 */
.cv-vid-progress       /* 卡片内细进度条 */
.cv-vid-info           /* 卡片视频信息行 */
```

不修改现有 `.cv-vid-preview` / `.cv-vid-play` / `.cv-vid-try` 尺寸，避免影响无视频态。

### 3.1）UI 美化方案（视觉规格，全部可量化）

**3.1.1 设计基调**

- 沿用现有深色影院风：底 `#0d0e10`、卡片 `#1d1e21`、金色强调 `#c9a94e`、金色主按钮底 `#2a2519`。
- 统一尺寸令牌：节点圆角 `10px`、卡片圆角 `16px`、控件圆角 `8px`、控制条高 `34px`、按钮高 `28~30px`。
- 统一过渡：`120ms`（hover）/ `180ms`（按钮与遮罩）/ `300ms`（进度条）/ `160ms`（卡片入场），缓动 `cubic-bezier(.2,.8,.2,1)`。
- 全部复用现有 CSS 变量与 `:root[data-theme="light"]` 覆盖，浅色主题自动适配；数字统一 `font-variant-numeric:tabular-nums`。

**3.1.2 节点本体**

| 项 | 改前 | 改后 |
| --- | --- | --- |
| 外壳 | `aspect-ratio:520/250`、圆角 8 | 空态保持 520×250；有 `src` 时按视频比例（默认 16:9），圆角 10，`box-shadow:0 12px 30px rgba(0,0,0,.5)` |
| 标题区 | 22px 透明头 | 22px 渐变头 `linear-gradient(180deg,rgba(255,255,255,.05),transparent)`，标题 10.5px `#a1a2a7` |
| 播放遮罩 | 44px 纯色圆、细白边 | 56px 玻璃圆：`backdrop-filter:blur(10px)`、`border:1px solid rgba(255,255,255,.30)`、hover 金色描边 + `scale(1.06)` |
| 暗角 | 无 | 播放层叠 `radial-gradient(120% 90% at 50% 50%,transparent 45%,rgba(0,0,0,.42) 100%)`，提升层次 |
| 首帧缩略 | 48×48、左上角 | 40×40、圆角 8、`box-shadow:0 4px 12px rgba(0,0,0,.45)`，不抢主体 |
| 播放中态 | 无区分 | 节点描边 `rgba(201,169,78,.42)` + 内发光 `inset 0 0 0 1px rgba(201,169,78,.22)` |
| 空态尝试入口 | 文字平铺 | 「尝试：」11px `#6f7075`；两个 chip 高 30、hover 背景 `#1b1c20` 并右移 1px |

**3.1.3 控制条（新增）**

- 容器：底部 0、高 34px、`background:linear-gradient(180deg,transparent,rgba(8,9,11,.88))`，暂停/结束/悬停时常显，其它 1.6s 后淡出（`opacity` 过渡 200ms）。
- 进度条：轨道 3px `rgba(255,255,255,.22)`，hover 增高到 5px；缓冲层 `rgba(255,255,255,.16)`；填充 `#ededed`；播放头 10px 圆点带 2px `rgba(201,169,78,.85)` 环。
- 按钮：28×28、图标 13px、hover 背景 `rgba(255,255,255,.12)`、圆角 7。
- 时间码：10.5px、`#c9cacd`、等宽数字。
- 音量：静音图标 + 悬浮 68×4px 滑块（垂直居中，出现动画 140ms）。
- 全屏/另存：14px 线性图标，hover 变白。

**3.1.4 降级卡**

- 居中：40px 图标（`▣` 线性）+ 13px 标题「无法在应用内播放」+ 11.5px 说明（格式名/文件缺失原因，`#8b8c90`，最多两行）。
- 两个 28px 胶囊按钮：主按钮金色系（底 `#2a2519`、描边 `#4a4130`、字 `#f0e2bd`），次按钮幽灵样式（`rgba(255,255,255,.06)` 底）。
- 卡片整体 `background:radial-gradient(120% 120% at 50% 0%,#1a1b1f,#101114)`，与节点外壳同圆角。

**3.1.5 编辑卡片**

| 项 | 改前 | 改后 |
| --- | --- | --- |
| 容器 | 660px、纯色 `#1b1c1e`、圆角 14 | 672px、`linear-gradient(180deg,#1d1e21,#191a1c)`、圆角 16、顶部 1px 高光 `rgba(255,255,255,.07)` |
| 分区 | 无分隔 | 预设区与工具区之间 1px `#2e2f33` 分隔 + 上下各 10px 间距 |
| 预设 chip | 56px、缩略 40 | 58px、缩略 42、选中态加左侧 2px 金色竖条 `#c9a94e`，hover 背景 `#2f3034` |
| 工具行 | 36px、圆角 9 | 38px、圆角 10、hover `#2c2d31`，右侧 »/⤢ 改 26px 图标按钮 |
| 提示词框 | 86px、focus 灰边 | 92px、focus 金色描边 `rgba(201,169,78,.45)` + 外圈 `0 0 0 3px rgba(201,169,78,.10)` |
| 底栏控件 | 28px、间距 4 | 30px、间距 6、统一圆角 8 |
| 生成按钮 | 28px 扁平 | 30px、`linear-gradient(180deg,#322a1b,#2a2519)`、hover 提亮 + 外发光；生成中切换为「生成中 42%」胶囊并内嵌 2px 进度条 |
| 信息行 | 无 | 新增 10.5px 灰行：`1920×1080 · 00:10 · 8.4MB · mp4`，右侧文字按钮「另存为」「系统播放器」 |
| 进度条 | 无 | 新增 `.cv-vid-progress`：3px 轨道 `#2b2c30` + 金色填充，`--p` 驱动，`transition:width 300ms linear` |
| 错误条 | 仅红字 | `border-left:2px solid #f87171`、底 `rgba(248,113,113,.08)`、圆角 6、右侧金色「重试」 |
| 入场 | 无 | `translateY(6px)→0` + `opacity 0→1`，160ms |

**3.1.6 无障碍与降噪**

- 所有控制条按钮带 `aria-label` 与 `tabindex="0"`；焦点态 `outline:2px solid rgba(201,169,78,.55);outline-offset:2px`。
- `@media (prefers-reduced-motion: reduce)` 内关闭节点入场、遮罩缩放与进度条过渡。
- 节点内不新增常驻文字，状态信息只在卡片状态行与 info 行展示，避免画布噪点。

**3.1.7 视觉验收**

- 1280×800 与 1024×700 两档窗口下：5 个 tab 等高、工具行单行、底栏单行不换行、卡片不溢出。
- 截图比对项：金色生成按钮、选中 tab 左侧竖条、控制条播放头、降级卡两按钮、错误条左边框。

### 4）`src/desktop/main.ts` —— IPC

**4.1 `video:generate` 增加进度推送与取消**

```ts
const videoJobs = new Map<string, { aborted: boolean }>();

// 轮询循环内（L2750 起）每次 GET 之后：
win?.webContents.send('video:progress', {
  id: payload.id, taskId: created.id, stage: 'running',
  percent: Math.min(95, Math.round(((Date.now() - startedAt) / (10 * 60 * 1000)) * 100)),
  elapsed: Math.round((Date.now() - startedAt) / 1000),
});

// 建任务成功先发 stage:'queued' percent:0；下载视频时发 stage:'downloading'；落盘完成发 stage:'done' percent:100
// 循环每轮检查 videoJobs.get(payload.id)?.aborted === true → return { ok:false, error:'已取消', canceled:true }
// 结束时 videoJobs.delete(payload.id)
```

返回值新增：`taskId`、`elapsedMs`、`size`（字节）。

**4.2 新增 `video:cancel`**

```ts
ipcMain.handle('video:cancel', (_e, payload: { id: string }) => {
  const job = videoJobs.get(payload.id);
  if (job) job.aborted = true;
  return { ok: true };
});
```

**4.3 新增 `media:saveAs`**

```ts
ipcMain.handle('media:saveAs', async (_e, payload: { file: string; name?: string }) => {
  // 校验文件存在 → dialog.showSaveDialog(默认名取 fileName 或 name) → fs.copyFileSync → 返回 { ok, path }
});
```

### 5）`src/desktop/preload.ts` —— 桥接

```ts
onVideoProgress: (cb: (p: { id: string; stage: string; percent: number; elapsed: number; message?: string }) => void) => {
  const fn = (_e: unknown, p: unknown) => cb(p as never);
  ipcRenderer.on('video:progress', fn);
  return () => ipcRenderer.removeListener('video:progress', fn);
},
videoCancel: (id: string) => ipcRenderer.invoke('video:cancel', { id }),
mediaSaveAs: (req: { file: string; name?: string }) => ipcRenderer.invoke('media:saveAs', req),
```

`videoGenerate` 的返回类型同步补 `taskId/elapsedMs/size/canceled`。

### 6）兼容性约束

- 旧 `canvas.json` 不新增必填字段；`normalizeVideoNode` 补齐默认值，读不到就用兜底，不影响渲染与保存。
- 旧节点调用方式不变：`api.videoGenerate` 入参字段只增不改，`node.src` 仍为 `file://` 或 `http(s)`。
- 生成结果落盘路径不变（`exports/video-*.mp4`），资源面板与时间轴读取逻辑不受影响。
- 原生 `controls` 移除后，键盘可访问性由控制条按钮 `aria-label` + `tabindex` 保证。

### 7）测试：`scripts/verify-video-node.mjs`（新增）

Node 脚本，自动做以下事（复用现有 CDP 手法，无新依赖）：

1. 选空闲端口启动 `node_modules/electron/dist/electron.exe <workspace> --remote-debugging-port=<port>`，等待 `/json/list` 出现 `studio.html`。
2. 创建临时项目 `verify_video_<ts>` → 进入画布 → `cvAddVideoGen` 新建视频节点。
3. **造测试视频**：页面内 `canvas.captureStream(30)` + `MediaRecorder('video/webm')` 录 1 秒 → `api.canvasSaveDataUrl` 写入项目 assets → 设置 `node.src`。
4. 断言组：
   - A 播放器：`.cv-vid-bar` 存在、`video.controls === false`、`play()` 后 `currentTime > 0`、暂停生效、seek 到 0.5s、倍速=2、loop 切换、逐帧 +1/fps、`videoMeta.duration ≈ 1`。
   - B 格式降级：把 `node.src` 改为 `.mkv` 伪文件 → 出现 `.cv-vid-fallback` 且含「无法在应用内播放」；再改为不存在的 `.mp4` → 文案含「不存在或已移动」。
   - C 生成进度：本地 mock HTTP（`127.0.0.1:随机端口`）模拟火山方舟「建任务 + 轮询 + 下载」，配置临时 apiConfigs.video 指向它 → 触发 `runVideoGenerator` → 断言收到 `video:progress` 且 `stage` 依次出现 `queued→running→done`、按钮文案含百分比、最终节点带 `src` 与 `videoMeta`。
   - D 失败重试与取消：mock 首次 500、第二次成功 → 断言自动重试成功；再 mock 长轮询 → 点「取消」→ 断言 `canceled` 提示且 `cv.running` 清空。
5. 清理：删除临时项目、恢复临时 apiConfigs、关闭应用。
6. 输出 `PASS/FAIL` 明细表；任一失败 `process.exit(1)`。

脚本入口写进 `package.json`：`"verify:video": "node scripts/verify-video-node.mjs"`。

### 8）文档：`.trae/documents/video-node-enhancement.md`（新增）

包含：功能变更点对照表（改前/改后）、新增字段与 IPC 说明、格式支持矩阵（mp4/webm/gif/mov/mkv/avi 在应用内可播性）、错误码与降级策略表、实测数据（首帧出现时间、播放内存占用、生成进度刷新粒度）、使用注意事项（mkv 需外部播放器、取消后已产出结果保留、旧项目无需迁移）。

## 四、假设与决策

1. **不做视频转码**：项目未内置 ffmpeg 依赖保证，Chromium 不能解的格式（部分 mov/mkv 编码）统一走「系统播放器打开」降级，而不是引入转码链路。
2. **进度百分比为时间估算**：火山方舟只返回任务状态，无真实完成度，`percent` 按「已等待/10 分钟上限」估算并在 UI 标注为进度动画，不宣称精确。
3. **生成仍串行**：`count > 1` 时保持串行队列（避免并发触发限流），但每个子任务独立重试与取消。
4. **另存为走系统对话框**：新增 `media:saveAs`，不覆盖原文件，仅复制。
5. **播放偏好按节点保存**：音量/循环/倍速写入该节点，不做全局记忆。
6. **测试只覆盖本节点**：不改动其他节点的既有测试（仓库暂无），也不引入 Jest/Playwright 等新依赖。

## 五、验证步骤

1. `node --check src/desktop/renderer/canvas.js`、`node --check scripts/verify-video-node.mjs`。
2. `node scripts/build-desktop.mjs` 开发构建 → 启动开发态，手工过一遍：生成一次视频（mock 或真实配置）、播放/暂停/seek/音量/循环/倍速/逐帧/全屏/另存为、拖入一个 mkv 视频看降级、删除视频文件后重开项目看降级文案。
3. **视觉验收**：按 3.1.7 在 1280×800 / 1024×700 两档窗口各截一张图，逐项核对 tab 等高、工具行单行、底栏不换行、金色按钮、选中竖条、控制条播放头、降级卡与错误条样式。
3. `npm run verify:video` 全绿。
4. `node scripts/build-desktop.mjs --package` 出 0.45.0，打包版复跑 `scripts/verify-video-node.mjs`（指向 `release/mCodex 0.45.0.exe`，通过 env `VERIFY_EXE` 切换），确认无 CDP 异常、应用停在首页。
5. 版本号同步：`package.json` / `package-lock.json` 0.44.0 → 0.45.0（用 Edit，避免 BOM）。
