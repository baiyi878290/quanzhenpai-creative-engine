# mCodex Studio 对齐 LibTV 单机能力：模型预设库 + 提示词模板

## Summary

从本机已安装的 LibTV Desktop（1.1.21）中抽取其**模型预设与提示词模板**，在 mCodex Studio 内落地为「预设库 + 参数 + 可绑定」，并新增设置栏目「预设与模板」。

本轮范围（用户已确认）：
- 预设库 + 提示词模板做透；进阶能力（首尾帧、九宫格、25 格分镜等）以模板形式先提供，不做新的生成链路。
- **设置里同步可配**：新增「预设与模板」栏目，除预设/模板管理外，还提供默认图片预设、默认比例、默认张数、默认视频预设与时长、默认音频预设、默认配乐预设、默认提示词模板，全部持久化并应用到画布/ComfyUI/音频页初值。
- **配乐模型**：LibTV 的 4 个音乐模型（Mureka V8、Mureka V9.5、ACE Music v1、ACE Music 1.1 Preview）纳入「配乐」专区，支持时长/风格/BGM 提示词/是否带歌词，并可绑定 ComfyUI 音乐工作流或自备接口。
- 图片 19 / 视频 20 / 音频 6 个预设：**目录 + 参数 + 可绑定**，能对接的（Seedream→火山方舟、图片→ComfyUI 工作流）给一键绑定；无直连接口的如实标注「LibLib 云端 / 需自备接口」，不伪造可用。
- LLM 侧补齐 LibTV 的服务商预设（含 Coding Plan 端点）与模型能力元数据。
- 不含会员、积分、充值、云同步、云端代理调用；不新增画廊/模型广场/工作流/团队等页面模块。

## Current State Analysis

数据来源（只读）：
- `%APPDATA%\libtv\remote-config\snapshot-prod-v1.json`（LibTV 远程配置快照），其中：
  - `namespaces.agentInference.values.providers_v2.value`：7 家 LLM 服务商，合计 15 个接入模式（含 Coding Plan 端点），均为 `openai_compatible`。
  - `...model_knowledge_v1.value.modelCatalog`：621 条模型能力元数据（`contextWindowSize / maxOutputTokens / supportsVision / supportsTemperature / reasoning.presets`）。
  - `namespaces.agentGeneration.values`：`image_models_v1`（19 个图片模型 + `default_model=lib-image-2.5-s` + 14 个 `prompt_templates` id）、`video_model_aliases_v1`（20 个视频模型及别名）、`audio_models_v1`（TTS 2 / 音乐 4 / 音效 2，去重后 6 个模型）。
- 桌面页面为 `home / project / canvas / assets / advance` + 独立 `video-editor`；对应云端产物走 LibLib 积分体系，属收费部分，不接入。

mCodex 现状：
- [apiConfig.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/apiConfig.ts) 已有 22 个服务商模板（llm 9 / image 3 / video 2 / tts 3 / asr 3），无 Coding Plan 模式、无模型能力元数据、无比例/时长预设。
- 设置中心 11 个栏目（通用…软件更新），「模型接入」页已是「选服务商 → 选模型 → 填 Key → 保存并测试」。
- 画布生成器：[studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1420-L1465) 的 `cvPrompt / cvSize / cvCount / cvModel / cvSeed`；`cvModel` 是自由文本，无预设。
- 音频页：本地 309 个 Edge-TTS 音色（按语言分组）+ `asrLang`；云端 TTS 仅做模板保存。
- ComfyUI：`comfy:start/stop/status`、`comfy:pickWorkflow`、`comfy:run` 已可用。
- [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L599-L612) 的 `studio:settings:save` 经 `normalizeSettingsPatch` 白名单校验后落盘，新增设置字段必须同步白名单。

## Proposed Changes

### 1. 预设数据（新增，一次性从本机快照生成）

