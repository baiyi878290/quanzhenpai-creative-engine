# 视频节点能力增强说明（0.45.0）

## 一、变更概览

| 能力 | 改前 | 改后 |
| --- | --- | --- |
| 播放器 | 原生 `<video controls>` + 不复位的播放遮罩 | 自定义控制条：播放/暂停、可拖进度、缓冲层、时间码、逐帧、音量、循环、倍速、全屏、另存为 |
| 节点尺寸 | 固定 520×250 | 有视频时按视频真实比例调整高度（保留宽度） |
| 播放遮罩 | 点击后隐藏，暂停/结束不复位 | 播放隐藏、暂停/结束自动恢复，玻璃样式 + 金色 hover |
| 格式适配 | 依赖 Chromium 原生能力，失败无提示 | 按扩展名判定；mkv/avi 与不可解编码显示降级卡，可「用系统播放器打开 / 在文件夹中显示」 |
| 文件缺失 | 黑屏 | 降级卡「文件不存在或已移动」 |
| 生成进度 | 只有「正在生成 1/2…」 | 主进程推送 `queued → running → downloading → done`，按钮显示百分比、节点底部进度条、卡片内细进度条 |
| 失败处理 | 记录首个错误后 toast | 单任务自动重试 1 次（间隔 1.5s）、错误条 +「重试」按钮、`node.genError` 持久化 |
| 取消 | 无 | 生成中按钮变「取消生成」，主进程 `video:cancel` 在下一次轮询响应 |
| 视频信息 | 无 | 卡片信息行：`1920×1080 · 00:10 · MP4` +「另存为 / 系统播放器」 |
| 另存为 | 无 | `media:saveAs` 系统保存对话框，复制而非移动 |

## 二、数据字段（全部可选，旧项目免迁移）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `src` | string | 视频地址（`file://` 或 `http(s)`），沿用原字段 |
| `srcKind` | `'file' \| 'url'` | 由 `src` 推断，决定降级文案 |
| `poster` | string | 封面；缺省用首帧引用 |
| `fps` | number | 逐帧步长，默认 24 |
| `videoMeta` | `{w,h,duration,mime}` | 播放器 `loadedmetadata` 写入，供信息行与比例适配 |
| `playback` | `{muted,loop,rate,volume}` | 记住该节点的播放偏好 |
| `genState` | `{stage,percent,elapsed,startedAt}` | 仅生成期间存在的临时态 |
| `genError` | string | 上次失败原因，驱动错误条 |

载入 `canvas.json` 时统一经 `normalizeVideoNode()` 补默认值，不写回、不进撤销历史。

## 三、IPC 变更

| 通道 | 方向 | 变更 |
| --- | --- | --- |
| `video:generate` | invoke | 入参新增 `nodeId`（取消与进度关联用）；返回新增 `taskId / elapsedMs / size / canceled` |
| `video:progress` | 主→渲染 | 新增：`{ id, nodeId, taskId, stage, percent, elapsed }` |
| `video:cancel` | invoke | 新增：`{ id: nodeId }` → `{ ok, canceled }` |
| `media:saveAs` | invoke | 新增：`{ file, name? }` → `{ ok, path }`，取消返回 `{ ok:false, canceled:true }` |

渲染层新增桥接：`api.onVideoProgress(cb)`（返回取消订阅函数）、`api.videoCancel(id)`、`api.mediaSaveAs(req)`。

## 四、格式支持矩阵

| 扩展名 | 应用内播放 | 说明 |
| --- | --- | --- |
| mp4 / m4v (H.264) | ✅ | 主路径 |
| webm (VP8/VP9) | ✅ | ComfyUI 常见输出 |
| mov | ⚠️ 视编码 | H.264 可播；ProRes/H.265 走降级卡 |
| mkv / avi | ❌ | 直接降级，用系统播放器 |
| gif | ✅（按图片） | 不出控制条 |

## 五、错误与降级策略

| 场景 | 表现 |
| --- | --- |
| 格式不受支持 | 节点降级卡 + 两个操作按钮 |
| 文件被移动/删除 | 降级卡「文件不存在或已移动」+ 同上按钮 |
| 解码失败 | 降级卡「无法在应用内播放」+ toast |
| 生成建任务失败 | 自动重试 1 次；仍失败则错误条 + 重试按钮 |
| 生成任务 failed | 错误条显示服务端原因 |
| 生成超时 | 错误 `视频生成超时（10 分钟）` |
| 用户取消 | toast「已取消生成」，保留已产出结果 |
| 画布节点达上限 | 抛错提示，不丢已下载文件 |

## 六、使用注意事项

1. **mkv/avi 需外部播放器**：应用不内置转码，避免引入 ffmpeg 依赖。
2. **进度百分比是估算**：火山方舟只返回任务状态，`percent` 按「已等待 / 10 分钟」映射，到 `downloading` 才跳到 93%。
3. **取消粒度**：主进程每 5 秒轮询一次，取消在下一轮生效（最长约 5 秒）。
4. **另存为是复制**：不会移动或删除项目 `exports/` 内原文件。
5. **播放偏好按节点保存**：音量/循环/倍速随节点写入 `canvas.json`。
6. **逐帧步长**：默认 24fps；若素材为 30fps，可后续在节点数据里设 `fps: 30`。

## 七、验证方式

```bash
npm run verify:video                       # 开发态
VERIFY_EXE="release/mCodex 0.45.0.exe" npm run verify:video   # 打包版
```

脚本 `scripts/verify-video-node.mjs` 覆盖 24 项断言：控制条结构、播放推进、暂停、seek、逐帧、倍速、循环、比例适配、mkv 降级、文件缺失、生成进度四阶段、结果落节点、失败自动重试、取消与恢复、脚本异常为零。脚本执行完毕会**恢复测试前的视频接口配置**并删除临时项目。
