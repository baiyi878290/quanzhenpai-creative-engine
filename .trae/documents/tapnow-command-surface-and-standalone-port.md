# TapNow 内置命令技术分析 · mCodex 单机化实施方案

> 分析对象：`D:\Program Files\TapNow\TapNow.exe`（v0.4.411）
> 目标：把 TapNow 的内置命令体系与相关能力，在 mCodex（`F:\mCodex-Studio`，v0.47.0）里做成**纯单机实现**
> 取证原则：所有结论标注证据来源；无证据的部分明确标为「未验证」，不做推测

---

## 一、结论摘要

1. **TapNow 的"内置命令"实体是一套 `tap-desktop:<域>:<动作>` 的 IPC 命令总线，共 192 条通道、25 个域。** 它不是 CLI，也不是斜杠命令；渲染层没有 command-palette 模块。真正的"命令"是主进程暴露给渲染层/嵌入应用的能力。
2. **这套体系里最有技术含量、也最值得移植的是 `system` 域的命令执行安全链**：`create-shell-command-proposal → list-shell-command-approvals → run-shell-command → revoke-shell-command-approval`，外加 `can-auto-run-shell-command` 与 `authorize-shell-automation`。这是"agent 提命令、人审批、可撤销、可白名单"的完整闭环。
3. **第二块是 `local-mcp` 域**：常驻 MCP 会话、工具发现、按服务启停、token 鉴权。mCodex 目前只有一次性 stdio 调用，差距明显。
4. **TapNow 大量能力依赖服务端**（`/api/bff/*`、账号 OAuth、社区榜单、计费）。这部分在单机版里必须用本地等价物替代，不能用"离线缓存"糊过去。
5. **mCodex 已有 82 条 IPC、完整 ReAct agent、6 个编码工具、技能库、动作总线、三家视频厂商直连**。单机化不是从零造，是**补齐 7 个缺失域 + 重构命令安全链**。

---

## 二、取证方法与证据来源

| 证据 | 方法 | 可复核命令 |
|---|---|---|
| 安装结构与版本 | 目录遍历 + `VersionInfo` | 列 `D:\Program Files\TapNow\` |
| 主进程代码 | 解析 asar 头，按 `base = 8 + sizeAt(4)` 定位 `dist/main.cjs`（1,444,163 字节） | Node 读 asar header |
| IPC 命令面 | 正则提取 `tap-desktop:*` 字面量并去重 | 见 §四 |
| 渲染层技术栈 | 解析 `web/index.html` 的 modulepreload + `workspace-chunks` JSON | 直接读取 |
| 能力契约 | 读取 index.html 内联 bootstrap 脚本中的 `tapnow-host` 协议常量 | 直接读取 |
| mCodex 现状 | 源码遍历 + IPC 正则 + 关键文件精读 | 见 §七 |

**未验证项**（明确不写结论）：`canvas-v2-gpu-runtime` 的渲染算法、`@prisma`/`pg-*` 是否被主进程实际使用（依赖树中存在但可能由 `@sentry/node` 与 OTel 自动注入引入）、服务端 BFF 的具体实现。

---

## 三、TapNow 技术架构拆解

### 3.1 进程与包结构

```
TapNow.exe                    239.2 MB   Electron 运行时
resources/
  app.asar                     21.9 MB   主进程 + 依赖
    dist/main.cjs            1,444,163 B  主进程单文件（rolldown 打包）
    dist/preload.cjs            29 KB    主窗口 preload
    dist/capture-preload.cjs    12 KB    录屏窗口 preload
    dist/embedded-app-preload.cjs 4 KB   嵌入应用 preload
    dist/studio-local-export-preload.cjs 12 KB  本地导出 preload
    dist/vendor-mcp-client.cjs  366 KB   MCP 客户端（独立分包）
    dist/vendor-electron-updater.cjs 245 KB
  native/koffi-win32-x64.node   1.54 MB  唯一原生模块（FFI）
  web/                          1000+ 文件  渲染层静态包 + 营销页
  tray/                         托盘图标
