# 模型接入傻瓜化改造计划

## Summary

把「设置 → 模型接入」从一堆裸参数（Base URL、请求路径、请求方法、附加 Header、附加 JSON、七个功能槽位）改为「选服务商 → 选模型 → 填 Key → 保存并测试」四步傻瓜流程。

- 默认界面只保留：**对话模型 / 图片模型 / 视频模型 / 语音（本地优先）/ 本地模型** 五张卡片，每张卡片只暴露服务商、模型、Key 三个必填项。
- 内置市面上常用服务商与模型模板（DeepSeek、通义千问、智谱、Kimi、硅基流动、OpenAI、OpenRouter、火山方舟、本地 Ollama 等），选模板即自动填好地址与路径。
- 现有全部详细字段（Base URL / 路径 / 方法 / Header / Extra / 七槽位）**折叠进「高级」保留**，数据零丢失，高级用户仍可手改。
- 每张卡片提供「保存并测试」一键完成写入 + 真实连通验证，成功/失败都显示真实结果。
- **新增小语种 / 民族语言配音**：本地 Edge-TTS 已实测支持的哈萨克语（`kk-KZ`）、蒙古语（`mn-MN`）、朝鲜语（`ko-KR`）、粤语（`zh-HK`）、台湾国语（`zh-TW`）直接可选可合成；音色列表改为动态拉取并按语言分组；维吾尔语等 Edge 未提供的语言如实标注「需云端接入」，并提供自定义云端 TTS 模板。字幕识别同步支持哈萨克语、蒙古语、藏语、朝鲜语。
- **新增创作工具接入模板**：扩展接入页提供「小云雀 / 即梦 / libutv」各自的 CLI 与 MCP 一键添加卡片（命令留空、由你按本机实际填写），设置页给出已接入数量与跳转入口；运行沿用现有真实 CLI / MCP 链路。

## Current State Analysis