- 新增 `scripts/gen-libtv-presets.mjs`（仅开发期使用，不打包）：
  - 只读解析上述 snapshot，产出 `src/desktop/presets/libtvCatalog.json`；
  - 输出结构：
    ```json
    {
      "generatedAt": "2026-12-27T…",
      "llmProviders": [{ "id", "name", "modes": [{ "id", "title", "baseUrl", "protocol" }] }],
      "modelCatalog": [{ "id", "name", "contextWindowSize", "maxOutputTokens", "supportsVision", "supportsTemperature", "reasoning": { "style", "presets", "defaultPreset" } }],
      "image": [{ "id", "displayName", "provider", "aliases", "allowPromptTemplates", "fixedCount", "ratios", "sizes", "paramsSource": "generic" }],
      "video": [{ "id", "displayName", "provider", "aliases", "durations", "ratios", "paramsSource": "generic" }],
      "audio": [{ "id", "displayName", "provider", "kind": "tts|music|sfx" }],
      "promptTemplateIds": ["portrait_texture_adjustment", "…"]
    }
    ```
  - 比例与时长取通用集合（图片 `1:1 / 3:4 / 4:3 / 16:9 / 9:16 / 2:3 / 3:2`；视频 `5s / 10s` + `16:9 / 9:16 / 1:1`），并用 `paramsSource: "generic"` 明示不是厂商官方限制。
- 新增 `src/desktop/presets/promptTemplates.ts`：14 个模板，字段 `{ id, name, group, desc, prompt, placeholders, suggestRatio }`，`id` 与快照中的 `prompt_templates` 一一对应，正文为中文提示词（如角色三视图、人物面部三视图、道具/场景三视图、九宫格多机位、25 格连续分镜、故事节拍四宫格、风格展示板、分镜面板、电影感打光修正、首帧+3s、尾帧-5s、人像质感调整）。
- 运行时只读静态文件，不依赖 LibTV 是否安装。

### 2. 主进程与 IPC

修改 [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts)：

- `Settings` 新增 `presetBindings: Record<string, { kind: 'provider' | 'comfy' | 'custom'; ref: string; note?: string }>`，默认 `{}`；同时新增 `presetDefaults`（见 §3.1）；`normalizeSettingsPatch` 增加两者白名单：`kind` 限枚举，`ref` 限 `llm|image|video|tts|asr|comfy` 或已存在的工作流文件名（≤200 字符），`presetDefaults` 各项限已知枚举值与 0–20 的整数。
- 新增 `studio:presets` → 返回 `{ llmProviders, modelCatalog, image, video, audio, promptTemplates }`（模块级缓存一次读取，纯读）。
- 新增 `studio:preset:bind` `{ presetId, kind, ref, note? }` → 校验后写 `presetBindings` 并返回 `{ ok, bindings }`；`kind:'custom'` 时 `ref` 可为空字符串。
- `studio:info` 追加 `presetBindings` 与 `presetDefaults`，供画布/音频/ComfyUI 读取当前绑定与默认值。

修改 [preload.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/preload.ts)：暴露 `presets()`、`presetBind()`。

### 3. 设置中心新增「预设与模板」栏目（第 12 个）

修改 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html)：

- 左栏新增 `data-settings-target="presets"` 条目与对应 `data-settings-page="presets"`。
- 页内结构：
  - 统计条 `#psStats`：`图片 19 · 视频 20 · 音频 6 · 模板 14`。
  - 工具行：搜索框 `#psSearch`、类型筛选 `#psKind`（全部/图片/视频/音频/模板）。
  - 列表 `#psList`：每行显示名称、provider、别名、参数（比例/时长；LLM 模型显示上下文与最大输出）、绑定徽标（`已绑定 → 火山方舟` / `未绑定`）、按钮「绑定」。
  - 绑定弹层 `#psBindModal`：目标类型（接入槽位 / ComfyUI 工作流 / 自定义备注）、目标值下拉、备注输入、保存。
  - 模板区 `#psTemplates`：14 张卡片（名称、分组、一句话说明、「预览全文」「复制」「去画布使用」）。
