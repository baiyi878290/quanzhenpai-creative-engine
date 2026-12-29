# 视频生成节点：LibTV 式选项 + 全模式真实接入（0.47.0）

## 一、目标与最终范围

按两张 LibTV 截图重做视频节点选项，并根据用户反馈：**所有官方支持的模式都真实接入，不做“禁用占位”。**

1. 参数区改为 LibTV 式摘要按钮与统一弹层：比例图标、连续时长滑杆、分辨率、生成数量。
2. 模式菜单覆盖：文生视频、全能参考、图生视频、首尾帧、图片参考、视频编辑、视频续写。
3. 模型切换后，选项、素材要求、参数规则和请求协议同步变化。
4. Seedance 2.5/2.6 与 HappyWan 接入其官方支持的全部 7 种模式；可灵 4.5 按用户决定保持该型号，只开放官方支持的文生与单图图生，不额外加入可灵 4.0。
5. 本地参考视频必须上传为官方可访问地址：方舟走用户配置的火山 TOS；HappyWan 走百炼官方临时 OSS 上传。图片和音频按官方支持使用 Base64。

不做：可灵 4.0、会员/计费、公共第三方图床、云端项目同步。

## 二、已核实的现状与官方规则

### 2.1 当前代码

- `src/desktop/renderer/canvas.js`：底部仍是独立原生下拉；生成前把时长统一截到 3~12s；只传 `imageFile/lastFrameFile`。
- `src/desktop/main.ts`：方舟仍按 4~15s 收敛；没有能力级校验，也没有参考视频/音频字段。
- `src/desktop/videoProviders.ts`：方舟只构造首/尾帧图片；可灵只有 text2video/image2video；HappyWan 只有首帧。
- `src/desktop/presets/libtvCatalog.ts`：8 个白名单模型只有通用参数；主进程已导入 `LIBTV_CATALOG`，渲染层已通过 `api.presets()` 获得同一目录，可作为能力单一数据源。
- `canvas:import` 当前只把文件分成 image/video；需扩展音频类型。

### 2.2 最新官方能力

**Seedance 2.5/2.6**：最新官方教程已升级为单次 **4~30 秒**，不是旧版 15 秒。全系列支持文生、首帧、首尾帧、全模态参考、编辑、延长。

- 首帧/首尾帧：`ratio=adaptive`。
- 全模态参考：`omni_reference_task_type=auto`；素材角色为 `reference_image/reference_video/reference_audio`。
- 视频编辑：`omni_reference_task_type=edit`，`ratio=adaptive`、`duration=-1`，至少一个参考视频。
- 视频续写：`omni_reference_task_type=extend`，`ratio=adaptive`，至少一个参考视频。
- 图片/音频可 Base64；**视频仅支持公网 URL 或 `asset://` 素材 ID，不支持视频 Base64**。
- 标准 2.5/2.6 参考上限：30 图、10 视频、10 音频；Flash：10 图、5 视频、5 音频；视频/音频总时长不超过 30s。

**HappyWan / Prime**：官方支持文生、首/尾/首尾帧、图片/视频/音频参考、视频编辑、视频延长，最长 45s。

- `parameters.reference_task_type`：文生/图生=`auto`，参考=`reference`，编辑=`edit`，续写=`extend`。
- 编辑：`ratio=adaptive`、`duration=-1`，至少一个参考视频，可附加其它参考素材。
- 续写：`ratio=adaptive`，且 HappyWan 仅允许参考视频。
- 图片/音频可 Base64；**视频需要公网 URL 或 `oss://` 临时 URL**。
- 上限：50 图、10 视频、10 音频，总计 70；视频/音频总时长不超过 45s。
- Prime 支持 4K，标准版不支持。

**可灵 4.5 Preview**：官方能力表输入类型为文本、图片；时长 3~45s，480p/1080p；不支持多图、视频参考、编辑、续写，首尾帧能力也不开放给 4.5。保持现有 JWT 与 text2video/image2video 协议。

### 2.3 模型参数矩阵

