# 无限画布对齐 LibTV（Phase 1：本地可做的工具与设置）

## Summary

把 LibTV 无限画布中**不依赖 LibLib 账号/积分、可本地完成**的工具栏与画布设置对齐到 mCodex 画布。本轮交付 Phase 1：画布设置面板、快捷键面板、变换工具（裁剪/旋转/翻转/缩放）、宫格拼接、导出设置、参考视频/音频、首尾帧标记、节点上限与自动保存。

明确不做（收费/需云端模型）：LibLib 云端生图与积分计费、本机模型组件在线安装、白模与 3D 全景布光、扩图/消除/抠图的模型推理（缺本地模型）、分镜组批量生成。这些列入 Phase 2/3 待办，不在本轮伪造入口。

## Current State Analysis

LibTV 画布能力（从其 i18n 字典与远程配置抽取，共 2834 条画布相关文案）可归为 6 类：

| 类别 | LibTV 具备 | mCodex 现状 |
| --- | --- | --- |
| 节点与连线 | 创建/复制（含上游连线）/绑定/定位/断开、打组与分镜组、图层拆分、锁定、层级、对齐吸附、小地图、适应视图 | 已有：复制粘贴、打组/解组、连线、锁定、吸附参考线、小地图、定位、框选、撤销重做（`canvas.js` 的 `groupSelected/duplicateSelected/toggleLock/drawGuides/snapMove/drawMini`） |
| 图像变换 | 裁剪（图/视频）、旋转、水平/垂直翻转、透视变形、拼接（分镜比例+间距） | **缺失**：无裁剪/旋转/翻转/拼接 |
| 图像增强 | 高清放大（倍率/风格）、扩图、消除主体、局部重绘、抠图 | 部分：`runUpscale(factor)`、`runDelogo(region)`、`runEdit(prompt+mask)`；缺放大风格、扩图、消除、抠图 |
| 生成输入 | 参考图/参考视频/参考音频、首尾帧、白模参考、宫格与分镜组 | 部分：`addRef/openRefPicker` 仅图片；无视频/音频参考、无首尾帧 |
| 画布设置 | 吸附、网格、自动保存、节点量级上限 30、快捷键面板、默认生成模式 | **缺失**：无画布设置面板与快捷键面板，无节点上限 |
| 导出 | 比例/帧率/时长/画质、导出到画布/本地、拼接图导出 | 部分：`openExport/doExport` 已有基础导出 |

代码定位：
- [canvas.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/canvas.js) 3078 行 / 119 个函数；工具切换 `setTool(next)` 仅 `select|hand`；图像工具面板 `openImageTools(node)` 含超分、擦除、局部编辑、ComfyUI 四个入口；导出 `openExport/doExport`。
- [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1420-L1465) 画布底栏含 `cvModel / cvSize / cvCount / cvSeed / cvPrompt` 与 `cvToolSelect / cvToolHand`。
- 设置中心已有「高级」页，可挂画布偏好；`studio:settings:save` 经 `normalizeSettingsPatch` 白名单落盘。

## Proposed Changes

### 1. 画布设置面板（`canvasPrefs` 持久化）

- 新增设置字段 `canvasPrefs: { snap: boolean; showGrid: boolean; showEdges: boolean; autosaveMs: number; nodeLimit: number; defaultGenMode: 'cloud' | 'local' }`，默认 `{ snap: true, showGrid: true, showEdges: true, autosaveMs: 1500, nodeLimit: 30, defaultGenMode: 'cloud' }`。
- 修改 `main.ts`：默认值 + `normalizeSettingsPatch` 白名单（`nodeLimit` 限 10–60，`autosaveMs` 限 500–10000）。
- 画布顶栏新增齿轮按钮 `#cvSettings`，弹出面板 `#cvSettingsPanel`：吸附、显示网格、显示连线、自动保存间隔、节点上限、默认生成模式（云端接口 / 本机 ComfyUI）。
- 设置中心「高级」页新增「画布偏好」卡片，复用同一组开关（读写同一 `canvasPrefs`），即改即存。
- 生效点：`snapMove` 与参考线受 `snap` 控制；网格绘制受 `showGrid`；连线绘制受 `showEdges`；`scheduleSave` 用 `autosaveMs`；`addNode` 前校验 `nodeLimit`，超限 `toast('画布节点已达上限 N，可在画布设置中调整')` 并阻止添加。

### 2. 快捷键面板与键位补齐

- 新增 `#cvShortcuts` 面板（顶栏 `?` 按钮或 `cvMoreMenu` 入口），列出并实际生效的键位：
  - `V` 选择、`H` 抓手、`空格+拖拽` 平移、滚轮缩放、`F` 适应视图、`1` 居中当前选区
  - `Ctrl/Cmd+Z` 撤销、`Ctrl/Cmd+Shift+Z` 重做、`Ctrl/Cmd+D` 复制、`Ctrl/Cmd+G` 打组、`Ctrl/Cmd+Shift+G` 解组、`Delete` 删除、`L` 锁定、`Esc` 取消/关闭面板
- 在 `onKey` 中补齐缺失键位（`F`、`1`、`V`、`H`、`L`、`Ctrl+G`），已存在的保持不动；面板文案与实现一致，不列未实现的快捷键。