- **§3.1 默认参数卡片（设置里也要能配）** `#psDefaults`，位于统计条下方：
  | 设置 | 控件 ID | 默认 | 作用 |
  | --- | --- | --- | --- |
  | 默认图片预设 | `psDefImage` | 空（跟随当前图片服务商） | 画布生成器打开时的初始模型 |
  | 默认画面比例 | `psDefRatio` | `1:1` | 画布 `cvSize` 初始值 |
  | 默认生成张数 | `psDefCount` | `1` | 画布 `cvCount` 初始值 |
  | 默认视频预设 | `psDefVideo` | 空 | ComfyUI 视频卡片初始预设 |
  | 默认视频时长 | `psDefDuration` | `5` | 视频时长初始值（5/10 秒） |
  | 默认音频预设 | `psDefAudio` | 空（跟随本地 Edge-TTS） | 音频页云端预设初始项 |
  | 默认配乐预设 | `psDefMusic` | 空 | 音频页「配乐」区初始模型 |
  | 默认提示词模板 | `psDefTemplate` | 空 | 画布「模板」按钮初始高亮 |
  - 交互：即改即存，调用现有 `studio:settings:save` 写入 `presetDefaults`；失败回滚控件并提示，不显示假成功。
  - 落地：`canvas.js` 进入画布时用 `state.info.presetDefaults` 初始化 `cvModelPreset/cvSize/cvCount`；ComfyUI 卡片用 `psDefVideo/psDefDuration`；音频页用 `psDefAudio`；`cvTplBtn` 默认高亮 `psDefTemplate`。
  - 这些默认值只影响**新建时的初值**，不覆盖用户当次手动修改，也不改动已有资产。
- 新增 CSS：`.ps-stats`、`.ps-row`、`.ps-badge`、`.ps-bind-modal`、`.ps-tpl-card`，沿用现有变量，深浅主题都适配。

修改 [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js)：`loadPresets()`、`renderPresetList()`、`renderPresetTemplates()`、`openPresetBind()`、`savePresetBind()`、`useTemplateInCanvas()`（关闭设置并 `go('canvas')` 后把正文填入 `cvPrompt`）。

### 4. 画布生成器接入预设

**§4.1 图片模型专区（19 个 LibTV 预设 + 3 个可直连推荐，分两组展示）**

| 分组 | 预设 | 接入现实 |
| --- | --- | --- |
| 可直连 | Seedream 5.0 Pro / 5.5（`doubao-seedream-5-0-pro`、`doubao-seedream-5-5`） | 绑定火山方舟槽位，模型名同名，可直接生成 |
| 可直连（补充推荐） | 硅基流动 Kolors / FLUX.1-schnell、OpenAI gpt-image-1 / dall-e-3、智谱 CogView-3-Flash / 4 | 复用现有 3 个图片服务商模板，开箱可生成 |
| 需绑定 | Midjourney V8.2 / 8.1 / V7 / Niji7 / Niji8 | 非 OpenAI 兼容，仅支持自备中转或 ComfyUI 工作流 |
| 需绑定 | Kling Image 4.0、MiniMax H3 Image / Highspeed | 官方需专用鉴权，仅支持自备中转 |
| 需绑定 | Lib Image 2 / 2.5 Pro / Fast / 2.6 Pro / Fast、General Image Pro / V2 / V3、Lib Image M2 | LibLib 云端（收费/需账号），不直连，仅可绑定 ComfyUI 或自备接口 |

- 设置「预设与模板」页图片分组按「可直连 / 需绑定 / LibLib 云端」三段展示，行内徽标标注状态；未绑定项点击生成时按钮变为「去绑定」。
- 画布 `#cvModelPreset` 下拉同样按这两组分 `<optgroup>`，选中即填 `cvModel` 并按 `suggestRatio` 联动比例。
- 绑定为 `comfy` 时，图片生成走 `comfy:run` 的图片工作流（FLUX / SDXL 等），需用户先在 ComfyUI 页选择工作流。

