# 常用四系视频模型：能力、参数与全模式接入（0.47.0）

## 一、范围

画布视频节点只保留四个常用系列、共 8 个模型：Seedance 2.5（正式/Draft/Flash）、Seedance 2.6（正式/Flash）、可灵 4.5、HappyWan（标准/Prime）。

本版本完成：

- LibTV 式生成模式菜单与参数组合弹层；
- 比例、连续时长、分辨率、数量按具体型号联动；
- Seedance 与 HappyWan 的文生、全能参考、图生、首尾帧、图片参考、视频编辑、视频续写全部真实接入；
- 可灵 4.5 按官方能力开放文生与单图图生；
- 方舟本地参考视频通过用户 TOS 上传，HappyWan 本地参考视频通过百炼临时 OSS 上传。

## 二、模型参数矩阵

| 模型 | 时长 | 分辨率 | 固定比例 | 数量 | 模式 |
| --- | --- | --- | --- | --- | --- |
| Seedance 2.5 / Draft | 4~30s，默认 10s | 480P/720P/1080P/4K | 21:9、16:9、4:3、1:1、3:4、9:16 | 1/2/4 | 全部 7 种 |
| Seedance 2.5 Flash | 4~30s，默认 10s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| Seedance 2.6 | 4~30s，默认 10s | 720P/1080P/4K | 同上 | 1/2/4 | 全部 7 种 |
| Seedance 2.6 Flash | 4~30s，默认 10s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| 可灵 4.5 | 3~45s，默认 10s | 480P（样片）/1080P | 同上 | 1/2/4 | 文生、图生 |
| HappyWan | 2~45s，默认 10s | 480P/720P/1080P | 同上 | 1/2/4 | 全部 7 种 |
| HappyWan Prime | 2~45s，默认 10s | 480P/720P/1080P/4K | 同上 | 1/2/4 | 全部 7 种 |

> 方舟官方已于最新文档把 Seedance 2.5/2.6 单次生成上限升级为 30 秒；本应用不再使用旧版 15 秒限制。

## 三、模式与素材规则

| 模式 | Seedance 2.5/2.6 | HappyWan / Prime |
| --- | --- | --- |
| 文生视频 | 仅提示词 | 仅提示词 |
| 图生视频 | 首帧，`ratio=adaptive` | 首帧，比例可选 |
| 首尾帧 | 首帧+尾帧，`ratio=adaptive` | 首帧+尾帧，比例可选 |
| 全能参考 | 图片/视频/音频，`omni_reference_task_type=auto` | 图片/视频/音频，`reference_task_type=reference` |
| 图片参考 | 仅图片，自动识别参考生/编辑/延长 | 仅图片，`reference_task_type=reference` |
| 视频编辑 | 至少 1 个视频，可附加其它素材；`ratio=adaptive`、`duration=-1` | 至少 1 个视频，可附加其它素材；`ratio=adaptive`、`duration=-1` |
| 视频续写 | 至少 1 个视频，可附加参考；`ratio=adaptive` | 仅参考视频；`ratio=adaptive` |

引用写法：

- 方舟：`@image1`、`@video1`、`@audio1`；
- HappyWan：`图1`、`视频1`、`音频1`；
- 每类素材按素材区中的先后顺序编号。

参考上限：

| 模型 | 图片 | 视频 | 音频 | 时长限制 |
| --- | --- | --- | --- | --- |
| Seedance 2.5/2.6 标准 | 30 | 10 | 10 | 参考视频/音频总时长 ≤30s |
| Seedance Flash | 10 | 5 | 5 | 同上 |
| HappyWan / Prime | 50 | 10 | 10 | 参考视频/音频总时长 ≤45s，总计 ≤70 项 |

## 四、接口与模型 ID

### 4.1 视频 · 火山方舟（槽位 `video`）

- baseUrl：`https://ark.cn-beijing.volces.com/api/v3`
- path：`/contents/generations/tasks`
- 鉴权：`Authorization: Bearer <方舟 API Key>`
- 官方模型 ID：
  - 2.5：`doubao-seedance-2-5-260628`
  - 2.5 Flash：`doubao-seedance-2-5-flash-261115`
  - 2.6：`doubao-seedance-2-6-261215`
  - 2.6 Flash：`doubao-seedance-2-6-flash-261215`
- 画布 ID 自动映射为上述官方 ID；设置中直接填 `doubao-…` 时原样使用。
- 请求：`content` 文本参数 + 首/尾帧或 `reference_image/reference_video/reference_audio`；高级任务使用顶层 `omni_reference_task_type`。
- 轮询：`GET /contents/generations/tasks/{id}` → `content.video_url`。

