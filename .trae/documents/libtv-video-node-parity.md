# LibTV 视频节点 1:1 对齐计划（预览框 + 悬浮大编辑卡片）

## 摘要
按用户 LibTV 截图 1:1 复刻视频节点的**外观**与**功能**：节点只做预览框（播放图标 + 空态两个尝试入口 + 左右圆形「+」），选中后下方弹出悬浮大编辑卡片，卡片含 5 个带缩略图的预设选项卡、工具行（上传/画布参考/角色库/运镜/预设提示词 + 右侧两个图标）、提示词区、底部行（模型/模式/比例/分辨率/时长/数量 + 右侧翻译/展开/⚡生成）。

已确认决策：
- **统一形态**：视频节点只做预览框；旧 `videoGen` 节点载入时自动迁移，历史项目不受影响。
- **不显示积分**：右下角胶囊只写「⚡ 生成」，不出现任何数字（截图里的 400 不实现）。
- 不做假成功；LibTV 云端视频模型无直连凭据时走 ComfyUI 或如实提示。

## 一、视觉规格（严格照截图，尺寸按 100% 缩放）

### 1. 节点预览框
| 元素 | 规格 |
| --- | --- |
| 标题 | 框上方 22px 处，10.5px 灰色，前置 `▶` 小图标，文案「视频节点 N」 |
| 框体 | 宽 520、高 250，`background:#0d0e10`，`border:1px solid #3a3b40`，圆角 8 |
| 空态 | 居中偏上 56px 播放三角（#2a2b2e，48px）；左下 28px 起「尝试：」10.5px 灰字；下方两行可点条目：`◈ 首尾帧生成视频`、`✦ 首帧生成视频`，行高 30，图标 12px |
| 有视频 | `<video>` 铺满，居中播放按钮覆盖层 |
| 连接点 | 左右各一个 18px 圆形「+」，`background:#1f2023 border:1px solid #4a4b50`，垂直居中，常显 |
| 尺寸 | 可拖拽 320–860 宽，16:9 保持 |

### 2. 悬浮编辑卡片（`#cvVideoEditorCard`）
| 元素 | 规格 |
| --- | --- |
| 容器 | 宽 634（内容宽 610，padding 12），`background:#1b1c1e`，`border:1px solid #2e2f33`，圆角 14；距节点底 14px，水平居中，越界自动上移并内部滚动 |
| 选项卡行 | 5 个等宽 chip，`height:56`，`background:#27282b`，圆角 10，间距 10；左 40×40 圆角 8 缩略图（当前选中预设的 AI 缩略图，无图时本地渐变/色板/构图线），右侧两行文字：12px 名称（风格/配色/构图/节奏/相机）+ 10px 当前值（默认/无） |
| 工具行 | `height:36`，`background:#232427`，圆角 9，内边距 4；左侧 chips：`+ 上传`、`▧ 画布参考`、`☺ 角色库`、`▭ 运镜`、`▤ 预设提示词`（11px，间距 6，无边框）；右侧两个图标按钮 `»`（收起/展开选项卡行）与 `⤢`（放大卡片） |
| 提示词区 | 无独立边框，高 86，11.5px，占位文案精确为「描述你想要生成的画面内容，@引用素材」，支持 @ 弹出素材菜单；下方 1px `#2e2f33` 分隔线 |
| 底部行 | 左：`◐ 模型名 ⌄`（前置小圆点，选中非直连模型时为蓝点、直连为绿点）+ `▭ 文生视频 ⌄`（模式）+ `16:9` + `1080P` + `10s` + `1个 ⌄`；右：`A文`（翻译提示词）、`⤢`（全屏编辑提示词）、`⚡ 生成` 胶囊（`background:#2c2d31`，圆角 8，高 28） |
| 状态行 | 卡片最底部 10.5px 灰字，显示首帧/尾帧来源、工作流、`i/N` 进度与真实错误 |

### 3. 进入/退出
选中单个视频节点即弹卡片；多选、其他类型、点空白、Esc、切页时收起；卡片与节点同步跟随缩放/平移/拖动/改宽。

## 二、功能规格（截图内全部实现）

### 1. 五个选项卡（预设库）
- 风格 / 配色 / 构图：复用 `IMAGE_NODE_PRESETS`（16/8/8）。
- 新增 `rhythm`（节奏）8 项：舒缓长镜、平稳叙事、快切、卡点、慢动作、延时加速、呼吸留白、情绪递进；`camera`（相机）8 项：广角、长焦、微距、俯拍、仰拍、航拍、第一人称、过肩。
- 每项含 `affix`（中文词缀）+ `thumbPrompt`（AI 缩略图提示词），合成进 `VIDEO_NODE_PRESETS`，缩略图沿用 `presetsThumbnailsGenerate` 一键补全（与图片节点共用缓存目录）。
- 点击 chip → 复用 `openImagePresetGallery` 弹窗；确定后“先移除该分类旧词缀再追加”，写回提示词并保存 `node.style/color/comp/rhythm/camera`。