修改 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1420-L1465) 与 `studio.js`（`src/desktop/renderer/canvas.js` 只在需要读预设时改动）：

- `cvModel` 旁新增 `#cvModelPreset` 下拉（19 个图片预设 + 「自定义」）；选「自定义」时保留原 `cvModel` 文本输入，否则隐藏并用预设值。
- 选择预设后：
  - 自动填充 `cvModel`（映射表：`doubao-seedream-5-0-pro / doubao-seedream-5-5` → 火山方舟同名模型；`mj-*`、`lib-image-*`、`nebula-*`、`kling-image-4.0`、`minimax-*`、`lib-inspire-image2` → 提示「LibLib 云端模型，需自备接口或 ComfyUI」，`cvModel` 置空）。
  - 按 `suggestRatio` 设置 `cvSize`（用户在预设里可覆盖）。
- `cvPrompt` 上方新增 `#cvTplBtn`「模板」：下拉 14 个模板，选中把正文插入 `cvPrompt`（已有内容则换行追加），`{{占位}}` 原样保留并高亮提示。
- 生成请求不变，仍走现有 `canvas:generate`；若该预设已绑定 `kind:'provider'`，使用绑定槽位的地址与模型（复用 `chatConfig` 之外的既有图片配置解析路径，不新增请求链）。

### 5. ComfyUI 与音频页

- ComfyUI 生成卡片新增「视频预设」下拉（20 个，含 **可灵 4.5 `kling-v4-5`**、Seedance 2.6、海螺 H3、万相 3.0 Prime、PixVerse V7 等），选择后仅记录 `presetId` 并展示推荐参数；**不改变** `comfy:run` 现有行为。绑定为 `comfy` 时，下拉只列工作区已有工作流文件。
- 可灵 4.5 的绑定方式（用户已确认，不做官方 JWT 适配）：可选「ComfyUI 工作流」或「OpenAI 兼容中转」（填 Base URL 与 Key，走现有自定义接口槽位）；未绑定时显示「绑定」按钮并提示「可灵官方 API 为 AK/SK+JWT，当前需中转或 ComfyUI」，不显示假可用状态。
- 音频页新增只读「云端音色/音乐预设」分组（Seed Audio 1.0/1.5、Mureka V8/V9.5、ACE Music v1/1.1），标注「需自备接口，当前仍走本地 Edge-TTS」；本地 309 音色与语言分组保持主路径不变。
- **配乐（BGM）专区**：
  - 音频页新增「配乐」区 `#muPreset / #muDuration / #muStyle / #muLyrics / #muMake`：预设下拉为 4 个音乐模型（Mureka V8 / V9.5、ACE Music v1 / 1.1 Preview）与 2 个可复用音频模型（Seed Audio 1.0/1.5）；参数为时长（15/30/60/120 秒）、风格（电影感 / 轻快 / 悬疑 / 温情 / 史诗 / 电子，写入提示词前缀）、是否带歌词、输出格式 mp3。
  - 生成路径：已绑定 ComfyUI 音乐工作流（如 ACE-Step）则调用 `comfy:run` 走本地生成；已绑定自备接口则按其 Base/Key 调用；两者都未绑定时按钮为「去绑定」并提示「配乐需 ComfyUI 音乐工作流或自备接口」，不发起假请求。
  - 产物进入项目 `audio/`，生成后可一键「加入时间线音频轨」。
  - 设置「预设与模板」页的音频分组按 `tts / music / sfx` 三类展示（music 4 个、tts 2 个、sfx 2 个），并新增默认值 `psDefMusic`。

### 6. LLM 服务商预设补齐