### 3. 变换工具（纯本地渲染，不依赖模型）

- 画布顶栏工具组新增「变换」按钮 `#cvTransform`，选中图片节点后弹面板 `#cvTransformPanel`：
  - 裁剪：在节点上拖出裁剪框（复用现有 marquee 逻辑，限制在节点内），按可选比例（自由 / 1:1 / 3:4 / 4:3 / 16:9 / 9:16）。
  - 旋转：`-90° / +90° / 自定义角度（-45~45）`；翻转：水平 / 垂直。
  - 缩放：按像素宽高或百分比输出。
- 实现：渲染层用 `<canvas>` 对图片做 crop/rotate/flip/scale，导出 PNG dataURL，经新增 IPC `canvas:saveDataUrl`（`{ id, name, dataUrl }`）写入项目 `assets/`，随后创建新节点（原节点保留，符合 LibTV「生成新节点」习惯）。
- 主进程只做落盘与白名单校验（仅 `data:image/png;base64`，单文件 ≤ 30MB），不引入 sharp 等新依赖。

### 4. 宫格拼接

- 多选图片节点后，右键菜单/顶栏新增「拼接」：面板 `#cvStitchPanel` 选列数（2/3/4/5）、间距（0–40px）、背景色（白/黑/透明）、是否保留单格文字标注。
- 本地 Canvas 合成后走同一 `canvas:saveDataUrl` 生成新节点，命名为「拼接 · N 图」。

### 5. 图像增强参数与如实边界

- 超分：保留 1×–4× 倍率，新增「输出格式（PNG/JPEG）」；「放大风格」仅在后端支持时显示，当前标注「暂不支持」，不做假选项。
- 扩图、消除主体、抠图：本轮**不加入**入口（缺本地模型），在设置「高级 → 画布偏好」底部以只读清单说明「需本地模型 / Phase 2 提供」，避免用户点了没反应。

### 6. 参考视频 / 参考音频与首尾帧

- `addRef` 扩展 kind：`image | video | audio`；参考坞 `cvRefChips` 显示类型徽标；可移除。
- 生成时把参考项的真实描述拼入提示词（例如「参考视频：<文件名>」「参考音频：<文件名>」），并在状态行提示「已附加 N 个参考」——不改变 `canvas:generate` 的请求结构。
- 首尾帧：视频节点/ComfyUI 面板增加「首帧 / 尾帧」两个槽位（选择画布图片节点或本地文件）。走 ComfyUI 运行时，若所选工作流不含 `input_image`/`input_image_last` 参数则明确提示「当前工作流未配置首尾帧输入」，不做假执行；云端生成链路不显示该选项。

### 7. 导出设置

- `openExport` 面板补齐：比例（跟随时间线 / 16:9 / 9:16 / 1:1）、帧率（24/25/30/60）、时长（跟随时间线 / 自定义秒）、画质（标准 / 高 / 原始）、格式（MP4 / GIF）。
- 默认值写入 `canvasPrefs.exportDefaults`（新增字段，白名单校验），下次打开沿用；导出仍走现有 `canvas:export`，仅补齐已支持的参数，不支持的组合（如 GIF+60fps）在选择时禁用并说明。

## Assumptions & Decisions

- 本轮只做**本地确定性能力**：变换、拼接、设置、快捷键、导出参数、参考附加；不引入新的模型推理或云端调用。
- 扩图 / 消除 / 抠图 / 白模 / 3D 全景 / 分镜组批量生成列入 Phase 2–3，本轮以只读清单说明，不做空按钮。
- 首尾帧只在 ComfyUI 链路提供，且以工作流是否声明输入为准，避免「选了但没生效」。
- 参考视频/音频只参与提示词描述，不改变请求结构，状态行明确告知。
- 画布偏好同时出现在画布内面板与设置「高级」页，数据同源（`canvasPrefs`），避免两套配置。
- 节点上限默认 30，与 LibTV 一致，可在 10–60 调整。

## Verification

1. `node --check`（canvas.js / studio.js）、`npm run typecheck`、`node scripts/build-desktop.mjs`。
2. CDP 实测：
   - 画布设置面板改 `snap/showGrid/nodeLimit` → 刷新后保持，`settings.json.canvasPrefs` 正确；节点加到 30 个后第 31 个被阻止并提示。
   - 快捷键：`F` 适应、`1` 居中、`V/H` 切工具、`Ctrl+G` 打组、`L` 锁定均生效；面板文案与实测键位一致。
   - 变换：对一张测试图执行裁剪 1:1、旋转 90°、水平翻转，各生成新节点且素材文件可打开、尺寸符合预期。
   - 拼接：3 张图 3 列拼接，输出尺寸 = 单图宽×3 + 间距×2，背景色正确。
   - 导出：设置 16:9 / 30fps / 10s 导出一次，产物参数与设置一致；GIF+60fps 组合被禁用。
   - 参考：添加 1 个视频参考 + 1 个音频参考，生成时提示词包含两行参考描述。
3. 回归：原有连线/打组/撤销/超分/擦除/局部编辑/ComfyUI/时间线坞/资产坞无异常，无 `Runtime.exceptionThrown`。
4. 截图确认画布工具栏、设置面板、快捷键面板；bump 0.29.0，打包 `release/mCodex 0.29.0.exe` 启动交付。
