# QFrame.DesktopHost

全帧引擎的常驻桌面控制宿主。替代「每次动作起一个 PowerShell 进程」的旧通道：
把每次动作约 340ms 的进程与程序集冷启动，降到管道上一问一答的毫秒级往返。

## 构建

```powershell
npm run build:native          # 等价于 native/qframe-desktop-host/build.ps1
```

产物：`resources/native/QFrame.DesktopHost.exe`（.NET 9 自包含单文件，约 49MB）。
该文件是生成物，不进版本库；发布前必须构建，否则应用会自动回落到 PowerShell 通道。

## 运行

宿主由主进程按需拉起，不需要手动启动：

```
QFrame.DesktopHost.exe --pipe qframe-desktop --parent-pid <electron pid>
```

- `--pipe`：命名管道名，默认 `qframe-desktop`。
- `--parent-pid`：父进程退出后自杀，避免残留孤儿进程。
- `--selftest`：跑 sys.info / window.list / 剪贴板往返自检后退出（构建脚本与排查用）。

## 协议（v1）

JSON Lines over `\\.\pipe\<name>`，一行一请求、一行一响应，写动作在宿主内串行执行。

```jsonc
// 请求
{ "v": 1, "id": "r1", "action": "input.click", "args": { "x": 100, "y": 200 } }
// 成功
{ "v": 1, "id": "r1", "ok": true, "result": { "ok": true, "x": 100, "y": 200 }, "ms": 3 }
// 失败
{ "v": 1, "id": "r1", "ok": false, "error": { "code": "WINDOW_NOT_FOUND", "message": "没有匹配的窗口" } }
```

错误码：

| code | 含义 | 客户端行为 |
|---|---|---|
| `UNKNOWN_ACTION` | 动作名不认识 | 回落 PowerShell 通道 |
| `UNSUPPORTED_IN_HOST` | 该动作尚未迁入宿主（当前是 UIA） | 回落 PowerShell 通道 |
| `WINDOW_NOT_FOUND` | hwnd/title 没有匹配窗口 | 直接报错给模型 |
| `INPUT_FAILED` | SendInput 被拒绝（UIPI/安全桌面） | 直接报错给模型 |
| `BAD_ARGS` | 参数缺失或非法 | 直接报错给模型 |
| `INTERNAL` | 未预期异常 | 直接报错给模型 |

## 动作与能力

| 动作 | 说明 |
|---|---|
| `sys.capabilities` | 能力协商（当前 `uia:false`，UIA 仍走 PowerShell） |
| `sys.info` | 光标、虚拟屏幕、前台窗口、显示器列表 |
| `screen.capture` | GDI 截屏存 PNG（可指定区域） |
| `input.move/click/drag/scroll/type/hotkey` | SendInput + mouse_event 系统级注入 |
| `window.list/focus/close` | 按进程主窗口枚举，与 PowerShell 通道口径一致 |
| `clipboard.read/write` | .NET 剪贴板 |

UIA（`uia.tree/find/invoke`）按计划在 P1 迁入，当前由 PowerShell 通道提供；
客户端遇到 `UNSUPPORTED_IN_HOST` 会自动切换，不需要调用方感知。

## 注意

- 进程以 `PER_MONITOR_AWARE_V2` 启动，多屏不同缩放下坐标与真实像素一致。
- `window.list` 每个进程只报主窗口（`MainWindowHandle`），与旧通道同口径。
- 宿主被结束或崩溃时，客户端 30 秒内自动降级到 PowerShell，之后自动重连。
