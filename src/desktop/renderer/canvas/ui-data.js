/* 画布 UI 数据表（A4 拆包自 canvas.js）
   「快捷键」「全部功能」「工具箱」「角色四视角」这几张表的唯一数据源。
   只被「打开某个面板 / 渲染某个列表」时读取，首屏渲染（节点、连线、主交互）不碰它，
   所以从 canvas.js 里拆出来，由 canvas.js 的 ensureExt('uiData') 按需注入。
   页面 CSP 是 script-src 'self'，只能用外链脚本：这里挂到 window.qfCanvasExt 上供调用方取。 */
(() => {
  const ext = window.qfCanvasExt || (window.qfCanvasExt = {});

  /* 快捷键面板唯一数据源：仅收录 onKey 中真实生效的键位 */
  const CANVAS_SHORTCUTS = [
    { keys: 'V / H', desc: '选择工具 / 抓手工具' },
    { keys: 'F、Shift+1', desc: '适应视图看全部节点' },
    { keys: 'Home', desc: '居中到选中节点' },
    { keys: '1–9、0', desc: '按顺序新建节点（文本 / 脚本 / 导演台 / 3D-BOX / 图片生成 / 图片 / 视频 / 音频 / 主体 / 表格）' },
    { keys: 'Ctrl+K', desc: '定位节点（按标题 / 类型 / 文本前缀搜索）' },
    { keys: 'Ctrl+0', desc: '缩放回到 100%' },
    { keys: '方向键', desc: '微移节点（Shift 加速）' },
    { keys: 'Delete、Backspace', desc: '删除选中节点' },
    { keys: 'Ctrl+Z、Ctrl+Shift+Z', desc: '撤销 / 重做' },
    { keys: 'Ctrl+Y', desc: '重做' },
    { keys: 'Ctrl+A', desc: '全选画布节点' },
    { keys: 'Ctrl+C、Ctrl+V', desc: '复制 / 粘贴节点' },
    { keys: 'Ctrl+D', desc: '创建选中节点的副本' },
    { keys: 'Ctrl+G、Ctrl+Shift+G', desc: '打组 / 解组' },
    { keys: 'L', desc: '锁定 / 解锁选中节点' },
    { keys: 'F2', desc: '重命名单个选中节点' },
    { keys: 'M', desc: '显示 / 隐藏小地图' },
    { keys: 'Ctrl+F', desc: '搜索画布节点与项目素材' },
    { keys: 'Esc', desc: '取消选择并关闭弹出面板' },
    { keys: 'Alt+Shift+F', desc: '整理画布（自动排列节点）' },
  ];

  /* 「全部功能」面板唯一数据源：分组、条目与顺序对齐参照画布，
     状态与证据见 .trae/spec/canvas-reference/features.json（按 name 一一对应）。
     act 只指向本仓已有的实现；缺失项不绑定任何行为。 */
  const CV_ALL_FEATURES = [
    {
      group: '视频',
      items: [
        { name: '多语种翻配', status: '一致', act: 'videoai:dub' },
        { name: '抠图', status: '部分', act: 'cloud:cutout' },
        { name: '视频编辑', status: '一致', act: 'video' },
        { name: '高清', status: '一致', act: 'cloud:hd' },
        { name: '去字幕', status: '一致', act: 'video' },
        { name: '片段重拍', status: '需云端或模型' },
        { name: '分离音视频', status: '一致', act: 'video' },
        { name: '逐帧拉片', status: '一致', act: 'framestep' },
        { name: '片段截图', status: '一致', act: 'video' },
        { name: '元素替换', status: '部分', act: 'cloud:replace' },
        { name: '深度动作捕捉', status: '部分', act: 'videoai:mocap' },
        { name: '创意片头', status: '一致', act: 'videoai:intro' },
        { name: '画面裁切', status: '一致', act: 'video' },
        { name: '智能续写', status: '需云端或模型' },
        { name: '主体消除', status: '部分', act: 'cloud:remove' },
        { name: '片段截取', status: '一致', act: 'video' },
        { name: '智能抠像', status: '部分', act: 'cloud:matting' },
        { name: '视频提示词反推', status: '一致', act: 'videoai:vprompt' },
      ],
    },
    {
      group: '图片',
      items: [
        { name: '元素编辑', status: '一致', act: 'element' },
        { name: '多角度', status: '一致', act: 'cloud:angle' },
        { name: '宫格切分', status: '一致', act: 'gridsplit' },
        { name: '图层分离', status: '一致', act: 'cloud:layers' },
        { name: '720度全景图', status: '一致', act: 'pano' },
        { name: '人像质感调节', status: '一致', act: 'portrait' },
        { name: '旋转', status: '一致', act: 'transform' },
        { name: '标注', status: '一致', act: 'annotate' },
        { name: '扩图', status: '一致', act: 'image' },
        { name: '九宫格', status: '一致', act: 'gridsplit' },
        { name: '打光', status: '一致', act: 'light' },
        { name: '擦除', status: '一致', act: 'image' },
        { name: '重绘', status: '一致', act: 'cloud:inpaint' },
        { name: '裁剪', status: '一致', act: 'transform' },
        { name: '图片提示词反推', status: '部分', act: 'cloud:reverse' },
      ],
    },
    {
      group: '音频',
      items: [
        { name: '截取', status: '一致', act: 'audio' },
        { name: '自定义切分', status: '一致', act: 'audio' },
        { name: '智能切分', status: '一致', act: 'audio' },
        { name: '变速', status: '一致', act: 'audio' },
      ],
    },
    {
      group: '小工具',
      items: [
        { name: '角色造型室', status: '一致', act: 'charroom' },
        { name: '3D-Box', status: '一致', act: '3d' },
        { name: '剧本设定器', status: '一致', act: 'scriptset' },
        { name: '工具箱', status: '一致', act: 'toolbox' },
      ],
    },
  ];

  /* 需云端或模型：只说明真实原因，不创建占位产物 */
  const CV_ALLF_CLOUD_REASON = {
    智能续写: '智能续写依赖外部视频生成接口，需先在设置 → 模型接入配置接口地址与 Key',
    片段重拍: '片段重拍需要视频生成接口重跑该片段，需先在设置 → 模型接入配置接口地址与 Key',
  };

  /* 可点条目的去向说明，避免与参照画布的完整能力混淆 */
  const CV_ALLF_ACT_TITLE = {
    video: '打开视频工具面板（裁剪 / 变速 / 调色 / 去字幕 / 分离音轨 / 转场 / 画面裁切 / 片段截图）',
    audio: '打开本地处理面板（波形选区截取 / 音频变速 / 自定义切分 / 智能切点微调）',
    image: '打开图片工具面板（超分 / 擦除 / 扩图 / 局部重绘）',
    transform: '打开变换面板（裁剪比例 / 旋转 / 翻转 / 缩放）',
    pano: '打开全景拼接面板（需选中 2 张以上图片）',
    gridsplit: '打开宫格切分面板（2×2 / 3×3 / 4×4，每格落成新图片节点）',
    annotate: '打开图片标注编辑器（箭头 / 矩形 / 椭圆 / 文字 / 画笔）',
    story: '打开分镜批量生成（3x3 九宫格 + 自动拼接）',
    storyboard: '打开分镜组管理（整组重跑 = 重拍分镜静帧）',
    timeline: '打开时间线坞（拖动片段改起点与时长）',
    framestep: '打开逐帧拉片面板（镜头切分 + 镜头表 + 跳转 / 截首帧）',
    portrait: '打开人像质感面板（磨皮 / 肤色冷暖 / 亮度 / 对比度 / 高光柔化，本地像素处理）',
    light: '打开打光面板（8 向光源 / 强度 / 色温 / 边缘光，本地 canvas 渲染）',
    presets: '前往预设与模板（提示词模板）',
    '3d': '打开 3D-BOX（把画布节点映射到三维空间盒，含当前机位视锥）',
    charroom: '打开角色造型室（换装条目 / 四视角生成 / 三视图合成），需选中角色节点',
    scriptset: '打开剧本设定器（题材 / 基调 / 时长 / 角色 / 禁忌），需选中脚本节点',
    toolbox: '打开工具箱（视频 / 音频 / 图片本地处理入口，直接开对应面板）',
    element: '打开元素编辑（框选对象后提取 / 移动 / 复制 / 删除，按原图像素计算）',
  };

  /* 角色造型室：四视角固定顺序与视角提示词，多视图与三视图都按这张表取视角 */
  const CV_CHAR_VIEWS = [
    { key: 'front', label: '正面', prompt: '正对镜头、正面全身站姿、视线平视、双臂自然下垂' },
    { key: 'quarter', label: '3/4 侧', prompt: '身体与镜头成 45° 的 3/4 侧面、头部略转向镜头' },
    { key: 'side', label: '侧面', prompt: '正侧 90° 侧面全身、面朝画面右侧、侧脸轮廓完整' },
    { key: 'back', label: '背面', prompt: '背面 180° 全身、背对镜头、展示后脑与背部造型' },
  ];
  /* 三视图取这三个视角（缺哪个就按生成顺序补足前三张） */
  const CV_CHAR_TRIVIEW = ['front', 'side', 'back'];

  /* 工具箱：分组 → 入口。need 声明所需节点类型，anchor/act 指向已有真实实现 */
  const CV_TOOLBOX = [
    {
      group: '视频',
      items: [
        { name: '画面裁切', need: 'video', anchor: 'vdRunCrop' },
        { name: '片段截图', need: 'video', anchor: 'vdRunShot' },
        { name: '视频超分', need: 'video', anchor: 'vdRunUpscale' },
        { name: '视频抠像', need: 'video', anchor: 'vdRunChroma' },
        { name: '创意片头', need: 'video', anchor: 'vdCardTitle' },
        { name: '逐帧拉片', need: 'video', act: 'shots' },
        { name: '抽音轨', need: 'video', anchor: 'vdRunAudio' },
      ],
    },
    {
      group: '音频',
      items: [
        { name: '变速', need: 'audio', anchor: 'vdRunAudioSpeed' },
        { name: '自定义切分', need: 'audio', anchor: 'vdRunSplit' },
        { name: '智能切分', need: 'audio', anchor: 'vdCutDetect' },
        { name: '波形截取', need: 'audio', anchor: 'vdWave' },
      ],
    },
    {
      group: '图片',
      items: [
        { name: '宫格切分', need: 'image', act: 'grid' },
        { name: '标注', need: 'image', act: 'annotate' },
        { name: '人像质感', need: 'image', act: 'portrait' },
        { name: '打光', need: 'image', act: 'light' },
        { name: '扩图', need: 'image', act: 'outpaint' },
        { name: '全景浏览', need: 'image', act: 'pano' },
      ],
    },
    {
      // 不需要选中节点：点一下或拖到画布就落一个新节点。
      // 子命令按 pippit-tool-cli --help 实测校准（v1.0.58），不是猜的
      group: '外部 CLI',
      items: [
        { name: '小云雀 · 出图', kind: 'cli', preset: 'xyq-image' },
        { name: '小云雀 · 出视频', kind: 'cli', preset: 'xyq-video' },
        { name: '小云雀 · 短剧提交', kind: 'cli', preset: 'xyq-short-drama' },
        { name: '小云雀 · 短剧上传', kind: 'cli', preset: 'xyq-short-drama-upload' },
        { name: '小云雀 · 上传素材', kind: 'cli', preset: 'xyq-upload' },
        { name: '小云雀 · 视频超分', kind: 'cli', preset: 'xyq-vsr' },
        { name: '小云雀 · 擦字幕', kind: 'cli', preset: 'xyq-erase-subtitle' },
        { name: '小云雀 · 营销生成', kind: 'cli', preset: 'xyq-marketing-generate' },
        { name: '小云雀 · 营销上传', kind: 'cli', preset: 'xyq-marketing-upload' },
        { name: '小云雀 · 线程详情', kind: 'cli', preset: 'xyq-thread' },
        { name: '小云雀 · 线程文件', kind: 'cli', preset: 'xyq-thread-files' },
        { name: '小云雀 · 下载结果', kind: 'cli', preset: 'xyq-download' },
        { name: '小云雀 · 画布命令', kind: 'cli', preset: 'xyq-canvas-commands' },
        { name: '小云雀 · 查余额', kind: 'cli', preset: 'xyq-credits' },
        { name: '小云雀 · 积分明细', kind: 'cli', preset: 'xyq-run-credits' },
        { name: '小云雀 · 营销余额', kind: 'cli', preset: 'xyq-marketing-credits' },
        { name: '小云雀 · 视频模型', kind: 'cli', preset: 'xyq-models-video' },
        { name: '小云雀 · 图片模型', kind: 'cli', preset: 'xyq-models-image' },
        { name: '小云雀 · 空间列表', kind: 'cli', preset: 'xyq-spaces' },
        { name: '小云雀 · 切换空间', kind: 'cli', preset: 'xyq-space-use' },
        { name: '小云雀 · 水印查询', kind: 'cli', preset: 'xyq-watermark' },
        { name: '小云雀 · 开启水印', kind: 'cli', preset: 'xyq-watermark-on' },
        { name: '小云雀 · 关闭水印', kind: 'cli', preset: 'xyq-watermark-off' },
        { name: '小云雀 · 出口 IP', kind: 'cli', preset: 'xyq-ip' },
        { name: '小云雀 · 登录状态', kind: 'cli', preset: 'xyq-status' },
        { name: '通用命令节点', kind: 'cli', preset: 'custom' },
      ],
    },
  ];
  ext.uiData = {
    CANVAS_SHORTCUTS,
    CV_ALL_FEATURES,
    CV_ALLF_CLOUD_REASON,
    CV_ALLF_ACT_TITLE,
    CV_CHAR_VIEWS,
    CV_CHAR_TRIVIEW,
    CV_TOOLBOX,
  };
})();