### 2. 工具行
- **上传**：选本地图片写入 `node.firstFrameSrc`，模式自动切「图生视频」，预览区左上角显示首帧缩略。
- **画布参考**：弹出画布图片节点列表，第 1 张=首帧、第 2 张=尾帧（选满自动切「首尾帧生成」），支持清除。
- **角色库**：列出 `type:'subject'` 节点，勾选后把「角色：<名称/锚点>」追加进提示词，并把其参考图计入图生图参考。
- **运镜**：`CAMERA_MOVES` 10 项（固定/推镜/拉镜/摇镜/移镜/跟随/环绕/升降/手持/变焦），选中写入 `node.move` 并追加词缀。
- **预设提示词**：复用 `renderPromptTemplateMenu`（13 个模板，插入后同步建议比例）。
- 右侧 `»`：收起/展开选项卡行（精简模式）；`⤢`：把卡片放大为居中大窗编辑（`#cvVideoEditorCard.big`，宽 `min(980px, 92vw)`，样式不变）。

### 3. 提示词区
- `@` 触发素材菜单（图片节点/主体节点），插入 `@名称` 并加入参考。

### 4. 底部行
- **模型**：`presetCat.data.video` 的 `displayName`（可灵 4.5、Seedance 2.5、海螺 H3 等 20 项）；选中项写入 `node.model`；非直连模型时状态行提示「该模型需绑定 ComfyUI 工作流或配置对应直连」。
- **模式**：文生视频 / 图生视频 / 首尾帧生成，与首帧/尾帧字段联动（有首帧自动图生视频，有尾帧自动首尾帧）。
- **比例**：16:9 / 9:16 / 1:1 / 4:3 / 3:4；**分辨率**：480P / 720P / 1080P（默认 1080P）；**时长**：3s / 5s / 10s；**数量**：1–4 个。
- **A文 翻译**：复用 `api.aiJson` 做中英互译写回（无 Key 明确提示）。
- **⤢ 全屏**：打开提示词大窗；**⚡ 生成**：不显示数字，禁用条件为无项目/无提示词/直连未配置视频服务/ComfyUI 未选工作流。

### 5. 生成
- 按 `node.count` 循环 N 次，每次 `addGeneratorResult` 建视频节点，状态显示 `i/N`；失败继续并汇总真实错误。
- ComfyUI：`{{first_frame}}`/`{{last_frame}}` 用 `firstFrameSrc`/`lastFrameSrc` 或上游图片节点替换，缺失时如实提示。
- Seedance 直连：`api.videoGenerate({id,prompt,ratio,duration,resolution,model,imageFile,lastFrameFile})`。

## 三、改动清单

### canvas.js
1. `typeLabel` 保留 `video`；新增 `VIDEO_NODE_PRESETS`、`CAMERA_MOVES`、`VIDEO_MODES`、`VIDEO_RESOLUTIONS`。
2. L450–527：`video` 分支改为预览框（播放图标/空态两入口/首帧缩略），移除内嵌 `videoGenEditor`；L533 让 `video` 也常显「+」。
3. 新增 `videoNodeEditor(node)`、`syncVideoEditorCard()`；`selTarget()` 加 `video`；`positionEditorCards()` 加 `{cvVideoEditorCard, video, 660}`。
4. `runVideoGenerator` 扩展 count/resolution/model/lastFrame/mode；`addGeneratorResult` 建节点后自动选中新视频节点。
5. 载入规范化：`videoGen` → `video`（保留 prompt/ratio/duration/engine/workflow/workflowName/workflowPath），`pushHistory` 不入历史。
6. 全局搜 `videoGen` 引用（`typeLabel`、分镜组、批量生成、`videoFirstFrame`）逐一改为 `video`。

### main.ts / preload.ts
- `video:generate` payload 增加 `resolution`、`model`、`lastFrameFile`；文本参数拼接 `--ratio --dur --resolution`；尾帧追加 `{type:'image_url', role:'last_frame'}`；模型可用请求覆盖；仍只允许火山方舟/本地端点。
- `preload.ts` 同步 `videoGenerate` 签名。

### studio.html
- 新增 `#cvVideoEditorCard` 与卡片内全部 class 的样式（严格按第一节规格），深/浅主题变量适配；`.big` 放大态；视频预览与空态样式。

## 四、验证（CDP 实测后打包 0.37.0）
1. `node --check` 通过；无重复 ID。
2. 截图比对：节点 520×250、卡片 634 宽、5 个 chip 高 56、底部行元素顺序与截图一致。
3. 交互：两个空态入口分别切换模式；上传首帧→预览缩略+自动图生视频；画布参考选 2 张→首尾帧；角色库勾选→提示词追加；运镜「环绕」→词缀；预设提示词插入。
4. 选项卡：5 个各自打开预设库；选「快切」「航拍」词缀正确且不叠加；缩略图可一键补全。
5. 生成：ComfyUI mock + count=2 → 2 个视频节点、状态 2/2；Seedance mock 校验请求体含 `--resolution 1080p` 与 `role:'last_frame'`；翻译翻译写回。
6. 旧 `videoGen` 项目迁移后可继续生成；其他节点不受影响；无脚本异常；清理测试数据。
