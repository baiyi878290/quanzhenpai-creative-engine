# BeefTV 技术拆解与全帧引擎适配报告

> 调研对象：`github.com/glanderness/BeefTV`，`main` @ `bb002501`（2027-01-02 抓取），`VERSION` = `v3.1.0`（README 首页仍写 v2.1.5，已落后）
> 调研方式：GitHub API + raw 逐文件读取，未克隆仓库、未引入任何 BeefTV 源码
> 用途：**内部技术参考**。全文为架构与流程的事实拆解 + 面向全帧引擎的自研建议，**不含代码搬运**

---

## 0. 三条先说清的结论

1. **它不是 Electron 项目**。后端是 **Go 1.26 + Gin + GORM/SQLite**，桌面壳是 **Wails v2.16（WebView2）**，前端是 **React 19 + Vite**。全帧引擎是 **Electron + TypeScript 单进程 Node + 渲染层原生 JS**。两者**没有可直接移植的代码层**，可迁移的只有**架构决策与数据协议**。
2. **许可不是开源**。`LICENSE` 为自研 *BeefTV Source Available License 1.0*（Part A）+ 历史 MIT（Part B）。§3 允许「个人使用、研究、你组织内部工作」，所以**内部参考是许可允许的**；但 §5(a) 明确禁止把其代码「嵌入 / 打包进另一个产品对外提供」，§5(c) 禁止提供 External Service。**因此本报告的定位是：读它的设计，在我们自己的代码里重写。**
3. **它能教我们的不是功能列表，而是五个工程机制**：唯一写权威 `/api/ops`、画布 CAS 版本控制、`clientOperationId` 幂等、`@[node:id]` 显式数据引用、生成预算门控。这五点恰好对应全帧引擎当前的薄弱处。

---

## 1. 授权边界（决定"能做什么"）

