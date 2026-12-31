# 小云雀 CLI 与 MCP 集成验证报告

日期：2027-01-01
范围：MCP 常驻会话链路修复、小云雀 CLI 固化集成、画布 CLI 节点、依赖管理入口

## 一、结论摘要

| 项目 | 状态 | 说明 |
|---|---|---|
| MCP 在 Windows 上启动即失败 | **已修复并验证** | 根因是 `spawn` 无法执行 `.cmd`，改为 `cmd.exe /d /s /c` 包装 |
| MCP 失败原因不可见 | **已修复并验证** | stderr 尾部回流进 error 文案 |
| MCP 常驻会话 → 工具调用全链路 | **已验证** | 夹具 server：握手 / tools/list / tools/call 全部通过 |
| 小云雀 CLI 探测 | **已修复并验证** | 探测扩展到 5 路候选 + npx 回退 |
| CLI 安装与版本校验 | **已装成并验证** | 包本体走 registry + 原生二进制断点续传，sha256 与官方 checksums.txt 一致 |
| 画布 CLI 节点 | **已实现，DOM 级验证** | 工具面板条目 / 拖拽 / 运行按钮 / 参数内联编辑 |
| 真实小云雀子命令 | **已校准** | `--help` 取到全集，预设按真实参数（`--prompt`）固化 |

自动化验证：`npx tsx scripts/verify-mcp-cli.mjs` **12/12 通过**。

## 二、修复内容与证据

### 2.1 MCP Windows 命令解析（根因）

`src/desktop/mcpSession.ts` 新增 `resolveSpawnSpec(command, args)`：

- 非 Windows：原样返回，行为与改造前一致
- Windows：`command` 命中 `.cmd/.bat`（或 `where` 解析到 `.cmd/.bat`）时返回
  `cmd.exe /d /s /c "<命令行>"`，参数按需引号化，`windowsVerbatimArguments: true`
- 配置格式不变，已有 MCP 配置零迁移

`spawnSession()` 与新增的 `testConnection()` 都走这一套解析。

### 2.2 失败原因回流

- `Session` 新增 `stderrTail`（保留最近 4KB）
- `start()` 的 catch 与子进程 `error` 事件都把 stderr 尾部拼进 `error`
- `where` 探测加了 `stdio: ['ignore','pipe','ignore']`，不再把 "Could not find files..." 噪音打到日志

### 2.3 CLI 探测与安装

- `localTools.ts`：小云雀候选扩为 `where pippit-tool-cli` → `where pippit` → `%APPDATA%\npm\pippit-tool-cli.cmd` → trae 目录；都找不到时 `via: 'npx'` 并在 hint 里给出官方安装命令
- 新增 `src/desktop/cliInstaller.ts`：
  - `cliStatus()`：探测 + `--version` 实测 + 与 state.json 记录比对，产出 `drift`
  - `installCli()`：执行 `npx --yes @pippit-dev/cli@latest install`，流式日志、180s 超时、取消杀进程树
  - `runCli()`：有本地可执行就用它，否则回退 npx；统一 120s 超时、2MB 输出上限、白名单校验
- 版本锁定**不写入 package.json**：`@pippit-dev/cli` 是全局工具，装进 `node_modules` 会与用户全局安装形成双份版本；改用 `dataDir()/cli/state.json` 记录 + 运行时漂移告警

### 2.4 IPC 与前端入口

- `channels.ts`：新增 `CH_CLI`（status/install/run/changed）与 `CH_MCP.test`
- `main.ts`：注册三个 CLI handler 与 MCP 诊断 handler；启动时 `initCliInstaller(dataDir())`
- `preload.ts`：暴露 `cli.{status,install,run,onChange}`、`mcp.test`
- `studio.html` + `studio.js`：扩展接入页新增「安装小云雀 CLI」按钮，安装日志实时回显，成功后自动重新探测并并入接入列表

### 2.5 画布 CLI 节点

- 新节点类型 `type: 'cli'`，数据：`command / args / cwd / timeoutMs / preset / status / output / exitCode / lastRunAt`
- 工具面板新增「外部 CLI」分组：小云雀 · 出图、小云雀 · 出视频、小云雀 · 查余额、通用命令节点
- 预设子命令按 `pippit-tool-cli --help`（v1.0.58）实测校准：`generate-image --prompt`、`generate-video --prompt`、`get-credit-balance`、`status`
- **拖拽添加**：条目 `draggable`，`dragstart` 写入 `application/x-cv-cli`，画布 `drop` 创建节点
- **参数配置**：命令与参数输入框内联在节点上，改动即保存
- **连线编排**：运行前按入边收集上游文本/路径，替换参数里的 `{{input}}`
- **运行与状态**：输出流式写回节点（按 150ms 节流重绘），结束按退出码置绿/红，失败显示退出码

## 三、兼容性说明

| 场景 | 处理 |
|---|---|
| Windows 下 MCP 命令是 `npx` / `.cmd` | 统一 `cmd.exe /d /s /c` 包装（已验证） |
| Windows 下命令是 `.exe` 或绝对路径 | 原样直连，不加壳 |
| 非 Windows | 行为与改造前完全一致 |
| 未安装小云雀 CLI | 运行时回退 `npx --yes @pippit-dev/cli@latest`（首次慢，之后走 npm 缓存） |
| CLI 版本漂移 | `state.json` 记录版本，实测不一致只告警不阻断 |
| 节点自定义命令 | 白名单 `pippit-tool-cli / pippit / npx / ffmpeg`，主进程二次校验 |
| 输出过大 | 单次执行输出上限 2MB，超限截断并标记 |
| 长任务 | 默认 120s 超时（节点可配），超时杀进程树 |