- [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1681-L1723) 的「模型接入」页直接把 4 组裸表单平铺：默认对话/图片接口、大语言模型专属接口（7 个字段）、自定义接口七槽位编辑器、本地模型。用户在截图里看到的正是这一屏。
- [apiConfig.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/apiConfig.ts#L27-L70) 定义了 `llm/image/video/tts/asr/lipsync/comfy` 七槽位，`defaultApiConfigs()` 全为空地址，`validateApiConfig()` 只做格式校验。
- 真正生效的只有两条链路：
  - 对话：`chatConfig()` 在读设置时用 `apiConfigs.llm`（需 `enabled && baseUrl`）覆盖默认配置（[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L279)）。
  - 图片：生图/图生图/测试统一使用顶层 `imageBaseUrl / imageModel / imageKey`（[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L959-L966)、[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L1015-L1020)、[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L2024-L2031)），并未读取 `apiConfigs.image`。
- `video / tts / asr / lipsync / comfy` 五个槽位只被保存和列出来，业务侧没有消费；语音实际走本地 Edge-TTS / faster-whisper，视频走 ComfyUI。
- 现有可复用的保存与测试 IPC 已齐备：`settings:api:save|reset|test`（槽位）、`studio:settings:save`（顶层字段）、`settings:test`（chat/image/ollama/comfy 真实请求），无需重写后端业务。
- 现有前端处理函数 [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js#L2377-L2496) 已按槽位实现了 `renderApiConfig / fillApiForm / fillLlmForm / saveApiConfig / testApiConfig`，可直接服务于折叠后的高级区。
- 配音链路是本地 Python Edge-TTS：[tts.py](file:///C:/Users/Administrator/Documents/Trae-CN/default/scripts/media/tts.py) 接收 `--voice`；音色表 [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L1350-L1363) 是写死的 10 条中文/英文音色，音频页 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L984) 的 `ttsVoice` 单选直接平铺，没有任何少数民族语言入口。
- 实测本机 `edge-tts 7.3.1` 共 309 个音色：**支持 `kk-KZ`（哈萨克语，Aigul/Daulet）、`mn-MN`（蒙古语，Bataa/Yesui）、`ko-KR`（朝鲜语）、`zh-HK`（粤语）、`zh-TW`（台湾国语）、`zh-CN-liaoning`、`zh-CN-shaanxi`；没有 `ug-CN`（维吾尔语）与 `bo-CN`（藏语）**。因此维语/藏语配音必须走云端。
- 实测本机 `faster-whisper` 语言码含 `zh / kk / mn / bo / ko`（不含 `ug`），字幕识别可以直接支持哈萨克语、蒙古语、藏语、朝鲜语，只需把音频页字幕语言从固定 `zh` 放开。
- `scripts/media` 通过 `package.json` 的 `extraResources` 打包为 `media/`，新增脚本会被自动带入安装包。

结论：复杂感来自「把 5 个不生效槽位和 20 多个技术字段全部平铺」。改造重点在 UI 组织与模板数据，而非重写请求链路。

## Proposed Changes

### 1. 服务商与模型模板目录（新增，单一数据源）

修改 [apiConfig.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/apiConfig.ts)：在现有 `API_SLOTS` 之后新增模板类型与目录，不改动已有导出与默认值。

```ts
export type ProviderKind = 'llm' | 'image' | 'video' | 'tts' | 'asr';

export interface ProviderPreset {
  id: string;
  name: string;        // 显示名，如「DeepSeek」
  kind: ProviderKind;
  baseUrl: string;
  path: string;
  models: string[];    // 推荐模型，第一个作为默认；空数组表示需用户自填
  modelHint?: string;  // 模型为空时的填写提示
  keyHint: string;     // Key 形态提示，如「sk- 开头」
  keyUrl?: string;     // 获取 Key 的官方地址（仅 http/https）
  note?: string;       // 额外说明（如「预留槽位」）
}

export function providerPresets(kind: ProviderKind): ProviderPreset[];
export function findProviderByBase(kind: ProviderKind, baseUrl: string): ProviderPreset | null;
```

内置模板（地址与推荐模型按官方 OpenAI 兼容接口固定写死，模型名仅作建议、允许自由输入）：

| kind | 模板 | Base URL | 路径 | 推荐模型 |
| --- | --- | --- | --- | --- |
| llm | DeepSeek | `https://api.deepseek.com/v1` | `/chat/completions` | deepseek-chat、deepseek-reasoner |
| llm | 阿里云百炼（通义千问） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `/chat/completions` | qwen-plus、qwen-max、qwen-turbo |
| llm | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `/chat/completions` | glm-4-plus、glm-4-air、glm-4-flash |
| llm | Kimi（Moonshot） | `https://api.moonshot.cn/v1` | `/chat/completions` | moonshot-v1-8k、moonshot-v1-32k |
| llm | 硅基流动 | `https://api.siliconflow.cn/v1` | `/chat/completions` | deepseek-ai/DeepSeek-V3、Qwen/Qwen2.5-72B-Instruct |
| llm | OpenAI | `https://api.openai.com/v1` | `/chat/completions` | gpt-4o-mini、gpt-4o、gpt-4.1-mini |
| llm | OpenRouter | `https://openrouter.ai/api/v1` | `/chat/completions` | openai/gpt-4o-mini、deepseek/deepseek-chat |
| llm | 火山方舟（豆包） | `https://ark.cn-beijing.volces.com/api/v3` | `/chat/completions` | 空，提示「填方舟模型名或接入点 ID（ep-…）」 |
| llm | 本地 Ollama | `http://127.0.0.1:11434/v1` | `/chat/completions` | qwen2.5:7b、llama3.1:8b |
| image | 硅基流动 | `https://api.siliconflow.cn/v1` | `/images/generations` | Kwai-Kolors/Kolors、black-forest-labs/FLUX.1-schnell |
| image | OpenAI | `https://api.openai.com/v1` | `/images/generations` | gpt-image-1、dall-e-3 |
| image | 智谱 CogView | `https://open.bigmodel.cn/api/paas/v4` | `/images/generations` | cogview-3-flash、cogview-4 |
| video | 智谱 CogVideoX（预留） | `https://open.bigmodel.cn/api/paas/v4` | `/videos/generations` | 空，提示「模型名以官方文档为准」 |
| video | OpenAI Sora（预留） | `https://api.openai.com/v1` | `/videos` | 空 |
| tts | 本地 Edge-TTS（默认） | 空 | 空 | 无需 Key，开箱可用 |
| tts | 硅基流动 CosyVoice | `https://api.siliconflow.cn/v1` | `/audio/speech` | FunAudioLLM/CosyVoice2-0.5B |
| tts | OpenAI TTS | `https://api.openai.com/v1` | `/audio/speech` | gpt-4o-mini-tts、tts-1 |
| asr | 本地 faster-whisper（默认） | 空 | 空 | 无需 Key，开箱可用 |
| asr | OpenAI Whisper | `https://api.openai.com/v1` | `/audio/transcriptions` | whisper-1 |
| asr | 硅基流动 SenseVoice | `https://api.siliconflow.cn/v1` | `/audio/transcriptions` | FunAudioLLM/SenseVoiceSmall |

`findProviderByBase` 用于反向识别：按 `baseUrl` 去掉尾部 `/` 与 `path` 后与模板 `baseUrl` 精确/前缀匹配，匹配不到返回 `null`（渲染层显示为「自定义」）。这样老用户已有的 `https://api.deepseek.com/v1` 配置打开即自动归位到 DeepSeek 模板。

### 2. 主进程新增两个只读/无害 IPC

修改 [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts)：

- `settings:providers` → `{ presets: ProviderPreset[] }`，一次性返回全部模板（含各 kind），供渲染层筛选。纯读，不改状态。
- `open:external` → 参数 `{ url: string }`，**仅允许 `http:` / `https:`**，用 `shell.openExternal` 打开「获取 Key」官方页面；非 http(s) 直接返回 `{ ok:false }`。避免开放任意协议。

保存与测试复用现有 IPC，不新增业务链路：
- 对话：`settings:api:save({ slot:'llm', config })` 写入 `apiConfigs.llm` 并自动 `enabled: true`；测试用 `settings:api:test('llm')`。
- 图片：`studio:settings:save({ imageBaseUrl, imageModel, imageKey })`；测试用 `settings:test('image')`（真实请求，能返回真实错误）。
- 视频/语音槽位：`settings:api:save({ slot:'video'|'tts'|'asr', config })`，仅保存。

### 3. 预加载暴露最小 API

修改 [preload.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/preload.ts)：

```ts
modelProviders: () => ipcRenderer.invoke('settings:providers'),
openExternal: (url: string) => ipcRenderer.invoke('open:external', { url }),
ttsVoicesRefresh: () => ipcRenderer.invoke('tts:voices:refresh'),
```

`ttsVoices()` 返回值结构由数组升级为 `{ voices, langs, source, updatedAt }`，preload 签名同步调整；渲染层是唯一调用方，无兼容负担。

### 4. 重排「模型接入」页 UI

修改 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1681-L1723) 的 `data-settings-page="models"`：

新结构（自上而下）：

1. **生效摘要条**（`.settings-summary`）：`对话：DeepSeek · deepseek-chat`、`图片：硅基流动 · Kolors`、`语音：本地 Edge-TTS`，一眼看清现在跑的是什么。无可配置项时显示「尚未配置，选择下方模板即可」。
2. **卡片：对话模型**（真实生效）
   - 服务商 `<select id="sChatPreset">`（含「自定义」）
   - 模型 `<input id="sChatModel" list="dlChatModels">` + `<datalist>`（模板推荐值，可自由输入）
   - API Key `<input id="sChatKey" type="password">`，已保存时 placeholder 显示「已保存（留空则不修改）」
   - 按钮 `【保存并测试】id="sChatSaveTest"`、`【获取 Key】id="sChatKeyLink"`、状态行 `id="sChatStatus"`
3. **卡片：图片模型**（真实生效）：`sImagePreset / sImageModel + dlImageModels / sImageKey / sImageSaveTest / sImageStatus`
4. **卡片：视频模型**（预留，卡片右上角 `.settings-badge` 标注「预留」）：`sVideoPreset / sVideoModel / sVideoKey / sVideoSaveTest / sVideoStatus`，说明文案写明「当前版本视频由 ComfyUI 生成，这里保存的是云端接口地址，接入后生效」。
5. **卡片：语音与字幕（本地优先，含少数民族语言）**
   - 只读状态行：`本地 Edge-TTS 可用音色 N 个 / 覆盖 M 种语言（含哈萨克语、蒙古语、朝鲜语、粤语）`、`字幕识别：本地 whisper（中/哈/蒙/藏/朝）`，数据来自新增的音色目录 IPC。
   - 语言覆盖清单 `.speech-langs`：按语言列出可用性徽标——`哈萨克语 可用`、`蒙古语 可用`、`朝鲜语 可用`、`粤语 可用`、`维吾尔语 需云端`、`藏语 需云端（字幕可用）`。
   - 「试听/去配音」按钮：关闭设置并 `go('audio')`；「刷新音色」按钮：调用 `tts:voices:refresh` 后刷新本卡片。
   - 云端（预留）折叠：`sTtsPreset`（自定义 OpenAI 兼容 TTS / OpenAI TTS / 硅基流动 CosyVoice）、`sTtsBase / sTtsKey / sTtsSave`，保存到 `apiConfigs.tts`，状态显示「已保存；当前版本仍使用本地 Edge-TTS」。维吾尔语等语言只能走这里，文案明确「需服务商支持该语言」。
6. **卡片：本地模型**：保留 `sOllama`、`sOllamaModel`、`sTestOllama`，加一行「ComfyUI 配置在 ComfyUI 页」的跳转按钮。
7. **「高级设置」折叠区**（`<details id="sModelsAdvanced">`，默认收起）：把现有 `sLlmBase / sLlmPath / sLlmModel / sLlmKey / sLlmMethod / sLlmHeaders / sLlmExtra / sLlmEnabled`、`sApiSlot / sApiBase / sApiPath / sApiModel / sApiKey / sApiMethod / sApiHeaders / sApiExtra / sApiEnabled` 原样搬入，保留原有 ID 与按钮，避免重写已验证逻辑。折叠标题注明「手改接口地址 / 路径 / 附加参数；一般无需修改」。
8. 删除旧的顶层 `sImgBase / sImgModel / sImgKey / sTestImg`、`sTestChat`、`sModel / sKey / sBase` 展示行——它们的信息已由摘要条与新卡片覆盖；对应 JS 绑定同步调整（见下）。

新增 CSS：`.settings-summary`（一行三段的当前状态条）、`.settings-badge`（预留标记）、`.settings-card .settings-inline`（服务商 + 模型并排）、`details.settings-advanced` 折叠样式、`.settings-ok/.settings-err` 状态色。

### 5. 渲染层逻辑

修改 [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js)：

- `openSettings()` / `fillSettingsForm()` 中改为调用新的 `initModelCards()`：
  - `await api.modelProviders()` 缓存模板；
  - 读 `state.info`（`imageBaseUrl/imageModel/hasImageKey/ollama*`）+ `api.apiConfigList()`（`apiConfigs.llm` 等）反查服务商：`findProviderByBase` 等价逻辑在渲染层实现（按模板 baseUrl 前缀匹配）；
  - 匹配成功则选中该模板、回填模型（若当前模型不在推荐列表，仍如实显示用户值，并追加一行提示「当前模型不在推荐列表，可继续使用」）；
  - 匹配失败 → 选「自定义」，模型显示原值。
- `applyChatCard()`：选模板时把 `path` 记入内存并填入高级区 `sLlmPath`、`sLlmBase`（保持两处一致），模型 datalist 换成该模板的推荐值，Key 清空显示「已保存」占位。
- `saveAndTestChat()`：`settings:api:save('llm', { baseUrl, path, model, apiKey: key || 已保存值, enabled: true })` → 成功后 `settings:api:test('llm')`，状态行显示 `✓ 已保存并连通` 或 `✗ 连不上：真实错误`；失败保留控件值并提示具体字段问题。
  - Key 留空时沿用已保存 Key（从 `apiConfigMap.llm.apiKey` 取），不覆盖为空。
- `saveAndTestImage()`：`persistSettings({ imageBaseUrl, imageModel, imageKey? })` → `settings:test('image')`，展示真实 HTTP 结果；同时刷新摘要条。
- `saveVideoCard()` / `saveSpeechCards()`：仅调用 `settings:api:save`，成功后状态行写明「已保存；当前版本仍使用本地引擎 / ComfyUI」。
- 「获取 Key」：`api.openExternal(preset.keyUrl)`。
- 折叠区沿用既有 `renderApiConfig / fillApiForm / fillLlmForm / saveApiConfig / testApiConfig`，仅确保在 `openSettings()` 时依旧初始化，并在折叠展开时刷新一次。
- 删除对已移除控件的绑定（`sTestImg`、`sTestChat`、`sImgBase` 等）；原 `sSave`（保存模型设置）保留在卡片底部作为「保存全部」兜底，逻辑改为 `saveCoreSettings()`（已存在）。

### 6. 小语种 / 民族语言配音（真实可用优先）

目标：哈萨克语、蒙古语、朝鲜语、粤语等能直接选、直接合成；Edge 不提供的维吾尔语等明确标注需云端，绝不放假音色。

1. 新增 [voices.py](file:///C:/Users/Administrator/Documents/Trae-CN/default/scripts/media/voices.py)：
   - `python voices.py --list` 用 `edge_tts.list_voices()` 输出 JSON 数组（`ShortName / Locale / Gender / FriendlyName`），15 秒超时，失败返回非零退出码与错误文本。
   - 复用现有 `spawnPython` 调用，不新增依赖（`edge-tts 7.3.1` 已在本机与安装包环境）。
2. 改造 [main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L1350-L1363) 音色目录：
   - 保留 `TTS_VOICES` 作为离线兜底（补入 `kk-KZ-AigulNeural`、`kk-KZ-DauletNeural`、`mn-MN-YesuiNeural`、`mn-MN-BataaNeural`、`ko-KR-SunHiNeural`）。
   - 新增语言映射 `LANG_LABELS`：`zh-CN 普通话`、`zh-CN-liaoning 东北话`、`zh-CN-shaanxi 陕西话`、`zh-HK 粤语`、`zh-TW 台湾国语`、`en-US 英语`、`kk-KZ 哈萨克语`、`mn-MN 蒙古语`、`ko-KR 朝鲜语`、其他回退 locale 本身。
   - 首次运行后台拉取一次完整音色表并缓存到 `dataDir/tts-voices.json`（带 `updatedAt`）；`tts:voices` 返回 `{ voices: [{ id, name, locale, langLabel, gender }], langs: [{ locale, label, count }], source: 'edge' | 'builtin', updatedAt }`。拉取失败静默回退内置表，不阻塞界面。
   - 新增 `tts:voices:refresh`：强制重跑 `voices.py` 并返回同上结构。
   - 显示名规则：内置常用音色用中文名（晓晓 · 女声（温柔）等）；其余由 `ShortName` 解析为 `Aigul · 哈萨克语女声`、`Bataa · 蒙古语男声`。
3. 改造 [asr:run](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L1435-L1453) 调用方与音频页：字幕语言下拉由固定 `zh` 放开为 `zh 中文 / kk 哈萨克语 / mn 蒙古语 / bo 藏语 / ko 朝鲜语`（后端参数已支持，无需改 Python）。
4. 改造音频页 [studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L983-L990) 与 [studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js#L1378-L1395)：
   - `ttsVoice` 用 `<optgroup>` 按语言分组（普通话 / 方言 / 粤语 / 台湾国语 / 英语 / 哈萨克语 / 蒙古语 / 朝鲜语 / 其他），默认仍选晓晓。
   - 新增语言筛选 `ttsLang`（全部 + 上述语言 + 「维吾尔语（需云端）」置灰项，选中时提示「本地 Edge 暂不提供维语，请用云端 TTS」）。
   - 新增「刷新音色」按钮，调用 `tts:voices:refresh` 后重建分组，不重载页面。
   - 选中哈萨克语/蒙古语音色后，现有 `tts:speak` 流程无需改动即可合成（`--voice` 已透传）。
5. 试听验证时用 `kk-KZ-AigulNeural`、`mn-MN-YesuiNeural` 各合成一句，产物 mp3 落在项目 `audio/` 目录，可直接进入 A1 配音轨。

### 7. 创作工具接入模板（小云雀 / 即梦 / libutv 的 CLI 与 MCP）

现状：应用已有完整可运行的「扩展接入」页（[studio.html](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.html#L1114-L1125)），支持 `http / cli / mcp` 三类，`integrations:run` 能真实执行 CLI 子进程、MCP JSON-RPC 握手与 `tools/list`、`tools/call`（[main.ts](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/main.ts#L2386-L2528)）。但入口只是三个空白「＋ CLI 命令 / ＋ MCP 服务」按钮，用户不知道该填什么。

已确认（用户决策）：本机 PATH 中不存在 `xyq / pippit / dreamina / libutv / libtv / jimeng` 任一命令；`libutv` 名称待确认。因此采用**模板占位 + 用户自填命令**方案，不写死任何未经核实的命令行、不伪造「已安装」状态。

1. 渲染层新增预置模板常量 `IG_PRESETS`（[studio.js](file:///C:/Users/Administrator/Documents/Trae-CN/default/src/desktop/renderer/studio.js#L1354-L1369) 附近）：

| 模板 | type | 预填 name | command / args | 提示文案 |
| --- | --- | --- | --- | --- |
| 小云雀 CLI | cli | 小云雀 CLI | 空；args `{{input}}` | 填小云雀 CLI 的可执行文件名或完整路径（如 `xyq`、`pippit-tool-cli`，以你本机实际为准） |
| 小云雀 MCP | mcp | 小云雀 MCP | 空 | 填 MCP 启动命令与参数，例如 `npx -y <包名>` 或本地 `xxx-mcp.exe` |
| 即梦 CLI | cli | 即梦 CLI | 空；args `{{input}}` | 填即梦 CLI 命令或脚本路径 |
| 即梦 MCP | mcp | 即梦 MCP | 空 | 填即梦 MCP 启动命令 |
| libutv CLI | cli | libutv CLI | 空；args `{{input}}` | 名称待确认：填你本机 libutv 的命令或路径 |
| libutv MCP | mcp | libutv MCP | 空 | 填 libutv MCP 启动命令 |

2. UI：在 `#igGrid` 上方插入 `#igTemplates` 横向模板条（`.ig-tpl` 小卡片，显示工具名 + `CLI` / `MCP` 徽标 + 一句话用途）。点击卡片调用 `addIntegrationFromTemplate(preset)`：按上表生成一条 `Integration`（沿用现有 `{id,name,type,method,url,headers,body,command,args,cwd}` 结构，**不改 `integrations.json` 字段**），插入列表并自动滚动聚焦到新卡片；同名且 `type` 相同的条目已存在时提示「已添加过」并聚焦已有卡片，不重复添加。
3. 每张集成卡片增加一行 `.ig-hint` 说明（取自模板 `hint`，自定义条目显示通用提示「CLI 需填命令；MCP 留空运行=列出工具」）。
4. 「测试」能力复用现有运行按钮：MCP 输入框留空即执行 `initialize` + `tools/list`，CLI 直接执行命令；命令/参数为空时展示主进程真实错误（`未填写命令` / `未填写 MCP 启动命令`），不显示假成功。
5. 设置页入口：在「模型接入」页「本地模型」卡片末尾增加一行 `.settings-row`「创作工具（小云雀 / 即梦 / libutv）」— 显示已接入数量（读 `api.integrationsList()`，如 `已接入 2 个（CLI 1 / MCP 1）`）+ 按钮「去扩展接入」，点击 `closeSettings(); go('integrations')`。设置页不复制一套编辑器，避免两处数据不同步。
6. 模板命令一律留空，不做「自动安装」或「假装已连接」；用户填好后点「运行」即可看到真实输出。

### 8. 文案与降级

- 每张卡片标题右侧显示状态徽标：`已生效`（对话/图片）、`预留`（视频/语音云端）、`本地`（Ollama/Edge-TTS/whisper）。
- 模板与 Key 提示使用中性文案，不承诺未接入的能力；视频/语音云端保存后明确写「已保存，接入后生效」。
- 所有失败路径必须展示主进程返回的真实错误，不显示假成功。

## Assumptions & Decisions

- 只改「模型接入」页的组织与模板，不改对话/生图/视频请求实现，也不改 `apiConfigs` 结构与 `settings.json` 既有键名；老配置零丢失、零重置。
- 对话保存默认 `enabled: true`（选模板即启用）；如需停用，仍在高级区取消「启用这套自定义 LLM 配置」。
- 图片链路继续使用顶层 `imageBaseUrl / imageModel / imageKey`，不顺带迁移到 `apiConfigs.image`，避免影响已验证的生图与图生图。
- 视频、语音、口型槽位维持「只保存不生效」的现状，UI 用「预留」徽标与说明如实标注，不伪造可用状态。
- 模型字段使用可输入的下拉（datalist），既给推荐值也允许自定义，避免模型名过期导致不可用。
- 服务商地址与推荐模型写死在 `apiConfig.ts` 常量中，不引入第三方依赖、不联网拉取模型列表。
- 小语种配音以「本地能真合成」为准：哈萨克语、蒙古语、朝鲜语、粤语直接可选用；Edge 无维吾尔语与藏语，界面如实标注「需云端」，云端仅提供可保存的 OpenAI 兼容 TTS 模板，不伪造试听。
- 音色目录缓存到 `dataDir/tts-voices.json`，断网或 Python 缺失时回退内置 12 条静态音色，保证配音入口始终可用。
- 小云雀 / 即梦 / libutv 只做**模板占位**：命令、参数、MCP 启动方式全部留空由用户填写，界面提示以本机实际为准；`libutv` 名称待用户确认，模板名先按原样占位，后续确认后只需改 `IG_PRESETS` 一处。
- 工具接入的实际编辑与运行仍在「扩展接入」页完成，设置页只提供状态与跳转，避免两套编辑器数据不同步。

## Verification

1. `node --check` 渲染脚本；`npm run typecheck`；`node scripts/build-desktop.mjs`。
2. CDP 实测（本地 mock 服务模拟 200 / 401）：
   - 选择 DeepSeek 模板 → Base/路径/推荐模型自动带出；填 Key →「保存并测试」→ 显示 ✓ 并写入 `settings.json` 的 `apiConfigs.llm`。
   - 图片选硅基流动 → 保存并测试 → 真实请求 `/images/generations` 返回 ✓；错误 Key 时显示真实错误。
   - 视频/语音保存 → 写入对应槽位，状态显示「已保存，接入后生效」。
3. 反向识别：把 `apiConfigs.llm.baseUrl` 设为 `https://api.deepseek.com/v1`、`model` 设为 `gpt-4o-mini`，重开设置页应选中 DeepSeek 并如实显示该模型 + 提示不在推荐列表。
4. 折叠高级区：修改 Base/路径/附加参数可保存并测试；确认原有七槽位编辑未回归。
5. 小语种配音实测：
   - `tts:voices` 返回 `langs` 中含哈萨克语、蒙古语、朝鲜语、粤语，且 `source === 'edge'`；`dataDir/tts-voices.json` 生成。
   - 音频页语言筛选切到「哈萨克语」只剩 `kk-KZ-*`；选 `kk-KZ-AigulNeural` 合成一句维语/哈语文本，返回 `ok:true` 且 mp3 字节数 > 0、可在 `<audio>` 播放。
   - 蒙古语 `mn-MN-YesuiNeural` 同上；粤语 `zh-HK-HiuMaanNeural` 同上。
   - 语言筛选里的「维吾尔语（需云端）」为置灰提示，不产生假音色；云端 TTS 卡片保存后状态显示「已保存；当前版本仍使用本地 Edge-TTS」。
   - 字幕语言选 `mn`/`kk`/`bo` 各跑一次 `asr:run`（可用短音频），确认参数透传且不报错。
   - 断开 Edge 网络或临时改名 `voices.py`，确认回退内置音色表且界面不报错。
6. 创作工具模板实测：
   - 设置 → 模型接入 → 创作工具行显示「已接入 0 个」，点「去扩展接入」正确跳到扩展接入页。
   - 点「小云雀 MCP」模板 → 列表新增一条 `type=mcp`、命令为空的卡片，重复点击提示「已添加过」。
   - 命令为空时点「运行」显示真实错误「未填写 MCP 启动命令」；用 `npx -y @modelcontextprotocol/server-filesystem C:\` 之类本机可得的 MCP 命令填入后点「运行」，能返回真实 `tools/list` 结果。
   - 点「即梦 CLI」模板 → 新增 `type=cli` 条目；填入 `node -e "console.log('ok')"` 之类命令点「运行」返回成功，证明链路可用。
   - 刷新/重启后模板条目仍存在（写入 `integrations.json`），设置页计数同步更新。
7. 重启应用后设置保持，摘要条显示正确；首页/画布/时间线无 `Runtime.exceptionThrown`，并截图确认「模型接入」页在一屏内只有 3 个必填项/卡片。
8. 通过后 bump 至 0.28.2，打包 `release/mCodex 0.28.2.exe` 并启动交付。