| 模型 | 时长 | 分辨率 | 固定比例 | 数量 | 实际开放模式 |
| --- | --- | --- | --- | --- | --- |
| Seedance 2.5 / Draft | 4~30s | 480P/720P/1080P/4K | 21:9、16:9、4:3、1:1、3:4、9:16 | 1/2/4 | 全部 7 种 |
| Seedance 2.5 Flash | 4~30s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| Seedance 2.6 | 4~30s | 720P/1080P/4K | 同上 | 1/2/4 | 全部 7 种 |
| Seedance 2.6 Flash | 4~30s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| 可灵 4.5 | 3~45s | 480P（样片）/1080P | 同上 | 1/2/4 | 文生、图生 |
| HappyWan | 2~45s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| HappyWan Prime | 2~45s | 480P/720P/1080P/4K | 同上 | 1/2/4 | 全部 7 种 |

固定比例图标按截图显示 6 项；`adaptive` 在需要它的模式中显示为“自适应”并锁定，不作为普通图标项。

## 三、实现步骤

### 1）能力数据：`src/desktop/presets/libtvCatalog.ts`

为 8 个白名单模型增加 `capabilities`，用系列常量 + 展开复用，避免复制 8 份：

```ts
capabilities: {
  ratios: ['21:9','16:9','4:3','1:1','3:4','9:16'],
  duration: { min: 4, max: 30, default: 10 },
  resolutions: [{ id:'480P', label:'480P' }, ...],
  counts: [1,2,4],
  modes: ['text','omni','image','frames','reference','edit','extend'],
  referenceLimits: {
    omni: { image:30, video:10, audio:10 },
    reference: { image:30, video:0, audio:0 },
    edit: { image:30, video:10, audio:10, minVideo:1 },
    extend: { image:30, video:10, audio:10, minVideo:1 },
  },
  modeRules: {
    image: { ratio:'adaptive' },
    frames: { ratio:'adaptive' },
    edit: { ratio:'adaptive', duration:-1 },
    extend: { ratio:'adaptive' },
  },
}
```

Flash 使用 10/5/5 上限；HappyWan 使用 50/10/10，图生/首尾帧不强制 adaptive，续写仅视频；可灵只有 `text/image` 且无参考配置。同步更新 `ratios`、摘要 `durations`、`paramsSource:'official'`。旧模型没有该字段时由读取方回退到 Seedance 2.5 能力。

### 2）画布选项与归一化：`canvas.js`

新增：

- `videoCapabilities(model)`：读取目录能力，旧节点回退 Seedance 2.5。
- `normalizeVideoOptions(node)`：统一校正 mode/ratio/duration/resolution/count，并应用 `modeRules`；不清空已保存的素材引用。
- `videoMode(node)`：只在当前模型允许的模式中推断；高级模式有对应引用时保持，否则回退到合法模式。
- 切换模型或模式后沿用 `setVideoNodeMode()` 的卡片重建方式，立即刷新选项与素材区。

7 个模式全部按模型 `modes` 渲染；可灵菜单只出现文生/图生，其它模型不再显示“未接入”的禁用项。

### 3）LibTV 式模式菜单与参数弹层：`canvas.js` + `studio.html`

- 原生模式下拉改为自定义按钮/弹层，顺序与截图一致；复用 `toggleImageNodePopover()`、外部点击与 Esc 关闭。
- 删除比例/分辨率/时长/数量 4 个独立原生下拉，换成摘要按钮：`比例 分辨率 时长s 数量个`；自适应/智能时长分别显示“自适应”“智能”。
- 参数弹层：
  - 比例：6 个 CSS 宽高比图标按钮；
  - 时长：`input[type=range]`，按模型 min/max、step=1，实时显示数值；
  - 分辨率：按模型生成，选中描边；
  - 数量：1/2/4。
- `modeRules` 锁定的参数显示锁定原因，不允许改成非法组合；其它参数修改即时写回、保存并刷新摘要。
- 补齐黑金/浅色主题、视口内定位和滚动样式；删除不再使用的独立参数下拉样式。

### 4）多模态素材选择：`canvas.js` + `main.ts` 的导入能力

节点新增可持久化字段：

```ts
references: Array<{
  kind: 'image' | 'video' | 'audio';
  name: string;
  nodeId?: string;  // 画布节点引用，生成时动态取最新 src
  path?: string;    // 上传素材的 file:/// 路径
}>
```

