# 全崽 MCP 客户端（配置与限制）

全崽内置一个 **MCP（Model Context Protocol）客户端**，能把外部 MCP 服务器暴露的工具，直接接到内置 agent 上。
transports 只做 **stdio**，能力只做 **tools**。

## 1. 配置文件

位置：`%APPDATA%\QuanZai\mcp.json`（设置 → MCP 服务器 → 「打开 mcp.json」会直接打开它，文件不存在会自动写一份模板）。

```json
{
  "servers": [
    {
      "id": "everything",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"],
      "env": { "LOG_LEVEL": "error" },
      "timeoutMs": 20000
    },
    {
      "id": "local-db",
      "command": "node",
      "args": ["D:/tools/mcp-sqlite.js", "--db", "D:/tmp/demo.db"],
      "cwd": "D:/tools",
      "disabled": false
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 唯一标识，小写字母/数字/下划线/短横线，用来给工具名加前缀 |
| `command` | 是 | 可执行命令（`node`、`npx`、`python`、某个 exe 的绝对路径） |
| `args` | 否 | 字符串数组 |
| `env` | 否 | 字符串映射，会叠加到当前进程环境上（不是替换） |
| `cwd` | 否 | 子进程工作目录 |
| `timeoutMs` | 否 | 单次请求超时，默认握手 15000 / 调用 20000 |
| `disabled` | 否 | `true` 时不启动，列表里显示「已停用」 |

改完点「重新加载」即可生效，不需要重启应用。

> **Windows 注意**：`command` 会经由 shell 执行（这样才能找到 `npx.cmd`），所以这份配置等同于「你允许这些命令在本机运行」。只放你信任的服务器。

## 2. 发生了什么

启动时（以及每次「重新加载」）：

1. `spawn` 子进程，走 stdio；
2. 发 `initialize`（`protocolVersion: 2024-11-05`，`clientInfo.name: quanzai`）；
3. 成功后发 `notifications/initialized`；
4. 发 `tools/list` 取工具清单；
5. 把每个工具挂进 agent，命名 `mcp_<服务器 id>_<工具名>`。

工具名会被规范化：小写、非 `[a-z0-9_]` 字符变下划线、整体截断到 64 字符。
**和内置工具或插件工具撞名的一律跳过**，列表里会显示跳过原因（防止第三方遮蔽核心能力）。

## 3. 调用与失败处理

- 调用走 `tools/call`，把返回的 `content[]` 里所有文本拼起来给模型；
- 非文本内容（图片等）显示为 `[image 内容已省略]`；
- `isError: true` 时工具结果以「`MCP 工具失败（服务器/工具）：原文`」返回给模型，**不抛异常**——一轮对话不该因为一个外部工具整段挂掉；
- JSON-RPC 错误、超时、子进程退出都会把原文带回（含 stderr 末尾 500 字符）。

## 4. 状态含义（设置 → MCP 服务器）

| 显示 | 含义 |
|---|---|
| 就绪（N 个工具） | 握手与 `tools/list` 都成功，工具已挂上 |
| 启动失败 | 进程起不来 / 握手失败 / `tools/list` 失败，后面跟着原文 |
| 已停用 | 配置里 `disabled: true`，本次没有启动 |

一台坏掉不影响其它台，也不会阻止窗口启动。

## 5. 限制（诚实清单）

- **只有 stdio 传输**：不支持 SSE / streamable HTTP，也不支持 OAuth 授权流程。
- **只有 tools 能力**：`resources`、`prompts`、`sampling`、`roots` 都没接。
- **没有工具变更通知**：服务器中途增删工具需要你手动「重新加载」（`notifications/tools/list_changed` 未处理）。
- **没有并发上限**：同一台服务器的多次调用是并行的，没有排队与限流。
- **不缓存**：每次启动都重新握手与 `tools/list`。
- **没有沙箱**：MCP 子进程以当前用户权限运行，和全崽同权限；权限边界靠你自己选的服务器。
