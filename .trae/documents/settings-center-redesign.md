# mCodex Studio 设置中心改版计划

## Summary

按用户提供的设置截图，将现有 640px 单列设置弹层升级为「左侧栏目导航 + 右侧独立设置页」的完整设置中心。栏目包含：通用、账号管理、存储、网络、模型接入、记忆、资产库、ComfyUI、高级、新手跟练、软件更新。

已确认范围：除付费相关能力外，其余都做；本轮仅提供简体中文，不做无实际效果的中英文切换。保留现有全部模型接口、Ollama、ComfyUI、存储和自定义接口配置，不重置用户已有 `settings.json`。

## Current State Analysis

- [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1503-L1682) 的 `#modal > .sheet` 是所有设置的单一滚动容器，已有模型接口、专属 LLM、七个功能槽位、专家包、本地模型、ComfyUI、存储统计和版本信息。
- [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L393-L410) 的 `.modal/.sheet/.sect/.field` 仅适合单列弹层，没有栏目导航、设置行、开关或主题切换样式。
- [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js#L1579-L1611) 的 `openSettings()` 负责回填；[studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js#L1959-L1977) 的 `sSave` 保存已有设置；`renderApiConfig/fillApiForm/fillLlmForm` 已处理接口槽位。
- [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L35-L88) 的 `Settings/readSettings/writeSettings` 已支持 JSON 持久化；[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L230-L301) 已有接口保存、重置和测试 IPC。
- [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L133-L153) 目前创建窗口后没有托盘、关闭确认、开机启动或主题初始化；[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L2105-L2106) 当前所有窗口关闭即退出。
- [apiConfig.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/apiConfig.ts#L27-L70) 已定义 LLM、图片、视频、TTS、ASR、口型、ComfyUI 七槽位，本轮沿用，不另建接口模型。
- 画布/时间线已有代理预览与水印擦除工具，但没有全局通用设置、记忆管理和网络代理设置。
- 应用没有云端账号、付费和在线更新服务，因此这些部分必须做本机真实能力，不能伪造登录、订阅或在线升级成功状态。

## Proposed Changes

### 1. 设置中心结构与视觉

修改 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html) 设置 modal 与 CSS：

- 弹层调整为最大约 `960px × 720px`、左右分栏；左侧约 200px 显示 11 个栏目，右侧为独立滚动内容区，右上角保留关闭按钮。
- 使用 `data-settings-page` 和 `data-settings-target` 切换栏目；打开时默认显示「通用」，记住本次弹层内最后选中的栏目即可，不额外持久化。
- 新增统一的 `.settings-row`（标题、说明、右侧控件）、`.settings-switch`、`.settings-select`、`.settings-card`、`.settings-actions` 样式，控件位置与截图一致。
- 现有字段 ID（`sImgBase/sLlmBase/sApiSlot/sComfy/...`）和按钮 ID 保持不变，只移动到对应子页，避免重写已验证的保存和测试逻辑。
- 弹层 Esc 关闭与点击遮罩关闭继续有效；设置页内部输入框不触发画布快捷键。

### 2. 通用页（真实生效）

新增并持久化以下设置，打开应用及设置变更时调用统一的 `applyAppPreferences()`：

| 设置 | 默认 | 实现 |
| --- | --- | --- |
| 语言 | `zh-CN` | 下拉仅显示「简体中文」，明确本轮只有中文；保存 `language` |
| 主题 | `system` | 深色、浅色、跟随系统；设置 `document.documentElement.dataset.theme`，用 `matchMedia('(prefers-color-scheme: dark)')` 监听系统主题；补齐主界面、弹层、画布控件的浅色变量与必要硬编码覆盖 |
| 浮岛布局 | 开 | 切换 `body.floating-layout`，为卡片、画布生成器、内嵌面板提供浮起圆角/半透明效果；关闭后恢复紧凑实底布局 |
| AI 输入建议 | 开 | 复用 `HOME_TPL` 和当前项目状态，在 `edTask` 为空或输入时显示本地建议；Tab 填入、Esc 关闭；不发额外模型请求；关闭时不显示 |
| 去除水印 | 开 | 仅影响之后生成的内容：图片生成/图生图提示词追加水印、台标等排除约束；不回写或覆盖已有资产 |
| 关闭窗口时 | `ask` | 每次询问、最小化到系统托盘、退出；用 Electron `close` 事件和对话框执行真实行为 |
| 开机自启动 | 关 | `app.setLoginItemSettings({ openAtLogin })`，保存后立即应用并返回状态 |
| 系统托盘 | 开 | 用现有 `build/icon.ico` 创建托盘；单击恢复窗口，菜单提供「显示 mCodex Studio」「退出」；选择「最小化到托盘」时自动确保托盘存在 |

通用开关和下拉即改即存，保存后更新 `state.info` 并立即应用；失败时回滚控件并提示，不显示假成功。

### 3. 账号管理（本机账户，不含付费）

- 显示「本地离线账户，无需登录」，提供可编辑的本机显示名称（默认「本机创作者」）。
- 显示数据目录与当前项目数；提供「打开数据目录」。
- 仅保存 `accountName`，不实现云端登录、会员、积分、充值或订阅入口。
- 分享摘要可附带该本机名称；没有名称时保持现有摘要格式。

### 4. 存储

- 迁移现有项目数、素材数、总占用、数据目录、打开数据目录、打开 `.env`。
- 新增「代理预览缓存」大小统计和「清理代理缓存」：只递归扫描 `项目/proxies`，二次确认后删除，绝不触碰 `assets`、`exports`、剧本和画布。
- 新增 `settings:storage` IPC 返回统计；新增 `settings:clearProxies` IPC 返回删除文件数与释放字节数；完成后刷新统计。

### 5. 网络

- 新增网络模式：跟随系统（默认）、直连、自定义 HTTP/HTTPS 代理，以及代理地址输入框和「测试网络」。
- 主进程新增 `applyNetworkSettings()`：通过 `session.defaultSession.setProxy()` 应用 `system/direct/fixed_servers`，保存后立即生效。
- 桌面主进程现有远端请求统一走基于 Electron `net.fetch` 的 `desktopFetch()` 包装（替换 `main.ts` 内 API 测试、生图、图生图、Ollama、ComfyUI 等全局 `fetch`），确保代理不是只影响页面而业务请求仍直连。
- 「测试网络」复用现有对话/图片接口测试，展示真实错误或 HTTP 状态；无效代理地址在保存前校验。

### 6. 模型接入

- 将「模型与接口」「大语言模型 · 专属接口」「自定义接口（按功能分流）」「本地模型」归入此页，并分为默认图片接口、对话来源/Ollama、专属 LLM、七槽位四个分区。
- 保留现有 Base URL、Path、Model、Key、Method、Headers、Extra、Enabled、保存/测试/重置逻辑。
- 密钥继续使用密码框；保存后刷新 `state.info`；自定义 LLM 仍由 `chatConfig()` 优先覆盖。

### 7. 记忆

- 新增 `memoryEnabled` 与 `memories: { id, text, updatedAt }[]`，提供记忆开关、添加、删除、清空（二次确认）和数量显示。
- 定位为本机「用户偏好/长期约定」，不做未告知的自动抽取。
- 主进程生成 `memoryText()`；启用且有内容时，在 `studio:run` 的任务上下文和 `ai:json` 的 system 文本前追加记忆；关闭后不再注入。
- 单 Agent 与编排流程都在 `studio:run` 入口统一追加，避免只改到其中一条链路。

### 8. 资产库

- 展示项目素材总数、总大小和当前项目素材数。
- 提供「打开资产管理」「重复文件检测」「打开数据目录」三个真实入口，分别复用 `go('assets')`、现有重复检测和数据目录 IPC。
- 设置弹层内不复制一套资产列表，避免与资产管理页数据不同步。

### 9. ComfyUI

- 将 ComfyUI 地址、安装目录、测试连通、启动、停止、运行状态独立迁移到该页。
- 沿用 `comfy:start/comfy:stop/comfy:status` 和现有轮询；保存地址与目录后再启动。

### 10. 高级

- 迁移专家包目录、角色数、知识库文件数与打开专家包目录。
- 新增「硬件加速」开关（默认开），持久化 `hardwareAcceleration`，在 `app.whenReady()` 前按设置决定是否调用 `app.disableHardwareAcceleration()`；修改后明确提示重启应用生效。
- 展示现有画布快捷键和本地运行说明，不添加没有实现的高级参数。

### 11. 新手跟练与软件更新

- 新手跟练：提供「创建项目 → 打开无限画布 → 铺时间线 → 导出成片」四步卡片；按钮分别关闭弹层并执行新建项目、`go('canvas')`、`go('timeline')`、打开时间线导出流程。步骤入口必须调用真实功能。
- 软件更新：显示当前版本和构建类型（便携版）；提供「打开安装包目录」。新增 `settings:updates` 扫描工作区 `release/mCodex *.exe`，比较本地安装包版本并显示是否有更新的本地包；不伪造在线检查或自动更新。没有本地更新时明确显示「暂无更新的本地安装包」。

### 12. 主进程、预加载与保存链路

修改 [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts)：

- 扩展 `Settings` 及 `readSettings()` 默认值；旧配置缺失字段全部回退默认值，已有 `apiConfigs` 仍经 `normalizeApiConfigs()`。
- `studio:info` 返回所有通用设置及脱敏状态；`studio:settings:save` 保存后统一应用主题相关主进程状态、托盘、自启动、网络。
- 增加托盘、关闭行为、退出标记和 `before-quit` 处理；避免托盘模式下 `window-all-closed` 错杀后台任务。
- 增加存储、记忆、更新查询所需 IPC；记忆文本只在启用时进入模型上下文。

修改 [preload.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/preload.ts)：只暴露上述新 IPC 的最小 typed API，不开放任意文件删除或任意进程执行。

修改 [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js)：

- `openSettings()` 改为回填全部栏目并默认激活上次栏目；新增 `switchSettingsPage()`、`applyAppPreferences()`、通用设置事件绑定。
- 保留原接口处理函数，移动 DOM 后仍使用同一 ID；新增存储、记忆、网络和更新处理。
- 所有保存操作更新 `state.info` 后调用应用级偏好，关闭弹层不再作为保存的必要条件。

## Assumptions & Decisions

- 不包含付费、会员、充值、云同步和云端在线升级。
- 「账号管理」为本机资料页；「软件更新」为本地安装包检查，二者在 UI 明示边界。
- 语言仅简体中文，不显示不可用的英文选项。
- 主题和浮岛布局真实影响界面；AI 建议复用本地建议数据；记忆由用户显式管理。
- 所有旧设置保留并迁移；不重命名现有接口槽位和配置键。
- 3D 导演台、时间线和资产库内嵌面板等现有画布功能不在本轮改动范围，只确保主题/浮岛样式兼容。

## Verification

1. 运行 `node --check` 检查渲染脚本、`npm run typecheck`、`node scripts/build-desktop.mjs`。
2. 使用 CDP 实测设置弹层：11 个栏目切换、通用页布局、各子页控件存在、Esc/遮罩关闭、无 `Runtime.exceptionThrown`。
3. 切换深色/浅色/跟随系统、浮岛布局，截图检查首页、画布、设置页；开关写入 `settings.json`，页面刷新后状态保持。
4. AI 建议：开启时 Tab 能填入，关闭时不出现；去水印开启只影响之后的图片请求，已有资产字节不变。
5. 记忆：添加/删除/清空后刷新保持；开启时进入请求上下文，关闭后不注入。
6. 存储：创建临时代理文件，确认只清理 `proxies`，素材与项目文件保留。
7. 网络：分别保存系统/直连/非法代理/有效代理格式，检查校验和真实请求结果；测试失败必须显示错误。
8. 托盘/关闭/自启动：查询并验证实际 Electron 状态；测试最小化到托盘、托盘恢复和退出，测试后恢复用户原设置。
9. 回归现有模型保存/测试、七槽位保存/重置、ComfyUI 状态、存储统计和画布生成器。
10. 截图确认后 bump 至下一版本，打包 `release/mCodex <ver>.exe` 并启动交付；在结果中分别列明已实测项与无法自动验证的系统行为。
