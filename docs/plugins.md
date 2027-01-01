# 全崽插件开发文档（v1）

本文写给想给全崽写插件的人。看完你应该能做到三件事：写出一个能被加载的插件、
知道每个清单字段会被怎么校验、知道出问题时该看哪一句话。

> 适用版本：全崽 0.1.x，清单 schema `qz-plugin/1`。
> 插件是**本地目录**形态，不联网下载（P2 范围是「本地市场」）。

## 1. 目录结构

一个插件就是一个目录，目录里必须有 `plugin.json`：

```
hello-qz/
├── plugin.json      # 清单，必填
├── index.cjs        # 入口文件，文件名由清单的 main 指定（示例里叫 index.cjs）
└── ...              # 其它文件随你放
```

> 注意：`main` 没有隐式默认值。声明了工具就必须显式写 `main`，否则清单校验不通过。

安装位置：`%APPDATA%\QuanZai\plugins\<插件目录名>`（macOS/Linux 对应 appData 目录下 `QuanZai/plugins`）。
「设置 → 插件 → 打开插件目录」可以直接打开它；「从本地安装」会把你选的目录复制进去。

安装是「先验后用」：源目录没有合法 `plugin.json` 或有字段不合法，**一个字节都不会复制**。
复制先落到 `<id>.installing-<pid>` 再改名，避免装到一半留下半个插件。

## 2. plugin.json 字段表

| 字段 | 类型 | 必填 | 说明 | 校验规则 |
|---|---|---|---|---|
| `schema` | string | 是 | 固定 `qz-plugin/1` | 不等于该值即拒绝 |
| `id` | string | 是 | 插件唯一标识 | `^[a-z0-9][a-z0-9._-]*$`；重名安装会被拒绝（除非显式覆盖） |
| `name` | string | 是 | 展示名 | 去空白后非空 |
| `version` | string | 是 | 语义化版本 | `x.y.z`，允许 `v` 前缀 |
| `description` | string | 否 | 一句话说明 | 纯文本，不参与校验 |
| `engines.quanzai` | string | 否 | 兼容区间 | 支持 `>= > <= < = ^ ~ *` 与 `||`；解析不了按不满足处理 |
| `main` | string | 有条件 | 入口文件 | 必须是目录内相对路径（不得以 `/` 开头或含 `..`）；**声明了 tools 就必须提供** |
| `capabilities.tools[]` | array | 否 | 声明工具 | ≤ 50 个；`name` 需匹配 `^[a-z][a-z0-9_]*$` 且不能重名；必须带 `description`；`parameters` 必须是 `{ "type": "object" }` 形式的 JSON Schema；与内置工具重名的会被跳过（不报错） |
| `capabilities.commands[]` | array | 否 | 声明命令（预设提示词） | ≤ 20 个；`id` 匹配 `^[a-z][a-z0-9_-]*$` 且不重复；`title` 必填且 ≤ 40 字；`prompt` 必填且 ≤ 4000 字；**不要求 main，也不执行插件代码** |
| `permissions.fs` | `'none' \| 'workspace'` | 否 | 文件访问声明 | 默认 `none` |
| `permissions.shell` | boolean | 否 | 是否能起子进程 | 默认 `false` |
| `permissions.net` | string[] | 否 | 允许访问的域 | 默认 `[]`；必须是字符串数组 |

最小的可用清单：

```json
{
  "schema": "qz-plugin/1",
  "id": "hello-qz",
  "name": "Hello 全崽",
  "version": "0.1.0",
  "main": "index.cjs",
  "capabilities": {
    "tools": [
      {
        "name": "hello_world",
        "description": "返回一句问候，用来验证插件链路是否通",
        "parameters": { "type": "object", "properties": {}, "required": [] }
      }
    ]
  },
  "permissions": { "fs": "none", "shell": false, "net": [] }
}
```

## 3. 命令（预设提示词）

命令是最轻的能力：不执行任何插件代码，只是把一段提示词填进输入框。适合做「一键自查」「按团队规范评审」这类固定句式。

```json
{
  "capabilities": {
    "commands": [
      { "id": "audit", "title": "安全自查", "prompt": "请按安全风险把当前改动过一遍，只报可证实的问题" }
    ]
  }
}
```

行为约定：

1. 命令出现在「设置 → 插件」里，点一下**只填入输入框，不会自动发送**——发出去就花钱，必须由用户按发送。
2. 命令不需要 `main`，也不需要 `permissions`：它不跑代码。
3. 命令与工具可以共存；共存时 `main` 仍然因为声明了 tools 而必填。

## 4. 入口约定

