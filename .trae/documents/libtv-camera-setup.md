# 相机设置弹窗（1:1 对齐 LibTV）计划

## 摘要
视频卡片「相机」选项卡不再打开预设网格，改为打开 LibTV 同款「相机设置」全屏弹窗：顶部标题与关闭、中央 16:9 取景预览（底栏显示 `16:9 / 机身 / 镜头 / ISO / WB / BAT`）、下方 4 组圆形旋钮（相机 / 镜头 / 焦距 / 光圈，各带上箭头、圆环、下箭头与名称）、右下「确认」。旋钮与底栏全部真实生效：改动即时反映在预览画面并写入节点提示词。

## 现状（已核实）
- `canvas.js` L708–739：`VIDEO_NODE_PRESETS` 含 `camera`（8 项镜头语言预设：广角/长焦/微距/俯拍/仰拍/航拍/第一人称/过肩），与 `rhythm` 一起进预设库。
- `canvas.js` L2328：视频卡片 chip 点击统一 `openImagePresetGallery(category, node, prompt, updateTabs)`；L1083 为预设库实现，弹窗容器 `#cvPresetGallery`。
- `canvas.js` L2106 `videoFrameRef`、L2086 `videoMode`：可拿到首帧/上游图片作为预览底图；视频节点字段含 `firstFrameSrc`、`src`、`ratio`、`camera`。
- `studio.html` L587–602：已有 `.modal/.sheet` 与 `#cvPresetGallery{z-index:36}` 的全屏弹窗范式，可复用样式变量。
- 已有内置示例图 `src/desktop/renderer/presets/thumbs/*.jpg`（`telephoto.jpg` 等），无底图时用作取景样片。

## 改动

### 1. 新增弹窗 `#cvCameraSetup`（studio.html + canvas.js）
- 结构（严格按截图）：
  - 全屏遮罩 `background:#0c0c0d`（不透明度 .96），`z-index:38`。
  - 左上标题「相机设置」13.5px 粗体；右上 `×` 关闭按钮。
  - 取景框：宽 460、`aspect-ratio:16/9`、圆角 26、`border:1px solid #2b2c31`、`overflow:hidden`，居中，距顶 46。
  - 底栏：距取景框底 14、左右 14，高 34，`background:rgba(0,0,0,.55)`、`backdrop-filter:blur(8px)`、圆角 10，均分 6 格（竖线分隔），依次 `16:9`｜机身名｜镜头名｜`ISO xxx`｜`WB xxxxK`｜`BAT 100%`。
  - 旋钮区：`grid-template-columns:repeat(4,1fr)`，最大宽 880，居中，间距 24，顶部 34；每列自上而下为上箭头 `︿`、132×132 圆环（`border:1px solid #3a3b40`、`border-radius:50%`，内含 24px 线性图标 + 当前值文本）、下箭头 `﹀`、名称（相机/镜头/焦距/光圈，13px #b9bac0）。列间 1px `#26272b` 分隔线。
  - 右下「确认」：白底黑字、96×38、圆角 8。
- 图标全部内联 SVG（机身、镜头、焦距括号、光圈叶片），不引外部资源。

### 2. 旋钮数据（canvas.js）
新增 `CAMERA_SETUP_GROUPS`：
- 相机：Auto / 全画幅 / 中画幅 / 电影机 / 微单 / 16mm 胶片
- 镜头：Auto / 广角变焦 16-35 / 标准定焦 35 / 中焦 50 / 长焦 85 / 长焦 135 / 微距 100 / 鱼眼 8 / 移轴 90
- 焦距：Auto / 14 / 24 / 35 / 50 / 85 / 135 / 200（mm）
- 光圈：Auto / f1.2 / f1.4 / f1.8 / f2.8 / f4 / f5.6 / f8 / f11
底栏可点单元格：`16:9` 在 16:9/9:16/1:1/4:3/3:5 间循环；`ISO` 在 Auto/100/200/400/800/1600/3200 循环；`WB` 在 Auto/3200K/4300K/5600K/6500K/9000K 循环；`BAT` 固定显示 100%（模拟相机状态，不做虚假数据）。

### 3. 实时预览（真实本地效果）
- 底图：`node.firstFrameSrc || node.src || upstream 图片 || 内置 presets/thumbs/telephoto.jpg`。
- 焦距 → 底图 `transform:scale(mm/50)`（clamp 0.4–2.2）。
- 光圈 → 叠一层同图模糊副本（`blur = clamp(8 - fNumber, 0, 6)px`），用径向遮罩保留中心 45% 清晰；f/8 以上基本全清晰。
- 机身：16mm 胶片 → 颗粒叠层 + 低饱和；电影机 → 轻微青橙；中画幅 → 对比度 +4%；其余无额外处理。
- 所有效果为 CSS，立即生效，不联网、不生成。

### 4. 确认与落盘
- `确认`：写入 `node.cameraSetup = {body,lens,focal,aperture,iso,wb,ratio}`；把一条相机词缀（如「相机：全画幅机身，50mm 定焦，f/1.8 大光圈，浅景深，ISO 400，5600K 白平衡」）按“先移除上次相机词缀再追加”写入提示词；`node.ratio` 同步底栏比例；`pushHistory` + `scheduleSave`；关闭弹窗并 toast「相机设置已应用」。
- `×`、Esc、点遮罩：丢弃本次改动并恢复原值，不写节点。
- 打开时按 `node.cameraSetup` 回填，旋钮与底栏显示上次值。

### 5. 入口与兼容
- 视频卡片「相机」chip 点击改为 `openCameraSetup(node, prompt, updateTabs)`（原 `openImagePresetGallery` 调用改为按 `category.key === 'camera'` 分流）。
- 弹窗左下加次级文字按钮「镜头语言预设…」，仍可打开原 8 项相机预设库，功能不丢失。
- 图片节点无相机选项卡，不受影响；`node.camera` 旧字段继续被读取。

## 验证（CDP 实测 + 打包 0.39.0）
1. `node --check` 通过；无重复 ID；弹窗元素齐全（标题、×、取景框、6 格底栏、4 组旋钮、确认）。
2. 视觉：取景框 460×259、圆角 26、底栏 6 格文字正确；4 个圆环 132px、上下箭头可点、名称正确、列间有分隔线。
3. 交互：焦距循环到 85 → 预览 `transform` 放大；光圈到 f1.8 → 模糊层 blur 生效；点 `16:9` 循环到 9:16 → 底栏与 `node.ratio` 同步；ISO/WB 循环后底栏文字变化。
4. 确认：`node.cameraSetup` 落盘、提示词新增一条相机词缀；再次确认替换而非叠加；重开弹窗回填上次值。
5. ×/Esc：改动被丢弃，节点字段与提示词不变。
6. 「镜头语言预设…」仍可打开原相机预设库并应用词缀。
7. 截图与 LibTV 原图逐项比对；无脚本异常；清理测试项目后打包 0.39.0 启动冒烟。