- 文生：不显示素材区。
- 图生/首尾帧：保留现有上传与首/尾帧画布参考。
- 全能参考：按当前模型上限选择图片、视频、音频。
- 图片参考：只允许图片。
- 视频编辑：至少一个视频，可继续添加图片/音频/其它视频。
- 视频续写：方舟允许附加参考素材但至少一个视频；HappyWan 仅允许视频。
- 素材区显示可删除的引用 chips；方舟提示 `@image1/@video1/@audio1`，HappyWan 提示 `图1/视频1/音频1`，编号按各类素材在数组中的顺序。
- 新增上传素材与画布素材多选弹层；画布来源支持 image/video/audio 节点。
- `canvas:import` 文件过滤器增加 `mp3/wav`，`copyIntoProject()` 返回 `kind:'audio'`；返回结构同步扩展。

### 5）IPC 与素材解析：`preload.ts` + `main.ts`

`videoGenerate` 增加 `mode` 与 `references`；渲染层生成时把画布引用解析成 `{kind,name,path}` 的本地绝对路径，不通过 IPC 传大段 Base64。

主进程：

1. 检查每个文件存在、扩展名、大小和数量上限。
2. 图片按 MIME 转 `data:image/...;base64,...`；音频按官方支持的 mp3/wav 转 Base64。
3. 方舟本地视频调用 TOS 上传器，HappyWan 本地视频调用百炼临时上传器。
4. 已是 `https://` 或 `asset://`/`oss://` 的引用原样透传，便于用户使用已有公网素材。
5. 按目录能力校验比例、时长、分辨率和模式规则；编辑强制 `adaptive/-1`，续写强制 `adaptive`。
6. 新增 `uploading` 进度阶段，状态行显示“上传参考素材…”，随后进入既有 queued/running/downloading/done 流程。

### 6）素材上传模块：新增 `src/desktop/mediaUpload.ts`

**火山 TOS（用户已选择此方案）**

- 新增依赖 `@volcengine/tos-sdk`，由 esbuild 打包进主进程。
- 设置新增 `mediaStorage` 槽位，复用现有 `apiConfigs` 持久化与高级接口表单，但字段文案定制：
  - `baseUrl`：TOS Endpoint，默认 `https://tos-cn-beijing.volces.com`；
  - `model`：Bucket；
  - `apiKey`：`AccessKeyId:AccessKeySecret`；
  - `extra`：`{"region":"cn-beijing","prefix":"mcodex/"}`；
  - `enabled`：是否启用。
- 使用 SDK `putObjectFile` 上传，对象键为 `prefix + 时间戳 + 安全文件名`；用 `getPreSignedUrl` 生成 24 小时 HTTPS  GET 地址，交给方舟下载，不要求 Bucket 全公开。
- 未配置时给出明确错误：“请在设置 → 模型接入 → 素材存储配置 TOS”。
- 进程内按 `路径+大小+mtime` 缓存已上传 URL，避免同次编辑反复上传；不写死 Bucket，不记录 Secret 日志。

**HappyWan 百炼临时 OSS**

1. `GET https://dashscope.aliyuncs.com/api/v1/uploads?model_name=<happywan|happywan-prime>&file_name=<name>`，Bearer 使用 HappyWan 槽位 Key；若业务空间地域为新加坡则改用 `dashscope-intl.aliyuncs.com`。
2. 按官方返回的 `upload_host/upload_dir/oss_access_key_id/signature/policy/x_oss_object_acl/x_oss_forbid_overwrite` 组 multipart POST，文件字段最后，`success_action_status=200`。
3. 返回 `oss://${upload_dir}/${fileName}`，有效期 48 小时；文件与模型名、主账号绑定。
4. 同样做进程内缓存；测试策略地址允许通过环境变量指向本地 mock，生产默认官方地址。

### 7）三家请求适配：`videoProviders.ts`

请求类型新增 `mode` 和统一 `referenceMedia`：

```ts
referenceMedia?: Array<{
  kind: 'image' | 'video' | 'audio';
  source: string; // data:、https:、asset:// 或 oss://
}>
```

- **方舟**：
  - 图生/首尾帧沿用 `first_frame/last_frame`；
  - 高级模式把图片、视频、音频分别映射为 `image_url/video_url/audio_url`，角色为 `reference_*`；
  - 顶层增加 `omni_reference_task_type`：omni/reference=`auto`，edit=`edit`，extend=`extend`；
  - 按 `modeRules` 写入 `--ratio`、`--dur`，编辑为 `--ratio adaptive --dur -1`。