入口是一个 CommonJS 模块，导出一个 `run` 函数：

```js
// index.cjs
exports.run = async function run(tool, args, ctx) {
  // tool: 工具名，对应清单里 capabilities.tools[].name
  // args: 模型传进来的参数对象（已按 parameters 约束过一轮，但仍要自己校验）
  // ctx:  { root, pluginId, timeoutMs }
  if (tool === 'hello_world') return '你好，全崽在跑插件。';
  throw new Error(`未知工具：${tool}`);
};
```

约定与限制，都是硬性的：

1. **同步返回或返回 Promise 都可以**，返回值统一当成字符串交给模型；抛异常会变成工具失败（文本形式），不会让整轮对话崩掉。
2. **单次调用超时 30 秒**，超时会杀掉子进程并返回失败。
3. 插件跑在**独立子进程**里（`ELECTRON_RUN_AS_NODE`），崩了不会带崩主进程，但也**不能**用 Electron API。
4. 插件工具**排在内置工具之后**，与内置工具重名的一律被跳过，不允许遮蔽核心能力。
5. `ctx.root` 是当前工作区路径；`permissions.fs === 'none'` 时它会缺省不传。

## 5. 生命周期

```
扫描 plugins/*            →  每个目录读 plugin.json
  ├─ 没有清单 / JSON 坏   →  status=invalid（只在设置里显示原因，不加载）
  ├─ schema 或字段不合法  →  status=invalid（原因逐条列出）
  ├─ engines 不满足       →  status=incompatible（显示「需要全崽 X，当前 Y」）
  └─ 通过                →  status=ok，默认启用
启用状态                   →  存 plugins-state.json（`{"<id>": false}` 表示停用）
可用插件                   →  active() = ok 且启用 且至少声明一个工具
注入                       →  每次启用/停用/安装后重建 runtime 的工具清单
调用                       →  fork 子进程 → 执行 run() → 回传 { ok, output | error, durationMs }
```

**为什么启停要重建 runtime**：工具清单是在开跑时定下来的，不重建的话这一轮里模型还在用旧清单。

## 6. 失败表现与错误码

全崽不给插件发明错误码，失败原因一律是**原始文本**，按下面几种形态出现：

| 场景 | 模型/界面看到的内容 |
|---|---|
| 清单缺失 | `缺少 plugin.json` |
| 清单 JSON 坏 | `plugin.json 不是合法 JSON：<解析器原文>` |
| 字段不合法 | 逐条列出，例如 `id 不合法：Hello`、`version 必须是 x.y.z` |
| 版本不兼容 | `需要全崽 >=1.0.0，当前 0.1.0` |
| 工具不存在 | `未知工具：xxx`（由插件自己抛） |
| 插件抛异常 | `插件 hello-qz 执行失败：<原始异常信息>` |
| 超时 | `插件 hello-qz 超时（30000ms）` |
| 退出码非 0 | `插件进程退出码 <code>：<stderr 原文>` |

原则：**不美化、不改写、不吞掉**。你在插件里写什么错误信息，用户和模型看到的就是什么。

## 7. 权限：如实说明边界

当前版本的权限声明是**声明式**的，用来让用户知道这个插件想干什么，不是强制沙箱：

- `fs: 'none'`：全崽不把工作区路径给你（`ctx.root` 缺省）。
- `fs: 'workspace'`：给你路径，**是否只读写工作区内由你自己遵守**。
- `shell: true`：标记你可能会起子进程；当前不会额外拦截你调 `child_process`。
- `net: [...]`：标记你会访问哪些域；当前不做网络白名单拦截。

也就是说：**别把权限字段当成安全边界**。真要隔离，得等后续阶段的系统级沙箱。
写插件时请按最小权限声明，用户在设置里能看到这些字段，声明与实际不符等于骗人。

## 8. 自测与排错

1. 把插件目录放到 `plugins/` 下（或点「从本地安装」）。
2. 打开「设置 → 插件」，确认状态是 `ok`；`invalid` / `incompatible` 会直接给出原因。
3. 在对话里让助手调用你的工具，例如：「用 hello_world 打个招呼」。
4. 想看链路是否通，可以直接跑门禁：

```bash
npm run verify:quanzai-plugins
```

它会加载一个真实插件、跑一次真实调用（含耗时），并校验清单的各类坏输入都被拒绝。

## 9. 已知限制

- 只有工具一种能力（命令、状态栏、主题在后续阶段）。
- 不支持在插件里注册新模型或拦截别人调用。
- 插件之间不能互相调用。
- 没有签名校验：安装来自你信任的目录，全崽不会验证来源。
