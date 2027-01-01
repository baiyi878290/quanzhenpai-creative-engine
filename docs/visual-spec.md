# 全崽视觉规范 v1（团队工作台）

> 来源：从参考截图反推。所有界面一律使用 `src/desktop/renderer/team.tokens.css` 里的变量，
> **禁止写裸色值/裸圆角/裸阴影**；门禁 `verify:quanzai-team` 会断言这一点。

## 1. 色彩

| 用途 | Token | 值 |
|---|---|---|
| 页面主背景 | `--bg-page` | `#ffffff` |
| 侧栏背景 | `--bg-side` | `#f7f8f9` |
| 弱底色（卡片头/胶囊） | `--bg-soft` | `#f2f3f5` |
| hover 底色 | `--bg-hover` | `#eef0f3` |
| 选中底色 | `--bg-active` | `#e9ebef` |
| 常规边框 | `--line` | `#e5e7eb` |
| 轻分隔线 | `--line-soft` | `#eceef1` |
| 主文本 | `--text` | `#111827` |
| 次文本 | `--text-2` | `#6b7280` |
| 弱文本/占位 | `--text-3` | `#9ca3af` |
| 品牌绿（在线点/强调） | `--green` | `#22c55e` |
| 绿色浅底（发送按钮） | `--green-soft` | `#dcfce7` |
| 绿色深字（发送箭头） | `--green-ink` | `#15803d` |
| 主按钮 | `--ink` | `#111827` |
| 危险/错误 | `--danger` | `#e5484d` |

## 2. 圆角

`--r-xs 4px`（标签）· `--r-sm 8px`（小按钮）· `--r-md 12px`（卡片）· `--r-lg 16px`（大卡片/浮层）· `--r-pill 999px`（胶囊/圆形）

## 3. 字号与行高

| Token | 值 | 用途 |
|---|---|---|
| `--fs-11` | `11px/1.4` | 角标、时间戳、辅助说明 |
| `--fs-12` | `12px/1.5` | 次要文案、Tab、副标题 |
| `--fs-13` | `13px/1.5` | 正文默认 |
| `--fs-14` | `14px/1.5` | 分栏标题 |
| `--fs-16` | `16px/1.4` | 品牌名 |
| `--fs-20` | `20px/1.3` | 空态主标题 |

字重：400 正文 / 500 标题 / 600 强调。字体族 `--font`：`"PingFang SC","Microsoft YaHei",system-ui,sans-serif`。

## 4. 间距

只用 4 的倍数：`--sp-1 4px` `--sp-2 8px` `--sp-3 12px` `--sp-4 16px` `--sp-5 20px` `--sp-6 24px` `--sp-8 32px`。

## 5. 阴影

- `--shadow-1`：`0 1px 2px rgba(16,24,40,.05)` —— 卡片、输入条
- `--shadow-2`：`0 8px 24px rgba(16,24,40,.08)` —— 浮层、下拉

## 6. 动效

- 时长：`--dur-fast 120ms`（hover/按下）、`--dur 200ms`（展开/切换）
- 曲线：`--ease cubic-bezier(.2,.8,.2,1)`
- 只动 `opacity / transform / background-color / height`；不做位移超过 8px 的弹跳
- 发送按钮按下：`transform: scale(.96)`
- 折叠展开：`height` + `opacity` 同时过渡，结束后不需要 JS 收尾

## 7. 布局

- 三栏：`240px | 1fr | 320px`，栏间用 1px `--line-soft` 分隔，不用投影分隔
- 顶栏高 `44px`；左栏项高 `28px`；输入框最小高 `34px`（整条随内容增高）；右栏卡片外边距 `--sp-3`
- 全部内容区可滚动，滚动条默认隐藏（hover 显示）

## 8. 组件规则

| 组件 | 规则 |
|---|---|
| 胶囊（chat-head） | `--r-pill`、`--bg-soft`、`--fs-12`、双行居中（标题 13px/500、副标题 11px/`--text-3`） |
| 主按钮 | `--ink` 底 + 白字 + `--r-sm`，hover 亮度 -6%，按下 `scale(.96)` |
| 次按钮 | 透明底 + `--line` 边 + `--text`，hover `--bg-hover` |
| 发送按钮 | `--green-soft` 底 + `--green-ink` 图标 + `--r-sm`，hover 加深到 `--green-hover` |
| 卡片 | `--bg-page` 底 + 1px `--line` + `--r-md` + `--shadow-1` |
| Tab | 未选 `--text-2`；选中 `--text` + 2px `--ink` 下划线（`--r-xs`） |
| 空态 | 图形 `40px` 圆角方块 `--bg-soft`，主标题 `--fs-14`，说明 `--fs-11` `--text-3` |
| 开关 | `--green` 开 / `--line` 关，`--r-pill`，滑块 16px |

## 9. 禁用项

- 不用渐变、不用霓虹发光、不用彩色阴影
- 不用超过两级的文本灰度（`--text` / `--text-2` / `--text-3` 已足够）
- 不在 CSS 里写 16 进制色值（除 `team.tokens.css` 本体）
- 不给文字加描边或投影
