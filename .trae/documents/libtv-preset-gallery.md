# LibTV 预设库弹窗（风格/配色/构图 + 缩略图）计划

## 摘要
把图片节点的三个选项卡升级为 LibTV 截图式预设库：居中弹窗、分类标签、搜索、缩略图网格、取消/确定。风格缩略图用已配置图片模型 AI 生成并本地缓存；配色用本地色板、构图用本地示意图。

已确认决策：
- 风格缩略图 **AI 生成**（需图片 Key，首次约 16 张，生成后离线可用）。
- 配色/构图缩略图 **本地绘制**（色板/构图线），不消耗生成次数。
- LibTV 本机快照与缓存无法提供风格数据和对应图片，不搬运；风格名称对齐截图，提示词词缀由我们撰写。

## 现状
- `canvas.js`：`IMAGE_NODE_PRESETS` L636–672（仅 `{id,label,affix}`），选项卡小弹层 L783–835。
- `studio.html`：通用居中弹窗 `.modal` / `.sheet` L515–528 可复用。
- 图片生成：主进程 OpenAI 兼容 `/images/generations`（`settings.imageBaseUrl/imageKey/imageModel`），已有 `saveImageResult` 类似写盘模式。

## 改动

### 1. 预设数据（canvas.js 或新增 `src/desktop/presets/visualPresets.ts` 生成 JS 引入）
- 风格 ≥16：古典仙侠风、武侠江湖风、新中式美学风、民国谍战风、港风复古风、年代怀旧风、都市悬疑风、中式民俗怪谈风、森系婚礼风、末日废土风、3D 动画风、2D 国风动画风、电影感、写实、动漫、赛博朋克；每项 `{id,name,affix（中文词缀）,thumbPrompt（英文/中文生成提示词）}`。
- 配色 ≥8：暖色、冷色、黑白、高饱和、复古胶片、莫兰迪、赛博霓虹、清新；`colors:[hex…]` 用于色板缩略图 + affix。
- 构图 ≥8：特写、中景、远景、对称、三分法、对角线、引导线、留白；`diagram` 类型用于 CSS 构图示意 + affix。

### 2. 预设库弹窗
- 新增 `#cvPresetGallery`（复用 `.modal` 居中遮罩 + `.sheet` 加宽到 860）。
- 顶部：当前分类（风格/配色/构图）+「最近使用」「我的风格」标签；搜索框按名称过滤；网格卡片（缩略图 + 名称，选中高亮）；底部取消/确定。
- 确定后写回提示词（沿用现有“移除旧词缀再追加”逻辑）并记录最近使用；我的风格：可把当前提示词另存为自定义风格（名称可填）、可删除。
- 配色/构图卡片直接本地渲染色板与构图线，无网络依赖。

### 3. 风格缩略图生成（主进程 + preload）
- 新 IPC `presets:thumbnails:generate`：参数 `{styles:[{id,thumbPrompt}], force?:boolean}`；逐项检查 `%USERPROFILE%\Documents\mCodex Studio\thumbnails\<id>.png`，缺失才调用现有图片生成接口，写入该目录；返回 `{ok, results:[{id,ok,path|error}]}`。
- 前端：风格库右上角「生成/补全缩略图」按钮，无 Key 时提示去配置；进度 `正在生成 i/N`；单项失败显示可重试；已存在的风格直接显示本地图。
- preload 暴露 `presetsThumbnailsGenerate`；`studio:info` 或新 IPC 返回缩略图目录 file:// 前缀供渲染。

### 4. 兼容
- 旧选项卡小弹层移除，词缀替换逻辑复用；节点字段 `style/color/comp` 不变；最近使用与我的风格存 `settings.json`（白名单新增 `recentVisualPresets`、`customVisualPresets`）。

## 验证
1. `node --check` / `tsc` 通过。
2. CDP 实测：
   - 三个选项卡均打开库弹窗；搜索过滤、取消/确定写词缀正确。
   - 用模拟图片接口生成 2 个风格缩略图 → 文件落盘、卡片显示图片；重复生成跳过已存在。
   - 配色色板与构图示意无需接口直接显示。
   - 最近使用与我的风格重载后保留。
3. 打包 **0.35.0**，启动冒烟，清理测试数据。

## 边界
- 缩略图为本地 AI 生成，与 LibTV 图片不同但风格对应；无 Key 时显示渐变占位并提示。
- 不做 LibTV 的云端「Lib 风格」同步；「我的风格」为本地自定义。
