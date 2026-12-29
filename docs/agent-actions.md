# mCodex Studio · Agent 动作指令清单

本文档对应运行时 `src/desktop/hermes.ts`（Hermes 动作运行时）与 `src/desktop/actions.ts`（动作总线）。
Agent、GUI 按钮、快捷指令输入框、外部编排器共用同一套动作定义。

## 一、动作总览

| 动作 id | 说明 | 是否写盘 | 关键参数 |
| --- | --- | --- | --- |
| `project.list` | 列出项目 | 否 | — |
| `project.create` | 新建项目 | 是 | `name`、`mode` |
| `script.write` | 写入剧本 | 是 | `projectId`、`text` |
| `board.split` | AI 拆分镜 | 是 | `projectId`、`instruction` |
| `board.read` | 读取分镜 | 否 | `projectId` |
| `board.images` | 逐镜生图（自动复用角色参考图） | 是 | `projectId`、`limit`、`size` |
| `timeline.build` | 按分镜生成/重排时间线 | 是 | `projectId`、`fps`、`size` |
| `timeline.get` | 读取 timeline.json | 否 | `projectId` |
| `timeline.addTransition` | 给第 N 镜加转场 | 是 | `shot`、`type`、`duration` |
| `timeline.moveClip` | 移动镜头到指定秒 | 是 | `shot`、`start` |
| `timeline.setClipDuration` | 改镜头时长 | 是 | `shot`、`duration` |
| `timeline.addSubtitle` | 加一条字幕 | 是 | `text`、`start`、`duration` |
| `export.video` | 按成图导出 MP4 | 是 | `projectId`、`size`、`fps` |

`type` 取值：`dissolve`（叠化）、`fadeblack`（黑场）、`wipeleft`（左擦）、`wiperight`（右擦）。
`shot` 是按时间线 V1 轨道起点排序后的第几个镜头（从 1 开始）。

## 二、调用示例

### 1. Agent 工具调用（LLM function call）

```json
{ "action": "timeline.addTransition", "params": { "projectId": "20261226-ab12cd", "shot": 2, "type": "dissolve", "duration": 0.5 } }
```

```json
{ "action": "timeline.addSubtitle", "params": { "projectId": "20261226-ab12cd", "text": "夜色渐深", "start": 3, "duration": 2 } }
```

```json
{ "action": "board.images", "params": { "projectId": "20261226-ab12cd", "limit": 4 } }
```

### 2. 自然语言快捷指令（Hermes 规则解析）

侧边栏「AI 助手 → 快捷指令」输入框，或 `hermes:dispatch` IPC：

| 输入 | 解析结果 |
| --- | --- |
| 给第2镜加叠化 | `timeline.addTransition { shot: 2, type: "dissolve", duration: 0.5 }` |
| 第3镜加黑场 0.8 秒 | `timeline.addTransition { shot: 3, type: "fadeblack", duration: 0.8 }` |
| 把第2镜移到第5秒 | `timeline.moveClip { shot: 2, start: 5 }` |
| 把第3镜时长改成 2.5 秒 | `timeline.setClipDuration { shot: 3, duration: 2.5 }` |
| 在 3 秒处加字幕：夜色渐深 | `timeline.addSubtitle { text: "夜色渐深", start: 3, duration: 2 }` |
| 把剧本拆成分镜 | `board.split { }` |
| 给前 3 镜生图 | `board.images { limit: 3 }` |
| 按分镜重排时间线 | `timeline.build { }` |
| 导出成片 | `export.video { }` |
| 新建项目：雨夜追凶 | `project.create { name: "雨夜追凶" }` |

规则未命中时返回 `unknown`，由上层对话模型（`studio_action`）兜底。

### 3. 程序内调用（渲染层）

```js
const res = await window.studio.appRun('timeline.addTransition', { projectId, shot: 2, type: 'dissolve' });
const nl = await window.studio.hermesDispatch('给第2镜加叠化', projectId);
const log = await window.studio.hermesLog(); // 最近 30 条事件（含耗时 ms）
```

## 三、Hermes 运行时约定

- `HermesRuntime.intents()` 返回全部自然语言意图（名称、对应动作、示例），用于给模型做提示。
- `dispatch()` 输出 `{ ok, action, args, result, ms }`，并写入事件日志（含耗时，便于校验 500ms 响应要求）。
- 动作执行统一走 `ActionBus`：同样的日志、审批、一步撤销（最近 20 步）对 GUI 与 Agent 一致。
- 扩展方式：在 `actions.ts` 的 `DEFINITIONS` 里加一条动作，再在 `hermes.ts` 的 `RULES` 里加一条规则即可；无需改动 UI。

## 四、角色一致性与口型数据

- 角色一致性：`library.json` 中 `type: "character"` 且配置了 `image`（参考图）+ `anchor`（外貌锚点）时，生图走图生图 `images/edits`，把锚点描述与参考图一起送入；未配置参考图则退化为文生图。
- 口型对齐：`lip:build` 把配音解码成 PCM，按时间线 fps 计算每帧能量（RMS），输出 `lipsync.json`：
  ```json
  { "fps": 24, "frames": [ { "frame": 12, "time": 0.5, "open": 0.62, "shape": "medium" } ] }
  ```
  `shape` 取值 `closed / small / medium / wide`，可在时间线检查器里逐帧切换并保存；帧基与时间线一致，误差为一帧。