| 条款 | 原文要点 | 对我们的含义 |
| --- | --- | --- |
| §1 | 覆盖范围仅限 BeefTV 新原创部分；历史 MIT 部分继续 MIT；第三方/模型/字体排除 | 不能整体假定"MIT" |
| §3 | 授予复制、修改权，限个人使用、研究、**组织内部工作**（含为客户做的商业创作），可自托管、私下修改 | 内部研读、内部试用 → 允许 |
| §4 | 社区分发须附许可、以同一许可提供、标注改动、不得做 §5 行为 | 对外分发受强约束 |
| §5(a) | 未经书面授权不得售卖/收费/白标/**嵌入或与其它产品捆绑** | **把代码放进全帧引擎对外发布 = 需授权** |
| §5(c) | 不得提供 External Service（托管/远程访问/API） | 做成在线服务 = 需授权 |
| §7 | 须保留版权与许可声明，不得冒充官方版本 | 即便内部也应保留出处标注 |

**操作红线**：不复制其源码文件进 `F:\mCodex-Studio`；引用其思路时在注释/文档中注明来源；若要对外发布带 BeefTV 代码的版本，先联系 `lucas@bf-labs.cn` 取得书面授权。

---

## 2. 仓库结构（16 个顶层目录）

| 目录 | 职责 | 证据 |
| --- | --- | --- |
| `web/` | 前端工作台（包名 `infinite-canvas`）：画布渲染与交互、状态、API 客户端 | `web/package.json` |
| `backend/` | Go 本地后端：HTTP API、任务/资源持久化、模型渠道转发、助手运行时管理 | `backend/go.mod`、`AGENTS.md` |
| `agent-host/` | 创作助手会话宿主（Node，基于 `@earendil-works/pi-*` 1.12.0），经本地端口对接 Go 的 `/api/assistant/*` | `agent-host/package.json` |
| `packages/` | 仅 `@beeftv/plugin-sdk` 0.3.0（Apache-2.0），给第三方插件作者的类型与辅助函数 | `packages/plugin-sdk/package.json` |
| `plugins/` | 面向**外部 Agent**（Claude Code / Codex）的 Skill 插件包，含 26 个官方技能 | `plugins/beeftv-skills/plugin.json` |
| `plugin-packages/` | 面向 **BeefTV 自身运行时**的插件 ≈55 个：模型协议适配器 + 画布/时间线扩展 | `plugin-packages/ollama-chat/manifest.json`、`interface-manifest.schema.json` |
| `build/` | 预编译 runtime 产物清单（如 `depth-runtime-manifest.json`） | `build/depth-runtime/` |
| `tools/` | Python 工具链（`depth-capture`：`export_onnx.py`、`pyproject.toml`） | `tools/depth-capture/` |
| `scripts/` | 60+ 构建/发版/门禁脚本（`build-beeftv-release.sh`、`structure-budget.mjs`、`deadcode-budget.mjs`、`publish-desktop-r2.py`） | `scripts/` |
| `fixtures/` | 契约与错误码夹具：`generation-error-codes.json`、`video-capability-defaults.json`、`model-catalog/` | `fixtures/` |
| `docs/` | 文档站（MDX）：`overview/features`、`backend/http-api`、`backend/backend-database`、`plugins/skills`、`backend/external-agents` | `docs/content/docs/` |
| `licenses/` | 第三方许可归档（GPL/LGPL 全文 + FFmpeg Windows 元数据），供生成 `THIRD_PARTY_NOTICES.md` | `licenses/README.md` |
| `fixtures` / `.agents` / `.claude-plugin` | 后者各含一个 `marketplace.json`，把 `plugins/beeftv-skills` 挂成 Agent 插件市场条目 | `.agents/plugins/marketplace.json` |

**结构特征**：无根 `package.json`，不是 npm workspace monorepo；`web` 与 `agent-host` 各自独立安装依赖，Go 后端独立构建。目录按「端」切，不按「功能域」切。

---

## 3. 技术栈

### 3.1 前端 `web/`

| 类别 | 选型 |
| --- | --- |
| 框架 | React **19.2.7**、TypeScript **^7.0.2**、Vite **^8.3.8**、React Router ^8.5.2 |
| UI | Ant Design ^6.5.1、Tailwind ^4.3.3、react-aria-components ^1.21.1 |
| 状态/数据 | Zustand ^5.0.14、TanStack Query ^5.101.2、TanStack Virtual ^3.14.8 |
| 3D/媒体 | three ^0.185.1、@react-three/fiber ^9.6.1、@vidstack/react 1.15.6 |
| 本地存储 | localforage ^1.10.0、idb 8.0.3、fflate ^0.8.3 |
| 工具链 | 包管理 **bun 1.4.2**，dev 端口 3000 |

**画布渲染**：`web/package.json` 里**没有** react-flow / konva / pixi 等画布库 → 自研渲染。`CHANGELOG.md` v3.0.6 记载连线走自绘 Canvas 2D 缓冲层，节点数 ≥120 时切 WebGL2 并回退 Canvas 2D。

### 3.2 后端 `backend/`（Go）

`go 1.26.0`；Gin **1.12.0**；GORM **1.31.2** + `gorm.io/driver/sqlite` 1.6.0 + `mattn/go-sqlite3` 1.14.52；
桌面壳 **Wails v2.16.0 + go-webview2 1.0.22**；MCP **`modelcontextprotocol/go-sdk` 1.8.0**；火山 `volc-sdk-golang` 1.0.257；`aws-sdk-go-v2` 1.47.3；OpenTelemetry 1.47.0。

### 3.3 Agent 运行时 `agent-host/`

钉选 `@earendil-works/pi-ai` / `pi-coding-agent` / `pi-durable` / `pi-codemode` / `pi-mcp` **1.12.0**；`@silvia-odwyer/photon` 0.3.3（图像）；`undici` 8.12.4；`pg` ^8.23.1（网页版 profile 用）。

### 3.4 部署拓扑

- `Dockerfile`：多阶段（`oven/bun:1.3.13` 构建 `web/dist` → `nginx:1.27-alpine` 托管，`EXPOSE 3000`）；注释写明「生产镜像只构建云端工作台前端，Agent Runtime 跑在后端 Worker」。
- `docker-compose.yml`：`backend`（`:8080` 仅内网、`CANVAS_DATABASE_DRIVER=sqlite`、卷 `backend-data:/data`）+ `web`（`3000:3000`），web `depends_on: backend healthy`。
- `nginx.conf`：`/api/` 反代到 `backend:8080`；对 `/api/tasks/:id/text-events` 与 `/api/agent/runs/:id/events` **单独关闭缓冲/缓存/gzip**（SSE 逐条转发）；`client_max_body_size 1024m`。
- 通信：REST `/api`（统一信封 `{code,data,msg,reason}`）+ **SSE**（未见 WebSocket）；桌面端/CLI/MCP 另走 Windows 命名管道免 TCP。

---

## 4. 核心模块拆解

### 4.1 画布与节点系统

- 类型定义 `web/src/types/canvas.ts`：
  - `CanvasNodeData { id, type, title, position{x,y}, width, height, parentId?, metadata? }`
  - `CanvasConnection { id, fromNodeId, toNodeId, fromHandleId?, toHandleId?, fromAnchorRatio?, toAnchorRatio?, relation?, storyboardRowId? }`
  - `ViewportTransform { x, y, k }`
- **22 种内置节点类型**：`image text drawing script skill config video audio frame reusable-workflow workflow-control markdown svg html panorama compare chart colorgrade media-conversion upscale batch-table director`；插件还可注入自定义 `PluginCanvasNodeType`。
- 分组靠 `parentId`（`frame` 节点当容器框，6 种视觉样式 `glass/stacked/midnight/paper/cinema/compact`）。
- 连线除两端 id 外带 **`relation` 语义**（`storyboard-output` / `storyboard-asset-reference` / `batch-output`）与 `storyboardRowId` —— 连线不是纯视觉，承载了数据流向语义。
- 持久化：`canvas_projects.payload_json`（整份画布文档）+ **`revision` 原子 CAS**；`canvas_snapshots` / `canvas_snapshot_resources`（间隔 ≥5 分钟、每画布 ≤20 份）；`viewport` 属本机偏好，不入内容。

### 4.2 工作流引擎（两套，别混淆）

| | 画布可复用工作流 | 短剧领域工作流 |
| --- | --- | --- |
| 模型 | `backend/internal/model/models_canvas_workflow.go`：`CanvasWorkflow`(DefinitionJSON + 加密 `RecipeCipher`)、`CanvasWorkflowRevision`、`CanvasWorkflowRun`(StateJSON/Status/`ClientOperationID` 唯一索引)、`CanvasWorkflowResource` | `backend/internal/project/workflow.go`，内置模板 `short-drama-production` v2 |
| 表 | `canvas_workflows` / `_runs` / `_resources` | `workflow_template_versions` / `workflow_instances` / `workflow_step_instances` / `production_task_links` |
| 步骤 | 6 步：`story → assets → storyboard → previz → video → delivery` | |

**最值得抄的一个设计**：「上一步输出接下一步输入」不靠连线顺序猜，而是**显式引用语法 `@[node:<节点ID>]`**：
- 执行时媒体引用替换成上游节点原模型配方里对应的参考标签，文本引用替换成上游节点本次产出的文本；
- `@` 选择器只列兼容的上游，**禁止自引用与成环**；
- 连线上的 `order` 只表示同端口槽位顺序，**与执行顺序无关**。

### 4.3 Agent 运行时（`agent-host`）

- 三层：Go 控制面为唯一写权威 / 可抽离的 `pi-creative-media` / Pi 底座（`docs/content/docs/backend/creative-agent-harness.mdx`）。
- 自然语言 → 画布操作的链路文件：`canvas-turn.mjs`、`canvas-read-view.mjs`、`canvas-write-view.mjs`、`studio-digest.mjs`（把画布/分镜/任务/设定集/预算序列化成 `<beeftv_studio>` / `<beeftv_plan>` 尾块喂给模型）、`system-prompt.mjs`、`decision-card.mjs`。
- **工具注册表单一真相**：`backend/internal/operations/namespaces.go` → 生成 `agent-host/namespaces.fixture.json` → `agent-host/tool-namespaces.mjs` 按 **7 个命名空间**拆成 Pi Extension：`canvas / storyboard / generate / media / timeline / library / workspace`；长尾工具标 `deferred:true`，由 `tool_search` / `codemode` 按需加载。
- 协议：内置 MCP 客户端 + 外部 MCP（`mcp-servers.mjs`、`mcp-security.mjs`、`mcp-preview.mjs`）。
- 模型调用：pi-ai 多协议流 + `model-fetch-proxy.mjs`；接口形态由 JSON 协议插件提供（`plugin-packages/openai-chat-completions`、`anthropic-messages`）；密钥 AES-GCM 存 `local-model-config.json`，密钥文件 `.settings-key`。
- 上下文：Durable 会话 + `durable-compaction.mjs`（`beforeCompact` 摘要）+ `prompt-cache.mjs`（缓存断点前移）+ `media-retention.mjs`（媒体裁剪游标）；跨设备只同步 `AGENTS.md` 与 `prompts/*.md`。

### 4.4 媒体处理

**本机 ffmpeg 子进程，不是 wasm**（`licenses/ffmpeg-windows.json`）：
- `backend/internal/mediatools/ffmpeg.go`：抽帧、拆镜、拆图、音画分离
- `backend/internal/editing/`：`compile/execute/plan/native/native_overlay/probe/srt/subtitle_overlay/subtitle_wrap/audio_loop_crossfade` → 成片渲染
- `backend/internal/playback/transcode.go`：H.265 → H.264 预览转码；`app/video_transcode.go`、`beeftv/media_transcode.go`
- **前端只产语义计划**：`web/src/lib/timeline/timeline-to-ffmpeg.ts`；`POST /timeline/render-plan` **明确不接受 ffmpeg 参数**

### 4.5 生成任务与队列

- 提交 `POST /tasks`，`input.metadata.clientOperationId`（8–128 位）做幂等去重；同 key 改参数 → 409；`GET /tasks/by-operation/:operationId` 可恢复原任务。
- 执行：`backend/internal/generation/executor.go`、`cancellation_and_submission.go`、`gateway_preparation.go`、`image*.go` / `video.go` / `audio.go`、`module_provider.go`（JS 生成服务起 Node 子进程，`internal/pluginhost` + `agent-host/plugin-host.mjs`）。
- 队列模型：数据库持久化任务 + 进程内 worker 领取 + 条件租约 + 有界内存读缓存；handler 管 SSE。
- **`task_effects` Outbox**（schema v31）保证产物投递恰好一次。
- 失败恢复原则：**「提交结果不明不重发，只查询」**（`failure_and_call_log.go`、`internal/mediaattempt`）。
- 计费/额度：只读估价 `canvas.generation.estimate` → `canvas.generation.propose` 冻结「生成单」→ Go 侧 `ProductionMandate` 预算包（默认 ¥100 自动放行）→ 审批 `/assistant/approvals/:proposalId/decide` → 余额预扣与退差 `workspace.account.activity`。

### 4.6 Skills 机制

- 格式：目录 + `SKILL.md`（Agent Skills 标准，frontmatter `name` ≤80 字、`description` ≤1024 字），可选 `scripts/`、`references/`；解压 ≤200MB、只允许一个 `SKILL.md`、禁软链接。
- 安装来源：Markdown/ZIP 上传、GitHub 仓库（校验 commit/tree SHA-1）、插件 `package.json` 的 `"pi":{"skills":[...]}`、技能市场。
- **一次对话锁定技能版本**（Go `skill-pins`，`/assistant/runtime/turns/:turnId/skill-pins`）。
- 权限声明枚举 `beeftv.canvas | model.image | model.video | model.audio`；脚本执行需确认卡片（默认 300s、上限 1800s），产物经 `BEEFTV_OUTPUT_DIR` 回收（单次 ≤20 个，参数/stdout 各 ≤64KiB）。

### 4.7 插件机制（三类并存）

| 类型 | 形态 | 加载 |
| --- | --- | --- |
| 内置接口插件 | `manifest.json`（`apiVersion: beeftv.plugin/v2`），打包为 `.beeftv-plugin`，**无代码** | Go 直接按协议映射发请求 |
| 应用插件 | npm 包 + `package.json` 的 `beeftv` 字段（`client` / `pi.extensions` / `pi.skills` / `module`） | `client` 走浏览器 `activate(host)`（15s 超时降级）；`pi.extensions` 由 agent-host 加载 |
| Skills 接入包 | `plugins/beeftv-skills/`，26 个官方技能 | 挂成外部 Agent 插件市场条目 |

权限：**不做 JS 沙箱**（与宿主同权，安装时需勾选风险），宿主接口 `host.ai / host.api / host.assets / host.media / host.ops.call / host.channels` 按声明的 `permissions` 裁剪；插件静态文件越界返回 400；安装用内置 npm `--ignore-scripts --omit=dev`。

### 4.8 前后端协议

- 路由统一在 `backend/internal/handler/api.go`，OpenAPI 权威 `backend/internal/handler/openapi.yaml`；响应 `{code:0,data}`；无登录，按本地 workspace context 解析唯一 owner。
- 路由组：`/workspace/*`、`/canvas-projects/*`、`/projects/*`、`/resources/*`、`/timeline/render-plan|renders|transcriptions`、`/tasks/*`、`/ai/*`、`/plugins/*`、`/skills/*`、`/ops`、`/ops/:op`、`/assistant/*`、`/depth-captures`、`/media-upscale/*`、`/video-subtitle-erase/*`、`/health/*`、`/system/version`。
- **写操作只有两个入口**：`GET /api/ops`（操作目录 + JSON Schema）与 `POST /api/ops/:op`。
- 助手：`POST /assistant/chat`（SSE，响应头 `X-Beeftv-Turn-Admission: rejected|unknown|admitted` 做**回合准入**）、`/assistant/ui-session`、`/assistant/host/start|stop`、`/assistant/cancel`、`/assistant/compact`、`/assistant/sessions/fork`、`/assistant/approvals`、`/assistant/mcp-servers*`。

### 4.9 外部 Agent 接入（MCP）

- `beeftv mcp serve`（`backend/cmd/beeftv/mcp_server.go`、`mcp_gateway.go`、`mcp_http.go`）。
- 默认 **19 工具** = 17 核心 + 2 分类入口：
  `canvas_digest, canvas_get, canvas_nodes_get, canvas_nodes_create, canvas_node_update, canvas_nodes_configure, canvas_edge_create, canvas_script_prepare, model_catalog, canvas_generation_propose, canvas_generation_submit, task_wait, media_overview, media_inspect, media_check, media_review, agent_guide` + `beeftv_discover`（按 category/query/readOnly 发现）+ `beeftv_call`（按 ID 调用）。
- 展开模式：`--all-ops`（平铺全部 ops）或 `--all-business-tools`（210+ REST 工具）。
- 约定：写操作必带 `operationId`（按 opId 回放；payload 变化报 `operation_id_reused_with_different_payload`）；图片/音频以 MCP `ImageContent`/`AudioContent` 返回，视频落只读临时 `localFilePath`。

---

## 5. 三条端到端关键流程

### 5.1 画布编辑 → 落盘

```
前端拖拽节点
  → Zustand 局部更新 → 生成 canvas.patch op（含 clientOperationId）
  → POST /api/ops/canvas.patch
  → Go 校验 op schema → 读 canvas_projects.payload_json（带 revision）
  → 应用补丁 → 条件更新 WHERE revision = 旧值（CAS 成功才写）
  → revision + 1 → 写 canvas_snapshots（≥5 分钟节流）
  → 返回新 revision → 前端仅对齐 revision，不重拉全量
```
要点：**乐观并发 + 整档 CAS**，冲突时前端拿新 revision 重放补丁，而不是加锁。

### 5.2 一次创作回合（自然语言 → 画布产物）

```
用户输入 → POST /assistant/chat (SSE)
  → 回合准入 X-Beeftv-Turn-Admission（rejected 直接不占用并发）
  → agent-host 装载系统提示 + <beeftv_studio> 摘要（画布/分镜/任务/预算）
  → 锁定本轮技能版本（skill-pins）
  → 模型规划 → 调用命名空间工具（canvas.storyboard.* → generate.* → media.*）
  → 写操作经 /api/ops，带 operationId 幂等
  → 生成前 propose 冻结生成单 + 预算包校验（超 ¥100 转审批）
  → 任务落库 + worker 执行 + task_effects Outbox 回写产物
  → SSE 推送步骤与产物 → 前端增量渲染节点
```

### 5.3 生成任务生命周期

```
propose（估价+冻结）→ submit（clientOperationId 幂等）→ queued
  → worker 领取（条件租约）→ running → SSE 事件
  → 成功：产物落资源目录 + task_effects 投递 + 余额结算
  → 失败：error_code 入库（fixtures/generation-error-codes.json 对齐）
  → 结果不明：只查询不重发（by-operation 恢复）
```

---

## 6. 与全帧引擎的映射矩阵

| BeefTV 机制 | 全帧引擎现状（真实文件） | 差距 | 建议 |
| --- | --- | --- | --- |
| 唯一写权威 `/api/ops` + 操作目录 + JSON Schema | IPC 通道分散在 `src/desktop/bridge/channels.ts`（`CH_IPC` 上百条），各 handler 各自校验 | 无统一操作目录、无 schema 自描述 | **P0 借鉴形态，不照搬实现**：为写类 IPC 建 `ops/` 目录表（id/入参 schema/权限/幂等键），保留现有 channel 名做兼容 |
| 画布 CAS `revision` | `src/tools/projectPatch.ts` 有字段白名单 + tmp→rename 原子写 + `.trae/snapshots` | **缺乐观并发**：两处同时改会互相覆盖 | **P0**：给 `.trae/*.json` 加 `revision`，写前比对，冲突回「已更新，请重读」 |
| `clientOperationId` 幂等 | 生成/导出无幂等键，重复点击会重复提交 | 重复扣费/重复产物 | **P0**：`mediaKit`/生成类工具入参加 `operationId`，落 `.trae/ops.jsonl` 去重 |
| `task_effects` Outbox 恰好一次投递 | 交付写 `exports/` 直接写文件（`src/desktop/editProject.ts`），无投递台账 | 中断后半成品 | **P1**：写临时文件 + 台账 → 完成后 rename（已有 `delivery-manifest.json` 可扩展） |
| `@[node:<id>]` 显式引用 + 禁自引用/成环 | 画布连线在 `renderer/canvas.js` 仅为视觉关系，节点间无数据依赖语义 | 分镜/提示词无法引用上游产物 | **P1**：给连线加 `relation` 语义，提示词支持 `@[node:xxx]` 并做拓扑校验 |
| 工具按 7 命名空间 + `deferred` 长尾 + `tool_search` | 上轮刚做 `capabilityIntent`/`chatExtras` 按能力组挂载（`assistant/route.ts`、`runtime.ts`） | 工具全量进上下文，长尾占 token | **P1**：升级为命名空间 + 按需加载（`tool_search` 等价物已有 `web`/`vision` MCP 基础） |
| Skills 用 Agent Skills 标准 + 版本钉选 + 权限枚举 | `pack`（专家团 47 岗）+ `src/desktop/skills.ts`，未见 frontmatter 约束与版本锁定 | 技能可被中途改动 | **P1**：`SKILL.md` frontmatter 校验（name ≤80、desc ≤1024）+ 回合级 `skill-pins` |
| 技能脚本沙箱：确认卡片 + 超时 + 产物回收 | 无脚本执行能力 | 无风险也无能力 | **P2**：需要时再上，默认 300s/上限 1800s，产物限目录 |
| 生成预算门控（ProductionMandate ¥100 自动放行） | 无任何成本门控 | 长任务可能失控计费 | **P0（安全相关）**：生成前估价 + 超阈值需确认，落 `.trae/budget.json` |
| 媒体「语义计划 / 执行」两层分离 | `src/desktop/mediaKit.ts` 直接吃 ffmpeg 参数 | 模型可直传任意参数，难审计 | **P1**：拆 `plan`（语义）与 `execute`（固定模板），拒绝裸参 |
| MCP 19 工具 + discover/call 两段式 | 已有 `mcp/servers.json`（vision 等），工具全量暴露 | 工具过多时选择困难 | **P2**：加 `discover`/`call` 分类入口，长尾标 deferred |
| SSE + nginx 关缓冲 | 全程 Electron IPC，无 HTTP 面 | 无此问题 | **不适用** |
| Go + Wails + GORM + SQLite v41 迁移 | Electron + TS + JSON 文件 + `.trae/snapshots` | 架构不同 | **不照搬**：换成 JSON 文件是合理简化，只需补 CAS |
| 插件与宿主同权（无沙箱） | 无插件体系 | — | **不建议借鉴**：这是它明确的取舍，我们若做插件应默认隔离 |

---

## 7. 分优先级落地建议（全部为自研实现，不含其代码）

### P0（安全/正确性，先做）
1. **画布与工程文件乐观并发**：`.trae/board.json`、`canvas.json` 增 `revision`；`projectPatch.ts` 写前比对，冲突返回明确错误并附最新 `revision`。
2. **写操作幂等键**：导出、生成、批量生图入参加 `operationId`；`.trae/ops.jsonl` 记录 `{operationId, op, payloadHash, at}`，重复请求直接回放上次结果；`payloadHash` 变化报「同 id 不同参数」。
3. **成本门控**：任何付费生成前先估价并落 `.trae/budget.json`（单次阈值 + 单项目累计阈值），超阈值走确认；这是内部自用也需要的护栏。

### P1（能力与可维护性）
4. **画布连线语义化 + `@[node:id]` 引用**：连线增 `relation`（分镜输出/素材引用/批量输出），提示词与分镜字段支持引用上游产物，做自引用与成环校验。
5. **工具命名空间化与按需加载**：在既有 `capabilityIntent` 基础上，把工具按 `canvas/storyboard/generate/media/timeline/library/workspace` 归类，长尾工具的 schema 不进上下文，改由检索式加载。
6. **媒体处理拆「计划/执行」两层**：`mediaKit` 对外只收语义计划（抽帧率、目标响度、字幕源），ffmpeg 参数由内部模板生成，模型无法直传任意参数。
7. **技能标准对齐**：`SKILL.md` frontmatter 校验 + 回合级版本锁定（对应 `skill-pins`）。
8. **交付 Outbox**：`editProject` 的 `exports/` 写入改「临时文件 + 台账 + rename」，扩展 `delivery-manifest.json`。

### P2（生态与体验）
9. MCP 两段式（`discover` / `call`）+ 长尾 `deferred`。
10. 插件体系（若要）：默认沙箱、权限声明裁剪、安装时 `--ignore-scripts`。
11. 技能脚本执行（确认卡片 + 超时 + 产物目录限额）。

---

## 8. 明确不做的事

1. **不复制 BeefTV 任何源码文件**进 `F:\mCodex-Studio`（§5(a) 风险）。
2. **不引入 Go / Wails / GORM** 替换现有 Electron 栈——收益为零、成本巨大。
3. **不照搬它的插件「无沙箱同权」模型**。
4. **不追它的功能面**（55 个模型协议插件、26 个官方技能）：那是运营资产，不是架构能力。

---

## 9. 证据索引（复核用）

| 主题 | 路径 |
| --- | --- |
| 仓库说明与协作约定 | `AGENTS.md`、`CONTRIBUTING.md`、`QUICKSTART.md` |
| 版本 | `VERSION`（`v3.1.0`）、`CHANGELOG.md` |
| 前端栈 | `web/package.json` |
| 画布类型 | `web/src/types/canvas.ts` |
| 语义计划 | `web/src/lib/timeline/timeline-to-ffmpeg.ts` |
| 后端栈 | `backend/go.mod` |
| 路由与 OpenAPI | `backend/internal/handler/api.go`、`openapi.yaml` |
| 数据库与迁移 | `backend/internal/database/local_schema.go`（`CurrentSchemaVersion = 41`）、`web_schema.go` |
| 工作流模型 | `backend/internal/model/models_canvas_workflow.go`、`backend/internal/project/workflow.go` |
| 任务执行 | `backend/internal/generation/executor.go`、`cancellation_and_submission.go` |
| 媒体/成片 | `backend/internal/mediatools/ffmpeg.go`、`backend/internal/editing/*.go` |
| Agent 宿主 | `agent-host/canvas-turn.mjs`、`studio-digest.mjs`、`tool-namespaces.mjs`、`mcp-servers.mjs` |
| 工具命名空间 | `backend/internal/operations/namespaces.go`、`agent-host/namespaces.fixture.json` |
| Skills | `docs/content/docs/plugins/skills.mdx`、`backend/internal/skills/` |
| 插件 | `plugin-packages/interface-manifest.schema.json`、`packages/plugin-sdk/` |
| MCP 接入 | `backend/cmd/beeftv/mcp_server.go`、`docs/content/docs/backend/external-agents.mdx` |
| 部署 | `Dockerfile`、`docker-compose.yml`、`nginx.conf` |
| 许可 | `LICENSE`（Part A / Part B）、`NOTICE`、`THIRD_PARTY_NOTICES.md` |