- **HappyWan**：
  - `input.media` 支持首/尾帧及全部 `reference_*`；
  - `parameters.reference_task_type` 按模式设置；
  - 编辑/续写及 4K Prime 规则与官方一致。
- **可灵**：保持 text2video/image2video；IPC 层只允许 text/image，收到其它模式直接返回“可灵 4.5 不支持该模式”，绝不静默改成文生。
- 保留统一轮询、取消、下载、重试；上传失败不创建生成任务。

### 8）文档同步

更新 `.trae/documents/video-models-capability-matrix.md`：Seedance 最新 4~30s、分辨率修正、7 种模式真实接入、TOS/百炼上传要求、素材数量与编辑/续写参数限制。删除“4K/高级模式未接入”的过时差异。

## 四、验证方案

扩展 `scripts/verify-video-node.mjs`，保留现有 38 项并新增覆盖：

### UI 与参数联动

1. 可灵摘要按钮、6 比例、480P（样片）/1080P、3~45 滑杆、1/2/4 数量。
2. 可灵只显示文生/图生，不出现高级模式。
3. Seedance 2.6：4~30、720P/1080P/4K；选 4K+30s 后 mock 文本含 `--dur 30 --resolution 4k`。
4. 2.5 Flash 无 4K，2.6 无 480P；HappyWan Prime 有 4K，标准版无 4K。
5. 方舟图生/首尾帧自动锁 adaptive；编辑锁 adaptive+智能；续写锁 adaptive。
6. 切模型后非法参数自动回退，素材引用保留；外部点击/Esc 正常关闭弹层。

### 多模态协议与上传

7. 方舟图片参考：content 中 `reference_image` 数量、顺序与提示词编号一致。
8. 方舟全能参考：图片/视频/音频分别成为 `image_url/video_url/audio_url`，顶层 `omni_reference_task_type=auto`。
9. 方舟编辑/续写：任务类型、`ratio=adaptive`、编辑 `duration=-1` 正确，缺视频时生成前阻止。
10. 本地参考视频通过 mock TOS 完成 PUT，方舟收到带签名的 HTTPS URL，而不是本地路径/Base64。
11. HappyWan 首/尾帧、图片参考、全能参考的 `media.type` 与 `reference_task_type` 正确。
12. HappyWan 本地视频先请求 mock 上传策略、完成 multipart POST，再以 `oss://` 地址创建任务。
13. HappyWan 编辑允许视频+图片，续写只允许视频；缺视频或混入非法素材时有明确提示。
14. 上传失败时不创建任务；取消仍生效；mock 配置与临时项目全部恢复/清理。

测试通过 `canvas:addPaths` 或直接修改临时项目 `canvas.json` 构造受控素材节点，并至少走通一次素材选择弹层真实点击。真实厂商计费调用不在无 Key 环境下执行，协议由 mock 请求体验证。

执行顺序：

1. `npm install @volcengine/tos-sdk`，构建并通过 `node --check`。
2. 开发态 `npm run verify:video` 全绿；截图核对 LibTV 结构与交互。
3. 版本升为 0.47.0，打包 `release/mCodex 0.47.0.exe`。
4. 打包版复跑全部验证；恢复 TOS/视频槽位配置，清理测试项目与 `.verify-profile`。

## 五、用户已确认决策

- 高级模式全部真实接入，不做禁用占位。
- 方舟本地视频使用用户自己的 TOS 配置，不使用第三方公共上传。
- 可灵保持 4.5，不增加可灵 4.0；官方不支持的高级能力不出现在可灵菜单。
- HappyWan 使用官方临时 OSS，无额外存储配置。
- 数量改为 1/2/4，旧值 3 回退为 1；默认时长 10s，合法旧选择保留。

## 六、官方依据

- 方舟 Seedance 2.5/2.6 教程：https://docs.volcengine.com/docs/ark/seedance-2-5-and-2-6?lang=zh
- 方舟创建视频任务 API：https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh
- HappyWan API：https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference
- HappyWan 使用指南：https://help.aliyun.cn/zh/model-studio/happywan-guide
- 百炼临时上传：https://help.aliyun.com/zh/model-studio/get-temporary-file-url
- 可灵能力地图：https://klingai.com/document-api/apiReference/model/videoModels
