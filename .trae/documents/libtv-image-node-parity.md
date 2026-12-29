# LibTV 一体式图片节点对齐计划

## 摘要
把画布图片节点改造成用户截图中的 LibTV 一体式图片节点：顶部预览框（空态占位）+ 左右连接点，下方依次是「风格 / 配色 / 构图」选项卡、「上传 / 画布参考 / 预设提示词」工具行、带 `@引用素材` 的提示词输入区、底部「模型 / 比例 / 清晰度 / 张数 / 高级参数 / 提示词优化 / 生成」参数行。生成结果回填本节点，多张时额外产出兄弟图片节点。

已确认决策：
- **一体式替换**：图片节点本身就是生成器；旧 `imageGen` 节点载入时迁移为该形态；左轨「图片」「图片生成」都创建这种节点。
- **选项卡用本地预设词缀**：选中后真实拼入提示词并显示在输入区，可再次切换/取消。

## 现状（已核实）
- `src/desktop/renderer/canvas.js`
  - `renderNode()` L333 起；图片分支 L490–502：`img` 或 `.ph` 占位；连接点 `.cv-port in/out` L504–510 已存在，`pout` 绑定 `startConnect`（L610）。
  - 图片节点底部 `.cv-foot` L512–560：目前只有提示词摘要 + 「重新生成」。
  - `imageGenEditor()` L651–705、`runImageGenerator()` L859–905：现有独立生成器节点，控件可迁移。
  - 图生图：`genImage()` L2618–2620，`refPath` 存在时走 `api.editImage`，否则 `api.generate`。
  - 模板：`presetCat.data.promptTemplates`（13 个），`cvTplPanel` L5278 起可复用数据来源。
- 上传：`api.canvasImport(id)` 过滤 `kind==='image'`（参考 `addMedia` L2143）。
- 提示词优化：主进程 `ipcMain.handle('ai:json', { projectId?, system, prompt })`（main.ts L2909），可要求模型返回 `{"prompt":"..."}`。
- 预览区连接点、保存/载入/撤销均基于 `cv.nodes` 序列化，新增字段（style/color/comp/refIds/seed/negative/quality/count/model/ratio）随节点保存即可。

## 改动

### 1. `src/desktop/renderer/canvas.js`（主要）
- **图片节点重构**：`renderNode()` 的 image 分支改为一体式结构：
  - 预览区保持 `img/.ph`；空态占位显示「上传或输入提示词生成」。
  - `.cv-foot` 重建为四行：选项卡行 → 工具行 → 提示词区 → 参数行。
- **选项卡**：`风格/配色/构图` 三个按钮，点击弹出本地预设（风格：无/电影感/动漫/写实/水彩/赛博朋克；配色：默认/暖色/冷色/黑白/高饱和；构图：默认/特写/中景/远景/对称/三分法）。每个预设对应中文词缀；切换时先从提示词中移除该分类旧词缀再追加新词缀，输入区立即可见；选择存入 `node.style/color/comp`。
- **工具行**：
  - 上传：`api.canvasImport` → 设置 `node.src`。
  - 画布参考：弹出其他图片节点多选（≤3），存入 `node.refIds`；生成时第一个作为图生图参考。
  - 预设提示词：弹出 13 个模板（复用 `presetCat`），点击写入提示词。
  - 右侧：提示词优化（`api.aiJson`，系统提示要求返回 `{"prompt":...}`；未配置 LLM 时 toast 提示）；高级参数开关（种子、负面词输入，存 `node.seed/node.negative`）。
- **提示词输入**：监听 `@` 弹出素材列表（图片/视频/音频/文本/脚本节点），选中插入 `@标题`；图片素材同时加入 `refIds`。
- **参数行**：模型（datalist，选项来自 `presetCat.data.image`，可自定义）、比例（1:1/16:9/9:16/4:3/3:4）、清晰度（1K/2K/4K → 基准边 1024/2048/4096，结合比例算 size）、张数（1–4）、生成按钮「⚡ 生成」（无积分文案）。
- **生成逻辑**：复用 `genImage` 的 size/ref 规则；第 1 张回填本节点 `src`（保留位置与连线），第 2–N 张在右侧创建兄弟图片节点；`refIds` 存在走 `api.editImage`；状态行显示 `正在生成 i/N` 与真实错误；无图片 Key 禁用并提示。
- **兼容**：载入时把 `type:'imageGen'` 归一化为 `type:'image'`（保留 prompt 等字段）；左轨 `cvAddImage/cvAddImageGen` 均创建一体式节点；移除旧「重新生成」按钮（由生成按钮覆盖）；`subject` 分支不动。

### 2. `src/desktop/renderer/studio.html`
- 新增选项卡/芯片/弹出层/参数行样式（复用 `.cv-pop`、`.cv-mini`、主题变量，深浅主题可读）。
- 图片节点默认宽 340，内容自适应高度；确认小地图与导出不受影响。

### 3. 不改后端
现有 `api.generate / api.editImage / api.canvasImport / api.presets / ai:json` 足够；不新增 IPC。

## 验证
1. `node --check src/desktop/renderer/canvas.js` 通过；无重复 ID。
2. CDP 实测（开发实例 + 本地模拟图片接口）：
   - 新建图片节点，四行结构齐全；风格选「电影感」后提示词自动追加词缀，切换「动漫」旧词缀被替换。
   - `@` 弹出素材并插入引用；画布参考选中其他图片节点。
   - 生成 2 张：本节点回填 + 1 个兄弟节点；带参考时走 editImage。
   - 提示词优化：模拟 LLM 返回后提示词更新；未配置时给出提示。
   - 上传图片回填预览；保存→重载后参数与参考保留。
3. 打包 0.33.0，启动冒烟（入口、生成一次、无异常），清理测试项目。

## 边界
- 选项卡为本地词缀预设，不是 LibTV 云端风格模型；界面不标注积分。
- 视频生成节点、分镜组等既有功能不动。