修改 [apiConfig.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/apiConfig.ts)：

- 保留现有 22 个模板，新增 LibTV 的 Coding Plan 端点作为可选模式（同一服务商多 mode）：
  - 阿里云百炼：`https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1`、`https://coding.dashscope.aliyuncs.com/v1`
  - 火山方舟：`https://ark.cn-beijing.volces.com/api/coding/v3`
  - 智谱：`https://open.bigmodel.cn/api/coding/paas/v4`
  - Kimi：`https://api.kimi.com/coding/v1`
  - 新增 MiniMax：`https://api.minimaxi.com/v1`
- 服务商选择器改为「服务商 + 接入模式」两级（模式来自 `llmProviders[].modes`）；已有配置按 baseUrl 自动匹配到具体模式。
- 选中模型在 `modelCatalog` 命中时，展示上下文长度/最大输出/视觉能力（只展示，不改变请求参数）。

## Assumptions & Decisions

- 预设 = **目录 + 参数 + 绑定**；Lib own 模型（`lib-image-*`、`nebula-*`、`lib-inspire-*`、`star-video-*`、`seedance*`）无可直连公开接口，统一标注「LibLib 云端（收费/需账号）」，默认不绑定、不发起请求。
- 图片/视频比例与时长是通用默认值，数据里以 `paramsSource:"generic"` 标明，不冒充厂商官方限制。
- 621 条模型能力元数据只用于展示与自动填充提示，不改写现有 LLM 请求参数，避免影响已验证的生成链路。
- 14 个提示词模板以中文正文形式内置；`{{占位}}` 由用户手动替换，不做自动改写或模型二次加工。
- 不复制 LibTV 的会员/积分/支付/云同步逻辑，也不内嵌其可执行文件。
- 可灵官方「AK/SK + JWT」视频生成适配本轮不做（用户确认），只提供预设 + ComfyUI / OpenAI 兼容中转绑定；后续如需可单独加适配。
- 新增数据只读、静态；后续 LibTV 更新模型时，只需重跑 `gen-libtv-presets.mjs` 重新生成 JSON。

## Verification

1. `node --check` 渲染脚本、`npm run typecheck`、`node scripts/build-desktop.mjs`。
2. 数据完整性：`node -e` 校验计数（图片 19 / 视频 20 / 音频 6 / 模板 14 / llmProviders 7 / modelCatalog 621）与 id 唯一性。
3. CDP 实测设置中心：12 个栏目存在；预设页统计正确；搜索「Kling」命中图片+视频；类型筛选生效；绑定弹层保存后 `settings.json.presetBindings` 出现合法值；非法 `ref`（如 `../x`）被拒并提示。
4. 画布：进入画布时按 `presetDefaults` 初始化模型/比例/张数；选「Seedream 5.0 Pro」→ `cvModel` 为 `doubao-seedream-5-0-pro` 且提示需火山方舟 Key；选「Midjourney V8.2」→ 明确提示不可直连且不填模型；模板按钮插入「角色三视图」正文；`cvSize` 按 `suggestRatio` 联动；生成一次（mock 服务）验证未破坏原链路。
5. 默认参数：在设置里改「默认比例 16:9 / 张数 2 / 视频时长 10s / 默认图片预设 Seedream」，重启后画布与 ComfyUI 卡片初值即为新默认；改回原值后同样生效。
6. ComfyUI 视频预设下拉 20 项、不改变运行；音频页云端预设只读且标注。
6.1 配乐：音频页「配乐」区列出 4 个音乐模型；未绑定时按钮为「去绑定」且点击不发起请求；绑定 mock 接口后生成一次，返回音频写入项目 `audio/`，风格前缀与时长进入请求体；「加入时间线音频轨」可用。
7. 截图确认预设页/画布/音频页，无 `Runtime.exceptionThrown`；bump 0.29.0，打包 `release/mCodex 0.29.0.exe` 并启动交付。