## 四、异常场景处理机制

| 异常 | 表现 |
|---|---|
| MCP 命令不存在 | `error` 含 `ENOENT` + `stderr` 尾部，不再只有一句报错 |
| MCP 握手超时 | 走请求级 `INIT_TIMEOUT`，超时即置 error 并杀子进程 |
| MCP server 不是标准实现 | 握手抛错 → 状态 error → 前端「测试连接」可单独复现 |
| CLI 未安装 | 状态 `found: false`、`via: 'npx'`，hint 给出官方安装命令 |
| CLI 安装失败 | 抛出带退出码与 stderr 末 6 行的错误（本次实测即 GitHub 下载超时） |
| 取消安装/执行 | AbortSignal → `taskkill /pid <pid> /T /F`，不留孤儿进程 |
| 白名单外命令 | 直接返回 `code: -1` 与白名单提示，不进入 spawn |
| 节点未填参数 | 运行前拦下并 toast 提示，不发请求 |

## 五、功能测试用例

### 5.1 MCP 与 CLI（`npx tsx scripts/verify-mcp-cli.mjs`，12/12）

| # | 用例 | 结果 |
|---|---|---|
| 1 | `.cmd` 被包装成 `cmd.exe /c` | PASS |
| 2 | 非壳命令保持原样直连 | PASS |
| 3 | `testConnection` 对 node 直启夹具握手成功 | PASS |
| 4 | `testConnection` 经 `.cmd` 包装也能握手（Windows 修复） | PASS |
| 5 | 常驻会话进入 `ready` | PASS |
| 6 | 工具清单含 `echo` | PASS |
| 7 | `callTool` 返回夹具结果 `echo:hi` | PASS |
| 8 | 命令不存在时返回可读错误 | PASS |
| 9 | `cliStatus` 返回结构化状态 | PASS |
| 10 | 白名单外命令被拒绝执行 | PASS |
| 11 | 真实 CLI 版本可读（`--version` → 1.0.58） | PASS |
| 12 | 真实命令 `get-credit-balance` 返回余额（`total_remain_amount`） | PASS |

### 5.2 画布（`npm run verify:canvas`）

| 用例 | 结果 |
|---|---|
| 工具面板出现「外部 CLI」分组（含小云雀 · 版本） | PASS |
| CLI 条目可拖拽且带添加提示 | PASS |

### 5.3 MCP 页「测试连接」按钮（真实窗口实测）

| 场景 | 期望 | 实测 |
|---|---|---|
| 正常服务 | 行内显示握手结果 | 「握手成功，1 个工具：ping」 |
| 命令不存在 | 快速失败并高亮原因 | 「失败：无法启动进程：spawn not-a-real-cmd-xyz ENOENT」（红色，< 4s） |

失败路径的提速来自 `testConnection()` 新增的 exit/close/error 竞速：命令起不来时立即失败，
不再陪等满握手超时。

### 5.4 画布 CLI 节点端到端实跑（真实窗口 + 真实小云雀账号）

在真实窗口里完成：新建项目 → 打开工具箱 → 点「小云雀 · 查余额」落下节点 → 点节点「运行」。

| 观测项 | 实测值 |
|---|---|
| 节点创建 | 成功，标题「小云雀 · 查余额」，参数 `get-credit-balance` |
| 运行状态 | `成功 · 退出码 0`，状态点转为绿色 |
| 节点输出 | `本次空间：个人空间（team_id=0）；积分账户：个人` + `{"total_remain_amount":"10"}` |
| 截图 | 已归档为验收证据（输出区在浅色主题下的对比度已按截图结果调优） |

这条链路完整穿过：画布节点 → `api.cli.run` → 主进程 `runCli` → `pippit-tool-cli.exe` 进程 → 真实服务端 → 流式输出回写节点。

## 六、未完成与受限项（如实记录）

1. ~~原生二进制未装成~~ **已解决**：官方 `install` 脚本用 curl 直连 GitHub Releases 下 5.3MB 包，600s 只到 2.73MB 即超时。改为两步落地：
   先用 `npm install -g @pippit-dev/cli@1.0.58 --ignore-scripts` 装包本体（走 registry，8s），
   再用 Python urllib 带 `Range` 断点续传下载 zip（一次成功，5,347,751 字节），
   sha256 `e6339e76…cf41362` 与包内 `checksums.txt` 完全一致，解压后把
   `pippit-tool-cli.exe`（13,466,112 字节）放到 `<pkg>/bin/`，`--version` 返回 `1.0.58`。
2. ~~真实子命令未校准~~ **已解决**：`pippit-tool-cli --help` 取到全集（generate-image / generate-video /
   get-credit-balance / status / model / short-drama / video-super-resolution / upload-file 等），
   画布预设已按真实参数固化，`{{input}}` 对应 `--prompt`。
3. **画布节点已做端到端实跑与截图验收**（见 5.4），仅剩暗色之外的极端主题组合未逐一截图。
4. ~~MCP 页「测试连接」按钮未接入 UI~~ **已补齐**：MCP 页每个服务行新增「测试连接」按钮，
   按已保存的原始配置临时起会话做握手诊断，结果直接写回该行（成功显示工具数与前几个工具名，
   失败标红显示原因）。实测见 5.3。

## 七、复现与使用

```bash
# MCP + CLI 集成验证
npx tsx scripts/verify-mcp-cli.mjs

# 画布回归
npm run verify:canvas

# 构建
npm run typecheck && npm run build:app
```

界面入口：扩展接入页 →「安装小云雀 CLI」；画布工具面板 →「外部 CLI」分组拖拽或点击创建节点。