### 4.2 视频 · 可灵（槽位 `videoKling`）

- baseUrl：`https://api-beijing.klingai.com`
- path：`/v1/videos/text2video`；首帧图生自动切 `/v1/videos/image2video`
- model：`kling-v4-5`
- 鉴权：`AccessKey:Secret` 自动签 HS256 JWT，也可直接填现成 JWT。
- `duration` 为字符串；480P→`mode=std`，1080P→`mode=pro`。
- 可灵 4.5 官方不支持的高级模式不会出现在菜单中。

### 4.3 视频 · HappyWan（槽位 `videoHappywan`）

- baseUrl：`https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com`，必须替换业务空间 ID；模型、Endpoint、Key 与业务空间需同地域。
- path：`/api/v1/services/aigc/video-generation/video-synthesis`
- 鉴权：Bearer Key + `X-DashScope-Async: enable`。
- `input.media` 使用官方 `{type,url}`；首帧=`first_frame`、尾帧=`last_frame`、参考=`reference_*`。
- `parameters.reference_task_type`：auto/reference/edit/extend。
- 轮询：`GET /api/v1/tasks/{task_id}` → `output.video_url`。
- 4K/HDR 仅 Prime；标准版 4K 会被前置阻止。

## 五、本地素材上传

### 5.1 方舟：素材存储 · 火山 TOS（槽位 `mediaStorage`）

设置 → 模型接入 → 自定义接口 →「素材存储 · 火山 TOS」：

- `baseUrl`：TOS Endpoint，默认 `https://tos-cn-beijing.volces.com`；
- `model`：Bucket；
- `apiKey`：`AccessKeyId:AccessKeySecret`；
- `extra`：`{"region":"cn-beijing","prefix":"mcodex/"}`；
- 勾选启用并保存。

本地 mp4/mov 视频（单文件 ≤200MB）通过 `putObjectFromFile` 上传，生成 24 小时 GET 签名 HTTPS URL；不要求 Bucket 公开。密钥仅保存在本机 settings.json，不写日志。相同文件在同次运行中复用上传结果。

图片使用 Base64（单张 ≤30MB）；音频仅 mp3/wav（单段 ≤15MB）。已有 `https://` 或 `asset://` 素材可直接使用。

### 5.2 HappyWan：百炼临时 OSS

无需额外存储配置。应用使用 HappyWan 槽位 Key：

1. 从 DashScope 获取上传策略（按模型名与文件名）；
2. multipart 上传到官方临时 OSS；
3. 以 `oss://...` 提交，48 小时内有效。

上传文件与模型、主账号绑定。图片/音频规则与方舟相同；视频仅 mp4/mov、≤200MB。生产环境长期使用可改为自己的公网 URL。

## 六、界面行为

- 底部摘要示例：`16:9 1080P 10s 1个`；自适应显示“自适应”，编辑时长显示“智能”。
- 参数弹层含 6 个比例图标、连续整数滑杆、型号专属分辨率和 1/2/4 数量。
- 切换模型或模式时，非法值自动回退；首/尾帧与参考素材不会因切换被删除。
- 素材 chips 可删除；画布引用生成时读取节点最新 `src`。
- 上传阶段显示“上传参考素材”，随后沿用排队、生成、下载、完成、取消和重试链路。
- 模型菜单每行 `ⓘ` 可查看官方能力与本应用对照。

## 七、验证

`npm run verify:video` 共 58 项，覆盖：

- 播放器、格式降级、进度、取消、重试；
- 8 模型菜单与 4 张能力面板；
- 可灵 45s/21:9/480P、Seedance 2.6 4K/30s、各型号分辨率差异；
- 画布多模态素材真实选择；
- 方舟全能参考、编辑、续写与 TOS 上传；
- HappyWan 全模态参考、首尾帧、续写与临时 OSS 上传；
- 非法素材组合拦截、mock 配置恢复和测试项目清理。

无真实 Key 时不发起计费调用；厂商协议通过 mock 请求体验证。

## 八、官方来源

- 方舟 Seedance 2.5/2.6：https://docs.volcengine.com/docs/ark/seedance-2-5-and-2-6?lang=zh
- 方舟创建视频任务：https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh
- HappyWan API：https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference
- HappyWan 指南：https://help.aliyun.cn/zh/model-studio/happywan-guide
- 百炼临时上传：https://help.aliyun.com/zh/model-studio/get-temporary-file-url
- 可灵能力地图：https://klingai.com/document-api/apiReference/model/videoModels