```

**关键判断**：主进程用 rolldown 打成单文件（1.4 MB），并按用途拆出 4 个 preload —— 说明它是**多窗口、最小权限**架构：录屏窗口、嵌入应用、本地导出各自只有自己需要的 preload，不共用主 preload。

### 3.2 渲染层技术栈（实测自 modulepreload 与 chunk 清单）

| 层 | 选型 | 证据 |
|---|---|---|
| 构建 | rolldown（`rolldown-runtime-*.js`） | chunk 名 |
| 框架 | React + 路由分包（`page-*.js`、`*-route-host-*.js`） | chunk 名 |
| 组件 | shadcn/ui + Radix（`vendor-shadcn-desktop-shell`、`vendor-lib-g-radix-ui-react-icons`） | chunk 名 |
| 动效 | motion（原 framer-motion） | `vendor-motion-*` |
| 画布 | **xyflow（React Flow）** + 自研 Canvas V2 | `vendor-xyflow-*`、`vendor-pkg-canvas-v2-*`（7.9 MB） |
| 富文本 | prosemirror + tiptap | `vendor-lib-prosemirror-*`、`vendor-lib-tiptap-core` |
| 音频 | wavesurfer.js | `vendor-lib-g-wavesurfer.js-*` |
| 图标 | lucide + tabler | 两套图标包 |
| 启动 | 自研启动分包 `desktop-startup-*` + 首帧骨架屏 | index.html 内联脚本 |

**Canvas V2 是一个独立子系统**：`canvas-v2`、`canvas-v2-world`、`canvas-v2-gpu-runtime`、`canvas-v2-relight`、`canvas-video-editor-host`、`canvas-chat-dialog-v2`、`agent-buddy-layer`、`canvas-comment-layer`。它把"世界坐标层 / GPU 渲染 / 重新打光 / 视频编辑器 / 画布内对话"拆成独立分包，说明画布内可以直接跑 Agent 对话与视频编辑。

### 3.3 主进程模块（按依赖与分包推断）

- **electron-updater** + `app-update.yml`：应用自动更新
- **web-bundle 双通道更新**：`web-bundle-check / apply / confirm-boot` —— 渲染层包可独立于安装包热更，且有"确认启动"回滚保护
- **@sentry/\*** + `@opentelemetry/*` + `import-in-the-middle`：遥测与分布式追踪注入
- **koffi**：FFI，用于调用 Win32 API（推测用途：窗口层级、焦点、置顶；未验证）
- **vendor-mcp-client**：常驻 MCP 客户端

---

## 四、内置命令面：192 通道 / 25 域

### 4.1 命名与协议规范

```
tap-desktop:<域>:<动作>          例：tap-desktop:system:run-shell-command
```

- 渲染层不直接写字符串，而是引用常量对象（`Yn.*`、`Y.*`），打包后常量被内联，但仍可在主进程 bundle 中枚举
- 另有一套协议通道用于**嵌入应用**：`tapnow-host` contract **v1.0**
  - 必要能力：`session`、`system.openExternal`
  - 可选能力：`session.prefetch`、`notifications`、`downloads`、`files.pick`、`clipboard.writeText`、`files.access`、`window.controls`、`window.drag`、`externalApps.view/keep/theme`、`headerLayout.v1`
  - 会话交换：`POST /api/bff/partner/embed/session-exchange`，32 字节随机 nonce（base64url），15 s 超时，单消息上限 500 MB，事件缓冲 50 条

这就是 TapNow 的**能力协商模型**：宿主提供能力清单，嵌入应用声明需要哪些，缺一不可启动。

### 4.2 分域清单

| 域 | 通道数 | 关键命令 | 性质 |
|---|---|---|---|
| `system` | 14 | `create-shell-command-proposal`、`run-shell-command`、`list-shell-command-approvals`、`revoke-shell-command-approval`、`can-auto-run-shell-command`、`authorize-shell-automation`、`list-apps`、`open-app`、`open-external-url`、`open-granted-file`、`reveal-granted-file`、`open-permission-settings`、`set-window-layout`、`set-window-theme` | **核心：命令执行与授权** |
| `local-mcp` | 7 | `list`、`list-tools`、`call-tool`、`set-enabled`、`set-token`、`open-setup`、`changed` | **核心：MCP 工具面** |
| `local-files` | 24 | `list-grants`、`revoke-grant`、`revoke-all-grants`、`set-access-mode`、`get-access-policy`、`read-file`、`read-range`、`hash`、`write-file-in-directory`、`list-directory-tree`、`organize-directory`、`resolve-upload-file` … | 目录级授权模型 |
| `external-apps` | 28 | `ensure-session`、`authorize-request`、`complete-authorize`、`set-bounds`、`set-visible`、`capture-snapshot`、`get-assets`、`load-asset-thumbnail`、`park`、`prewarm`、`probe-cinemap-origin` … | 嵌入第三方应用并托管窗口 |
| `capture` | 16 | `start-region`、`prepare-recording`、`append-chunk`、`finish-recording`、`copy-image`、`set-shortcut`、`shortcuts-changed`、`request-stop` | 区域录屏 |
| `screen-capture` | 3 | `list-sources`、`capture`、`get-status` | 屏幕采集源 |
| `diagnostics` | 12 | `get-perf-snapshot`、`report-memory-context`、`append-agent-trace`、`get-agent-trace`、`claim-startup-timing`、`toggle-perf-monitor` | 性能与 agent 轨迹 |
| `studio-local` | 11 | `export-start`、`export-progress`、`export-cancel`、`save-pick`、`save-write`、`save-abort`、`capabilities` | 本地导出/保存 |
| `downloads` | 9 | `start`、`progress`、`choose-directory`、`set-preferences`、`select-save-target`、`release-save-target`、`reveal` | 下载队列 |
| `updates` | 8 | `app-check/download/install`、`web-bundle-check/apply/confirm-boot`、`get-state`、`status` | 双通道更新 |
| `auth` | 7 | `credentials-get/set/clear`、`google-callback`、`session-callback`、`get-web-origin`、`claim-first-launch-welcome` | 账号（单机不需要） |
| `preview` | 7 | `set-token`、`select`、`apply`、`reset`、`open` | 预览沙箱 |
| `canvas-snapshot` | 5 | `put`、`get`、`delete`、`clear-account`、`retain-only` | 画布快照 |
| `cinemap-runner` | 5 | `run`、`stop`、`state`、`frame`、`watch-frames` | 视频帧渲染 |
| `media` | 5 | `get-camera-status`、`request-camera`、`get-microphone-status`、`request-microphone`、`get-screen-status` | 设备权限 |
| `jianying` | 4 | `export`、`progress`、`cancel`、`reveal` | 剪映草稿导出 |
| `shell-query-cache` | 4 | `read`、`write`、`clear`、`cleared` | 查询缓存 |
| `storage` | 9 | `get-info`、`clear-cache`、`clear-logs`、`clear-temp`、`create-diagnostic-report`、`export-diagnostic-report` … | 存储与诊断包 |
| `notifications` | 3 | `show`、`navigate`、`get-status` | 系统通知 |
| `native-window` | 2 | `get-focus`、`focus-changed` | 焦点 |
| `network` | 2 | `get-route-state`、`route-status` | 网络路由态 |
| `agent-setup` | 2 | `read`、`scan` | Agent 环境探测 |
| `background-work` | 1 | `home-idle` | 空闲后台任务 |
| `navigation` / `app` / `shell-upload` | 1/1/2 | `navigate`、`get-platform`、`available/take-pending` | 平台 |

### 4.3 核心之一：命令执行安全体系（`system` 域）

这是 TapNow 区别于"直接给 agent 一个 shell"的地方。四条命令构成闭环：

```
① create-shell-command-proposal   生成提案（命令 + 用途 + 风险等级），不执行
② list-shell-command-approvals    列出待批/已批提案
③ run-shell-command               执行（内部先查 can-auto-run-shell-command）
④ revoke-shell-command-approval   撤销授权（可随时收回）
   can-auto-run-shell-command     判定：是否命中白名单/自动化授权
   authorize-shell-automation     授权"自动运行"档位（免逐次确认）
```

**设计要点（可从命名直接读出，无需推测）**：

- **提案与执行分离**：提案是数据对象，不是"确认对话框"。因此可以排队、可以批量审、可以审计
- **授权可撤销**：`revoke` 独立成命令，说明授权是**持久化状态**，不是一次性布尔
- **三级档位**：`can-auto-run`（自动放行判定）+ `authorize-shell-automation`（开启自动档），配合逐次审批，构成"逐次 / 白名单 / 全自动"三态
- **权限外置**：`open-permission-settings`、`open-granted-file` 表明权限状态有独立 UI，不是散落在各对话框

### 4.4 核心之二：MCP 工具面（`local-mcp` 域）

```
list          已配置的 MCP 服务
list-tools    某服务暴露的工具清单（用于渲染工具面板 / 注入 agent）
call-tool     调用工具
set-enabled   启停单个服务
set-token     配置鉴权 token
open-setup    打开配置引导
changed       服务配置变更广播
```

关键差异：**`list-tools` 是独立命令**，意味着工具清单在调用前就能拿到并展示 —— 服务是**常驻会话**，不是每次 spawn 一个新进程。这对 agent 的工具路由和 UI 呈现都是硬要求。

---

## 五、能力边界、差异化优势与适用场景

### 5.1 能力边界

**能做**：
- 节点式画布（xyflow 图模型 + 自研 GPU 渲染层），画布内可直接对话、编辑视频、评论
- 多模态生成流水线（图/视频/音频），由 `vendor-pkg-tap-models` 统一封装
- 命令执行闭环（提案/审批/白名单/撤销）
- 常驻 MCP 工具接入
- 目录级文件授权（grant/revoke/access-mode）
- 区域录屏 → 素材入画布
- 嵌入第三方应用并托管窗口（`external-apps` 28 条）
- 剪映草稿导出、本地导出/保存
- 双通道更新（安装包 + 渲染层热更）

**不能做 / 依赖服务端**：
- 账号、团队、组织、配额、计费（`auth`、`billing` chunk、BFF）
- 社区、榜单、模型竞技场（`arena-*`、`model-arena` chunk）
- 任何 `/api/bff/*` 能力在断网时不可用

### 5.2 差异化优势（与同类对比）

| 维度 | 常见做法 | TapNow 做法 | 差异点 |
|---|---|---|---|
| Agent 执行命令 | 直接给 shell，靠提示词约束 | 提案 → 审批 → 白名单 → 撤销 | **可审计、可回滚** |
| MCP 接入 | 每次调用 spawn 进程 | 常驻会话 + `list-tools` 预发现 | **工具清单可先展示** |
| 文件访问 | 全盘或仅工作区 | 目录 grant + access-mode + revoke | **授权粒度到目录** |
| 画布 | 纯前端图编辑 | 图模型 + GPU 渲染层 + 画布内对话 | **画布即工作台** |
| 更新 | 只更新安装包 | 安装包 + 渲染层双通道，带 confirm-boot | **可回滚热更** |
| 嵌入应用 | 新开窗口 | preload 隔离 + 能力协商 + bounds 托管 | **能力最小化** |

### 5.3 适用场景

- 视频/短剧创作：画布编排分镜、生成素材、时间线、导出剪映
- 需要 agent 改本地文件并执行命令，但**不能让 agent 无约束跑命令**的场景
- 需要接入多个本地/远程 MCP 服务并统一管理
- 需要录制屏幕/窗口作为素材

### 5.4 不可替代特性判定

| 特性 | 是否不可替代 | 理由 |
|---|---|---|
| 命令提案-审批-撤销闭环 | **是** | 同类多为"确认/拒绝"一次性弹窗，缺持久授权与撤销 |
| 常驻 MCP + 工具预发现 | **是** | 一次性 spawn 无法支撑工具面板与稳定会话 |
| 目录级 grant 模型 | **较强** | 比"工作区根目录"灵活，比"全盘"安全 |
| 画布内 Agent 对话 | 中等 | 可用独立聊天窗替代，但体验差距大 |
| 嵌入外部应用托管 | 弱（业务绑定） | 与具体厂商站点耦合，单机版无对等物 |
| 双通道热更 | 中等 | 单机版可用本地包替代，但需自建回滚 |

---

## 六、底层工作原理

### 6.1 命令提案-审批-执行流程（可落地模型）

```
渲染层/Agent
   │  ① 需要执行命令
   ▼
create-shell-command-proposal({command, cwd, reason, risk})
   │  → 返回 proposalId，写入待审队列（不执行）
   ▼
UI 审批面板 ← list-shell-command-approvals()
   │  ② 用户批准 / 拒绝 / 勾选"以后同类自动允许"
   ▼
run-shell-command({proposalId})
   │  ③ 内部先 can-auto-run-shell-command() 判定档位
   │     逐次档 → 必须有本次批准记录
   │     白名单档 → 命中规则即放行
   │     自动档 → 直接放行（需 authorize-shell-automation 开启）
   ▼
spawn(command, {cwd, shell})  → 流式回传 stdout/stderr → exit code
   │
   ▼
④ 审计记录（谁批的、什么时候、结果如何）
   ⋮
revoke-shell-command-approval(id)  ← 任何时候可收回
```

**为什么这样设计**：把"批准"变成持久对象，才能支持（a）批量审批、（b）事后审计、（c）定时/后台任务在无人值守时按白名单运行、（d）撤销。一次性 `confirm()` 做不到以上任何一条。

### 6.2 Agent 回合与工具路由（TapNow 侧证据 + mCodex 对照）

TapNow 侧证据：`vendor-pkg-agent`、`vendor-pkg-agent-deferred`、`horizon-turn`、`horizon-turn-store`、`use-horizon-turn-hold`、`canvas-chat-dialog-v2`、`agent-buddy-layer`、`diagnostics:append-agent-trace`。

可确认的结构特征：
- 回合状态**外置到 store**（`horizon-turn-store`），且用 `*-deferred` 分包延迟加载 → 回合状态需跨路由/跨面板存活
- 有 `turn-hold` 语义 → 回合可被挂起（等待工具结果或用户输入）
- 有 agent trace 记录（`append-agent-trace` / `get-agent-trace`）→ 回合可回放

### 6.3 画布图模型

证据：`vendor-xyflow`（React Flow）+ `canvas-v2-world` + `canvas-v2-gpu-runtime`。

可确认：节点/边由 xyflow 承载，另有"world"层（世界坐标）与 GPU 运行时负责大规模渲染与变换；`canvas-v2-relight` 说明存在独立的重新打光子模块（图像后处理）。

未验证：GPU 运行时的具体实现（WebGL/WebGPU）、节点执行的拓扑调度算法。

### 6.4 关键技术选型依据（可解释部分）

| 选型 | 依据 |
|---|---|
| Electron 多窗口 + 分用途 preload | 录屏/嵌入/导出各自的权限面不同，共用 preload 会放大攻击面 |
| rolldown 单文件主进程 | 1.4 MB 单文件，减少 asar 内 require 解析开销，利于启动 |
| web-bundle 热更 + confirm-boot | 渲染层迭代频率远高于主进程，需独立发布并保证可回滚 |
| xyflow 而非自研图引擎 | 交互（拖拽/缩放/连线/选择）成熟，自研成本高；自研部分放在渲染性能层（world + GPU） |
| koffi 而非 native 编译 | 免维护 N-API 编译链，直接调 Win32 |
| shadcn/Radix | 无样式绑定、可复制到项目，便于自定义主题（与 `theme-preference.ts` 一致） |
| 能力契约 `tapnow-host` v1.0 | 嵌入应用可在不确定宿主版本时安全降级 |

---

## 七、mCodex 现状与差距矩阵

### 7.1 现状（实测）

| 层 | 现状 |
|---|---|
| 版本 | `0.47.0` |
| 主进程 | `src/desktop/main.ts` 133 KB，**82 条 IPC**，全部字符串直写 |
| 渲染层 | `canvas.js` 377 KB、`studio.js` 143 KB、`studio.html` 262 KB、`timeline.js` 28 KB（原生 JS + 手写 CSS，1221 条规则，设计令牌体系已建） |
| Agent | `src/agent/agent.ts` ReAct 循环 + `verify.ts` 验证回修 + `orchestrator.ts` 编排 |
| 工具 | `fs / shell / pack / studio`，`CORE_TOOLS` 6 个、`PACK_TOOLS` 5 个、`APP_TOOLS` 1 个 |
| 安全 | `src/safety.ts`：`Approval{ask/auto/readonly}` + 会话内 `always` 集合 + `resolveInRoot` 工作区硬限制 |
| MCP | `integrations:*` 内一次性 stdio 调用，65 s 超时，无工具发现、无常驻 |
| 厂商 | 三家视频直连（方舟/可灵/百炼）+ 图生图 + Comfy + TTS |
| 已有对应 | 画布快照 4 条、剪映草稿、本地导出、更新检测、技能库、动作总线、hermes 意图 |

### 7.2 差距矩阵

| TapNow 域 | mCodex 现状 | 差距等级 | 单机化取舍 |
|---|---|---|---|
| `system` 命令闭环 | 仅 `run_shell` + 会话内 `Approval` | **高** | **完整对齐**：提案/审批/白名单/撤销/审计 |
| `local-mcp` | 一次性 stdio | **高** | **完整对齐**：常驻会话 + 工具发现 + 启停 + token |
| `local-files` grant | `resolveInRoot` 单工作区 | **高** | **对齐**：多目录 grant + revoke + access-mode |
| `capture` / `screen-capture` | 无 | 中 | 对齐：区域录屏 → 素材入画布 |
| `downloads` | 无 | 中 | 对齐：下载队列 + 进度 |
| `diagnostics` | 无 | 中 | 对齐：agent trace + 性能快照（本机写文件，不上报） |
| `studio-local` | 部分（导出/保存） | 低 | 补齐 `capabilities` 与进度/取消 |
| `updates` | 本地包检测 | 低 | 改为本地包 + 渲染层版本戳，不做远程 |
| `canvas-snapshot` | 4 条已对齐 | 极低 | 保留 |
| `jianying` | `draft:jianying` 已对齐 | 极低 | 保留 |
| `media` 设备权限 | 无 | 低 | 对齐（查询 + 申请） |
| `notifications` | 无 | 低 | 对齐（系统通知） |
| `storage` / `shell-query-cache` | 部分 | 低 | 对齐 |
| `external-apps` | 无 | — | **不移植**：强绑定厂商站点，单机无对等物 |
| `auth` / `preview` / `billing` | 无 | — | **不移植**：单机无账号体系 |
| `cinemap-runner` | Comfy 已覆盖 | — | 不单独移植 |
| `background-work` / `network` / `native-window` | 无 | 低 | 最小实现（空闲任务 + 网络态 + 焦点） |

---

## 八、单机化目标架构

### 8.1 分层

```
┌─────────────────────────────────────────────────────────┐
│ 渲染层  canvas.js / studio.js（原生 JS，不引 React）      │
│  · 命令审批面板   · MCP 工具面板   · 录屏控制条            │
│  · 目录授权管理   · 下载队列       · 诊断面板             │
└───────────────────────┬─────────────────────────────────┘
                        │ preload.ts（最小暴露面）
┌───────────────────────▼─────────────────────────────────┐
│ 命令总线  src/desktop/bridge/channels.ts（常量，唯一真源） │
│          src/desktop/bridge/router.ts（注册 + 参数校验） │
└───────────────────────┬─────────────────────────────────┘
        ┌───────────────┼───────────────┬──────────────┐
        ▼               ▼               ▼              ▼
  commandPolicy.ts   mcpSession.ts   fileGrants.ts   capture.ts
  （提案/审批/白名单） （常驻 MCP）    （目录授权）     （录屏）
        │               │               │              │
        └───────────────┴───────┬───────┴──────────────┘
                                ▼
                       本地存储 dataDir()
                 proposals.json / approvals.json
                 mcp.json / grants.json / traces/
```

### 8.2 关键决策

| 决策 | 内容 | 理由 |
|---|---|---|
| D1 渲染层技术 | **不引入 React/shadcn 运行时**，继续原生 JS | 现有 canvas.js 377 KB + 1221 条 CSS 规则已成型；引 React 等于整体重写，风险远大于收益。shadcn 的**设计令牌方法论**已落地（灰阶/金色/状态/字号/间距/层级/阴影） |
| D2 命令总线 | 新增 `bridge/channels.ts` 常量表，逐步替换 main.ts 里的字符串 | 192 条级别必须集中管理，否则拼写错误只能在运行时暴露 |
| D3 命令安全链 | 提案持久化到 `proposals.json`，授权到 `approvals.json` | 支持撤销、审计、无人值守白名单 |
| D4 默认档位 | 默认"逐次审批"；切"自动"需显式授权并落盘 | 安全默认 |
| D5 MCP | 常驻子进程 + JSON-RPC 会话 + `tools/list` 缓存 | 对齐 `list-tools` 预发现 |
| D6 目录授权 | 显式 grant（路径 + 模式 + 有效期），默认仅工作区 | 对齐 `local-files` 模型 |
| D7 遥测 | **不引入** @sentry/@opentelemetry | 单机版不应有外发；诊断只写本地文件 |
| D8 更新 | 不做远程更新；保留本地包检测 + 渲染层版本戳 | 单机无分发渠道 |
| D9 嵌入应用 | 不移植 | 无对等物 |

---

## 九、分期实施计划

> 每期结束都必须通过现有 58 项回归 + 该期新增断言。所有新增通道命名沿用 `mcodex:<域>:<动作>`。

### P1 · 命令安全链（核心，先做）

**新增文件**

- `src/desktop/commandPolicy.ts`
  - `proposeCommand(input): Proposal` —— 生成提案（id/命令/cwd/理由/风险分类/时间/来源）
  - `listProposals(filter)` / `getProposal(id)`
  - `approveProposal(id, scope: 'once' | 'kind' | 'exact')` / `rejectProposal(id)`
  - `canAutoRun(command)` —— 三级判定：`once` / `allowlist` / `auto`
  - `revokeApproval(id)` / `listApprovals()`
  - `setAutomation(enabled)` / `getAutomation()`
  - 持久化：`dataDir()/command-policy/{proposals,approvals,settings}.json`，写入用临时文件 + rename 原子替换
  - 风险分类复用 `src/tools/shell.ts` 的 `SAFE_PATTERNS / DANGER_PATTERNS`，抽到共享模块 `src/shared/commandRisk.ts` 供两边导入
- `src/desktop/bridge/channels.ts` —— 命令常量表（先覆盖新增 + 现有高频通道）
- `src/desktop/bridge/router.ts` —— `register(channel, handler, schema?)`，统一 try/catch 与参数校验

**修改文件**

- `src/desktop/main.ts`
  - 新增 6 条通道：`mcodex:system:propose-command`、`approve`、`reject`、`run-approved`、`list-approvals`、`revoke-approval`
  - `run-approved` 内部必须走 `canAutoRun`，**不得**直接执行
  - 现有 82 条 IPC 逐步迁到 `router.register`（本期只迁新增 + 与命令链相关的）
- `src/desktop/preload.ts` —— 暴露 `commandPolicy` 命名空间
- `src/tools/shell.ts` —— `risk()` 改调共享分类器；新增"桌面端必须经提案"分支（当 `ctx.mode === 'desktop'`）
- `src/agent/agent.ts` —— 风险工具命中时，桌面态改为"生成提案并等待"，而非终端 `confirm`

**渲染层**

- `studio.html` + `studio.js`：新增"命令审批"面板（列表 / 批准 / 拒绝 / 撤销 / 自动档开关），复用现有设计令牌（`--danger-*`、`--shadow-e2`、`--z-menu`）

**验收**：提案不执行 → 批准后执行 → 撤销后再执行被拒 → 自动档下放行 → 全部落盘可重启恢复。

**实现记录（已完成）**
- 新增 `src/shared/commandRisk.ts`、`src/desktop/commandPolicy.ts`、`src/desktop/bridge/{channels,router}.ts`
- `main.ts` 注册 7 条 `mcodex:command:*` 通道，`run` 先授权后执行，无绕过分支
- `shell.ts` / `agent.ts` 在桌面态改为提案 + `waitFor` 阻塞（提案闸门只接管 `run_shell`，其余工具保留原有确认）
- `studio.html/js` 新增「命令审批」面板；验证脚本新增 13 条断言，回归 70/70

### P2 · 常驻 MCP 会话

**新增** `src/desktop/mcpSession.ts`
- `startServer(cfg)` / `stopServer(id)` / `restart(id)`
- JSON-RPC over stdio：`initialize` → `tools/list`（缓存）→ `tools/call`
- `listServers()` / `listTools(serverId)` / `setEnabled(id, bool)` / `setToken(id, token)`
- 崩溃自动重连（指数退避，上限 3 次），stderr 落 `traces/mcp-<id>.log`
- 把 MCP 工具**动态注入** agent 工具表（与 `toolsFor()` 合并）

**修改** `main.ts`（7 条通道）、`preload.ts`、`src/tools/index.ts`（`toolsFor` 接受 mcp 工具）、`studio.js`（MCP 面板：服务列表 / 工具清单 / 启停）

**验收**：启动服务 → `tools/list` 返回 ≥1 → 调用成功 → 停用后工具从 agent 表消失 → 重启进程后配置恢复。

**实现记录（已完成）**
- 新增 `src/desktop/mcpSession.ts`（配置落盘 `mcp/servers.json`、stderr 落 `mcp/traces/`、崩溃退避重连上限 3 次、token 以 `MCODE_MCP_TOKEN` 注入）
- `main.ts` 注册 9 条 `mcodex:mcp:*` 通道，`app.whenReady` 拉起已启用服务、`before-quit` 统一收口；就绪工具以 `mcp_<serverId>_<tool>` 注入 Agent 工具表（`toolsFor(pack, { extra })`）
- `preload.ts` 暴露 `mcp` 命名空间；`studio.html/js` 新增「常驻 MCP」面板（服务列表 / 状态 / 工具清单 / 启停 / 重启 / 删除 / 新增）
- 新增夹具 `scripts/fixtures/mock-mcp-server.mjs`；验证脚本新增 7 条断言，回归 77/77
- 修复：旧进程 `close` 事件迟到会污染重启后的会话状态，改为按子进程句柄比对 + 成功启动后重置重连计数

### P3 · 目录授权模型

**新增** `src/desktop/fileGrants.ts`
- `grant(path, mode: 'ro'|'rw', ttl?)` / `revoke(id)` / `revokeAll()` / `list()`
- `checkAccess(path, need: 'ro'|'rw')` —— `resolveInRoot` 之外的第二道判定
- `setAccessMode(mode: 'workspace-only' | 'granted' | 'all')` / `getPolicy()`
- 持久化 `grants.json`；启动时校验路径仍存在，失效自动清理

**修改** `src/safety.ts`（`resolveInRoot` 改为委托 `fileGrants.checkAccess`）、`main.ts`（`local-files` 对应通道）、`preload.ts`、`studio.js`（授权管理 UI）

**验收**：未授权路径读写被拒 → 授权后放行 → 撤销后再次被拒 → `workspace-only` 模式下 grant 全部失效。

**实现记录（已完成）**
- 新增 `src/desktop/fileGrants.ts`：三档策略 `workspace-only / granted / all`，授权按路径去重、支持 `ro`/`rw` 与 TTL，启动时清理过期与路径已消失项，命中次数为内存态
- `src/safety.ts`：新增 `setAccessGuard`，`resolveInRoot(root, target, need)` 在工作区外委托授权模型；未注入 guard（纯 CLI）时保持原报错
- `src/tools/fs.ts`：`list_dir` / `read_file` / `search` 走 `ro`，`write_file` / `edit_file` 走 `rw`
- `main.ts` 注册 7 条 `mcodex:files:*` 通道（含 `resolve` 校验通道与系统目录选择器）；`preload.ts` 暴露 `files` 命名空间
- `studio.html/js` 新增「目录授权」面板（档位切换 / 授权列表 / 选择目录 / 只读或读写 / 有效期 / 撤销 / 清空）
- 验证脚本新增 9 条断言，回归 86/86

### P4 · 录屏与设备

**新增** `src/desktop/capture.ts`
- `startRegion(x,y,w,h)` / `stop()` / `cancel()`
- Electron `desktopCapturer.getSources` + `session.setDisplayMediaRequestHandler`
- 分片写盘（`appendChunk`）避免大内存；完成后落到项目 `assets/`
- `getCameraStatus` / `getMicrophoneStatus` / `getScreenStatus` / `requestCamera` / `requestMicrophone`（`systemPreferences.getMediaAccessStatus`）

**修改** `main.ts`、`preload.ts`、`canvas.js`（录屏按钮 → 素材节点）、`studio.html`（控制条，`--z-toast` 层级）

**验收**：选区录制 → 文件可播放 → 体积与时长匹配 → 取消不留残片 → 权限查询结果正确。

**实现记录（已完成）**
- 新增 `src/desktop/capture.ts`：`permissions()`（`systemPreferences.getMediaAccessStatus`）、`request(kind)`、`sources()`（`desktopCapturer` 主屏枚举 + 缩略图）、`installDisplayMediaHandler()`、`begin/appendChunk/finish/cancel` 分片会话
- 分片写盘：临时文件落 `capture-temp/<id>.webm`，`finish` 归档到 `projects/<id>/assets/录屏-<时间戳>.webm`，`cancel` 直接删除；启动时清理超过 24h 的残留分片
- 新增渲染层 `src/desktop/renderer/capture.js`：选区遮罩（拖拽 / Enter 整屏 / Esc 取消）、`getUserMedia` 桌面流 → canvas 按选区裁剪 → `captureStream` → `MediaRecorder` 每秒分片
- `studio.html`：画布左侧新增「录屏」按钮 + 选区遮罩 + 录制控制条（`--z-sheet` / `--z-toast` 层级）；`canvas.js` 录制完成后自动生成视频素材节点
- `main.ts` 注册 7 条 `mcodex:capture:*` 通道，`preload.ts` 暴露 `capture` 命名空间
- 验证脚本新增 8 条断言（权限状态 / 屏幕源 / 分片按序落盘 / 归档 / ffprobe 时长 / 临时收尾 / 取消无残片 / 入口接入），回归 94/94
- 注意：CDP 在页面加载后才接入，加载期语法错误不会被 `Runtime.exceptionThrown` 捕获；入口断言需显式检查模块是否挂载

### P5 · 下载队列 + 诊断

**新增**
- `src/desktop/downloads.ts`：`enqueue(url, target)` / `list()` / `progress` 事件 / `pause/resume/cancel` / `reveal`
- `src/desktop/diagnostics.ts`：`appendAgentTrace(turn)` / `getAgentTrace()` / `perfSnapshot()` / `memoryContext()` / `exportReport()`（只落本地 `diagnostics/`，**不上报**）

**修改** `main.ts`、`preload.ts`、`studio.js`（下载面板 + 诊断面板）

**验收**：下载进度单调递增、结束大小一致、取消清理临时文件；trace 可完整回放一次 agent 回合。

**实现记录（已完成）**
- 新增 `src/desktop/downloads.ts`：`net.request` 边下边写 `<目标>.part`，支持 Range 断点续传（206 续写 / 200 重来）、暂停保片、继续续传、取消删片与成品；串行队列，最多保留 100 条
- 新增 `src/desktop/diagnostics.ts`：JSONL 轨迹（`turn` / `note` / `run` 三类，超 2000 行自动只留最近 1500 行）、`perfSnapshot()`、`memoryContext()`、`exportReport()` 导出 Markdown 到本机 `diagnostics/`
- `src/agent/agent.ts` 增加 `onTurn` 回调，`main.ts` 把每个 ReAct 回合写入轨迹（含 toolCalls），可完整回放一次 agent 循环
- `main.ts` 注册 7 条 `mcodex:download:*` + 5 条 `mcodex:diag:*` 通道，下载变更经 `mcodex:download:changed` 推送；`preload.ts` 暴露 `downloads` / `diag` 命名空间
- `studio.html/js` 新增「下载与诊断」面板（队列进度条 + 暂停/继续/取消/定位，运行状态、轨迹列表、记录标记、导出报告）
- 验证脚本新增 9 条断言（大小一致 / 进度单调 / 暂停稳定 / 续传完成 / 取消清片 / 性能真实 / 轨迹回读 / 报告落盘 / 面板渲染），回归 103/103
- 踩坑：mock 服务用 `req.on('close')` 清定时器会立刻触发（请求体读完即 close），导致分块响应永不结束、客户端挂起；改用 `res.on('close')`

### P6 · 收口

- 补齐 `studio-local` 的 `capabilities`、`export-progress`、`export-cancel`
- 通知：`mcodex:notifications:show`
- 存储：`clear-cache` / `clear-logs` / `clear-temp` / `get-info`
- `shell-query-cache`：读/写/清
- 通道常量表覆盖全部通道，`main.ts` 不再出现裸字符串
- 文档 + 版本号 `0.48.0` + 打包 + 打包版复验

**实现记录（已完成）**
- `channels.ts` 新增 `CH_LOCAL`（11 条）与 `CH_IPC`（149 条既有通道常量）；`main.ts` / `preload.ts` 不再出现裸通道字符串（`ipcMain.handle` / `ipcRenderer.invoke` 全部走常量）
- 能力面：`capabilities()` 汇总版本、运行时、八项功能开关与 MCP/授权/待审批计数；`export-progress` / `export-cancel` 由导出任务状态 + `activeFfmpeg` 句柄支撑，取消会真正 kill 掉 ffmpeg
- 通知：`mcodex:local:notify` 走系统 `Notification`，不支持时返回明确错误
- 存储：`storage` 按 7 个数据目录分桶统计；`clear-cache`（内存缓存 + Chromium cache）、`clear-logs`（mcp 轨迹 + diagnostics）、`clear-temp`（录屏分片 + `.part` + 导出临时目录）
- `shell-query-cache`：`cache-get` / `cache-set` / `cache-clear`，内存键值 + 200 条上限淘汰
- 渲染层「下载与诊断」页补入「本机能力」卡片与清缓存 / 清日志 / 清临时文件 / 测试通知按钮
- 版本升到 `0.48.0`；打包产物 `release/mCodex 0.48.0.exe`，开发态与打包态均 **111/111** 通过
- 打包注意：本机访问 GitHub 受限时 `electron-builder` 会卡在下载 Electron 发行包；用 `npx electron-builder --win portable -c.electronDist=node_modules/electron/dist` 复用本地 Electron 即可离线出包

---

## 十、假设与决策

| # | 假设/决策 | 影响 | 若假设不成立 |
|---|---|---|---|
| A1 | TapNow 命令链的授权是持久化的 | P1 需要落盘存储 | 若仅为内存态，P1 可简化为会话内 + 落盘增强，工作量减半 |
| A2 | mCodex 不引入 React | P1–P6 全部 UI 用原生 JS | 若要求 React，需整体重写渲染层，另行评估 |
| A3 | 单机版不含任何外发遥测 | 不引 sentry/otel | — |
| A4 | `external-apps` / `auth` / `billing` / `preview` 不移植 | 少 41 条通道 | 若必须对齐，需自建站点托管，超出单机范畴 |
| A5 | MCP 用 stdio 常驻（不用 HTTP 传输） | P2 只实现 stdio | 若需 HTTP/SSE，P2 追加一档 |
| A6 | 录屏输出 mp4（经 ffmpeg 已依赖） | P4 复用现有 ffmpeg 封装 | 若需 gif，追加转码分支 |
| A7 | 命令风险分类规则沿用现有 `shell.ts` | 不新增规则集 | — |

---

## 十一、验证方案

| 层级 | 内容 |
|---|---|
| 单元 | `commandPolicy` 三级判定矩阵（once/allowlist/auto × 命中/未命中）；`fileGrants.checkAccess` 越界用例；MCP JSON-RPC 编解码 |
| 集成 | mock 子进程充当 MCP 服务；mock ffmpeg 校验录屏分片拼接 |
| 端到端 | 扩 `scripts/verify-video-node.mjs` 为 `verify-studio.mjs`：新增 P1–P6 各期断言，覆盖"提案-批准-执行-撤销"闭环、MCP 工具注入、授权撤销 |
| 回归 | 现有 **58 项全部保持通过**；每期结束跑一次 |
| 打包 | `0.48.0` 打包后 `VERIFY_EXE="release/mCodex 0.48.0.exe"` 复验全量 |
| 清理 | 测试项目、`.verify-profile`、临时脚本全部清除；C 盘痕迹归零 |

**验收基线**：新增断言数 ≥ 每期 6 条，总断言数从 58 → ≥ 94；打包版与开发态结果一致。
