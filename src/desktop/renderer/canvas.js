window.__qfPerf && window.__qfPerf.mark('start:canvas');
/* 画布：自由摆放 + 节点连线；支持多选、框选、缩放、撤销、拖拽导入、右键菜单 */
(() => {
  const $ = (id) => document.getElementById(id);
  const uuid = () => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  // 交互帧合并器（frame-batch.js 提供），拖拽/平移的重活按帧去重
  const frameBatch = window.qfFrame;
  // 撤销栈（history-stack.js 提供），条数与体积双上限
  const historyStack = window.qfHistory;
  // 缩略图懒加载（lazy-thumbs.js 提供），滚到附近才加载图片
  const thumbLazy = window.qfThumbs;

  /* ── 帧统计探针（B5）──
     在 rAF 里只累加时间戳，热路径不打印任何东西（console 本身就会拖慢帧）；
     对外只暴露一个只读取样函数 window.__qfFrameStats()，供
     scripts/verify-perf-budget.mjs 与人工排查判断「到底掉没掉帧」。
     最近 120 帧的环形缓冲：fps / frameP50 / frameP95 / dropped 都基于这一窗口，
     所以它反映的是「刚才」而不是「从启动到现在」——后者会把首屏卡顿算成常态。 */
  (() => {
    const CAP = 120;
    const LONG_FRAME_MS = 16.7 * 1.5;
    const intervals = new Float32Array(CAP);
    let cursor = 0;
    let count = 0;
    let lastAt = 0;
    let longTasks = 0;
    let reportedAt = 0;

    if (typeof PerformanceObserver === 'function') {
      try {
        new PerformanceObserver((list) => { longTasks += list.getEntries().length; })
          .observe({ entryTypes: ['longtask'] });
      } catch (err) {
        // 宿主不支持 longtask：该字段恒为 0，其余字段不受影响
      }
    }

    function rssHint() {
      const memory = performance.memory;
      return memory && Number.isFinite(memory.usedJSHeapSize)
        ? Math.round((memory.usedJSHeapSize / 1048576) * 10) / 10
        : null;
    }

    function stats() {
      if (!count) return { fps: 0, frameP50: 0, frameP95: 0, dropped: 0, longTasks, rssHint: rssHint() };
      const values = Array.from(intervals.subarray(0, count)).sort((a, b) => a - b);
      const pick = (q) => Math.round(values[Math.min(count - 1, Math.round((count - 1) * q))] * 10) / 10;
      let sum = 0;
      let dropped = 0;
      values.forEach((value) => {
        sum += value;
        if (value > LONG_FRAME_MS) dropped += 1;
      });
      return {
        fps: Math.round((1000 / (sum / count)) * 10) / 10,
        frameP50: pick(0.5),
        frameP95: pick(0.95),
        dropped,
        longTasks,
        rssHint: rssHint(),
      };
    }

    /** 每 5 秒把 fps/帧 P95 挂到既有 __qfPerf.mark 上（签名只有一个名字参数，值编码进名字） */
    function report() {
      const perf = window.__qfPerf;
      if (!perf || typeof perf.mark !== 'function') return;
      // perf-renderer.js 只在 load 时 flush 一次 marks，这里自己守条数：
      // 否则一圈一圈跑下去 marks 会无界增长，正是要修的那类长稳内存问题
      if (Array.isArray(perf.marks) && perf.marks.length > 200) return;
      const s = stats();
      if (!s.fps) return;
      perf.mark(`canvas:fps=${s.fps} p95=${s.frameP95}ms dropped=${s.dropped}`);
    }

    function tick(now) {
      if (lastAt) {
        const delta = now - lastAt;
        // 页面切走/挂起的巨大间隔不是「掉帧」，混进来只会污染 P95
        if (delta > 0 && delta < 1000) {
          intervals[cursor] = delta;
          cursor = (cursor + 1) % CAP;
          if (count < CAP) count += 1;
        }
      }
      lastAt = now;
      if (now - reportedAt >= 5000) {
        reportedAt = now;
        report();
      }
      requestAnimationFrame(tick);
    }

    window.__qfFrameStats = stats;
    requestAnimationFrame(tick);
  })();

  /* 快捷键面板唯一数据源：仅收录 onKey 中真实生效的键位 */
  const CANVAS_SHORTCUTS = [
    { keys: 'V / H', desc: '选择工具 / 抓手工具' },
    { keys: 'F、Shift+1', desc: '适应视图看全部节点' },
    { keys: '1', desc: '居中到选中节点' },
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

  /* 剧本设定器字段固定顺序：套用提示词时按这个顺序与标签拼装 */
  const CV_SCRIPT_SETTING_FIELDS = [
    ['genre', '题材'],
    ['tone', '基调'],
    ['duration', '目标时长'],
    ['audience', '受众'],
    ['cast', '主要角色'],
    ['world', '世界观'],
    ['bans', '禁忌清单'],
    ['style', '参考风格'],
  ];

  /* 云端图片能力唯一参数表：9 项共用 runCloudImageOp 管线，这里只声明差异 */
  const CV_CLOUD_ANGLES = [
    ['左前 45°', '左前 45°'],
    ['右前 45°', '右前 45°'],
    ['正侧 90°', '正侧 90°'],
    ['俯视 30°', '俯视 30°'],
    ['仰视 30°', '仰视 30°'],
    ['背面 180°', '背面 180°'],
    ['正上方', '正上方'],
  ];
  const CV_CLOUD_OPS = {
    cutout: {
      name: '抠图',
      mask: true,
      prompt: '把画面主体完整抠出，去掉背景，输出透明背景 PNG',
      transparent: true,
      hint: '输出需为带透明通道的 PNG；后端返回不透明图时会明确提示',
    },
    matting: {
      name: '智能抠像',
      mask: true,
      prompt: '智能分离人物、发丝与背景，边缘自然，输出透明背景 PNG',
      transparent: true,
      hint: '输出需为带透明通道的 PNG；后端返回不透明图时会明确提示',
    },
    hd: {
      name: '高清',
      mask: false,
      prompt: '保持构图、内容与风格不变，提升清晰度、细节与材质质感',
      fields: [{ key: 'factor', label: '放大倍数', options: [['2', '2×'], ['4', '4×']], value: '2' }],
      upscale: true,
      hint: '按原图尺寸 × 倍数请求后端；后端不放大时会明确提示',
    },
    angle: {
      name: '多角度',
      mask: false,
      prompt: '保持主体、风格与光线一致，只改变观察视角',
      fields: [{ key: 'angle', label: '视角', options: CV_CLOUD_ANGLES, value: '左前 45°' }],
      angle: true,
      hint: '走图生图，用视角提示词驱动同一主体换机位',
    },
    layers: {
      name: '图层分离',
      mask: false,
      prompts: [
        '只保留画面主体（人物 / 产品 / 动物等），去掉背景，输出透明背景 PNG',
        '只保留完整背景场景，去掉主体，自然补全被主体遮挡的背景',
      ],
      hint: '分两次请求：主体层（透明）+ 背景层；后端不支持透明时主体层会提示',
    },
    replace: {
      name: '元素替换',
      mask: false,
      prompt: '',
      placeholder: '例如：把桌上的红杯子换成蓝色玻璃杯',
      requirePrompt: true,
      hint: '走图生图，按「把 A 换成 B」的指令改动指定元素',
    },
    remove: {
      name: '主体消除',
      mask: true,
      prompt: '把涂抹区域里的主体完全移除，并按周围背景自然补全',
      hint: '涂抹要移除的主体，后端按 inpaint 补全背景',
    },
    inpaint: {
      name: '重绘',
      mask: true,
      prompt: '按提示词重绘涂抹区域，光照、透视与风格与原图一致',
      hint: '涂抹要重绘的范围，未涂抹区域保持不变',
    },
    reverse: {
      name: '图片提示词反推',
      llm: true,
      hint: '用设置 → 模型接入里的大语言模型读图，结果写入该图片节点的提示词',
    },
    outpaintAI: {
      name: 'AI 扩图',
      mask: false,
      outpaint: true,
      prompt: '保持画面主体、构图、光照与风格不变，自然补全四周被扩展出的边缘内容，透视、纹理与光影连续',
      hint: '先把画面按目标尺寸本地延展，再走设置 → 模型接入的图片接口补全边缘内容；未配置接口时会明确提示',
    },
    charview: {
      name: '角色多视图',
      mask: false,
      requirePrompt: true,
      prompt: '',
      hint: '角色造型室专用：按角色参考图与当前造型生成单视角定妆照，走设置 → 模型接入的图片接口',
    },
  };

  /* 云端视频能力唯一参数表：4 项共用 runCloudVideoOp 管线，这里只声明差异 */
  const CV_CLOUD_VIDEO_OPS = {
    intro: {
      name: '创意片头',
      askPrompt: true,
      placeholder: '主题与风格，例如：赛博朋克城市夜景开场，霓虹扫过片名',
      fields: [
        { key: 'duration', label: '时长', options: [['3', '3 秒'], ['5', '5 秒'], ['8', '8 秒'], ['10', '10 秒']], value: '5' },
        { key: 'ratio', label: '比例', options: [['9:16', '9:16 竖屏'], ['1:1', '1:1 方形'], ['16:9', '16:9 横屏']], value: '16:9' },
      ],
      hint: '走设置 → 模型接入的视频接口按主题生成片头，结果落成新视频节点；时长与比例以接口模型能力为准',
    },
    vprompt: {
      name: '视频提示词反推',
      needNode: 'video',
      fields: [{ key: 'frames', label: '抽帧数', options: [['3', '3 帧'], ['4', '4 帧'], ['5', '5 帧']], value: '4' }],
      hint: '本地按均匀间隔抽帧，交给设置 → 模型接入的大语言模型读图合成视频提示词，并写回该视频节点的提示词',
    },
    dub: {
      name: '多语种翻配',
      needNode: 'video',
      fields: [{
        key: 'lang',
        label: '目标语言',
        value: 'en',
        options: [['en', '英语'], ['ja', '日语'], ['ko', '韩语'], ['es', '西班牙语'], ['zh', '中文']],
      }],
      hint: '五步：抽音轨（本地 ffmpeg）→ 语音识别 → 翻译 → 语音合成 → 与画面合成（本地 ffmpeg）；未配置语音识别 / 语音合成接口时自动使用本机 faster-whisper 与 Edge-TTS，翻译仍走设置 → 模型接入的语言模型',
    },
    mocap: {
      name: '深度动作捕捉',
      hint: '参考视频驱动目标人物：需要视频接口支持 reference video / motion 参数；接口没有该能力时只构造并校验请求，不用普通图生视频冒充',
    },
  };

  /* 云端视频能力的固定说明文案：面板与失败提示同源，避免两处措辞不一致 */
  const CV_MOCAP_MISSING = '当前视频接口不支持动作驱动（需 reference video / motion 参数）';
  const CV_MOTION_KEY = /motion|pose|driv|action|reference.?video/i;

  const cv = {
    mode: 'free',
    view: { x: 40, y: 40, k: 1 },
    nodes: [],
    groups: [],
    edges: [],
    sizes: {},
    sel: new Set(),
    /* 选中的连线：与节点选中互斥，支持多选后统一断开 */
    edgeSel: new Set(),
    loadedFor: null,
    clipboard: null,
    history: window.qfHistory.create(),
    saveTimer: null,
    textTimer: null,
    running: new Set(),
    /* 发布与分享的访问范围：随画布数据落盘（离线，仅本地状态） */
    share: { access: 'private' },
  };

  const vp = () => $('cvViewport');
  const wd = () => $('cvWorld');
  const layer = () => $('cvEdgeLayer');
  const projectId = () => (typeof state !== 'undefined' && state.current ? state.current.id : null);

  /** 当前项目 assets 目录的 file:// 前缀 */
  function assetBase() {
    const id = projectId();
    const root = typeof state !== 'undefined' && state.info && state.info.projectRoot ? state.info.projectRoot : '';
    return id && root ? `file:///${(root + '\\' + id + '\\assets\\').replace(/\\/g, '/')}` : '';
  }

  /* ── 画布偏好 canvasPrefs：与设置中心「高级 → 画布偏好」同源 ── */
  const DEFAULT_CANVAS_PREFS = {
    snap: true,
    showGrid: true,
    showEdges: true,
    autosaveMs: 1500,
    defaultGenMode: 'cloud',
    exportDefaults: { ratio: '16:9', fps: 30, duration: 10, quality: 'high', format: 'mp4' },
  };

  function canvasPrefs() {
    const info = typeof state !== 'undefined' && state.info && state.info.canvasPrefs;
    const raw = info && typeof info === 'object' ? info : {};
    return Object.assign({}, DEFAULT_CANVAS_PREFS, raw, {
      exportDefaults: Object.assign({}, DEFAULT_CANVAS_PREFS.exportDefaults, raw.exportDefaults || {}),
    });
  }

  /** 写回画布偏好：整对象提交（主进程按白名单归一化），成功后同步 state.info */
  async function saveCanvasPrefs(patch) {
    const current = canvasPrefs();
    const next = Object.assign({}, current, patch || {});
    next.exportDefaults = Object.assign({}, current.exportDefaults, (patch && patch.exportDefaults) || {});
    const res = await api.saveSettings({ canvasPrefs: next });
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    if (typeof state !== 'undefined' && state.info) state.info.canvasPrefs = next;
    applyCanvasPrefs();
    return next;
  }

  /** 偏好的控件回填 + 立即生效（网格 / 连线 / 吸附 / 自动保存 / 节点上限） */
  function applyCanvasPrefs() {
    const prefs = canvasPrefs();
    const setValue = (id, value) => {
      const el = $(id);
      if (el) el.value = value;
    };
    const setCheck = (id, value) => {
      const el = $(id);
      if (el) el.checked = !!value;
    };
    setCheck('cvSetSnap', prefs.snap);
    setCheck('cvSetGrid', prefs.showGrid);
    setCheck('cvSetEdges', prefs.showEdges);
    setValue('cvSetAutosave', prefs.autosaveMs);
    setValue('cvSetGenMode', prefs.defaultGenMode);
    setCheck('cvSnap', prefs.snap);
    const info = $('cvSetInfo');
    if (info) info.textContent = `· 节点 ${cv.nodes.length}`;
    applyView();
    drawEdges();
  }

  /** 顶栏「变换 / 拼接 / 全景 / 分镜组」的可用状态 */
  function updateCvActions() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    const canTransform = pics.length === 1 && cv.sel.size === 1;
    const btnTransform = $('cvTransform');
    if (btnTransform) {
      btnTransform.disabled = !canTransform;
      btnTransform.title = canTransform ? '变换选中图片：裁剪 / 旋转 / 翻转 / 缩放' : '选中单张图片后可用';
    }
    const btnStitch = $('cvStitch');
    if (btnStitch) {
      btnStitch.disabled = pics.length < 2;
      btnStitch.title = pics.length < 2 ? '选中 2 张以上图片后可用' : `把 ${pics.length} 张图拼成宫格`;
    }
    const btnPano = $('cvPano');
    if (btnPano) {
      btnPano.disabled = pics.length < 2;
      btnPano.title = pics.length < 2 ? '选中 2 张以上图片后可用' : `把 ${pics.length} 张图拼成全景图`;
    }
    const videos = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'video' && n.src);
    const audios = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'audio' && n.src);
    const canVideo = cv.sel.size === 1 && (videos.length === 1 || audios.length === 1);
    const btnVideo = $('cvVideoTools');
    if (btnVideo) {
      btnVideo.disabled = !canVideo;
      btnVideo.title = canVideo
        ? (audios.length
          ? '本地处理选中音频：变速 / 自定义切分 / 智能切分'
          : '编辑选中视频：裁剪 / 变速 / 调色 / 去字幕 / 分离音轨 / 转场 / 画面裁切 / 片段截图')
        : '选中单个有 src 的视频或音频节点后可用';
    }
    const btnStory = $('cvStory');
    if (btnStory) {
      btnStory.disabled = false;
      btnStory.title = '按宫格批量生成分镜';
    }
    const panoPanel = $('cvPanoPanel');
    if (panoPanel && panoPanel.classList.contains('show')) $('panoTarget').textContent = `· 已选 ${pics.length} 张`;
  }

  /** 偏好控件通用提交：失败回滚控件并提示真实错误 */
  async function toggleCanvasPref(control, patch, revert) {
    if (control) control.disabled = true;
    try {
      await saveCanvasPrefs(patch);
      const status = $('cvSetStatus');
      if (status) status.textContent = '✓ 已保存，已立即生效。';
    } catch (err) {
      if (typeof revert === 'function') revert();
      const status = $('cvSetStatus');
      if (status) status.textContent = '✗ ' + (err && err.message ? err.message : String(err));
      toast('画布偏好保存失败：' + (err && err.message ? err.message : String(err)));
    } finally {
      if (control) control.disabled = false;
    }
  }

  function closeCvPanels() {
    let closed = false;
    ['cvSettingsPanel', 'cvShortcutsPanel', 'cvTransformPanel', 'cvStitchPanel', 'cvPanoPanel', 'cvRetouchPanel', 'cvStoryPanel', 'cvGroupPanel', 'cvVersionPanel', 'cvVideoPanel', 'cvShotsPanel', 'cvLayersPanel', 'cvAllFeaturesPanel', 'cvAssetSquarePanel', 'cvPublishPanel', 'cvCloudVideoPanel', 'cvAllCanvasPanel', 'cvConfirmPanel', 'cvCharPanel', 'cvScriptSetPanel', 'cvToolboxPanel', 'cvDirectorPanel', 'cvTtsPanel'].forEach((id) => {
      const el = $(id);
      if (el && el.classList.contains('show')) {
        el.classList.remove('show');
        closed = true;
      }
    });
    return closed;
  }

  /* ── 视图 ──
     两级绘制：变换、网格贴图与缩放数字必须当帧落地（否则平移有残影）；
     小地图（整层 canvas 重绘）和选框条属于「一帧算一次就够」的重活，合并到帧尾。
     平移的 pointermove 可能是 1000Hz，合并后一帧只重绘一次小地图。 */
  function paintViewTransform() {
    wd().style.transform = `translate(${cv.view.x}px, ${cv.view.y}px) scale(${cv.view.k})`;
    const zoomText = Math.round(cv.view.k * 100) + '%';
    $('cvZoom').textContent = zoomText;
    $('cvZoomBtn').textContent = zoomText;
    if (canvasPrefs().showGrid) {
      const step = 22 * cv.view.k;
      vp().style.backgroundSize = `${step}px ${step}px`;
      vp().style.backgroundPosition = `${cv.view.x}px ${cv.view.y}px`;
      vp().style.backgroundImage = '';
    } else {
      vp().style.backgroundSize = 'auto';
      vp().style.backgroundPosition = '0 0';
      vp().style.backgroundImage = 'none';
    }
  }

  function paintViewOverlays() {
    paintMiniThrottled();
    // 选框条每帧都要跟手，不节流
    updateSelbar();
    // 视口裁剪跟着视图走：这一帧才需要重算谁在屏幕里
    applyCull();
  }

  function applyView() {
    paintViewTransform();
    frameBatch.schedule('view', paintViewOverlays);
  }

  /* ── 小地图 ── */
  function miniTransform() {
    const canvas = $('cvMiniCanvas');
    const W = canvas.width;
    const H = canvas.height;
    const box = vp().getBoundingClientRect();
    const view = {
      x: -cv.view.x / cv.view.k,
      y: -cv.view.y / cv.view.k,
      w: box.width / cv.view.k,
      h: box.height / cv.view.k,
    };
    let minX = view.x;
    let minY = view.y;
    let maxX = view.x + view.w;
    let maxY = view.y + view.h;
    cv.nodes.forEach((node) => {
      if (!isNodeVisible(node)) return;
      const size = cv.sizes[node.id] || { w: node.w || 260, h: 160 };
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + size.w);
      maxY = Math.max(maxY, node.y + size.h);
    });
    const scale = Math.min((W - 8) / Math.max(1, maxX - minX), (H - 8) / Math.max(1, maxY - minY));
    return { W, H, scale, ox: 4 - minX * scale, oy: 4 - minY * scale, view };
  }

  function drawMini() {
    const canvas = $('cvMiniCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const t = miniTransform();
    cv.miniT = t;
    ctx.clearRect(0, 0, t.W, t.H);

    ctx.fillStyle = '#3f3f3f';
    cv.nodes.forEach((node) => {
      if (!isNodeVisible(node)) return;
      const size = cv.sizes[node.id] || { w: node.w || 260, h: 160 };
      ctx.fillRect(node.x * t.scale + t.ox, node.y * t.scale + t.oy,
        Math.max(2, size.w * t.scale), Math.max(2, size.h * t.scale));
    });

    ctx.strokeStyle = '#c9a94e';
    ctx.lineWidth = 1;
    ctx.strokeRect(t.view.x * t.scale + t.ox, t.view.y * t.scale + t.oy,
      Math.max(4, t.view.w * t.scale), Math.max(4, t.view.h * t.scale));
    updateMiniAvoidance();
  }

  /* 小地图展开态尺寸（与 #cvMini 的 CSS 一致）：折叠后仍按展开足迹判定遮挡，
     否则一收起来就判定「没挡住」又弹开，会来回跳。 */
  const MINI_W = 184;
  const MINI_H = 116;

  let miniAvoidRaf = 0;
  function setMiniFolded(folded) {
    const mini = $('cvMini');
    if (!mini) return;
    mini.classList.toggle('cv-mini-folded', Boolean(folded));
    cv.miniFolded = Boolean(folded);
  }

  /**
   * 小地图避让：节点卡片压在小地图上时，整体收成一个 ▦ 小按钮（点开才展开），
   * 避免盖住卡片右下角的按钮（例如 3D-BOX 创作条的「生成」）。
   * 用户手动展开后置 pin，直到遮挡消失才恢复自动避让。
   */
  function updateMiniAvoidance() {
    if (miniAvoidRaf) return;
    miniAvoidRaf = requestAnimationFrame(() => {
      miniAvoidRaf = 0;
      const mini = $('cvMini');
      if (!mini) return;
      if (mini.style.display === 'none') return;
      const box = mini.getBoundingClientRect();
      if (!box.width) return;
      const world = wd();
      if (!world) return;
      const footprint = {
        left: box.right - MINI_W,
        top: box.bottom - MINI_H,
        right: box.right,
        bottom: box.bottom,
      };
      const hit = [...world.querySelectorAll('.cv-node')].some((el) => {
        if (el.style.display === 'none') return false;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return false;
        // 4px 余量：贴边也算挡住
        return rect.right > footprint.left - 4 && rect.left < footprint.right + 4
          && rect.bottom > footprint.top - 4 && rect.top < footprint.bottom + 4;
      });
      if (!hit) cv.miniPinned = false;
      setMiniFolded(hit && !cv.miniPinned);
    });
  }

  /* ── 小地图节流（B5）──
     drawMini 每帧整层重画（1000 个节点就是 1000 次 fillRect + 一次全量扫描），
     是平移期间的帧尾重活。连续平移/缩放时每 100ms 最多画一次，
     停手 150ms 后补一帧完整的小地图，避免画面停在半路上。 */
  const MINI_MIN_INTERVAL = 100;
  const MINI_SETTLE_MS = 150;
  let miniPaintedAt = 0;
  let miniSettleTimer = 0;

  function paintMiniThrottled() {
    const now = performance.now();
    if (now - miniPaintedAt >= MINI_MIN_INTERVAL) {
      miniPaintedAt = now;
      drawMini();
    }
    clearTimeout(miniSettleTimer);
    miniSettleTimer = setTimeout(() => {
      miniPaintedAt = performance.now();
      drawMini();
    }, MINI_SETTLE_MS);
  }

  /* ── 视口裁剪（B5）──
     1000 节点的画布上，真正落在视口里的往往不到 10%，其余每个节点都在按帧付
     style/layout/paint 的钱（每个节点是带 button 的真实 DOM）。
     做法：视图变化的那一帧（frameBatch 合并后）算一次世界坐标可见矩形，
     逐个节点判定 display；只在状态翻转时写 style——每帧无脑写 1000 次
     display/left 反而更慢，那正是这里要避免的事。
     三种节点永不裁：选中（含正在编辑参数卡的当前节点）、正在拖拽/缩放、正在框选；
     缩放小于 CULL_MIN_K 时整轮不裁（缩得很小时用户要看全局）。
     连线层不参与裁剪：整张 SVG 是一层，按端点可见性隐藏会让连线在平移时突然消失，
     属于改变可见语义；而且 drawEdges 只在拖拽/增删时调用，不在平移热路径上。 */
  const CULL_PAD_PX = 240;   // 四边余量（屏幕像素）：标题行悬浮在框上方 22px，留够余量不闪
  const CULL_MIN_K = 0.35;
  const culled = new Set();  // 当前被裁掉（display:none）的节点 id，只用于判断状态翻转
  const nodeEls = new Map(); // id → .cv-node 元素，renderAll 时建立，省掉每帧属性选择器查询
  const dragIds = new Set(); // 正在拖拽/缩放的节点，永不被裁
  let holdCull = 0;          // >0 表示正在框选：整轮跳过，保持现状

  /** 图片资源：裁出视口时把 src 挪到 dataset，回到视口再挂回去（长稳内存的一个来源） */
  function parkNodeImages(el) {
    el.querySelectorAll('img[src]').forEach((img) => {
      img.dataset.cvParkedSrc = img.getAttribute('src') || '';
      img.removeAttribute('src');
    });
  }

  function resumeNodeImages(el) {
    el.querySelectorAll('img[data-cv-parked-src]').forEach((img) => {
      const src = img.dataset.cvParkedSrc;
      delete img.dataset.cvParkedSrc;
      if (src) img.setAttribute('src', src);
    });
  }

  function applyCull() {
    if (!cv.nodes.length) return;
    if (holdCull > 0) return;              // 正在框选：不裁，也不恢复
    const box = vp().getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return; // 画布页隐藏时视口是 0，别把节点全裁了
    if (cv.view.k < CULL_MIN_K) {
      // 缩得很小：用户在看全局，把之前裁掉的还回来
      culled.forEach((id) => {
        const el = nodeEls.get(id);
        if (!el) return;
        el.style.display = '';
        resumeNodeImages(el);
      });
      culled.clear();
      return;
    }
    const k = cv.view.k;
    const pad = CULL_PAD_PX / k;
    const left = -cv.view.x / k - pad;
    const top = -cv.view.y / k - pad;
    const right = left + box.width / k + pad * 2;
    const bottom = top + box.height / k + pad * 2;
    cv.nodes.forEach((node) => {
      const id = node.id;
      // 隐藏节点由自身 visible 字段负责显示，这里一律不碰（碰了会和图层面板抢 display）
      if (!isNodeVisible(node)) return;
      const el = nodeEls.get(id);
      if (!el) return;
      const size = nodeSize(node);
      const inside = node.x + size.w >= left && node.x <= right
        && node.y + size.h >= top && node.y <= bottom;
      // 选中节点 / 正在拖拽的节点 / 参数浮层开着的节点：永远留在 DOM 上
      const pinned = cv.sel.has(id) || dragIds.has(id) || el.classList.contains('cv-pop-open');
      if (inside || pinned) {
        if (!culled.delete(id)) return;    // 状态没翻转：一个 style 都不写
        el.style.display = '';
        resumeNodeImages(el);
        return;
      }
      if (culled.has(id)) return;          // 状态没翻转：一个 style 都不写
      culled.add(id);
      el.style.display = 'none';
      parkNodeImages(el);
    });
  }

  /** 框选期间冻结裁剪判定（开始/结束各调一次），保证框选中的节点不会被裁掉 */
  function holdCulling(on) {
    holdCull = Math.max(0, holdCull + (on ? 1 : -1));
  }

  function zoomAt(px, py, factor) {
    const k = Math.min(2.5, Math.max(0.15, cv.view.k * factor));
    cv.view.x = px - ((px - cv.view.x) * k) / cv.view.k;
    cv.view.y = py - ((py - cv.view.y) * k) / cv.view.k;
    cv.view.k = k;
    applyView();
  }

  /* ── 历史 ── */
  function snapshot() {
    return JSON.stringify({ nodes: cv.nodes, edges: cv.edges, groups: cv.groups });
  }

  function pushHistory() {
    // 条数与体积双上限，内容没变不占条目（拖拽结束常见"位置没动"）
    // 上限本身在 history-stack.js：40 条 + 8MB 双线，超了从最旧的一端丢，
    // 所以这里不需要再加计数——真要大画布长跑，改那里的 DEFAULTS 即可。
    if (!historyStack.push(cv.history, snapshot())) return;
    markDirty();
  }

  function restore(snap) {
    const data = JSON.parse(snap);
    cv.nodes = data.nodes;
    cv.edges = data.edges;
    cv.groups = data.groups || [];
    cv.sel.clear();
    renderAll();
    scheduleSave();
  }

  function undo() {
    const snap = historyStack.undo(cv.history);
    if (snap === null) return;
    restore(snap);
  }

  function redo() {
    const snap = historyStack.redo(cv.history);
    if (snap === null) return;
    restore(snap);
  }

  /* ── 保存 ── */
  function markDirty() {
    const el = $('cvSaved');
    if (el) el.textContent = '未保存';
  }

  function scheduleSave() {
    markDirty();
    clearTimeout(cv.saveTimer);
    const delay = Number(canvasPrefs().autosaveMs) || 1500;
    cv.saveTimer = setTimeout(save, Math.min(10000, Math.max(500, delay)));
  }

  async function save() {
    const id = projectId();
    if (!id) return;
    const res = await api.canvasSave(id, { mode: cv.mode, view: cv.view, nodes: cv.nodes, edges: cv.edges, groups: cv.groups, settings: ensureSettings(), share: cvShare() });
    const el = $('cvSaved');
    if (!res || !res.ok) {
      if (el) el.textContent = '保存失败';
      return res;
    }
    if (el) el.textContent = '已保存';
    $('cvEmpty').style.display = cv.nodes.length ? 'none' : 'block';
    return res;
  }

  /* ── 渲染 ── */
  function typeLabel(type) {
    const map = { text: '文本', script: '脚本', director: '导演台', box3d: '3D-BOX', imageGen: '图片生成', image: '图片', video: '视频', audio: '音频', subject: '主体', table: '表格' };
    return map[type] || '节点';
  }

  /** 节点可见性：字段缺省视为显示（旧项目加载后自动补 true） */
  function ensureNodeVisible(node) {
    if (node && typeof node.visible !== 'boolean') node.visible = true;
    return node;
  }

  function isNodeVisible(node) {
    return !node || node.visible !== false;
  }

  /* ── 导播台机位模型：机位 = 名称 / 类型 / 焦段 / 光圈 / 仰俯角 / 是否主用 ── */
  const CV_CAM_KINDS = [['pano', '全景'], ['medium', '中景'], ['close', '特写'], ['custom', '自定义']];
  const CV_CAM_LIMIT = 12;
  const CV_CAM_SEED = [
    { name: '全景', kind: 'pano', focal: 24, aperture: 8, pitch: 0, primary: true },
    { name: '中景', kind: 'medium', focal: 50, aperture: 4, pitch: 0, primary: false },
    { name: '特写', kind: 'close', focal: 85, aperture: 2.8, pitch: 0, primary: false },
  ];

  function camKindLabel(kind) {
    const hit = CV_CAM_KINDS.find(([key]) => key === kind);
    return hit ? hit[1] : '自定义';
  }

  /** 边界校验：非法/越界值收敛到合法范围，名称留空给默认名 */
  function camNormalize(cam, index) {
    const kind = CV_CAM_KINDS.some(([key]) => key === cam.kind) ? cam.kind : 'custom';
    const num = (value, min, max, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    return {
      id: typeof cam.id === 'string' && cam.id ? cam.id : `cam${index + 1}`,
      name: String(cam.name || '').trim().slice(0, 20) || `机位 ${index + 1}`,
      kind,
      focal: Math.round(num(cam.focal, 8, 400, 35)),
      aperture: Number(num(cam.aperture, 0.95, 22, 4).toFixed(1)),
      pitch: Math.round(num(cam.pitch, -90, 90, 0)),
      primary: Boolean(cam.primary),
    };
  }

  /** 读取机位表；老节点没有机位时按 全景/中景/特写 播三条并写回 */
  function ensureDirectorCameras(node) {
    if (!node) return [];
    const raw = Array.isArray(node.cameras) ? node.cameras : [];
    if (!raw.length) {
      node.cameras = CV_CAM_SEED.map((item, index) => camNormalize(Object.assign({ id: `${node.id}-cam${index + 1}` }, item), index));
      node.activeCamera = node.cameras[0].id;
      markDirty();
      scheduleSave();
    } else {
      node.cameras = raw.map((cam, index) => camNormalize(cam || {}, index));
      const primary = node.cameras.find((cam) => cam.primary);
      node.cameras.forEach((cam) => { cam.primary = primary ? cam.id === primary.id : false; });
      if (!primary) node.cameras[0].primary = true;
      if (!node.cameras.some((cam) => cam.id === node.activeCamera)) node.activeCamera = node.cameras[0].id;
    }
    return node.cameras;
  }

  function activeCameraOf(node) {
    const cameras = Array.isArray(node && node.cameras) ? node.cameras : [];
    return cameras.find((cam) => cam.id === node.activeCamera) || cameras[0] || null;
  }

  function camIndex(node, cam) {
    const cameras = (node && node.cameras) || [];
    return cameras.indexOf(cam) + 1;
  }

  function directorCameraText(node) {
    const cameras = Array.isArray(node.cameras) ? node.cameras : [];
    const cam = activeCameraOf(node);
    if (cam && cameras.length) {
      return `当前机位 ${camIndex(node, cam)}/${cameras.length}：${cam.name} · ${camKindLabel(cam.kind)} · ${cam.focal}mm · f/${cam.aperture} · 仰俯 ${cam.pitch}°`;
    }
    const camera = node.camera || { pan: 0, tilt: 0, zoom: 100 };
    return `机位：环绕 ${Number(camera.pan) || 0}° · 俯仰 ${Number(camera.tilt) || 0}° · 推拉 ${Number(camera.zoom) || 100}%`;
  }

  function ratioSize(ratio) {
    const map = { '16:9': '1280x720', '9:16': '720x1280', '1:1': '1024x1024', '4:3': '1152x864', '3:4': '864x1152' };
    return map[ratio] || '1024x1024';
  }

  function textNodeValue(node) {
    const value = String(node.text || '');
    return value === '双击编辑文字' ? '' : value;
  }

  function paintTextNodePreview(node, preview) {
    const content = textNodeValue(node);
    const hasText = !!content.trim();
    preview.replaceChildren();
    preview.classList.toggle('is-empty', !hasText);
    preview.title = hasText ? content : '';
    if (hasText) {
      const summary = document.createElement('div');
      summary.className = 'cv-text-summary';
      summary.textContent = content;
      preview.appendChild(summary);
      return;
    }
    const title = document.createElement('div');
    title.className = 'cv-text-try-title';
    title.textContent = '尝试：';
    preview.appendChild(title);
    [
      ['write', '自己编写内容'],
      ['video', '文生视频'],
      ['reverse', '图片反推提示词'],
      ['music', '文字生音乐'],
    ].forEach(([action, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-text-try';
      btn.dataset.action = action;
      btn.textContent = label;
      btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      btn.onclick = (event) => {
        event.stopPropagation();
        textNodeAction(node, action);
      };
      preview.appendChild(btn);
    });
  }

  function updateTextNodePreview(node) {
    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    const preview = el && el.querySelector('.cv-text-preview');
    if (preview) paintTextNodePreview(node, preview);
    if (el) cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
    drawEdges();
    positionEditorCards();
  }

  /* ── 3D-BOX 节点卡片：居中立方体图标 + 打开入口 + 三条建议描述 ── */
  const BOX3D_TRIES = [
    '预演一段城市街头的警匪追车戏',
    '环绕香水瓶运镜，预演产品广告',
    '用多个镜头预演古装庭院对峙戏',
  ];

  /* 创作条参数：画幅决定导出尺寸，时长决定「生成」时预演运镜的长度 */
  const BOX3D_RATIOS = [
    { key: '16:9', size: [1280, 720] },
    { key: '9:16', size: [720, 1280] },
    { key: '1:1', size: [1024, 1024] },
  ];
  const BOX3D_DURATIONS = [
    { value: -1, label: '自动时长', ms: 2400 },
    { value: 3, label: '3 秒', ms: 3000 },
    { value: 5, label: '5 秒', ms: 5000 },
  ];
  function box3dRatioOf(node) {
    const key = String((node && node.ratio) || '16:9');
    return BOX3D_RATIOS.find((item) => item.key === key) || BOX3D_RATIOS[0];
  }

  function box3dDurationOf(node) {
    const value = Number(node && node.duration);
    return BOX3D_DURATIONS.find((item) => item.value === (Number.isFinite(value) ? value : -1)) || BOX3D_DURATIONS[0];
  }

  /** 创作条上的一枚胶囊按钮；按下不落到节点拖拽与框选 */
  function box3dChip(label, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cv-box3d-chip';
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    return btn;
  }

  /**
   * 云端 3D 模型接口：走主进程 Gen3dService（studio.box3d.gen3d）
   * op 与命名见 src/desktop/gen3d.ts：status / config / create / status(jobId) / place。
   * 未配置的服务商照样列出来，选择后生成会如实报「未配置 X 的 Key」，不伪造可用。
   */
  let box3dCloudProviders = [];
  let box3dCloudAt = 0;

  function box3dGen3d() {
    const api3d = window.studio && window.studio.box3d;
    return api3d && typeof api3d.gen3d === 'function' ? api3d.gen3d : null;
  }

  async function box3dLoadCloudProviders(force) {
    const call = box3dGen3d();
    if (!call) return box3dCloudProviders;
    if (!force && box3dCloudProviders.length && Date.now() - box3dCloudAt < 15000) return box3dCloudProviders;
    try {
      const res = await call('status', {});
      box3dCloudProviders = Array.isArray(res && res.providers) ? res.providers : [];
    } catch {
      box3dCloudProviders = [];
    }
    box3dCloudAt = Date.now();
    return box3dCloudProviders;
  }

  // 设置页保存云端 3D 接口后，让卡片里的模型下拉立即重拉状态
  document.addEventListener('mcodex:gen3d-config', () => { box3dCloudAt = 0; });

  /** 下拉选项：本地预演 + 云端各服务商（未配置的带「未配置」后缀） */
  function box3dPaintModelOptions(select, current) {
    const wanted = String(current || 'local');
    select.replaceChildren();
    select.appendChild(new Option('本地 3D-BOX 预演', 'local'));
    const list = box3dCloudProviders.length
      ? box3dCloudProviders
      : [{ provider: 'pending', label: '读取中', configured: false, note: '正在读取云端 3D 接口…' }];
    list.forEach((item) => {
      const option = new Option(`云端 · ${item.label || item.provider}${item.configured ? '' : '（未配置）'}`, `cloud:${item.provider}`);
      option.title = item.note || (item.configured ? `已配置 ${item.key || ''}` : '未配置 Key');
      select.appendChild(option);
    });
    select.value = [...select.options].some((option) => option.value === wanted) ? wanted : 'local';
  }

  /** 内联 SVG：立方体 + 底座，深色描边，不引外部图片 */
  function box3dIconSvg() {
    return '<svg viewBox="0 0 56 56" width="48" height="48" fill="none" stroke="currentColor" '
      + 'stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">'
      + '<path d="M28 9.5 46 19.2v19.6L28 48.5 10 38.8V19.2z"/>'
      + '<path d="M28 9.5v39M10 19.2l18 9.8 18-9.8"/>'
      + '<path d="M7 51h42"/>'
      + '</svg>';
  }

  function box3dNodeBody(node) {
    const body = document.createElement('div');
    body.className = 'cv-box3d';
    const art = document.createElement('div');
    art.className = 'cv-box3d-art';
    // 封面：上传的参考图或最近一次「截图到节点」的画面；没有就回落立方体图标
    const paintCover = () => {
      const cover = String(node.coverUrl || '');
      art.style.backgroundImage = cover ? `url("${cover.replace(/"/g, '%22')}")` : '';
      art.classList.toggle('has-cover', Boolean(cover));
      art.innerHTML = cover ? '' : box3dIconSvg();
    };
    paintCover();
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'cv-mini primary cv-box3d-open';
    open.textContent = '打开 3D-BOX';
    open.title = '在三维空间盒里打开这个 3D-BOX';
    open.addEventListener('mousedown', (event) => event.stopPropagation());
    open.onclick = (event) => {
      event.stopPropagation();
      void open3DForNode(node);
    };
    const tryTitle = document.createElement('div');
    tryTitle.className = 'cv-text-try-title';
    tryTitle.textContent = '尝试:';
    const prompt = document.createElement('textarea');
    prompt.className = 'cv-ta cv-box3d-prompt';
    prompt.rows = 2;
    prompt.placeholder = '自由描述想要的场景或影片内容...';
    prompt.setAttribute('aria-label', '描述 3D-BOX 场景');
    prompt.value = node.prompt || '';
    prompt.addEventListener('input', () => {
      node.prompt = prompt.value;
      scheduleSave();
      clearTimeout(cv.textTimer);
      cv.textTimer = setTimeout(pushHistory, 1200);
    });
    prompt.addEventListener('mousedown', (event) => event.stopPropagation());
    body.append(art, open, tryTitle);
    BOX3D_TRIES.forEach((text) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-text-try';
      btn.textContent = text;
      // 与文字节点的建议按钮一致：按下不落到节点拖拽上
      btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      btn.onclick = (event) => {
        event.stopPropagation();
        node.prompt = text;
        prompt.value = text;
        prompt.focus();
        prompt.setSelectionRange(text.length, text.length);
        scheduleSave();
        toast('已填入建议描述');
      };
      body.appendChild(btn);
    });

    /* ── 创作条：上传 / 画布参考 / 展开 / 描述 / 模型 / 画幅 / 时长 / 生成 ── */
    const compose = document.createElement('div');
    compose.className = 'cv-box3d-compose';

    const barTop = document.createElement('div');
    barTop.className = 'cv-box3d-bar';

    const upload = box3dChip('＋ 上传', '上传图片作为 3D-BOX 参考图，并更新卡片封面');
    upload.onclick = async (event) => {
      event.stopPropagation();
      const id = projectId();
      if (!id) return toast('先打开或新建一个项目');
      try {
        const files = await api.canvasImport(id);
        const file = (files || []).find((item) => item.kind === 'image');
        if (!file) return toast('没有选中图片文件');
        node.coverUrl = file.path;
        paintCover();
        pushHistory();
        scheduleSave();
        toast('已上传参考图，卡片封面已更新');
      } catch (err) {
        toast('上传失败：' + (err && err.message ? err.message : String(err)));
      }
      return undefined;
    };

    // 画布参考：从画布已有图片节点里挑，最多 3 张，写回 refIds
    const refWrap = document.createElement('div');
    refWrap.className = 'cv-img-pop-wrap cv-box3d-wrap';
    const refBtn = box3dChip('▧ 画布参考', '选择画布图片节点作为预演参考图（最多 3 张）');
    const refPop = document.createElement('div');
    refPop.className = 'cv-pop cv-img-pop cv-img-tool-pop cv-box3d-ref-pop';
    const refIds = () => (Array.isArray(node.refIds) ? node.refIds.filter(Boolean) : []);
    const paintRef = () => {
      const count = refIds().length;
      refBtn.textContent = count ? `▧ 画布参考 ${count}/3` : '▧ 画布参考';
    };
    const paintRefMenu = () => {
      refPop.replaceChildren();
      const images = cv.nodes.filter((item) => item.type === 'image' && item.src && item.id !== node.id);
      if (!images.length) {
        const empty = document.createElement('div');
        empty.className = 'cv-pop-row';
        empty.textContent = '画布中还没有可用图片节点';
        refPop.appendChild(empty);
        return;
      }
      images.forEach((item) => {
        const on = refIds().includes(item.id);
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-img-choice' + (on ? ' on' : '');
        choice.textContent = (on ? '✓ ' : '') + (item.title || '图片节点');
        choice.title = item.src;
        choice.onclick = (event) => {
          event.stopPropagation();
          const next = refIds().filter((ref) => ref !== item.id);
          if (!on) {
            if (next.length >= 3) return toast('画布参考最多选择 3 张');
            next.push(item.id);
          }
          node.refIds = next;
          paintRef();
          paintRefMenu();
          pushHistory();
          scheduleSave();
          return undefined;
        };
        refPop.appendChild(choice);
      });
    };
    paintRef();
    refBtn.onclick = (event) => {
      event.stopPropagation();
      paintRefMenu();
      toggleImageNodePopover(refPop);
    };
    refWrap.append(refBtn, refPop);

    const expand = box3dChip('⤢', '展开输入框');
    expand.classList.add('cv-box3d-expand');
    expand.onclick = (event) => {
      event.stopPropagation();
      const on = compose.classList.toggle('expanded');
      expand.classList.toggle('on', on);
      expand.title = on ? '收起输入框' : '展开输入框';
      // 卡片高度变了，重算节点尺寸与连线
      requestAnimationFrame(() => {
        const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
        if (el) cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
        drawEdges();
        positionEditorCards();
      });
    };
    barTop.append(upload, refWrap, expand);

    const barBottom = document.createElement('div');
    barBottom.className = 'cv-box3d-bar cv-box3d-bar-bottom';

    const model = document.createElement('select');
    model.className = 'cv-box3d-select cv-box3d-model';
    model.title = '本地 = QFrame3D 实时预演；云端 = 设置 → 模型接入 → 3D 生成（Tripo / Rodin / Runway / ComfyUI）';
    box3dPaintModelOptions(model, node.model);
    void box3dLoadCloudProviders().then((providers) => {
      if (!model.isConnected) return;
      box3dPaintModelOptions(model, node.model);
      model.title = providers.some((item) => item.configured)
        ? '云端 3D 已就绪；未配置的服务商选择后会如实报缺什么'
        : '云端 3D 尚未配置：到 设置 → 模型接入 → 3D 生成 填 Key';
    });
    model.addEventListener('mousedown', (event) => event.stopPropagation());
    model.onchange = () => {
      node.model = model.value;
      pushHistory();
      scheduleSave();
    };

    const ratio = box3dChip(`▭ ${box3dRatioOf(node).key}`,
      `画幅比例：决定「截图到节点 / 保存截图」的输出尺寸（当前 ${box3dRatioOf(node).size.join('×')}）`);
    ratio.onclick = (event) => {
      event.stopPropagation();
      const index = BOX3D_RATIOS.indexOf(box3dRatioOf(node));
      const next = BOX3D_RATIOS[(index + 1) % BOX3D_RATIOS.length];
      node.ratio = next.key;
      ratio.textContent = `▭ ${next.key}`;
      ratio.title = `画幅比例：决定「截图到节点 / 保存截图」的输出尺寸（当前 ${next.size.join('×')}）`;
      pushHistory();
      scheduleSave();
      toast(`画幅改为 ${next.key}`);
    };

    const duration = box3dChip(`${box3dDurationOf(node).label} ⌄`, '预演时长：决定「生成」时环绕运镜的长度');
    duration.onclick = (event) => {
      event.stopPropagation();
      const index = BOX3D_DURATIONS.indexOf(box3dDurationOf(node));
      const next = BOX3D_DURATIONS[(index + 1) % BOX3D_DURATIONS.length];
      node.duration = next.value;
      duration.textContent = `${next.label} ⌄`;
      pushHistory();
      scheduleSave();
      toast(next.value === -1 ? '时长改为自动' : `时长改为 ${next.value} 秒`);
    };

    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'cv-box3d-run';
    run.textContent = '⚡ 生成';
    run.title = '按当前描述、画幅与时长生成 3D-BOX 预演（本地 QFrame3D 渲染 + 环绕运镜）';
    run.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    run.onclick = (event) => {
      event.stopPropagation();
      void box3dPreview(node);
    };

    barBottom.append(model, ratio, duration, run);
    compose.append(barTop, prompt, barBottom);
    body.appendChild(compose);
    return body;
  }

  /* 统一标题行的类型图标（与视频节点的 ▶ 同一位置、同一字号） */
  const CV_HD_ICON = {
    text: '¶', script: '☰', image: '▣', imageGen: '✦', video: '▶',
    audio: '♪', subject: '☺', box3d: '⬢', director: '◆', table: '▦', cli: '⌘',
  };

  /* ── 外部 CLI 节点 ──
     做成「通用命令 + 预设」两用：命令留空走小云雀 CLI（未安装时主进程自动回退 npx），
     填了就走白名单内的命令（主进程侧会再校验一次）。{{input}} 会被替换成上游节点文本。
     预设只放已用 pippit-tool-cli v1.0.58（应用侧解析到 npm launcher）逐条实跑验证过的子命令，
     参数按 --help 校准，不臆造。{{input}} 由上游节点提供：传文件路径的（上传/超分/擦字幕）填本地路径，
     传文本的（出图/出视频/短剧/查询/下载/线程/营销）填提示词、run_id、thread_id 或结果 URL。
     只读类（status/space list/model/list-run-credits/marketing/watermark/canvas command list/ip）不耗积分。
     会改账号级设置的（space use、watermark on|off）单独标注，属于显式操作，不做隐式触发。
     login / logout / update 不进预设：login 需要浏览器往返授权，update 实测在本机 npm 重装
     @pippit-dev/cli 会失败（node scripts/install.js 退出码 1），都不适合做成画布节点。 */
  const CLI_PRESETS = {
    'xyq-image': { title: '小云雀 · 出图', args: 'generate-image --prompt "{{input}}"' },
    'xyq-video': { title: '小云雀 · 出视频', args: 'generate-video --prompt "{{input}}"' },
    'xyq-short-drama': { title: '小云雀 · 短剧提交', args: 'short-drama +submit-run --message "{{input}}"' },
    // 短剧上传只接受剧本文件（.doc/.docx/.txt），传视频/图片会被 CLI 直接拒绝
    'xyq-short-drama-upload': { title: '小云雀 · 短剧上传', args: 'short-drama +upload-file --path "{{input}}"' },
    'xyq-upload': { title: '小云雀 · 上传素材', args: 'upload-file --path "{{input}}"' },
    'xyq-vsr': { title: '小云雀 · 视频超分', args: 'video-super-resolution --video "{{input}}" --output-resolution 1080p' },
    'xyq-erase-subtitle': { title: '小云雀 · 擦字幕', args: 'erase-video-subtitle --video "{{input}}"' },
    // 营销 generate 默认只做请求预览（不提交、不扣积分），要真跑在节点里补 --execute
    'xyq-marketing-generate': { title: '小云雀 · 营销生成', args: 'marketing generate --request "{{input}}"' },
    'xyq-marketing-upload': { title: '小云雀 · 营销上传', args: 'marketing upload --file "{{input}}"' },
    // 营销查询要同时给 --thread-id 与 --run-id，单支 {{input}} 填不满两个参数，故不做预设（用通用命令节点）
    'xyq-credits': { title: '小云雀 · 查余额', args: 'get-credit-balance' },
    'xyq-marketing-credits': { title: '小云雀 · 营销余额', args: 'marketing balance' },
    // 查询结果撤掉：query-result 实测强制要求 --thread-id、--run-id、--download-dir 三个参数，
    // 一支 {{input}} 填不满，做成节点必然报错（要查结果用「线程详情」，输出里带成片 Download 链接）
    'xyq-thread': { title: '小云雀 · 线程详情', args: 'get-thread --thread-id "{{input}}"' },
    'xyq-thread-files': { title: '小云雀 · 线程文件', args: 'list-thread-file --thread-id "{{input}}"' },
    // 下载接口强制要求 --output-path 且必须指向文件（传目录会被拒），一支 {{input}} 填不满两个参数，
    // 所以这里固定落到项目 .trae/downloads 下，文件名按需在节点里改；相对路径已实测可用且会自动建目录。
    'xyq-download': { title: '小云雀 · 下载结果', args: 'download-result --url "{{input}}" --output-path ".trae/downloads/xiaoyunque-result.mp4"' },
    'xyq-canvas-commands': { title: '小云雀 · 画布命令', args: 'canvas command list' },
    'xyq-run-credits': { title: '小云雀 · 积分明细', args: 'list-run-credits --limit 20' },
    'xyq-models-video': { title: '小云雀 · 视频模型', args: 'model --type video' },
    'xyq-models-image': { title: '小云雀 · 图片模型', args: 'model --type image' },
    'xyq-spaces': { title: '小云雀 · 空间列表', args: 'space list' },
    // 下面三条会改账号级持久设置：space use 改默认空间，watermark on|off 改 AIGC 水印开关
    'xyq-space-use': { title: '小云雀 · 切换空间', args: 'space use {{input}}' },
    'xyq-watermark': { title: '小云雀 · 水印查询', args: 'watermark' },
    'xyq-watermark-on': { title: '小云雀 · 开启水印', args: 'watermark on' },
    'xyq-watermark-off': { title: '小云雀 · 关闭水印', args: 'watermark off' },
    'xyq-ip': { title: '小云雀 · 出口 IP', args: 'ip' },
    'xyq-status': { title: '小云雀 · 登录状态', args: 'status' },
    'xyq-help': { title: '小云雀 · 帮助', args: '--help' },
    custom: { title: '外部命令', args: '' },
  };
  const CLI_STATUS_TEXT = { idle: '待运行', running: '运行中', ok: '成功', error: '失败' };

  /** 取所有入边上游节点的文本/路径，供 {{input}} 替换 */
  function upstreamCliInput(node) {
    const ups = cv.edges
      .filter((edge) => edge.to === node.id)
      .map((edge) => cv.nodes.find((item) => item.id === edge.from))
      .filter(Boolean);
    return ups.map((up) => up.text || up.path || up.title || '').filter(Boolean).join(' ').trim();
  }

  /* ── 出图 / 出视频的结构化参数面板 ──
     只有 xyq-image 与 xyq-video 两个预设长控件：模型列表来自 `model --type image|video`
     （图片的 --model 收 name，视频收 key，显示一律用 name），维度来自 `model describe` 的
     parameter_config.dimensions；视频模型的清晰度 / 画幅 / 时长在 describe 里是模型级字段
     （dimensions 里通常只有 seed），这里一并折算成维度，控件才能和原生出图 / 出视频节点对齐。
     取值统一写回 node.params 并据此重建 node.args，命令 / 参数输入框仍可手改。 */
  const CLI_PARAM_KIND = { 'xyq-image': 'image', 'xyq-video': 'video' };
  // CLI 拉不到时的兜底项：面板照常可用，但不假装拿到了线上最新列表
  const CLI_FALLBACK_MODELS = {
    image: [
      { value: 'Seedream 5.5', label: 'Seedream 5.5' },
      { value: 'Seedream 5.0 Pro', label: 'Seedream 5.0 Pro' },
      { value: 'Seedream 4.5', label: 'Seedream 4.5' },
    ],
    video: [
      { value: 'Seedance_2.6', label: 'Seedance 2.6' },
      { value: 'Seedance_2.6_flash', label: 'Seedance 2.6 Flash' },
      { value: 'Seedance_2.5', label: 'Seedance 2.5' },
    ],
  };
  // 画幅里几个非字面值的显示名（图片的 describe 自带 label，视频只给原始值）
  const CLI_RATIO_LABEL = { adaptive: '自适应', auto: '原始比例' };
  /* 图片模型的 --ratio 只收整数枚举（实测：直传 "16:9" 会被 CLI 拒绝），而
     dimensions.ratio.option_list 给的偏偏是字符串标签，只能按 CLI --help 与 Seedream 4.5 的
     option_labels 对照换算；21:9 这类映射不到的值不放进下拉，避免猜错整数。视频 CLI 收字符串，不用这套。 */
  const CLI_IMAGE_RATIO_CODE = { auto: 0, 原始比例: 0, 自适应: 0, '16:9': 2, '9:16': 3, '4:3': 4, '3:4': 5, '1:1': 6 };
  // renderAll 会反复重绘，模型列表与模型描述按进程缓存，避免每次重绘都起 CLI 子进程
  const cliParamCache = { models: {}, schemas: {} };

  function cliParamKind(node) {
    return (node && CLI_PARAM_KIND[node.preset]) || '';
  }

  /** 值里含空格 / 非 ASCII / 引号时必须加引号，否则 CLI 会把它拆成多个参数 */
  function cliQuote(value) {
    const text = String(value === undefined || value === null ? '' : value);
    if (!text) return '""';
    if (!/[\s"']/.test(text) && !/[^\x20-\x7E]/.test(text)) return text;
    // 主进程 tokenizeArgs 不支持反斜杠转义，只能换一种不冲突的引号；两种都有时把双引号换成全角
    if (!text.includes('"')) return '"' + text + '"';
    if (!text.includes("'")) return "'" + text + "'";
    return '"' + text.replace(/"/g, '“') + '"';
  }

  function cliErrorText(error) {
    return String((error && error.message) || error || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  /** 从 CLI stdout 里截出第一个 JSON：帮助 / 告警行可能混在前面 */
  function cliJsonOf(text) {
    const raw = String(text || '');
    const start = raw.indexOf('{');
    if (start < 0) return null;
    try {
      return JSON.parse(raw.slice(start));
    } catch {
      return null;
    }
  }

  /** 跑一条只读的小云雀 CLI 命令并解析 JSON 输出 */
  async function cliJsonRun(args, timeoutMs = 60000) {
    if (!api || !api.cli) throw new Error('当前环境不支持外部命令调用');
    const res = await api.cli.run({ command: '', args, cwd: '', timeoutMs });
    if (!res || !res.ok) {
      const tail = String((res && (res.stderr || res.stdout)) || '').trim().split(/\r?\n/).slice(-2).join(' ');
      throw new Error(tail || `退出码 ${(res && res.code) || ''}`);
    }
    const json = cliJsonOf(res.stdout);
    if (!json) throw new Error('CLI 输出不是 JSON');
    return json;
  }

  /** 成片落到项目 assets 目录，file:// 才能直接预览 */
  function cliMediaDir() {
    const id = projectId();
    const root = typeof state !== 'undefined' && state.info && state.info.projectRoot ? state.info.projectRoot : '';
    return id && root ? `${root}\\${id}\\assets` : '';
  }

  /** 本地路径 / 远程地址 → 可直接塞进 img、video 的 src */
  function cliMediaSrc(value) {
    const text = String(value || '');
    if (!text) return '';
    if (/^(https?|file):/i.test(text)) return text;
    return `file:///${text.replace(/\\/g, '/')}`;
  }

  /** 按 thread_id / run_id 查成片；completed 之前只标记「等出片」，不抛错 */
  function cliRunIdsOf(node) {
    const json = cliJsonOf((node && node.output) || '');
    if (!json || !json.thread_id || !json.run_id) return null;
    return { threadId: String(json.thread_id), runId: String(json.run_id) };
  }

  async function refreshCliMedia(node, options = {}) {
    if (!node || node.type !== 'cli') return false;
    const ids = cliRunIdsOf(node);
    if (!ids) {
      if (!options.silent) toast('这次输出里没有 thread_id / run_id，无法查询成片');
      return false;
    }
    const { threadId, runId } = ids;
    const dir = cliMediaDir();
    // query-result 实测强制要求 thread-id + run-id + download-dir 三个参数
    const parts = ['query-result', `--thread-id "${threadId}"`, `--run-id "${runId}"`];
    if (dir) parts.push(`--download-dir "${dir}"`);
    const result = await cliJsonRun(parts.join(' '), 180000);
    const listOf = (rows, kind) => (Array.isArray(rows) ? rows : [])
      .map((item) => ({
        kind,
        path: String((item && item.output_path) || ''),
        url: String((item && item.download_url) || ''),
      }))
      .filter((item) => item.path || item.url);
    const media = listOf(result.videos, 'video')[0] || listOf(result.images, 'image')[0];
    if (!media) {
      node.mediaPending = !result.completed;
      if (!result.completed) {
        renderAll();
        return false;
      }
      const reason = String(result.error_message || '').trim() || '服务端没返回成片';
      node.mediaPending = false;
      renderAll();
      if (!options.silent) toast(`查询完成：${reason}`);
      return false;
    }
    node.media = media;
    node.mediaPending = false;
    renderAll();
    save();
    return true;
  }

  // 生成类节点出片是异步的：按 run_id 轮询，拿到就停；高端模型（Seedance 2.6）实测要 3–5 分钟
  const CLI_MEDIA_POLL_MAX = 30;
  const CLI_MEDIA_POLL_GAP = 12000;
  const cliMediaPoll = new Map();

  function scheduleCliMediaPoll(node) {
    if (!node || node.type !== 'cli') return;
    if (!/generate-(image|video)/.test(String(node.args || ''))) return;
    const existing = cliMediaPoll.get(node.id);
    if (existing) clearTimeout(existing);
    node.mediaPending = true;
    let tries = 0;
    const stop = () => {
      const timer = cliMediaPoll.get(node.id);
      if (timer) clearTimeout(timer);
      cliMediaPoll.delete(node.id);
    };
    const tick = async () => {
      tries += 1;
      let done = false;
      try {
        done = await refreshCliMedia(node, { silent: true });
      } catch (error) {
        if (tries >= CLI_MEDIA_POLL_MAX) toast(`拉取成片失败：${cliErrorText(error)}`);
      }
      if (done || tries >= CLI_MEDIA_POLL_MAX) {
        node.mediaPending = false;
        stop();
        renderAll();
        save();
        // 长时间没出片不当作失败：保留节点数据，按钮留在「查询成片」可手动重试
        if (!done) toast('还没查到成片，可稍后点「查询成片」重试');
        return;
      }
      cliMediaPoll.set(node.id, setTimeout(tick, CLI_MEDIA_POLL_GAP));
    };
    cliMediaPoll.set(node.id, setTimeout(tick, 4000));
  }

  /** 模型列表：图片按 name 取值，视频按 key 取值（CLI 对 --model 的要求不同） */
  async function cliModelsOf(kind) {
    if (cliParamCache.models[kind]) return cliParamCache.models[kind];
    const json = await cliJsonRun(`model --type ${kind}`);
    const rows = Array.isArray(json.models) ? json.models : [];
    const models = [];
    rows.forEach((item) => {
      if (!item) return;
      const value = String((kind === 'video' ? item.key : item.name) || '');
      if (!value) return;
      models.push({ value, label: String(item.name || value) });
    });
    if (!models.length) throw new Error('CLI 未返回可用模型');
    cliParamCache.models[kind] = models;
    return models;
  }

  /** 把 describe 结果折算成面板维度：dimension.key 直接就是 CLI 的 flag 名 */
  function cliSchemaOf(model, kind) {
    const dims = [];
    const config = (model && model.parameter_config) || {};
    const combo = config.default_combination || {};
    const push = (key, label, options, fallback) => {
      if (!key || dims.some((dim) => dim.key === key)) return;
      const list = [];
      (options || []).forEach((option) => {
        const value = String((option && option.value !== undefined && option.value !== null) ? option.value : '');
        if (!value) return;
        list.push({ value, label: String((option && option.label) || value) });
      });
      if (!list.length) return;
      let value = String(fallback === undefined || fallback === null ? '' : fallback);
      if (!list.some((option) => option.value === value)) value = list[0].value;
      dims.push({ key: String(key), label: String(label || key), options: list, value });
    };
    (Array.isArray(config.dimensions) ? config.dimensions : []).forEach((dim) => {
      // seed 这类在服务端是「随机 / 自定义」二选一，CLI 的 --seed 只收整数，直传必报错，留给手改参数
      if (!dim || !dim.key || dim.key === 'seed') return;
      // 图片画幅的字符串标签不能直传，下面单独折算成整数枚举
      if (kind === 'image' && dim.key === 'ratio') return;
      const options = (Array.isArray(dim.option_list) ? dim.option_list : []).map((option) => ({
        value: option ? option.value : '',
        label: option ? option.label : '',
      }));
      push(dim.key, dim.label, options, dim.default_value);
    });
    // 视频模型的清晰度 / 画幅是模型级字段（dimensions 里通常只有 seed），折算成维度后才有控件
    const resolution = model && model.resolution;
    if (resolution && Array.isArray(resolution.options)) {
      const options = resolution.options.map((value) => ({ value, label: String(value) }));
      push('resolution', resolution.label || '清晰度', options, resolution.default || combo.resolution);
    }
    const ratio = model && model.ratio;
    const ratioLabels = ratio && ratio.option_labels && typeof ratio.option_labels === 'object' ? ratio.option_labels : {};
    const ratioDim = (Array.isArray(config.dimensions) ? config.dimensions : []).find((dim) => dim && dim.key === 'ratio');
    if (kind === 'image') {
      const options = [];
      if (ratio && Array.isArray(ratio.options) && ratio.options.length) {
        // 整数枚举在模型级字段里，展示名从 option_labels 取（0=adaptive、2=16:9 …）
        ratio.options.forEach((value) => {
          options.push({ value, label: ratioLabels[String(value)] || String(value) });
        });
      } else if (ratioDim && Array.isArray(ratioDim.option_list)) {
        // 整数枚举为空（如 Seedream 5.5）时，只能把 dimensions 里的字符串标签按映射表换算
        ratioDim.option_list.forEach((item) => {
          const key = String((item && (item.value || item.label)) || '').trim();
          const code = CLI_IMAGE_RATIO_CODE[key];
          if (code === undefined || options.some((option) => String(option.value) === String(code))) return;
          options.push({ value: String(code), label: String((item && item.label) || key) });
        });
      }
      // 一项都映射不上时给个必然合法的兜底，不留空下拉
      if (!options.length) options.push({ value: '0', label: '原始比例' });
      // 默认值优先用模型级整数（如 4.5 的 default:2），没有就把 dimensions 的字符串默认值换算过来
      const rawDefault = ratio && ratio.default;
      const intDefault = rawDefault !== undefined && rawDefault !== null && rawDefault !== '' && Number.isFinite(Number(rawDefault))
        ? String(rawDefault)
        : '';
      const fallback = intDefault || CLI_IMAGE_RATIO_CODE[String((ratioDim && ratioDim.default_value) || '')];
      push('ratio', (ratio && ratio.label) || (ratioDim && ratioDim.label) || '画幅比例', options, fallback);
    } else if (ratio && Array.isArray(ratio.options)) {
      // 视频的 --ratio 收字符串（16:9 / 9:16 / adaptive），原样透传
      const options = ratio.options.map((value) => ({
        value,
        label: ratioLabels[String(value)] || CLI_RATIO_LABEL[value] || String(value),
      }));
      push('ratio', ratio.label || '画幅比例', options, ratio.default || combo.ratio);
    }
    const duration = (model && model.duration) || {};
    const min = Number(duration.min) > 0 ? Number(duration.min) : 1;
    const max = Number(duration.max) > 0 ? Number(duration.max) : 60;
    const span = { min, max: Math.max(min, max), value: Number(duration.default) > 0 ? Number(duration.default) : min };
    return { kind, dimensions: dims, duration: span };
  }

  async function cliSchemaFor(kind, model) {
    const cacheKey = kind + '|' + model;
    if (cliParamCache.schemas[cacheKey]) return cliParamCache.schemas[cacheKey];
    const json = await cliJsonRun(`model describe ${cliQuote(model)} --type ${kind}`);
    const schema = cliSchemaOf(json.model || {}, kind);
    cliParamCache.schemas[cacheKey] = schema;
    return schema;
  }

  /** 老节点没有 params：能从 args 里认出来的先认，认不出来用默认值，不报错 */
  function ensureCliParams(node) {
    if (!node.params || typeof node.params !== 'object') {
      const args = String(node.args || '');
      const params = { prompt: '', model: '', dimensions: {}, count: 0, duration: 0 };
      const prompt = args.match(/--prompt\s+"([^"]*)"/);
      if (prompt && prompt[1] && prompt[1].indexOf('{{input}}') < 0) params.prompt = prompt[1];
      const flags = /--([a-z0-9-]+)\s+(?:"([^"]*)"|(\S+))/g;
      let hit = flags.exec(args);
      while (hit) {
        const key = hit[1];
        const value = hit[2] !== undefined ? hit[2] : hit[3];
        if (value && value.indexOf('{{input}}') < 0) {
          if (key === 'model') params.model = value;
          else if (key === 'generate-image-count') params.count = Math.round(Number(value) || 0);
          else if (key === 'duration') params.duration = Math.round(Number(value) || 0);
          else if (key !== 'prompt') params.dimensions[key] = value;
        }
        hit = flags.exec(args);
      }
      node.params = params;
    }
    const params = node.params;
    if (!params.dimensions || typeof params.dimensions !== 'object') params.dimensions = {};
    if (typeof params.prompt !== 'string') params.prompt = '';
    if (typeof params.model !== 'string') params.model = '';
    if (!Number.isFinite(Number(params.count))) params.count = 0;
    if (!Number.isFinite(Number(params.duration))) params.duration = 0;
    return params;
  }

  /** 维度当前值：节点上存过就用存的，否则用 describe 给的默认值 */
  function cliDimValue(node, dim) {
    const stored = node.params && node.params.dimensions ? node.params.dimensions[dim.key] : '';
    const value = stored !== undefined && stored !== null && String(stored) !== '' ? String(stored) : dim.value;
    // 图片画幅只收整数：老节点里存过字符串标签（如 16:9）时按映射表换算，否则命令还会被 CLI 拒绝
    if (cliParamKind(node) === 'image' && dim.key === 'ratio' && value && !/^[0-9]+$/.test(value)) {
      const code = CLI_IMAGE_RATIO_CODE[value];
      if (code !== undefined) return String(code);
    }
    return value;
  }

  /** args 是否还是预设原样（没有任何模型 / 维度 / 数量参数），用于判断能否安全补默认值 */
  function cliArgsUntouched(node) {
    return !/--(model|resolution|ratio|duration|generate-image-count)\b/.test(String(node.args || ''));
  }

  /** 按面板状态重建参数：{{input}} 永远留在命令里，上游文本才有机会覆盖提示词 */
  function cliBuildArgs(node, schema) {
    const kind = cliParamKind(node);
    const params = node.params || {};
    const parts = [kind === 'video' ? 'generate-video' : 'generate-image'];
    const prompt = String(params.prompt || '').trim();
    parts.push('--prompt ' + (prompt ? cliQuote(prompt) : '"{{input}}"'));
    const model = String(params.model || '');
    if (model) parts.push('--model ' + cliQuote(model));
    const dims = (schema && schema.dimensions) || [];
    dims.forEach((dim) => {
      parts.push('--' + dim.key + ' ' + cliQuote(cliDimValue(node, dim)));
    });
    // 描述没拉到时保底：把存下来的维度值原样写回，避免手改一次就把已有参数全丢了
    if (!dims.length) {
      Object.keys(params.dimensions || {}).forEach((key) => {
        if (params.dimensions[key]) parts.push('--' + key + ' ' + cliQuote(params.dimensions[key]));
      });
    }
    if (kind === 'image') {
      const count = Math.round(Number(params.count) || 0);
      if (count > 0) parts.push('--generate-image-count ' + Math.min(4, Math.max(1, count)));
    } else {
      const duration = Math.round(Number(params.duration) || 0);
      if (duration > 0) parts.push('--duration ' + duration);
    }
    node.args = parts.join(' ');
    return node.args;
  }

  function cliRow(label, control) {
    const row = document.createElement('div');
    row.className = 'cv-cli-row';
    const tag = document.createElement('label');
    tag.textContent = label;
    row.append(tag, control);
    return row;
  }

  /** 出图 / 出视频节点的参数面板：改控件即写回 node.params 并重建 args */
  function renderCliParams(node, onArgsChanged) {
    const kind = cliParamKind(node);
    const params = ensureCliParams(node);
    const extraKey = kind === 'image' ? 'generate-image-count' : 'duration';

    const wrap = document.createElement('div');
    wrap.className = 'cv-cli-params';
    wrap.addEventListener('mousedown', (event) => event.stopPropagation());

    const prompt = document.createElement('textarea');
    prompt.className = 'cv-cli-field cv-cli-prompt';
    prompt.rows = 2;
    prompt.placeholder = '提示词；连了上游文本节点时以上游为准';
    prompt.title = '留空则写 {{input}}，由上游文本节点覆盖';
    prompt.value = params.prompt || '';
    const promptRow = document.createElement('div');
    promptRow.className = 'cv-cli-row is-col';
    const promptLabel = document.createElement('label');
    promptLabel.textContent = '提示词';
    promptRow.append(promptLabel, prompt);

    const model = document.createElement('select');
    model.className = 'cv-cli-field';
    model.title = '模型';
    const dimsHost = document.createElement('div');
    dimsHost.className = 'cv-cli-dims';
    const extraHost = document.createElement('div');
    extraHost.className = 'cv-cli-dims';
    const note = document.createElement('div');
    note.className = 'cv-cli-note';

    wrap.append(promptRow, cliRow('模型', model), dimsHost, extraHost, note);

    const state = { models: cliParamCache.models[kind] || null, schema: null, error: '', loading: false };

    const commit = (snapshot) => {
      cliBuildArgs(node, state.schema);
      if (typeof onArgsChanged === 'function') onArgsChanged(node.args);
      if (snapshot) pushHistory();
      scheduleSave();
    };

    const paintModel = () => {
      const models = (state.models && state.models.length ? state.models : CLI_FALLBACK_MODELS[kind] || []).slice();
      if (params.model && !models.some((item) => item.value === params.model)) {
        models.unshift({ value: params.model, label: params.model });
      }
      // 下拉框必须有一个真实选中项：模型留空时先把第一项记进 params，但不动 args
      if (!params.model && models.length) params.model = models[0].value;
      model.textContent = '';
      models.forEach((item) => {
        const option = document.createElement('option');
        option.value = item.value;
        option.textContent = item.label;
        model.appendChild(option);
      });
      model.value = params.model;
      model.disabled = !models.length;
    };

    const paintDims = () => {
      dimsHost.textContent = '';
      const dims = (state.schema && state.schema.dimensions) || [];
      dims.forEach((dim) => {
        const select = document.createElement('select');
        select.className = 'cv-cli-field';
        select.title = dim.label;
        dim.options.forEach((option) => {
          const item = document.createElement('option');
          item.value = option.value;
          item.textContent = option.label;
          select.appendChild(item);
        });
        const current = cliDimValue(node, dim);
        // 存的旧值可能不在当前模型的候选里（换过模型 / 老节点手写），补一条让它如实显示
        if (!dim.options.some((option) => option.value === current)) {
          const extra = document.createElement('option');
          extra.value = current;
          extra.textContent = CLI_RATIO_LABEL[current] || current;
          select.insertBefore(extra, select.firstChild);
        }
        select.value = current;
        select.onchange = () => {
          params.dimensions[dim.key] = select.value;
          commit(true);
        };
        dimsHost.appendChild(cliRow(dim.label, select));
      });
      if (!dims.length) {
        const holder = document.createElement('select');
        holder.className = 'cv-cli-field';
        holder.disabled = true;
        const option = document.createElement('option');
        option.textContent = state.loading ? '加载中…' : '无额外参数';
        holder.appendChild(option);
        dimsHost.appendChild(cliRow('参数', holder));
      }
    };

    const paintExtra = () => {
      extraHost.textContent = '';
      const dims = (state.schema && state.schema.dimensions) || [];
      // describe 已经给了同 key 的维度就不重复渲染，避免两套控件抢同一个 flag
      if (dims.some((dim) => dim.key === extraKey)) return;
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'cv-cli-field';
      input.step = '1';
      input.addEventListener('mousedown', (event) => event.stopPropagation());
      if (kind === 'image') {
        input.min = '1';
        input.max = '4';
        params.count = Math.min(4, Math.max(1, Math.round(Number(params.count) || 1)));
        input.value = String(params.count);
        input.title = '出图张数 1–4';
        input.oninput = () => {
          params.count = Math.min(4, Math.max(1, Math.round(Number(input.value) || 1)));
          commit(true);
        };
        extraHost.appendChild(cliRow('张数', input));
      } else {
        const span = (state.schema && state.schema.duration) || { min: 1, max: 60, value: 10 };
        params.duration = Math.min(span.max, Math.max(span.min, Math.round(Number(params.duration) || span.value || span.min)));
        input.min = String(span.min);
        input.max = String(span.max);
        input.value = String(params.duration);
        input.title = `视频时长 ${span.min}–${span.max} 秒`;
        input.oninput = () => {
          const raw = Math.round(Number(input.value) || 0) || span.min;
          params.duration = Math.min(span.max, Math.max(span.min, raw));
          commit(true);
        };
        extraHost.appendChild(cliRow('时长(秒)', input));
      }
    };

    /* 加载提示带秒数：首次拉模型与参数可能持续数秒，
       只写「正在读取…」容易被当成卡死，计时器每秒刷新一次给出进展感 */
    let noteTimer = null;
    let noteStart = 0;
    const stopNoteTimer = () => {
      if (!noteTimer) return;
      clearInterval(noteTimer);
      noteTimer = null;
    };
    const paintNote = () => {
      const loading = !state.error && state.loading;
      if (!loading) {
        stopNoteTimer();
        note.textContent = state.error || '';
      } else {
        if (!noteTimer) {
          noteStart = Date.now();
          noteTimer = setInterval(paintNote, 400);
        }
        const seconds = Math.floor((Date.now() - noteStart) / 1000);
        note.textContent = seconds >= 1 ? `正在读取模型与参数…（已 ${seconds} 秒）` : '正在读取模型与参数…';
      }
      note.classList.toggle('is-error', Boolean(state.error));
      note.style.display = note.textContent ? '' : 'none';
    };

    const paintAll = () => {
      paintModel();
      paintDims();
      paintExtra();
      paintNote();
    };

    /** fresh=true 表示换了模型：旧模型的维度值作废，描述要重新拉 */
    const load = async (fresh) => {
      state.loading = fresh || !cliParamCache.models[kind];
      if (fresh) {
        state.schema = null;
        params.dimensions = {};
        state.error = '';
      }
      paintAll();
      try {
        const models = await cliModelsOf(kind);
        state.models = models;
        if (!params.model || !models.some((item) => item.value === params.model)) params.model = models[0].value;
      } catch (error) {
        state.error = `模型列表拉取失败：${cliErrorText(error)}（已回落到内置常用项）`;
        state.models = CLI_FALLBACK_MODELS[kind] || [];
        if (!params.model && state.models.length) params.model = state.models[0].value;
      }
      try {
        state.schema = params.model ? await cliSchemaFor(kind, params.model) : null;
      } catch (error) {
        state.schema = null;
        state.error = (state.error ? state.error + '；' : '') + `模型参数拉取失败：${cliErrorText(error)}`;
      }
      state.loading = false;
      paintAll();
      if (params.model && (adopted || fresh)) commit(false);
    };

    /** 拉数据不允许把异常漏到控制台：失败就落到面板小字上 */
    const reload = (fresh) => {
      void load(fresh).catch((error) => {
        state.loading = false;
        state.error = cliErrorText(error);
        paintAll();
      });
    };

    prompt.addEventListener('mousedown', (event) => event.stopPropagation());
    prompt.addEventListener('input', () => {
      params.prompt = prompt.value;
      commit(false);
    });
    model.onchange = () => {
      params.model = model.value;
      reload(true);
    };

    // 节点还没有任何面板状态、args 也还是预设原样时，才在第一轮拉取后把默认值写进命令
    const adopted = !params.model && cliArgsUntouched(node);
    paintAll();
    reload(false);
    return wrap;
  }

  /** 运行 CLI 节点：输出流式写回节点（节流重绘），结束按退出码置状态 */
  async function runCliNode(node) {
    if (!node || node.type !== 'cli' || node.status === 'running') return;
    if (!api || !api.cli) {
      toast('当前环境不支持外部命令调用');
      return;
    }
    const raw = String(node.args || '');
    if (!raw.trim()) {
      toast('先在节点里填写参数');
      return;
    }
    const input = upstreamCliInput(node);
    // tokenizeArgs 不支持 \" 转义，上游文本里的双引号换成全角，否则参数会被拆断
    const args = raw.split('{{input}}').join(input.replace(/"/g, '“'));
    node.status = 'running';
    node.output = '';
    node.exitCode = null;
    renderAll();
    let off = null;
    let lastPaint = 0;
    try {
      off = api.cli.onChange((payload) => {
        if (!payload || payload.kind !== 'output' || !payload.chunk) return;
        node.output = (node.output + String(payload.chunk)).slice(-20000);
        // 大输出时每片都重绘会卡住画布，按时间节流
        if (Date.now() - lastPaint > 150) {
          lastPaint = Date.now();
          renderAll();
        }
      });
    } catch {
      off = null;
    }
    try {
      const res = await api.cli.run({
        command: node.command || '',
        args,
        cwd: node.cwd || '',
        timeoutMs: Number(node.timeoutMs) || 120000,
      });
      node.status = res && res.ok ? 'ok' : 'error';
      node.exitCode = res && typeof res.code === 'number' ? res.code : null;
      if (!node.output && res && res.stdout) node.output = String(res.stdout).slice(-20000);
      if (res && res.stderr && node.status === 'error') node.output = (node.output + '\n' + String(res.stderr)).slice(-20000);
      if (res && res.truncated) node.output += '\n（输出过长已截断）';
      // 出图 / 出视频提交成功后，按 run_id 轮询成片并回填到预览区
      if (node.status === 'ok') scheduleCliMediaPoll(node);
    } catch (error) {
      node.status = 'error';
      node.output = (node.output + '\n' + String((error && error.message) || error)).slice(-20000);
    } finally {
      node.lastRunAt = Date.now();
      try {
        off && off();
      } catch {
        /* 已解绑 */
      }
      renderAll();
      save();
    }
  }

  /** 新建 CLI 节点：预设决定标题与默认参数，落点交给空闲位置，避免叠在已有节点上 */
  function createCliNode(preset, x, y) {
    if (!projectId()) {
      toast('先打开或新建一个项目');
      return null;
    }
    const meta = CLI_PRESETS[preset] || CLI_PRESETS.custom;
    const spot = typeof x === 'number' && typeof y === 'number' ? { x, y } : freeSpot(340, 240);
    return addNode({
      id: uuid(),
      type: 'cli',
      title: meta.title,
      preset: preset || 'custom',
      command: '',
      args: meta.args,
      cwd: '',
      timeoutMs: 120000,
      status: 'idle',
      output: '',
      exitCode: null,
      lastRunAt: 0,
      x: spot.x,
      y: spot.y,
      w: 340,
    });
  }

  function renderNode(node) {
    const el = document.createElement('div');
    el.className = 'cv-node';
    el.dataset.id = node.id;
    el.style.left = node.x + 'px';
    el.style.top = node.y + 'px';
    el.style.width = (node.w || (node.type === 'video' ? 520 : (node.type === 'cli' ? 340 : (node.type === 'image' || node.type === 'text' ? 280 : 260)))) + 'px';
    el.style.zIndex = String(node.z || 1);
    if (!isNodeVisible(node)) el.style.display = 'none';
    if (node.type === 'image') el.classList.add('cv-image-node');
    if (node.type === 'text') el.classList.add('cv-text-node');
    if (node.type === 'video') el.classList.add('cv-video-node');
    // 3D-BOX 卡片自带标题行，隐藏通用节点头避免「3D-BOX」重复三遍
    if (node.type === 'box3d') el.classList.add('cv-box3d-node');
    if (node.type === 'cli') el.classList.add('cv-cli-node');
    if (node.type === 'image' || node.type === 'video') applyNodeCamera(el, node);
    if (node.locked) el.classList.add('locked');

    const head = document.createElement('div');
    head.className = 'hd';
    // 统一标题行：类型图标 + 名称（类型角标保留 DOM，视觉上隐藏）
    head.innerHTML = '<span class="cv-hd-ic" aria-hidden="true"></span><span class="ty"></span><span class="nm"></span>';
    head.querySelector('.cv-hd-ic').textContent = CV_HD_ICON[node.type] || '◆';
    head.querySelector('.ty').textContent = typeLabel(node.type);
    const imageIndex = node.type === 'image' ? cv.nodes.filter((item) => item.type === 'image').indexOf(node) + 1 : 0;
    const textIndex = node.type === 'text' ? cv.nodes.filter((item) => item.type === 'text').indexOf(node) + 1 : 0;
    const videoIndex = node.type === 'video' ? cv.nodes.filter((item) => item.type === 'video').indexOf(node) + 1 : 0;
    head.querySelector('.nm').textContent =
      node.title || (node.type === 'subject' ? node.name || '主体' : (node.type === 'image' ? `图片节点 ${imageIndex}` : (node.type === 'text' ? `文本节点 ${textIndex}` : (node.type === 'video' ? `视频节点 ${videoIndex}` : typeLabel(node.type)))));
    el.appendChild(head);
    (node.tags || []).forEach((tag) => {
      const chip = document.createElement('span');
      chip.className = 'hd-tagc';
      chip.textContent = tag;
      head.appendChild(chip);
    });
    const tagBtn = document.createElement('button');
    tagBtn.className = 'hd-tagbtn';
    tagBtn.textContent = '＋';
    tagBtn.title = '添加标签';
    tagBtn.onclick = (e) => {
      e.stopPropagation();
      addTag(node);
    };
    head.appendChild(tagBtn);
    if (node.locked) {
      const lock = document.createElement('span');
      lock.className = 'hd-lock';
      lock.textContent = '🔒';
      lock.title = '节点已锁定';
      head.appendChild(lock);
    }

    if (node.type === 'cli') {
      const body = document.createElement('div');
      body.className = 'cv-cli-body';

      const bar = document.createElement('div');
      bar.className = 'cv-cli-bar';
      const dot = document.createElement('span');
      dot.className = 'cv-cli-dot is-' + (node.status || 'idle');
      const state = document.createElement('span');
      state.className = 'cv-cli-state';
      state.textContent = (CLI_STATUS_TEXT[node.status] || '待运行')
        + (node.exitCode === null || node.exitCode === undefined ? '' : ` · 退出码 ${node.exitCode}`);
      const runBtn = document.createElement('button');
      runBtn.className = 'cv-cli-run';
      runBtn.textContent = node.status === 'running' ? '运行中…' : '运行';
      runBtn.disabled = node.status === 'running';
      runBtn.onclick = (event) => {
        event.stopPropagation();
        runCliNode(node);
      };
      bar.append(dot, state, runBtn);
      body.appendChild(bar);

      // 出图 / 出视频预设给结构化参数面板（在命令 / 参数输入框之上）；改控件即重建 node.args
      let argsInput = null;
      if (cliParamKind(node)) {
        body.appendChild(renderCliParams(node, (args) => {
          if (argsInput) argsInput.value = args;
        }));
      }

      // 参数直接内联编辑：改动即写回，不额外弹窗；命令留空表示走小云雀 CLI
      const cmdInput = document.createElement('input');
      cmdInput.className = 'cv-cli-field';
      cmdInput.value = node.command || '';
      cmdInput.placeholder = '命令（留空＝小云雀 CLI）';
      cmdInput.onchange = () => {
        node.command = cmdInput.value.trim();
        save();
      };
      argsInput = document.createElement('input');
      argsInput.className = 'cv-cli-field';
      argsInput.value = node.args || '';
      argsInput.placeholder = '参数，{{input}} 替换为上游文本';
      argsInput.onchange = () => {
        node.args = argsInput.value;
        save();
      };
      body.append(cmdInput, argsInput);

      // 成片预览：图片直接显示，视频给出首帧并可播放；还没出片时说明正在自动刷新
      const cliHasRun = cliRunIdsOf(node);
      if (node.media || node.mediaPending || cliHasRun) {
        const blog = document.createElement('div');
        blog.className = 'cv-cli-media';
        const src = node.media ? cliMediaSrc(node.media.path || node.media.url) : '';
        if (src) {
          if (node.media.kind === 'video') {
            const video = document.createElement('video');
            video.src = src;
            video.controls = true;
            video.muted = true;
            video.playsInline = true;
            video.preload = 'metadata';
            // 只靠 preload 常常停在黑底，定位到 0.05s 让浏览器渲染出首帧
            video.addEventListener('loadedmetadata', () => {
              try {
                if (video.duration) video.currentTime = 0.05;
              } catch {
                /* 元数据异常时保持默认首帧 */
              }
            });
            blog.appendChild(video);
          } else {
            const img = document.createElement('img');
            img.src = src;
            img.alt = '小云雀生成结果';
            blog.appendChild(img);
          }
        }
        const line = document.createElement('div');
        line.className = 'cv-cli-media-bar';
        const label = document.createElement('span');
        label.className = 'grow';
        label.textContent = node.media
          ? (node.media.kind === 'video' ? '成片已就绪（可播放）' : '图片已生成')
          : (node.mediaPending ? '等待服务端出片，自动刷新中…' : '已提交，可查询成片');
        const grab = document.createElement('button');
        grab.textContent = node.media ? '刷新' : '查询成片';
        grab.onclick = async (event) => {
          event.stopPropagation();
          try {
            await refreshCliMedia(node);
          } catch (error) {
            toast(`查询成片失败：${cliErrorText(error)}`);
          }
        };
        line.append(label, grab);
        blog.appendChild(line);
        body.appendChild(blog);
      }

      const out = document.createElement('pre');
      out.className = 'cv-cli-out';
      out.textContent = node.output || '（尚未运行）';
      body.appendChild(out);
      el.appendChild(body);
    }

    if (node.type === 'script') {
      const foot = document.createElement('div');
      foot.className = 'cv-foot';
      const ta = document.createElement('textarea');
      ta.className = 'cv-ta';
      ta.rows = 8;
      ta.style.minHeight = '150px';
      ta.placeholder = '每行一个镜头或段落';
      ta.value = node.text || '';
      const count = document.createElement('span');
      count.style.cssText = 'font-size:10.5px;color:var(--muted);margin-right:auto';
      const updateCount = () => {
        const lines = ta.value.split(/\r?\n/).filter((line) => line.trim()).length;
        count.textContent = `${lines} 个镜头`;
      };
      updateCount();
      ta.addEventListener('input', () => {
        node.text = ta.value;
        updateCount();
        scheduleSave();
        clearTimeout(cv.textTimer);
        cv.textTimer = setTimeout(pushHistory, 1200);
      });
      ta.addEventListener('mousedown', (e) => e.stopPropagation());
      const bar = document.createElement('div');
      bar.className = 'cv-row';
      const run = document.createElement('button');
      run.className = 'cv-mini primary';
      run.textContent = '生成分镜组';
      run.onclick = (e) => {
        e.stopPropagation();
        createStoryboardFromScript(node);
      };
      const setter = document.createElement('button');
      setter.className = 'cv-mini';
      setter.textContent = '设定器';
      setter.title = '打开剧本设定器：题材 / 基调 / 时长 / 角色 / 禁忌';
      setter.onclick = (e) => {
        e.stopPropagation();
        openScriptSet(node);
      };
      bar.append(count, setter, run);
      foot.append(ta, bar);
      el.appendChild(foot);
    } else if (node.type === 'text') {
      const preview = document.createElement('div');
      preview.className = 'cv-text-preview';
      paintTextNodePreview(node, preview);
      el.appendChild(preview);
    } else if (node.type === 'video') {
      el.appendChild(videoNodePreview(node, el));
    } else if (node.type === 'audio') {
      const audio = document.createElement('audio');
      audio.src = node.src;
      audio.controls = true;
      el.appendChild(audio);
    } else if (node.type === 'table') {
      const tb = document.createElement('div');
      tb.className = 'ph';
      tb.textContent = node.text || '表格节点：可承载结构化数据';
      el.appendChild(tb);
    } else if (node.type === 'director') {
      ensureDirectorCameras(node);
      const badge = document.createElement('div');
      badge.className = 'cv-cam-badge';
      const summary = document.createElement('div');
      summary.className = 'txt';
      summary.style.minHeight = '52px';
      const cam = activeCameraOf(node);
      const total = (node.cameras || []).length;
      badge.textContent = cam ? `● 机位 ${camIndex(node, cam)}/${total} · ${cam.name}${cam.primary ? ' · 主用' : ''}` : '○ 未设机位';
      summary.textContent = directorCameraText(node);
      const note = document.createElement('div');
      note.style.cssText = 'padding:0 10px 8px;font-size:10.5px;line-height:1.55;color:var(--muted)';
      note.textContent = '多机位导播台：机位可增删改与切换，按机位出图走图生图';
      const foot = document.createElement('div');
      foot.className = 'cv-foot';
      const row = document.createElement('div');
      row.className = 'cv-row';
      const open = document.createElement('button');
      open.className = 'cv-mini';
      open.style.marginLeft = '0';
      open.textContent = '打开导播台';
      open.onclick = (e) => {
        e.stopPropagation();
        openDirector3D(node);
      };
      const box = document.createElement('button');
      box.className = 'cv-mini primary';
      box.textContent = '3D-BOX';
      box.title = '在三维空间盒里查看该节点与当前机位视锥';
      box.onclick = (e) => {
        e.stopPropagation();
        selectOnly(node.id);
        open3D();
      };
      row.append(open, box);
      foot.appendChild(row);
      el.append(badge, summary, note, foot);
    } else if (node.type === 'box3d') {
      el.appendChild(box3dNodeBody(node));
    } else if (node.type === 'subject' && !node.src) {
      const hint = document.createElement('div');
      hint.className = 'ph';
      hint.textContent = node.anchor ? node.anchor.slice(0, 46) : '主体节点：填外貌锚点或选参考图';
      el.appendChild(hint);
    } else if (node.src) {
      const img = document.createElement('img');
      if (node.type === 'image') img.className = 'cv-img-preview';
      img.src = node.src;
      // 大画布上几十张图同时解码就是首帧卡顿的来源；懒加载后只解码视口附近的
      img.loading = 'lazy';
      img.draggable = false;
      img.onload = () => {
        cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
        drawEdges();
        updateSelbar();
      };
      el.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = node.type === 'image' ? 'ph cv-img-preview' : 'ph';
      ph.textContent = node.type === 'image' ? '上传或输入提示词生成' : '待生成';
      el.appendChild(ph);
    }

    const pin = document.createElement('div');
    pin.className = 'cv-port in';
    const pout = document.createElement('div');
    pout.className = 'cv-port out';
    if (node.type === 'image' || node.type === 'text' || node.type === 'video') {
      pin.textContent = '+';
      pout.textContent = '+';
      pin.title = '输入连接点';
      pout.title = '拖出连线';
    }
    // 3D-BOX 与 LibTV 一致：0 输入 / 1 输出（输出为封面图），不画输入端口
    const onlyOut = node.type === 'box3d';
    if (onlyOut) {
      pout.textContent = '+';
      pout.title = '拖出封面图';
    }
    const grip = document.createElement('div');
    grip.className = 'resize';
    el.append(...(onlyOut ? [pout, grip] : [pin, pout, grip]));

    if (node.type === 'image' || node.type === 'subject') {
      const foot = document.createElement('div');
      foot.className = 'cv-foot';
      if (node.type === 'subject') {
        const name = document.createElement('input');
        name.className = 'cv-inp';
        name.placeholder = '主体名称（角色 / 场景 / 道具）';
        name.value = node.name || '';
        name.addEventListener('input', () => {
          node.name = name.value;
          const nm = el.querySelector('.hd .nm');
          if (nm) nm.textContent = name.value || '主体';
          markDirty();
        });
        name.addEventListener('mousedown', (e) => e.stopPropagation());
        const anchor = document.createElement('textarea');
        anchor.className = 'cv-ta';
        anchor.rows = 2;
        anchor.placeholder = '外貌锚点：短发、黑风衣、左眉疤、35 岁…';
        anchor.value = node.anchor || '';
        anchor.addEventListener('input', () => {
          node.anchor = anchor.value;
          markDirty();
        });
        anchor.addEventListener('mousedown', (e) => e.stopPropagation());
        const pick = document.createElement('button');
        pick.className = 'cv-mini';
        pick.textContent = node.src ? '换参考图' : '选参考图';
        pick.onclick = async (e) => {
          e.stopPropagation();
          await pickSubjectRef(node, el);
          pick.textContent = '换参考图';
        };
        const stage = document.createElement('button');
        stage.className = 'cv-mini';
        stage.textContent = '造型台';
        stage.title = '打开角色造型室：换装 / 四视角 / 三视图';
        stage.onclick = (e) => {
          e.stopPropagation();
          openCharPanel(node);
        };
        foot.append(name, anchor, pick, stage);
        el.appendChild(foot);
      }
    }

    const tools = document.createElement('div');
    tools.className = 'cv-tools';
    const tool = (label, title, fn) => {
      const btn = document.createElement('button');
      btn.className = 'cv-tool';
      btn.textContent = label;
      btn.title = title;
      btn.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      return btn;
    };
    tools.append(
      tool('⧉', '复制节点', () => {
        selectOnly(node.id);
        duplicateSelected();
      }),
      tool('⤓', '在文件夹中定位', () => {
        if (node.src) api.open('path', node.src);
        else toast('这个节点还没有文件');
      }),
      tool('✕', '删除节点', () => removeNode(node)),
    );
    el.appendChild(tools);

    head.addEventListener('mousedown', (e) => startDrag(e, node, el));
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('.cv-port') || e.target.classList.contains('resize')) return;
      if (e.target.isContentEditable || e.target.tagName === 'VIDEO') return;
      onNodeMouseDown(e, node);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!cv.sel.has(node.id)) selectOnly(node.id);
      openMenu(e.clientX, e.clientY);
    });
    pout.addEventListener('mousedown', (e) => startConnect(e, node));
    grip.addEventListener('mousedown', (e) => startResize(e, node, el));
    return el;
  }

  /* ── 图片 / 视频生成器节点 ── */
  function hasImageKey() {
    return !!(typeof state !== 'undefined' && state.info && state.info.hasImageKey);
  }

  function generatorSelect(values, current, suffix) {
    const select = document.createElement('select');
    select.className = 'cv-sel';
    values.forEach((value) => {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = String(value) + (suffix || '');
      select.appendChild(option);
    });
    select.value = String(current);
    return select;
  }

  function bindGeneratorInput(input, node, key) {
    input.addEventListener('input', () => {
      node[key] = input.value;
      scheduleSave();
      clearTimeout(cv.textTimer);
      cv.textTimer = setTimeout(pushHistory, 1200);
    });
  }

  function generatorEditor() {
    const foot = document.createElement('div');
    foot.className = 'cv-foot';
    foot.addEventListener('mousedown', (e) => {
      if (e.target.closest('textarea,input,select,button')) e.stopPropagation();
    });
    return foot;
  }

  const IMAGE_NODE_PRESETS = [
    {
      key: 'style',
      label: '风格',
      options: [
        { id: '', name: '无', affix: '' },
        { id: 'classical-xianxia', name: '古典仙侠风', affix: '古典仙侠风，东方仙境，飘逸衣袂，云雾山峦，柔和霞光，唯美工笔质感', thumbPrompt: 'Classical Chinese xianxia fantasy, an elegant sword immortal in flowing robes above misty mountains, glowing sunset clouds, refined gongbi painting details, cinematic square thumbnail, no text' },
        { id: 'wuxia-jianghu', name: '武侠江湖风', affix: '武侠江湖风，侠客意象，劲装衣袂，竹林细雨，凌厉动作，东方水墨光影', thumbPrompt: 'Chinese wuxia jianghu, a lone swordsman in a bamboo forest after rain, flowing clothes, dynamic pose, ink wash atmosphere with cinematic light, square thumbnail, no text' },
        { id: 'new-chinese-aesthetic', name: '新中式美学风', affix: '新中式美学风，现代东方空间，简洁线条，木质与玉石材质，留白雅致，含蓄高级', thumbPrompt: 'Contemporary new Chinese aesthetics, minimal oriental interior with wood jade and stone, elegant negative space, soft natural light, refined editorial photography, square thumbnail, no text' },
        { id: 'republican-spy', name: '民国谍战风', affix: '民国谍战风，二十世纪旧都场景，复古西装与旗袍，暗号悬念，低调布光，冷峻胶片质感', thumbPrompt: 'Republican era Chinese espionage thriller, 1930s Shanghai alley, tailored suit and qipao, secretive mood, low key lighting, cold cinematic film grain, square thumbnail, no text' },
        { id: 'hongkong-retro', name: '港风复古风', affix: '港风复古风，霓虹街景，浓郁红绿撞色，怀旧胶片颗粒，潮湿夜色，香港电影质感', thumbPrompt: 'Retro Hong Kong cinema, humid neon night street, rich red and green colors, nostalgic film grain, moody portrait, 1990s movie still, square thumbnail, no text' },
        { id: 'period-nostalgia', name: '年代怀旧风', affix: '年代怀旧风，旧时光生活场景，温暖褪色色彩，质朴服装道具，柔和胶片颗粒，烟火气', thumbPrompt: 'Nostalgic Chinese period life, warm faded colors, vintage household objects and clothing, soft sunlight, authentic everyday atmosphere, analog film photograph, square thumbnail, no text' },
        { id: 'urban-suspense', name: '都市悬疑风', affix: '都市悬疑风，现代城市夜色，冷峻蓝灰色调，雨痕玻璃，压迫感光影，悬念叙事', thumbPrompt: 'Modern urban suspense, rainy glass and city towers at night, blue gray palette, dramatic shadows, mysterious lone figure, cinematic thriller still, square thumbnail, no text' },
        { id: 'chinese-folk-horror', name: '中式民俗怪谈风', affix: '中式民俗怪谈风，古老村落，纸扎与红灯笼，民俗仪式，阴郁雾气，克制诡异氛围', thumbPrompt: 'Chinese folk horror and supernatural tale, remote old village, red lanterns and ritual paper effigies, oppressive mist, restrained eerie atmosphere, cinematic square thumbnail, no text' },
        { id: 'forest-wedding', name: '森系婚礼风', affix: '森系婚礼风，林间自然光，白纱与绿植，轻柔花朵，通透空气感，浪漫清新色调', thumbPrompt: 'Romantic forest wedding, flowing white veil among lush greenery, delicate flowers, soft sunbeams, airy natural colors, editorial photography, square thumbnail, no text' },
        { id: 'post-apocalyptic', name: '末日废土风', affix: '末日废土风，荒芜城市遗迹，风沙与锈蚀，低饱和土色，破败机械，苍凉史诗光影', thumbPrompt: 'Post apocalyptic wasteland, ruined city and weathered machinery, dust storm, rust and muted earth colors, lonely survivor, epic desolate light, square thumbnail, no text' },
        { id: 'animation-3d', name: '3D 动画风', affix: '3D 动画风，精细三维角色，柔和圆润造型，丰富材质，电影级全局光照，鲜活表情', thumbPrompt: 'High quality 3D animated film still, expressive stylized character, rounded appealing shapes, detailed materials, cinematic global illumination, vibrant storytelling, square thumbnail, no text' },
        { id: 'guofeng-2d', name: '2D 国风动画风', affix: '2D 国风动画风，手绘线条，东方传统纹样，水墨设色，平面装饰性，灵动叙事画面', thumbPrompt: '2D Chinese guofeng animation, hand drawn linework, traditional ornaments, ink wash colors, decorative flat composition, expressive cinematic storytelling, square thumbnail, no text' },
        { id: 'cinematic', name: '电影感', affix: '电影感，电影级光影与色调，明确主体层次，戏剧化明暗，细腻胶片颗粒，宽银幕质感', thumbPrompt: 'Cinematic movie still, powerful subject, dramatic rim light, layered atmosphere, nuanced color grading, subtle film grain, anamorphic lens character, square thumbnail, no text' },
        { id: 'realistic', name: '写实', affix: '写实风格，真实材质与自然肤色，符合物理规律的光照，丰富细节，自然景深，高保真摄影', thumbPrompt: 'Photorealistic editorial photograph, realistic materials and natural skin, physically accurate lighting, intricate details, natural depth of field, high fidelity, square thumbnail, no text' },
        { id: 'anime', name: '动漫', affix: '动漫风格，精致日系赛璐璐上色，清晰线稿，鲜活表情，通透色彩，动画电影光影', thumbPrompt: 'Polished Japanese anime film still, refined cel shading, clean line art, expressive character, luminous colors, detailed background, cinematic lighting, square thumbnail, no text' },
        { id: 'cyberpunk', name: '赛博朋克', affix: '赛博朋克风格，未来都市，赛博霓虹，全息投影，机械义体，雨夜反射，高科技低生活氛围', thumbPrompt: 'Cyberpunk future metropolis, neon signs and holograms, augmented figure, rainy reflective street, high tech low life atmosphere, cinematic detail, square thumbnail, no text' },
      ],
    },
    {
      key: 'color',
      label: '配色',
      options: [
        { id: '', name: '默认', affix: '', colors: ['#3a3a3a', '#606060', '#8a8a8a', '#b5b5b5'] },
        { id: 'warm', name: '暖色', affix: '暖色调，金橙与陶土红为主，柔和温暖光线，色彩层次协调', colors: ['#5c2925', '#a74a32', '#df7b45', '#f2b768', '#ffe0a3'], thumbPrompt: 'Warm color palette scene, golden orange and terracotta tones, cozy sunlit interior, soft warm light, square thumbnail, no text' },
        { id: 'cool', name: '冷色', affix: '冷色调，青蓝与蓝灰色为主，清透冷静光线，明暗层次柔和', colors: ['#172b4d', '#27547d', '#3988ae', '#79bdd0', '#c3e4e8'], thumbPrompt: 'Cool color palette scene, teal blue and blue gray tones, clear calm light, misty morning city, square thumbnail, no text' },
        { id: 'mono', name: '黑白', affix: '黑白配色，高反差影调，细腻灰阶，明暗层次丰富，经典黑白摄影质感', colors: ['#111111', '#414141', '#787878', '#b8b8b8', '#f0f0f0'], thumbPrompt: 'Black and white photography, high contrast monochrome scene, rich grayscale detail, dramatic light and shadow, square thumbnail, no text' },
        { id: 'saturated', name: '高饱和', affix: '高饱和配色，鲜明浓郁色彩，大胆撞色，清晰色彩分区，视觉冲击力强', colors: ['#f22d4b', '#ff8b19', '#f3dc28', '#19b978', '#4056df'], thumbPrompt: 'Vivid high saturation colors, bold contrasting color blocks, vibrant street scene, strong visual impact, square thumbnail, no text' },
        { id: 'film', name: '复古胶片', affix: '复古胶片配色，褪色暖黄与青绿色，低对比阴影，细腻颗粒，怀旧印刷质感', colors: ['#574839', '#9a704c', '#d0a96e', '#788879', '#b7c0a4'], thumbPrompt: 'Retro film color palette, faded warm yellow and teal green, low contrast shadows, nostalgic printed photo, fine grain, square thumbnail, no text' },
        { id: 'morandi', name: '莫兰迪', affix: '莫兰迪配色，低饱和灰调，雾粉灰蓝与豆绿色，柔和静谧，高级克制', colors: ['#8c7f82', '#b19a96', '#c5b7a6', '#939f98', '#8799a5'], thumbPrompt: 'Morandi color palette still life, muted gray pink blue and bean green, soft quiet light, elegant restrained tones, square thumbnail, no text' },
        { id: 'neon', name: '赛博霓虹', affix: '赛博霓虹配色，电光蓝紫与荧光玫红，深色基底，高亮发光边缘，强烈夜光对比', colors: ['#17152f', '#45258f', '#7838db', '#ef3fc1', '#25d9ec'], thumbPrompt: 'Cyber neon color palette, electric blue purple and fluorescent magenta on dark base, glowing edges, night contrast, square thumbnail, no text' },
        { id: 'fresh', name: '清新', affix: '清新配色，薄荷绿与浅天蓝，明亮通透，高明度低饱和，轻盈自然空气感', colors: ['#5f9f92', '#93c8ae', '#c4e2c2', '#a9d6e5', '#eef6df'], thumbPrompt: 'Fresh color palette, mint green and light sky blue, bright airy scene, high key low saturation, natural light, square thumbnail, no text' },
      ],
    },
    {
      key: 'comp',
      label: '构图',
      options: [
        { id: '', name: '默认', affix: '', diagram: 'default' },
        { id: 'closeup', name: '特写', affix: '特写构图，主体面部或关键细节充满画面，背景简洁虚化，情绪表达清晰', diagram: 'closeup', thumbPrompt: 'Close-up composition example, a face or key detail filling the frame, soft blurred background, clear emotion, square thumbnail, no text' },
        { id: 'medium', name: '中景', affix: '中景构图，主体半身入镜，兼顾人物动作与环境信息，视觉重心明确', diagram: 'medium', thumbPrompt: 'Medium shot composition example, person half body with surrounding environment, clear visual focus, square thumbnail, no text' },
        { id: 'wide', name: '远景', affix: '远景构图，广阔环境占据主要画面，主体比例较小，空间层次完整，氛围开阔', diagram: 'wide', thumbPrompt: 'Wide shot composition example, vast landscape with small subject, complete spatial layers, open atmosphere, square thumbnail, no text' },
        { id: 'symmetry', name: '对称', affix: '对称构图，沿中央轴线均衡排布，左右呼应，画面稳定庄重，秩序感明确', diagram: 'symmetry', thumbPrompt: 'Symmetrical composition example, balanced architecture along central axis, left and right mirrored, stable solemn mood, square thumbnail, no text' },
        { id: 'thirds', name: '三分法', affix: '三分法构图，主体置于三分线交点，画面均衡疏朗，保留自然视觉动线', diagram: 'thirds', thumbPrompt: 'Rule of thirds composition example, subject at intersection of thirds grid, balanced natural visual flow, square thumbnail, no text' },
        { id: 'diagonal', name: '对角线', affix: '对角线构图，主体与关键线条沿对角方向展开，强化动感与纵深，画面富有张力', diagram: 'diagonal', thumbPrompt: 'Diagonal composition example, subject and key lines along diagonal direction, dynamic depth, square thumbnail, no text' },
        { id: 'leading', name: '引导线', affix: '引导线构图，道路或建筑线条汇聚至主体，视线层层深入，空间纵深感鲜明', diagram: 'leading', thumbPrompt: 'Leading lines composition example, road or architectural lines converging to subject, strong depth, square thumbnail, no text' },
        { id: 'negative-space', name: '留白', affix: '留白构图，主体偏置且轮廓清晰，大面积简洁留白，呼吸感与东方意境突出', diagram: 'negative-space', thumbPrompt: 'Negative space composition example, small clear subject offset to one side, large clean empty space, oriental artistic mood, square thumbnail, no text' },
      ],
    },
  ];

  /** 视频节点专属预设：节奏 / 相机；与图片三分类合起来就是视频卡片的 5 个选项卡 */
  const VIDEO_NODE_PRESETS = [
    {
      key: 'rhythm',
      label: '节奏',
      options: [
        { id: '', name: '默认', affix: '' },
        { id: 'slow-long-take', name: '舒缓长镜', affix: '舒缓长镜节奏，缓慢运镜与均匀呼吸感，镜头停留充分，情绪沉静舒展', thumbPrompt: 'Slow long take cinematography, unhurried camera drifting through a calm environment, soft continuous motion, tranquil cinematic mood, square thumbnail, no text' },
        { id: 'steady-narrative', name: '平稳叙事', affix: '平稳叙事节奏，镜头匀速推进，动作连贯自然，信息交代清晰稳定', thumbPrompt: 'Steady narrative cinematography, even paced camera movement, coherent action, clear storytelling framing, cinematic square thumbnail, no text' },
        { id: 'fast-cut', name: '快切', affix: '快切节奏，短镜头密集切换，动感强烈，节奏紧凑利落', thumbPrompt: 'Fast cut montage rhythm, rapid short shots, strong dynamic energy, tight pacing, cinematic action thumbnail, no text' },
        { id: 'beat-sync', name: '卡点', affix: '卡点节奏，动作节点对齐音乐重拍，切换干脆，视觉冲击明确', thumbPrompt: 'Beat sync editing rhythm, action accents landing on music hits, crisp transitions, punchy visual impact, square thumbnail, no text' },
        { id: 'slow-motion', name: '慢动作', affix: '慢动作节奏，关键动作高速摄影慢放，细节延展，张力被拉长', thumbPrompt: 'Slow motion cinematography, high speed camera capturing suspended action details, stretched dramatic tension, cinematic square thumbnail, no text' },
        { id: 'time-lapse', name: '延时加速', affix: '延时加速节奏，时间流逝被压缩，光影与云层快速流转，城市节奏感强', thumbPrompt: 'Time lapse acceleration, flowing clouds and shifting light compressed in time, fast moving city rhythm, cinematic square thumbnail, no text' },
        { id: 'breathing-space', name: '呼吸留白', affix: '呼吸留白节奏，镜头大量静止留白，环境声与光影缓慢呼吸，情绪克制', thumbPrompt: 'Breathing negative space rhythm, mostly static frame with wide empty space, slow light change, restrained quiet mood, cinematic square thumbnail, no text' },
        { id: 'emotional-build', name: '情绪递进', affix: '情绪递进节奏，镜头由缓到急逐步加强，情绪层层推进到高潮', thumbPrompt: 'Emotional build up rhythm, camera intensifying gradually from calm to climax, layered dramatic progression, cinematic square thumbnail, no text' },
      ],
    },
    {
      key: 'camera',
      label: '相机',
      options: [
        { id: '', name: '默认', affix: '' },
        { id: 'wide-angle', name: '广角', affix: '广角镜头，视野开阔，近大远小透视明显，空间纵深强烈', thumbPrompt: 'Wide angle lens cinematography, expansive field of view, strong perspective distortion, dramatic spatial depth, square thumbnail, no text' },
        { id: 'telephoto', name: '长焦', affix: '长焦镜头，空间被压缩，背景虚化柔顺，主体被独立强调', thumbPrompt: 'Telephoto lens cinematography, compressed background, creamy bokeh, subject isolated and emphasized, cinematic square thumbnail, no text' },
        { id: 'macro', name: '微距', affix: '微距镜头，细节被极致放大，纹理清晰，景深极浅', thumbPrompt: 'Macro lens cinematography, extreme close detail, crisp texture, very shallow depth of field, cinematic square thumbnail, no text' },
        { id: 'high-angle', name: '俯拍', affix: '俯拍机位，镜头自上而下压向主体，环境关系一览无遗，人物显得渺小', thumbPrompt: 'High angle shot looking down on the subject, clear environmental layout, subject appears small, cinematic square thumbnail, no text' },
        { id: 'low-angle', name: '仰拍', affix: '仰拍机位，镜头自下而上看主体，形体被拔高，气势与压迫感增强', thumbPrompt: 'Low angle shot looking up at the subject, towering imposing presence, dramatic sky background, cinematic square thumbnail, no text' },
        { id: 'aerial', name: '航拍', affix: '航拍机位，高空俯瞰大场景，地势与动线清晰，画面宏大开阔', thumbPrompt: 'Aerial drone shot from high altitude, vast landscape and road layout, epic grand scale, cinematic square thumbnail, no text' },
        { id: 'first-person', name: '第一人称', affix: '第一人称视角，镜头即人物眼睛，代入感强烈，手部或近景自然入画', thumbPrompt: 'First person point of view shot, camera as the character eyes, hands entering frame, immersive subjective perspective, square thumbnail, no text' },
        { id: 'over-shoulder', name: '过肩', affix: '过肩视角，前景肩部虚化，视线引导到对面主体，对话感明确', thumbPrompt: 'Over the shoulder shot, blurred foreground shoulder framing the subject opposite, clear conversational eyeline, cinematic square thumbnail, no text' },
      ],
    },
  ];

  /** 视频节点 5 个预设选项卡 = 图片三分类 + 视频两分类 */
  const VIDEO_PRESET_CATEGORIES = IMAGE_NODE_PRESETS.concat(VIDEO_NODE_PRESETS);

  /* ── 相机设置弹窗数据：4 组旋钮 + 取景底栏（参照画布同款） ── */
  const CAMERA_SETUP_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:5'];
  const CAMERA_SETUP_ISO = ['Auto', '50', '100', '200', '400', '800', '1600', '3200', '6400', '12800', '25600'];
  const CAMERA_SETUP_WB = ['Auto', '2800K', '3200K', '3800K', '4300K', '5000K', '5600K', '6500K', '7500K', '9000K'];
  const CAMERA_SETUP_ICONS = {
    body: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.6" y="6.6" width="18.8" height="11.8" rx="2.6"/><path d="M8.6 6.6 9.8 4.4h4.4l1.2 2.2"/><circle cx="12" cy="12.5" r="3.3"/></svg>',
    lens: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7.1"/><circle cx="12" cy="12" r="3.1"/><path d="M12 4.9v1.8M12 17.3v1.8M4.9 12h1.8M17.3 12h1.8"/></svg>',
    focal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5H4v14h3M17 5h3v14h-3"/><path d="M9 12h6"/><path d="m10.4 9.6-2.4 2.4 2.4 2.4M13.6 9.6l2.4 2.4-2.4 2.4"/></svg>',
    aperture: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4v16M4.9 8 19.1 16M4.9 16 19.1 8"/></svg>',
  };
  const CAMERA_SETUP_GROUPS = [
    {
      key: 'body',
      label: '相机',
      icon: CAMERA_SETUP_ICONS.body,
      options: [
        { id: '', name: 'Auto', affix: '' },
        { id: 'arri-alexa-35', name: 'ARRI ALEXA 35', affix: 'ARRI ALEXA 35 电影机，17 档宽容度，高光柔顺' },
        { id: 'arri-alexa-mini-lf', name: 'ARRI ALEXA Mini LF', affix: 'ARRI ALEXA Mini LF 大画幅电影机，肤色自然' },
        { id: 'sony-venice-2', name: '索尼 VENICE 2', affix: '索尼 VENICE 2 电影机，双原生 ISO，宽容度极高' },
        { id: 'sony-fx9', name: '索尼 FX9', affix: '索尼 FX9 全画幅电影机，浅景深与自然肤色' },
        { id: 'sony-fx3', name: '索尼 FX3', affix: '索尼 FX3 轻量电影机，暗部干净' },
        { id: 'red-v-raptor', name: 'RED V-RAPTOR', affix: 'RED V-RAPTOR 8K VV 电影机，锐利高对比' },
        { id: 'red-komodo-x', name: 'RED KOMODO-X', affix: 'RED KOMODO-X 电影机，色彩层次扎实' },
        { id: 'bmd-ursa-12k', name: 'BMD URSA 12K', affix: 'Blackmagic URSA Cine 12K 大画幅电影机' },
        { id: 'bmd-pocket-6k', name: 'BMD Pocket 6K', affix: 'Blackmagic Pocket Cinema 6K 手持电影机，自然调性' },
        { id: 'canon-eos-c400', name: '佳能 EOS C400', affix: '佳能 EOS C400 电影机，电影级宽容度' },
        { id: 'canon-eos-c70', name: '佳能 EOS C70', affix: '佳能 EOS C70 电影机，肤色柔润' },
        { id: 'panasonic-varicam', name: '松下 VariCam', affix: '松下 VariCam 电影机，双原生 ISO 与胶片感' },
        { id: 'kodak-16mm', name: '柯达 16mm 胶片', affix: '柯达 16mm 胶片摄影机，颗粒明显' },
        { id: 'imax-65', name: 'IMAX 65mm', affix: 'IMAX 65mm 大画幅摄影机，极浅景深与巨幕质感' },
      ],
    },
    {
      key: 'lens',
      label: '镜头',
      icon: CAMERA_SETUP_ICONS.lens,
      options: [
        { id: '', name: 'Auto', affix: '' },
        { id: 'arri-signature-47', name: 'ARRI Signature 47', affix: 'ARRI Signature Prime 47mm 电影镜头，高光柔顺' },
        { id: 'arri-ultra-24', name: 'ARRI Ultra Prime 24', affix: 'ARRI Ultra Prime 24mm 电影镜头，锐利通透' },
        { id: 'cooke-s4-50', name: 'Cooke S4 50', affix: 'Cooke S4 50mm 电影镜头，经典 Cooke Look' },
        { id: 'cooke-s5-32', name: 'Cooke S5 32', affix: 'Cooke S5 32mm 电影镜头，柔和过渡' },
        { id: 'zeiss-supreme-35', name: '蔡司 Supreme 35', affix: '蔡司 Supreme Prime 35mm 电影镜头，干净锐利' },
        { id: 'zeiss-cp3-50', name: '蔡司 CP.3 50', affix: '蔡司 CP.3 50mm 电影镜头，轻量锐利' },
        { id: 'angenieux-24-290', name: '安琴 24-290', affix: '安琴 Optimo 24-290mm 电影变焦，长焦压缩' },
        { id: 'angenieux-15-40', name: '安琴 15-40', affix: '安琴 Optimo 15-40mm 电影变焦，广角视野' },
        { id: 'sony-cinealta-50', name: '索尼 CineAlta 50', affix: '索尼 CineAlta Prime 50mm 电影镜头，自然肤色' },
        { id: 'canon-cne-50', name: '佳能 CN-E 50 T1.3', affix: '佳能 CN-E 50mm T1.3 电影镜头，浅景深' },
        { id: 'sigma-cine-35', name: '适马 Cine 35', affix: '适马 Cine 35mm T1.5 电影镜头，视角自然' },
        { id: 'dzofilm-vespid-25', name: 'DZO Vespid 25', affix: 'DZO Vespid Prime 25mm 电影镜头，轻巧锐利' },
        { id: 'tokina-vista-50', name: '图丽 Vista 50', affix: '图丽 Vista Prime 50mm 电影镜头，暖调肤色' },
        { id: 'panavision-anamorphic', name: 'Panavision 变形', affix: 'Panavision 变形宽银幕镜头，横向拉丝高光与宽银幕比例' },
        { id: 'laowa-24-probe', name: '老蛙 24 探针', affix: '老蛙 24mm 探针微距电影镜头，极近距离透视' },
        { id: 'laowa-8-fisheye', name: '老蛙 8 鱼眼', affix: '老蛙 8mm 电影鱼眼镜头，强烈桶形畸变' },
      ],
    },
    {
      key: 'focal',
      label: '焦距',
      icon: CAMERA_SETUP_ICONS.focal,
      options: [
        { id: '', name: 'Auto', affix: '' },
        { id: '12', name: '12mm', affix: '12mm 超广角定焦', value: 12 },
        { id: '14', name: '14mm', affix: '14mm 定焦', value: 14 },
        { id: '18', name: '18mm', affix: '18mm 广角定焦', value: 18 },
        { id: '24', name: '24mm', affix: '24mm 定焦', value: 24 },
        { id: '28', name: '28mm', affix: '28mm 广角定焦', value: 28 },
        { id: '35', name: '35mm', affix: '35mm 定焦', value: 35 },
        { id: '40', name: '40mm', affix: '40mm 定焦', value: 40 },
        { id: '50', name: '50mm', affix: '50mm 定焦', value: 50 },
        { id: '60', name: '60mm', affix: '60mm 中焦定焦', value: 60 },
        { id: '85', name: '85mm', affix: '85mm 定焦', value: 85 },
        { id: '100', name: '100mm', affix: '100mm 中长焦定焦', value: 100 },
        { id: '135', name: '135mm', affix: '135mm 定焦', value: 135 },
        { id: '180', name: '180mm', affix: '180mm 长焦定焦', value: 180 },
        { id: '200', name: '200mm', affix: '200mm 定焦', value: 200 },
        { id: '300', name: '300mm', affix: '300mm 超长焦定焦，强烈空间压缩', value: 300 },
      ],
    },
    {
      key: 'aperture',
      label: '光圈',
      icon: CAMERA_SETUP_ICONS.aperture,
      options: [
        { id: '', name: 'Auto', affix: '', value: 8 },
        { id: '0.95', name: 'f0.95', affix: 'f/0.95 夜神级大光圈，极浅景深', value: 0.95 },
        { id: '1.0', name: 'f1.0', affix: 'f/1.0 超大光圈，浅景深', value: 1 },
        { id: '1.2', name: 'f1.2', affix: 'f/1.2 超大光圈，浅景深', value: 1.2 },
        { id: '1.4', name: 'f1.4', affix: 'f/1.4 大光圈，浅景深', value: 1.4 },
        { id: '1.8', name: 'f1.8', affix: 'f/1.8 大光圈，浅景深', value: 1.8 },
        { id: '2', name: 'f2', affix: 'f/2 大光圈，浅景深', value: 2 },
        { id: '2.8', name: 'f2.8', affix: 'f/2.8 中光圈', value: 2.8 },
        { id: '3.5', name: 'f3.5', affix: 'f/3.5 中光圈', value: 3.5 },
        { id: '4', name: 'f4', affix: 'f/4 中光圈', value: 4 },
        { id: '5.6', name: 'f5.6', affix: 'f/5.6 小光圈，全景深', value: 5.6 },
        { id: '6.3', name: 'f6.3', affix: 'f/6.3 小光圈，全景深', value: 6.3 },
        { id: '8', name: 'f8', affix: 'f/8 小光圈，全景深', value: 8 },
        { id: '11', name: 'f11', affix: 'f/11 小光圈，全景深', value: 11 },
        { id: '16', name: 'f16', affix: 'f/16 极小光圈，全景深与星芒', value: 16 },
        { id: '22', name: 'f22', affix: 'f/22 极小光圈，全景深与明显衍射', value: 22 },
      ],
    },
  ];


  /* ── 滚轮矢量图：机身 / 镜头 / 光圈叶片（参照画布原图为远端素材，这里用等效矢量图） ── */
  function cameraArtSvg(inner) {
    return `<svg viewBox="0 0 64 44" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  const CAMERA_BODY_ART = {
    auto: () => cameraArtSvg('<rect x="8" y="16" width="48" height="20" rx="3.5" fill="rgba(255,255,255,.10)"/><path d="M24 16v-4h9l2 4"/><circle cx="30" cy="26" r="6.4"/><circle cx="30" cy="26" r="2.7"/><path d="M45 19h6"/>'),
    fullframe: () => cameraArtSvg('<path d="M5 20h54v14.5a3.5 3.5 0 0 1-3.5 3.5h-47A3.5 3.5 0 0 1 5 34.5z" fill="rgba(255,255,255,.10)"/><path d="M23 20v-5.5h18V20"/><circle cx="32" cy="28.5" r="7.4" fill="rgba(255,255,255,.16)"/><circle cx="32" cy="28.5" r="3.1"/><path d="M51 22.5h5.5v8H51"/>'),
    mediumformat: () => cameraArtSvg('<rect x="8" y="13" width="48" height="24" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="32" cy="25" r="9" fill="rgba(255,255,255,.16)"/><circle cx="32" cy="25" r="4"/><path d="M25 13V9h14v4"/><path d="M8 20h-4v10h4"/>'),
    cinema: () => cameraArtSvg('<rect x="9" y="16" width="40" height="20" rx="3" fill="rgba(255,255,255,.10)"/><path d="M14 16V11h26v5"/><path d="M14 12h26"/><circle cx="41" cy="26" r="6.5" fill="rgba(255,255,255,.16)"/><circle cx="41" cy="26" r="2.6"/><path d="M49 20h6v12h-6"/>'),
    mirrorless: () => cameraArtSvg('<path d="M7 21h50v13a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3z" fill="rgba(255,255,255,.10)"/><circle cx="34" cy="28.5" r="7.6" fill="rgba(255,255,255,.16)"/><circle cx="34" cy="28.5" r="3.2"/><path d="M11 21v-5h9v5"/><path d="M45 22h6"/>'),
    super35: () => cameraArtSvg('<rect x="10" y="17" width="38" height="18" rx="2.5" fill="rgba(255,255,255,.10)"/><path d="M15 17v-4h24v4"/><circle cx="42" cy="26" r="6" fill="rgba(255,255,255,.16)"/><circle cx="42" cy="26" r="2.4"/><path d="M48 21h6v10h-6"/>'),
    film16: () => cameraArtSvg('<rect x="14" y="20" width="34" height="13" rx="2.5" fill="rgba(255,255,255,.10)"/><circle cx="23" cy="13" r="6"/><circle cx="43" cy="13" r="5"/><circle cx="49" cy="26" r="4.5"/><path d="M14 24h-4v6h4"/>'),
    imax65: () => cameraArtSvg('<rect x="6" y="14" width="44" height="22" rx="3" fill="rgba(255,255,255,.10)"/><circle cx="20" cy="11" r="6"/><circle cx="38" cy="11" r="5"/><circle cx="44" cy="25" r="7" fill="rgba(255,255,255,.16)"/><circle cx="44" cy="25" r="3"/><path d="M50 19h7v12h-7"/>'),
    polaroid: () => cameraArtSvg('<rect x="12" y="12" width="40" height="26" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="32" cy="23" r="6.5"/><circle cx="32" cy="23" r="2.8"/><rect x="20" y="32" width="24" height="3" rx="1.5"/>'),
    ccd: () => cameraArtSvg('<rect x="8" y="16" width="48" height="18" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="30" cy="25" r="6" fill="rgba(255,255,255,.16)"/><circle cx="30" cy="25" r="2.6"/><rect x="43" y="19" width="8" height="4" rx="1.4"/>'),
    bwfilm: () => cameraArtSvg('<path d="M7 22h50v12a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3z" fill="rgba(255,255,255,.10)"/><circle cx="30" cy="28.5" r="6.6" fill="rgba(255,255,255,.16)"/><circle cx="30" cy="28.5" r="2.8"/><circle cx="47" cy="19" r="4"/><circle cx="16" cy="19" r="3"/>'),
  };

  /** 镜头图按「筒长 + 口径 + 特殊结构」参数化，鱼眼/移轴/变形宽银幕/探针各有区分 */
  const CAMERA_LENS_ART = {
    'zoom-14-24': { len: 16, r: 12 },
    'zoom-16-35': { len: 20, r: 10.5 },
    'zoom-24-70': { len: 26, r: 9.5 },
    'zoom-70-200': { len: 32, r: 9.5, collar: true },
    'prime-35': { len: 20, r: 8.5 },
    'prime-50': { len: 22, r: 8 },
    'prime-85': { len: 26, r: 8.5 },
    'prime-135': { len: 30, r: 8.5 },
    'macro-100': { len: 28, r: 7.6, macro: true },
    'fisheye-8': { len: 15, r: 13, fisheye: true },
    'tilt-90': { len: 22, r: 8.4, tilt: true },
    'anamorphic-40': { len: 32, r: 9, square: true },
    'probe-macro': { len: 34, r: 4.2, probe: true },
  };

  function cameraLensArt(id) {
    const cfg = CAMERA_LENS_ART[id];
    if (!cfg) {
      return cameraArtSvg('<rect x="52" y="17.5" width="5" height="9" rx="1.5"/><rect x="20" y="15" width="32" height="14" rx="2.5" fill="rgba(255,255,255,.10)"/><circle cx="20" cy="22" r="8.4" fill="rgba(255,255,255,.14)"/><circle cx="20" cy="22" r="3.6"/>');
    }
    const cy = 22;
    const x = 52 - cfg.len;
    const bodyH = cfg.r * 1.6;
    let s = `<rect x="52" y="${cy - 4.5}" width="5" height="9" rx="1.5" fill="rgba(255,255,255,.10)"/>`;
    s += `<rect x="${x}" y="${cy - bodyH / 2}" width="${cfg.len}" height="${bodyH}" rx="2.5" fill="rgba(255,255,255,.10)"/>`;
    s += `<rect x="${x + cfg.len * 0.46}" y="${cy - bodyH / 2 - 1}" width="3" height="${bodyH + 2}" rx="1.2"/>`;
    s += `<circle cx="${x}" cy="${cy}" r="${cfg.r}" fill="rgba(255,255,255,.14)"/>`;
    s += `<circle cx="${x}" cy="${cy}" r="${Math.max(2.6, cfg.r * 0.46)}"/>`;
    if (cfg.fisheye) s += `<path d="M${x - cfg.r + 4} ${cy - cfg.r * 0.55}a${cfg.r} ${cfg.r} 0 0 1 ${cfg.r * 0.6} ${-cfg.r * 0.5}"/>`;
    if (cfg.macro) s += `<path d="M${x + 7} ${cy - bodyH / 2 + 1}v${bodyH - 2}"/>`;
    if (cfg.collar) s += `<rect x="${x + cfg.len - 10}" y="${cy - bodyH / 2 - 2}" width="5" height="${bodyH + 4}" rx="1.6"/>`;
    if (cfg.tilt) s += `<path d="M${x} ${cy + cfg.r}l5 7h${cfg.len + 1}"/>`;
    if (cfg.square) s += `<rect x="${x - 4}" y="${cy - cfg.r - 3}" width="8" height="${cfg.r * 2 + 6}" rx="1.6"/>`;
    if (cfg.probe) s += `<rect x="${x - 14}" y="${cy - 2.6}" width="16" height="5.2" rx="2.6"/>`;
    return cameraArtSvg(s);
  }

  /** 光圈图：6 片叶片，开孔随 f 值变化（f0.95 全开 → f22 极小孔） */
  const CAMERA_APERTURE_HOLE = {
    '': 11,
    '0.95': 13.4,
    '1.0': 13,
    '1.2': 12.2,
    '1.4': 11.4,
    '1.8': 10.4,
    '2': 9.8,
    '2.8': 8.6,
    '3.5': 7.8,
    '4': 7.2,
    '5.6': 6.2,
    '6.3': 5.6,
    '8': 4.8,
    '11': 3.9,
    '16': 3,
    '22': 2.2,
  };

  function cameraApertureArt(id) {
    const hole = CAMERA_APERTURE_HOLE[id] == null ? 8 : CAMERA_APERTURE_HOLE[id];
    const r = 15;
    const cx = 32;
    const cy = 22;
    const point = (angle, radius) => [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
    let d = '';
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i - Math.PI / 2;
      const inner = point(a, hole);
      const outer = point(a, r);
      const next = point(a + Math.PI / 3, hole);
      d += `${i ? 'L' : 'M'}${inner[0].toFixed(1)} ${inner[1].toFixed(1)}L${outer[0].toFixed(1)} ${outer[1].toFixed(1)}L${next[0].toFixed(1)} ${next[1].toFixed(1)}`;
    }
    return cameraArtSvg(`<circle cx="${cx}" cy="${cy}" r="${r}"/><path d="${d}Z" fill="rgba(255,255,255,.14)"/>`);
  }

  const CAMERA_MOVES = [
    { id: 'static', name: '固定', affix: '固定机位运镜，镜头稳定不动，画面仅保留主体自然运动' },
    { id: 'push', name: '推镜', affix: '推镜运镜，镜头持续向前推进，主体逐渐放大，情绪逐步逼近' },
    { id: 'pull', name: '拉镜', affix: '拉镜运镜，镜头向后拉开，环境信息逐渐展开，主体比例收小' },
    { id: 'pan', name: '摇镜', affix: '摇镜运镜，机位不动，镜头水平摇动扫过场景，视线自然转移' },
    { id: 'truck', name: '移镜', affix: '移镜运镜，镜头平移跟随场景横向移动，空间层次依次展开' },
    { id: 'follow', name: '跟随', affix: '跟随运镜，镜头贴住主体同步移动，运动感与紧迫感强烈' },
    { id: 'orbit', name: '环绕', affix: '环绕运镜，镜头绕主体做弧形运动，主体立体感与空间关系充分展示' },
    { id: 'crane', name: '升降', affix: '升降运镜，镜头垂直升降，视角由低到高或由高到低，气势明显变化' },
    { id: 'handheld', name: '手持', affix: '手持运镜，轻微晃动与呼吸感，纪实临场感与紧张感增强' },
    { id: 'zoom', name: '变焦', affix: '变焦运镜，机位不动，焦段快速变化，画面压缩或舒展，冲击力强' },
  ];

  const VIDEO_MODES = [
    { id: 'text', name: '文生视频' },
    { id: 'omni', name: '全能参考' },
    { id: 'image', name: '图生视频' },
    { id: 'frames', name: '首尾帧生成' },
    { id: 'reference', name: '图片参考' },
    { id: 'edit', name: '视频编辑' },
    { id: 'extend', name: '视频续写' },
  ];

  /* ── 常用四系视频模型：白名单 / 服务商路由 / 官方能力对照 ── */
  const VIDEO_MODEL_ALLOW = [
    'star-video2.5',
    'star-video2.5-draft',
    'star-video2.5-flash',
    'star-video2.6',
    'star-video2.6-flash',
    'kling-v4-5',
    'happywan',
    'happywan-prime',
  ];
  const VIDEO_MODEL_PROVIDER = {
    'star-video2.5': 'ark',
    'star-video2.5-draft': 'ark',
    'star-video2.5-flash': 'ark',
    'star-video2.6': 'ark',
    'star-video2.6-flash': 'ark',
    'kling-v4-5': 'kling',
    happywan: 'happywan',
    'happywan-prime': 'happywan',
  };
  const VIDEO_MODEL_NAMES = {
    'star-video2.5': 'Seedance 2.5',
    'star-video2.5-draft': 'Seedance 2.5 Draft',
    'star-video2.5-flash': 'Seedance 2.5 Flash',
    'star-video2.6': 'Seedance 2.6',
    'star-video2.6-flash': 'Seedance 2.6 Flash',
    'kling-v4-5': '可灵 4.5',
    happywan: 'HappyWan',
    'happywan-prime': 'HappyWan Prime',
  };
  const VIDEO_PROVIDER_META = {
    ark: { name: '火山方舟', tag: '方舟', slot: 'video', slotLabel: '视频 · 火山方舟' },
    kling: { name: '可灵', tag: '可灵', slot: 'videoKling', slotLabel: '视频 · 可灵' },
    happywan: { name: '阿里云百炼', tag: '百炼', slot: 'videoHappywan', slotLabel: '视频 · HappyWan' },
  };
  const VIDEO_PROVIDER_GROUPS = [
    { provider: 'ark', title: 'Seedance · 火山方舟' },
    { provider: 'kling', title: '可灵 4.5' },
    { provider: 'happywan', title: 'HappyWan · 阿里云百炼' },
  ];
  /** 官方能力对照（rows: [参数, 官方, 本应用, 是否与本应用有差异]） */
  const VIDEO_MODEL_CAPS = {
    'seedance-2.5': {
      title: 'Seedance 2.5 系列',
      source: '火山方舟 · Seedance 文档',
      url: 'https://www.volcengine.com/docs/82379',
      rows: [
        ['时长', '4~30s 或 -1（智能时长）', '4~30s 连续滑杆；编辑自动智能时长', false],
        ['分辨率', '480p / 720p / 1080p / 4K', '480P/720P/1080P/4K', false],
        ['比例', '6 个固定比例 + adaptive', '6 个比例图标；按模式自动 adaptive', false],
        ['音频', 'generate_audio 默认开启（对白/音效）', '默认开启', false],
        ['参考', '30 图 / 10 视频 / 10 音频（Flash 10/5/5）', '上传或画布多选，支持 Base64 与 TOS 视频', false],
        ['帧率', '24fps 输出', '24fps', false],
        ['模式', '文生 / 图生 / 首尾帧 / 全能参考 / 图片参考 / 编辑 / 续写', '全部 7 种已接入', false],
        ['其他', '--seed / --cf 固定机位 / --wm 水印', '未在界面开放', true],
      ],
    },
    'seedance-2.6': {
      title: 'Seedance 2.6 系列',
      source: '火山方舟 · Seedance 文档',
      url: 'https://www.volcengine.com/docs/82379',
      rows: [
        ['时长', '4~30s 或 -1（智能时长）', '4~30s 连续滑杆；编辑自动智能时长', false],
        ['分辨率', '720p / 1080p / 4K（10bit H.265）', '720P/1080P/4K；Flash 为 480P/720P/1080P', false],
        ['比例', '6 个固定比例 + adaptive', '6 个比例图标；按模式自动 adaptive', false],
        ['音频', 'generate_audio 默认开启', '默认开启', false],
        ['编码', '10bit H.265 高动态输出', '由服务端输出，本地不转码', false],
        ['参考', '30 图 / 10 视频 / 10 音频（Flash 10/5/5）', '上传或画布多选，支持 Base64 与 TOS 视频', false],
        ['帧率', '24fps 输出', '24fps', false],
        ['模式', '文生 / 图生 / 首尾帧 / 全能参考 / 图片参考 / 编辑 / 续写', '全部 7 种已接入', false],
      ],
    },
    'kling-4.5': {
      title: '可灵 4.5 Preview',
      source: '可灵开放平台文档',
      url: 'https://app.klingai.com/cn/dev/document-api',
      rows: [
        ['时长', '3~45s（默认 5s）', '3~45s 连续滑杆', false],
        ['分辨率', '1080p 正式 / 480p 草稿', '480P（样片）→std，1080P→pro', false],
        ['帧率', '24fps', '24fps', false],
        ['比例', '21:9、16:9、4:3、1:1、3:4、9:16、Auto', '6 个固定比例图标', true],
        ['鉴权', 'AccessKey / Secret 现签 JWT（HS256）', '支持 ak:sk 自动签发，也可直接填 JWT', false],
        ['模式', '文生 / 图生（首帧）', '文生 / 图生（首帧）', false],
        ['参考与编辑', '4.5 不支持多图、视频参考、编辑与续写', '菜单不提供官方不支持的模式', false],
      ],
    },
    happywan: {
      title: 'HappyWan（阿里云百炼）',
      source: '阿里云百炼 · HappyWan 文档',
      url: 'https://help.aliyun.com/zh/model-studio/',
      rows: [
        ['时长', '默认 -1；指定时 2~45s 整数', '2~45s 连续滑杆；编辑自动智能时长', false],
        ['分辨率', '480P/720P/1080P/4K（4K+HDR 仅 prime）', '按型号开放；Prime 含 4K', false],
        ['比例', 'adaptive + 6 个固定比例（4K 另有 UHD/DCI）', '6 个比例图标；编辑/续写自动 adaptive', true],
        ['音频', '默认 true（对白 / BGM / 音效）', '默认 true', false],
        ['帧率', '24fps（参考视频 24~60fps）', '24fps', false],
        ['参考', '最多 70 项（50 图 / 10 视频 / 10 音频）', '全部支持；本地视频走百炼临时 OSS', false],
        ['模式', '文生 / 图生 / 首尾帧 / 参考 / 编辑 / 延长', '全部 7 种已接入', false],
        ['接口域名', '必须业务空间域名，不支持 dashscope 域名', '预填 {WorkspaceId} 模板，需替换后使用', false],
      ],
    },
  };
  const VIDEO_MODEL_FAMILY = {
    'star-video2.5': 'seedance-2.5',
    'star-video2.5-draft': 'seedance-2.5',
    'star-video2.5-flash': 'seedance-2.5',
    'star-video2.6': 'seedance-2.6',
    'star-video2.6-flash': 'seedance-2.6',
    'kling-v4-5': 'kling-4.5',
    happywan: 'happywan',
    'happywan-prime': 'happywan',
  };
  const VIDEO_MODEL_VARIANT = {
    'star-video2.5-draft': 'Draft：低成本快速出片，画质低于正式版',
    'star-video2.5-flash': 'Flash：480p/720p/1080p，参考上限 10 图 / 5 视频 / 5 音频',
    'star-video2.6-flash': 'Flash：480p/720p/1080p，参考上限 10 图 / 5 视频 / 5 音频',
    'happywan-prime': 'Prime：支持 4K 与 HDR 输出',
  };

  const presetGalleryState = {
    node: null,
    prompt: null,
    category: null,
    onApplied: null,
    view: 'all',
    selectedId: null,
    generating: false,
    returnFocus: null,
  };
  const presetThumbnailState = {
    dir: '',
    promise: null,
    missing: new Set(VIDEO_PRESET_CATEGORIES.flatMap((category) => category.options).filter((item) => item.thumbPrompt).map((item) => item.id)),
    unavailable: new Set(),
    failed: new Map(),
    paths: new Map(),
  };

  function customVisualPresetList() {
    const list = typeof state !== 'undefined' && state.info && state.info.customVisualPresets;
    return Array.isArray(list) ? list.filter((item) => item && item.id && item.name && item.affix) : [];
  }

  function recentVisualPresetList() {
    const list = typeof state !== 'undefined' && state.info && state.info.recentVisualPresets;
    return Array.isArray(list) ? list.filter((item) => item && item.kind && item.id) : [];
  }

  function visualPresetById(category, id) {
    const builtIn = category.options.find((item) => item.id === id);
    if (builtIn) return builtIn;
    if (category.key === 'style') return customVisualPresetList().find((item) => item.id === id) || null;
    return null;
  }

  function visualPresetOptions(category) {
    const custom = category.key === 'style'
      ? customVisualPresetList().map((item) => Object.assign({}, item, { custom: true }))
      : [];
    return category.options.concat(custom);
  }

  async function saveVisualPresetSettings(patch) {
    const res = await api.saveSettings(patch);
    if (!res || res.ok === false) throw new Error((res && res.error) || '保存失败');
    if (typeof state !== 'undefined' && state.info) Object.assign(state.info, patch);
  }

  async function recordRecentVisualPreset(kind, id) {
    if (!id) return;
    const next = recentVisualPresetList().filter((item) => !(item.kind === kind && item.id === id));
    next.unshift({ kind, id, at: Date.now() });
    await saveVisualPresetSettings({ recentVisualPresets: next.slice(0, 30) });
  }

  /** 与旧选项卡一致：先移除当前分类已记录的词缀，再把新词缀追加到独立行。 */
  function removeVisualPresetAffix(text, affix) {
    const source = String(text || '').replace(/\r\n/g, '\n');
    if (!affix) return source;
    const removal = String(affix).replace(/\r\n/g, '\n').split('\n').map((line) => line.trim());
    const lines = source.split('\n');
    const kept = [];
    for (let i = 0; i < lines.length; i += 1) {
      const matches = i + removal.length <= lines.length && removal.every((line, offset) => lines[i + offset].trim() === line);
      if (matches) i += removal.length - 1;
      else kept.push(lines[i]);
    }
    return kept.join('\n');
  }

  function setPresetGalleryStatus(message, isError) {
    const status = $('cvPresetGalleryStatus');
    status.textContent = message || '';
    status.classList.toggle('error', !!isError);
  }

  async function ensurePresetThumbnailDir() {
    if (presetThumbnailState.dir) return presetThumbnailState.dir;
    if (!presetThumbnailState.promise) {
      presetThumbnailState.promise = (async () => {
        if (typeof api.presetsThumbnailsDir !== 'function') throw new Error('缩略图目录接口不可用');
        const dir = await api.presetsThumbnailsDir();
        if (typeof dir !== 'string' || !dir) throw new Error('缩略图目录接口未返回有效路径');
        presetThumbnailState.dir = dir.endsWith('/') ? dir : dir + '/';
        return presetThumbnailState.dir;
      })().catch((err) => {
        presetThumbnailState.promise = null;
        throw err;
      });
    }
    return presetThumbnailState.promise;
  }

  function presetGradient(key) {
    let hash = 0;
    for (const char of String(key || 'preset')) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
    const hue = Math.abs(hash) % 360;
    return `linear-gradient(135deg,hsl(${hue} 48% 62%),hsl(${(hue + 58) % 360} 46% 35%) 58%,hsl(${(hue + 115) % 360} 40% 18%))`;
  }

  function presetThumbnailUrl(item) {
    const generated = presetThumbnailState.paths.get(item.id);
    if (generated) return generated;
    return presetThumbnailState.dir + encodeURIComponent(item.id) + '.png';
  }

  // 内置示例图（随应用打包）：AI 缩略图缺失时优先显示，仍失败再退回本地渐变/色板
  const BUNDLED_THUMB_DIR = 'presets/thumbs/';

  function attachPresetThumbImage(thumb, item) {
    if (!item || !item.id) return;
    const candidates = [];
    const generated = presetThumbnailState.paths.get(item.id);
    if (generated) candidates.push({ src: generated, generated: true });
    else if (presetThumbnailState.dir && !presetThumbnailState.unavailable.has(item.id)) {
      candidates.push({ src: presetThumbnailState.dir + encodeURIComponent(item.id) + '.png', generated: true });
    }
    if (!item.custom) candidates.push({ src: BUNDLED_THUMB_DIR + encodeURIComponent(item.id) + '.jpg', generated: false });
    if (!candidates.length) return;
    const img = document.createElement('img');
    img.alt = (item.name || '') + '缩略图';
    // 预设缩略图下面已经画了渐变/色板/构图回退，加载失败要退回回退层，
    // 不能让全局「素材缺失」占位框盖住它（那会把正常回退显示成断链）
    img.dataset.presetThumb = '1';
    let index = 0;
    const load = () => {
      if (index >= candidates.length) {
        img.remove();
        return;
      }
      const candidate = candidates[index++];
      img.dataset.bundled = candidate.generated ? '' : '1';
      img.src = candidate.src;
    };
    img.onload = () => {
      if (img.dataset.bundled === '1') return;
      presetThumbnailState.missing.delete(item.id);
      presetThumbnailState.unavailable.delete(item.id);
    };
    img.onerror = () => {
      if (img.dataset.bundled !== '1') presetThumbnailState.unavailable.add(item.id);
      load();
    };
    // 懒加载：预设卡片可能上百张，滚到附近再开始跑候选链（首帧解码不再抢首屏）
    thumbLazy.observe(thumb, load);
    thumb.appendChild(img);
  }

  function createPresetThumbnail(item) {
    const thumb = document.createElement('div');
    thumb.className = 'cv-preset-thumb';
    // 先画本地回退（色板 / 构图线 / 渐变），有 AI 缩略图时覆盖显示
    if (presetGalleryState.category.key === 'color') {
      const palette = document.createElement('div');
      palette.className = 'cv-preset-palette';
      (item.colors || []).forEach((color) => {
        const swatch = document.createElement('i');
        swatch.style.background = color;
        palette.appendChild(swatch);
      });
      thumb.appendChild(palette);
    } else if (presetGalleryState.category.key === 'comp') {
      const diagram = document.createElement('div');
      diagram.className = 'cv-preset-diagram';
      diagram.dataset.diagram = item.diagram || 'default';
      diagram.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
      thumb.appendChild(diagram);
    } else {
      thumb.style.background = presetGradient(item.id || item.name);
    }
    if (item.custom) {
      const mark = document.createElement('span');
      mark.className = 'cv-preset-custom-mark';
      mark.textContent = '我的风格';
      thumb.appendChild(mark);
      return thumb;
    }
    attachPresetThumbImage(thumb, item);
    return thumb;
  }

  function updatePresetGallerySelection() {
    $('cvPresetGalleryGrid').querySelectorAll('.cv-preset-card').forEach((card) => {
      const selected = card.dataset.presetId === presetGalleryState.selectedId;
      card.classList.toggle('on', selected);
      const button = card.querySelector('.cv-preset-select');
      if (button) button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
    $('cvPresetGalleryConfirm').disabled = presetGalleryState.selectedId === null;
  }

  function createPresetCard(item) {
    const card = document.createElement('div');
    card.className = 'cv-preset-card' + (item.custom ? ' custom' : '');
    card.dataset.presetId = item.id;
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'cv-preset-select';
    select.title = item.affix || '不添加词缀';
    select.setAttribute('aria-pressed', 'false');
    const name = document.createElement('span');
    name.className = 'cv-preset-name';
    name.textContent = item.name;
    select.append(createPresetThumbnail(item), name);
    select.onclick = () => {
      presetGalleryState.selectedId = item.id;
      updatePresetGallerySelection();
    };
    card.appendChild(select);

    const failure = item.thumbPrompt && presetThumbnailState.failed.get(item.id);
    if (failure) {
      card.title = `缩略图生成失败：${failure}`;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'cv-preset-retry';
      retry.dataset.thumbRetry = item.id;
      retry.textContent = '生成失败 · 重试';
      retry.disabled = presetGalleryState.generating;
      retry.title = failure;
      retry.onclick = (event) => {
        event.stopPropagation();
        void generatePresetThumbnails(item.id);
      };
      card.appendChild(retry);
    }
    if (item.custom) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cv-preset-delete';
      del.textContent = '×';
      del.title = `删除自定义风格「${item.name}」`;
      del.setAttribute('aria-label', del.title);
      del.onclick = (event) => {
        event.stopPropagation();
        void deleteCustomVisualStyle(item.id);
      };
      card.appendChild(del);
    }
    return card;
  }

  function presetGalleryItems() {
    const category = presetGalleryState.category;
    if (!category) return [];
    if (presetGalleryState.view === 'custom') {
      return customVisualPresetList().map((item) => Object.assign({}, item, { custom: true }));
    }
    if (presetGalleryState.view !== 'recent') return visualPresetOptions(category);
    const seen = new Set();
    const items = [];
    recentVisualPresetList()
      .filter((entry) => entry.kind === category.key)
      .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
      .forEach((entry) => {
        if (seen.has(entry.id)) return;
        const item = visualPresetById(category, entry.id);
        if (!item) return;
        seen.add(entry.id);
        items.push(Object.assign({}, item, { custom: !!item.custom || (category.key === 'style' && customVisualPresetList().some((custom) => custom.id === item.id)) }));
      });
    return items;
  }

  function renderPresetGalleryGrid() {
    const grid = $('cvPresetGalleryGrid');
    grid.replaceChildren();
    const query = $('cvPresetGallerySearch').value.trim().toLowerCase();
    const items = presetGalleryItems().filter((item) => item.name.toLowerCase().includes(query));
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-preset-empty';
      empty.textContent = query
        ? '没有匹配的预设'
        : (presetGalleryState.view === 'recent' ? '还没有最近使用的预设' : '还没有我的风格，可在上方输入名称保存当前提示词。');
      grid.appendChild(empty);
      updatePresetGallerySelection();
      return;
    }
    items.forEach((item) => grid.appendChild(createPresetCard(item)));
    updatePresetGallerySelection();
  }

  function updatePresetGenerateButton() {
    const button = $('cvPresetGalleryGenerate');
    const category = presetGalleryState.category;
    const hasThumbs = !!(category && visualPresetOptions(category).some((item) => item.thumbPrompt));
    button.style.display = hasThumbs && presetGalleryState.view !== 'custom' ? '' : 'none';
    button.disabled = presetGalleryState.generating;
    button.textContent = presetGalleryState.generating ? '正在生成…' : '生成/补全缩略图';
    $('cvPresetGalleryGrid').querySelectorAll('[data-thumb-retry]').forEach((retry) => {
      retry.disabled = presetGalleryState.generating;
    });
  }

  function renderPresetGallery() {
    const category = presetGalleryState.category;
    if (!category) return;
    $('cvPresetGalleryTitle').textContent = `${category.label}预设库`;
    $('cvPresetTabCustom').style.display = category.key === 'style' ? '' : 'none';
    $('cvPresetCustomSaveRow').style.display = category.key === 'style' && presetGalleryState.view === 'custom' ? '' : 'none';
    ['all', 'recent', 'custom'].forEach((view) => {
      const button = $(view === 'all' ? 'cvPresetTabLibrary' : view === 'recent' ? 'cvPresetTabRecent' : 'cvPresetTabCustom');
      button.classList.toggle('on', presetGalleryState.view === view);
      button.setAttribute('aria-selected', presetGalleryState.view === view ? 'true' : 'false');
    });
    updatePresetGenerateButton();
    renderPresetGalleryGrid();
  }

  function changePresetGalleryView(view) {
    if (view === 'custom' && (!presetGalleryState.category || presetGalleryState.category.key !== 'style')) return;
    presetGalleryState.view = view;
    presetGalleryState.selectedId = presetGalleryItems().some((item) => item.id === presetGalleryState.selectedId)
      ? presetGalleryState.selectedId
      : null;
    $('cvPresetGallerySearch').value = '';
    if (!presetGalleryState.generating) setPresetGalleryStatus('');
    renderPresetGallery();
    $('cvPresetGallerySearch').focus();
  }

  function openImagePresetGallery(category, node, prompt, onApplied) {
    closeImageNodePopovers();
    presetGalleryState.node = node;
    presetGalleryState.prompt = prompt;
    presetGalleryState.category = category;
    presetGalleryState.onApplied = onApplied;
    presetGalleryState.view = 'all';
    presetGalleryState.returnFocus = document.activeElement;
    const current = node[category.key] || '';
    presetGalleryState.selectedId = visualPresetById(category, current) ? current : null;
    $('cvPresetGallerySearch').value = '';
    $('cvPresetCustomName').value = '';
    setPresetGalleryStatus('');
    $('cvPresetGallery').classList.add('show');
    renderPresetGallery();
    $('cvPresetGallerySearch').focus();
    void ensurePresetThumbnailDir().then(() => {
      if (presetGalleryState.category === category && category.options.some((item) => item.thumbPrompt)) renderPresetGalleryGrid();
    }).catch((err) => {
      if (presetGalleryState.category === category && category.options.some((item) => item.thumbPrompt)) {
        setPresetGalleryStatus('读取缩略图目录失败：' + (err && err.message ? err.message : String(err)), true);
      }
    });
  }

  function closeImagePresetGallery() {
    const gallery = $('cvPresetGallery');
    if (!gallery || !gallery.classList.contains('show')) return false;
    gallery.classList.remove('show');
    presetGalleryState.node = null;
    presetGalleryState.prompt = null;
    presetGalleryState.onApplied = null;
    const returnFocus = presetGalleryState.returnFocus;
    presetGalleryState.returnFocus = null;
    if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
    return true;
  }

  async function confirmImagePresetGallery() {
    const gallery = presetGalleryState;
    if (!gallery.node || !gallery.category || gallery.selectedId === null) return;
    const item = visualPresetById(gallery.category, gallery.selectedId);
    if (!item) {
      setPresetGalleryStatus('所选预设已不存在，请重新选择。', true);
      return;
    }
    const node = gallery.node;
    const prompt = gallery.prompt;
    const category = gallery.category;
    const onApplied = gallery.onApplied;
    const previous = visualPresetById(category, node[category.key] || '');
    let next = removeVisualPresetAffix(prompt.value, previous && previous.affix).replace(/\s+$/, '');
    if (item.affix) next = (next ? next + '\n' : '') + item.affix;
    node[category.key] = item.id;
    node.prompt = next;
    prompt.value = next;
    if (onApplied) onApplied();
    pushHistory();
    scheduleSave();
    closeImagePresetGallery();
    prompt.focus();
    if (!item.id) return;
    try {
      await recordRecentVisualPreset(category.key, item.id);
    } catch (err) {
      toast('预设已应用，但最近使用保存失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  async function saveCurrentAsCustomStyle() {
    if (!presetGalleryState.prompt) return;
    const input = $('cvPresetCustomName');
    const name = input.value.trim();
    const affix = String(presetGalleryState.prompt.value || '').trim();
    if (!name) return setPresetGalleryStatus('请先输入自定义风格名称。', true);
    if (!affix) return setPresetGalleryStatus('当前提示词为空，无法保存为风格。', true);
    if (affix.length > 400) return setPresetGalleryStatus('当前提示词超过 400 字，请精简后再保存。', true);
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const next = customVisualPresetList().concat({ id, name: name.slice(0, 30), affix });
    const button = $('cvPresetCustomSave');
    button.disabled = true;
    setPresetGalleryStatus('正在保存我的风格…');
    try {
      await saveVisualPresetSettings({ customVisualPresets: next });
      input.value = '';
      presetGalleryState.selectedId = id;
      setPresetGalleryStatus(`已保存「${name.slice(0, 30)}」。`);
      renderPresetGallery();
    } catch (err) {
      setPresetGalleryStatus('保存我的风格失败：' + (err && err.message ? err.message : String(err)), true);
    } finally {
      button.disabled = false;
    }
  }

  async function deleteCustomVisualStyle(id) {
    const item = customVisualPresetList().find((custom) => custom.id === id);
    if (!item || !window.confirm(`删除自定义风格「${item.name}」？`)) return;
    const customVisualPresets = customVisualPresetList().filter((custom) => custom.id !== id);
    const recentVisualPresets = recentVisualPresetList().filter((recent) => !(recent.kind === 'style' && recent.id === id));
    setPresetGalleryStatus('正在删除我的风格…');
    try {
      await saveVisualPresetSettings({ customVisualPresets, recentVisualPresets });
      if (presetGalleryState.selectedId === id) presetGalleryState.selectedId = null;
      setPresetGalleryStatus(`已删除「${item.name}」。`);
      if (presetGalleryState.category && presetGalleryState.category.key === 'style') renderPresetGallery();
    } catch (err) {
      setPresetGalleryStatus('删除我的风格失败：' + (err && err.message ? err.message : String(err)), true);
    }
  }

  async function generatePresetThumbnails(singleId) {
    if (presetGalleryState.generating) return;
    if (!hasImageKey()) {
      const message = '请先在设置 → 模型接入中配置图片 Key，再生成预设缩略图（风格 / 配色 / 构图 / 节奏 / 相机）。';
      setPresetGalleryStatus(message, true);
      toast(message);
      return;
    }
    try {
      await ensurePresetThumbnailDir();
    } catch (err) {
      setPresetGalleryStatus('读取缩略图目录失败：' + (err && err.message ? err.message : String(err)), true);
      return;
    }
    const styles = VIDEO_PRESET_CATEGORIES.flatMap((category) => category.options).filter((item) => item.thumbPrompt);
    const targets = singleId
      ? styles.filter((item) => item.id === singleId)
      : styles.filter((item) => presetThumbnailState.missing.has(item.id));
    if (!targets.length) {
      setPresetGalleryStatus(singleId ? '未找到要重试的预设。' : '风格 / 配色 / 构图 / 节奏 / 相机缩略图已全部就绪。', !!singleId);
      return;
    }
    if (typeof api.presetsThumbnailsGenerate !== 'function') {
      setPresetGalleryStatus('缩略图生成接口不可用。', true);
      return;
    }
    presetGalleryState.generating = true;
    updatePresetGenerateButton();
    setPresetGalleryStatus(`正在生成 0/${targets.length}`);
    try {
      const response = await api.presetsThumbnailsGenerate(targets.map((item) => ({ id: item.id, thumbPrompt: item.thumbPrompt })));
      if (!response || !Array.isArray(response.results)) throw new Error((response && response.error) || '缩略图接口未返回逐项结果');
      const resultMap = new Map(response.results.map((result) => [result.id, result]));
      const failures = [];
      targets.forEach((item, index) => {
        const result = resultMap.get(item.id);
        if (result && result.ok) {
          presetThumbnailState.missing.delete(item.id);
          presetThumbnailState.unavailable.delete(item.id);
          presetThumbnailState.failed.delete(item.id);
          if (result.path) presetThumbnailState.paths.set(item.id, result.path + (result.skipped ? '' : `?v=${Date.now()}`));
        } else {
          const error = (result && result.error) || '接口未返回该预设的生成结果';
          presetThumbnailState.missing.add(item.id);
          presetThumbnailState.failed.set(item.id, error);
          failures.push(`${item.name}：${error}`);
        }
        setPresetGalleryStatus(`正在生成 ${index + 1}/${targets.length}`);
      });
      if (failures.length) {
        setPresetGalleryStatus(`已处理 ${targets.length} 项，${failures.length} 项失败，可在对应卡片单独重试。${failures[0]}`, true);
      } else {
        setPresetGalleryStatus(`已完成 ${targets.length} 张预设缩略图（风格 / 配色 / 构图 / 节奏 / 相机），真实图片已写入本地缓存。`);
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (singleId) {
        presetThumbnailState.missing.add(singleId);
        presetThumbnailState.failed.set(singleId, message);
      }
      setPresetGalleryStatus('缩略图生成失败：' + message, true);
    } finally {
      presetGalleryState.generating = false;
      updatePresetGenerateButton();
      if (presetGalleryState.category && presetGalleryState.category.options.some((item) => item.thumbPrompt)) renderPresetGalleryGrid();
    }
  }

  function bindImagePresetGallery() {
    $('cvPresetGalleryCancel').onclick = closeImagePresetGallery;
    $('cvPresetGalleryConfirm').onclick = () => void confirmImagePresetGallery();
    $('cvPresetGalleryGenerate').onclick = () => void generatePresetThumbnails();
    $('cvPresetGallerySearch').addEventListener('input', renderPresetGalleryGrid);
    $('cvPresetTabLibrary').onclick = () => changePresetGalleryView('all');
    $('cvPresetTabRecent').onclick = () => changePresetGalleryView('recent');
    $('cvPresetTabCustom').onclick = () => changePresetGalleryView('custom');
    $('cvPresetCustomSave').onclick = () => void saveCurrentAsCustomStyle();
    $('cvPresetCustomName').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void saveCurrentAsCustomStyle();
      }
    });
    $('cvPresetGallery').addEventListener('mousedown', (event) => {
      if (event.target === $('cvPresetGallery')) closeImagePresetGallery();
    });
  }

  /* ── 相机设置弹窗：旋钮 / 底栏 / 实时预览 / 写回提示词 ── */
  const cameraSetupState = {
    node: null,
    prompt: null,
    onApplied: null,
    returnFocus: null,
    setup: null,
  };
  const VIDEO_FILE_SRC_RE = /\.(mp4|mov|webm|mkv|avi|m4v)$/i;

  function cameraSetupGroup(key) {
    return CAMERA_SETUP_GROUPS.find((group) => group.key === key) || CAMERA_SETUP_GROUPS[0];
  }

  function cameraSetupOption(key, id) {
    const group = cameraSetupGroup(key);
    return group.options.find((option) => option.id === (id || '')) || group.options[0];
  }

  /** 打开时按节点回填：非法值一律落回 Auto，比例回落到节点已有比例 */
  /** 旧版「类型」档位 id → 品牌型号 id，保证老节点回填不丢配置 */
  const CAMERA_LEGACY_MAP = {
    body: {
      fullframe: 'sony-venice-2',
      mediumformat: 'arri-alexa-mini-lf',
      cinema: 'arri-alexa-35',
      mirrorless: 'sony-fx3',
      super35: 'sony-fx9',
      film16: 'kodak-16mm',
      imax65: 'imax-65',
      polaroid: 'bmd-pocket-6k',
      ccd: 'bmd-pocket-6k',
      bwfilm: 'kodak-16mm',
    },
    lens: {
      'zoom-14-24': 'angenieux-15-40',
      'zoom-16-35': 'angenieux-15-40',
      'zoom-24-70': 'angenieux-24-290',
      'zoom-70-200': 'angenieux-24-290',
      'prime-35': 'zeiss-supreme-35',
      'prime-50': 'cooke-s4-50',
      'prime-85': 'arri-signature-47',
      'prime-135': 'arri-signature-47',
      'macro-100': 'laowa-24-probe',
      'fisheye-8': 'laowa-8-fisheye',
      'tilt-90': 'laowa-24-probe',
      'anamorphic-40': 'panavision-anamorphic',
      'probe-macro': 'laowa-24-probe',
    },
  };

  function migrateCameraSetupValue(key, value) {
    const map = CAMERA_LEGACY_MAP[key];
    return map && value && map[value] ? map[value] : value;
  }

  function normalizeCameraSetup(raw, node) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const nodeRatio = String((node && node.ratio) || '16:9');
    return {
      body: cameraSetupOption('body', migrateCameraSetupValue('body', source.body)).id,
      lens: cameraSetupOption('lens', migrateCameraSetupValue('lens', source.lens)).id,
      focal: cameraSetupOption('focal', source.focal).id,
      aperture: cameraSetupOption('aperture', source.aperture).id,
      iso: CAMERA_SETUP_ISO.includes(source.iso) ? source.iso : 'Auto',
      wb: CAMERA_SETUP_WB.includes(source.wb) ? source.wb : 'Auto',
      ratio: CAMERA_SETUP_RATIOS.includes(source.ratio)
        ? source.ratio
        : (CAMERA_SETUP_RATIOS.includes(nodeRatio) ? nodeRatio : '16:9'),
    };
  }

  /** 一条相机词缀；全 Auto 时返回空串，避免污染提示词 */
  function cameraSetupAffix(setup) {
    if (!setup) return '';
    const bits = [];
    ['body', 'lens', 'focal', 'aperture'].forEach((key) => {
      const option = cameraSetupOption(key, setup[key]);
      if (option.id && option.affix) bits.push(option.affix);
    });
    if (setup.iso && setup.iso !== 'Auto') bits.push(`ISO ${setup.iso}`);
    if (setup.wb && setup.wb !== 'Auto') bits.push(`${setup.wb} 白平衡`);
    return bits.length ? `相机：${bits.join('，')}` : '';
  }

  /** 视频卡片「相机」小字摘要：全 Auto 时回落到「默认」 */
  function cameraSetupSummary(setup) {
    if (!setup) return '';
    return ['body', 'lens', 'focal', 'aperture']
      .map((key) => cameraSetupOption(key, setup[key]).name)
      .filter((name) => name && name !== 'Auto')
      .join(' · ');
  }

  function cameraSetupShotSrc(node) {
    const firstRef = videoFrameRef(node, 0);
    const upstreamImage = videoFirstFrame(node);
    const candidates = [node.firstFrameSrc, node.src, firstRef && firstRef.src, upstreamImage && upstreamImage.src];
    const found = candidates.find((value) => value && !VIDEO_FILE_SRC_RE.test(String(value)));
    return found || BUNDLED_THUMB_DIR + 'telephoto.jpg';
  }

  function paintCameraSetupShot() {
    const node = cameraSetupState.node;
    if (!node) return;
    const shot = $('cvCamShot');
    const blur = $('cvCamBlur');
    const fallback = BUNDLED_THUMB_DIR + 'telephoto.jpg';
    const src = cameraSetupShotSrc(node);
    shot.onerror = () => {
      if (shot.getAttribute('src') === fallback) return;
      shot.onerror = null;
      shot.setAttribute('src', fallback);
      blur.style.backgroundImage = `url("${fallback}")`;
    };
    shot.setAttribute('src', src);
    blur.style.backgroundImage = `url("${src}")`;
  }

  function paintCameraSetupPreview() {
    const setup = cameraSetupState.setup;
    if (!setup) return;
    const frame = $('cvCamFrame');
    const focal = cameraSetupOption('focal', setup.focal);
    const aperture = cameraSetupOption('aperture', setup.aperture);
    const scale = focal.value ? Math.min(2.2, Math.max(0.4, focal.value / 50)) : 1;
    const visual = frame.querySelector('.cv-cam-visual');
    if (visual) visual.style.transform = `scale(${scale.toFixed(3)})`;
    const blurPx = Math.min(6, Math.max(0, 8 - (aperture.value || 8)));
    const blur = $('cvCamBlur');
    blur.style.filter = `blur(${blurPx.toFixed(2)}px)`;
    blur.style.opacity = blurPx > 0 ? '1' : '0';
    frame.dataset.body = setup.body || 'auto';
  }

  function renderCameraSetup() {
    const setup = cameraSetupState.setup;
    if (!setup) return;
    $('cvCamRatio').textContent = setup.ratio;
    $('cvCamBody').textContent = cameraSetupOption('body', setup.body).name;
    $('cvCamLens').textContent = cameraSetupOption('lens', setup.lens).name;
    $('cvCamIso').textContent = 'ISO ' + setup.iso;
    $('cvCamWb').textContent = 'WB ' + setup.wb;
    $('cvCamDials').querySelectorAll('.cv-cam-dial').forEach((col) => {
      const key = col.dataset.group;
      const value = setup[key] || '';
      const group = cameraSetupGroup(key);
      const index = Math.max(0, group.options.findIndex((option) => option.id === value));
      const track = col.querySelector('.cv-cam-wheel-track');
      if (track) track.style.transform = `translateY(${-90 * index}px)`;
      col.querySelectorAll('.cv-cam-wheel-item').forEach((item) => {
        item.classList.toggle('on', (item.dataset.value || '') === value);
        item.setAttribute('aria-selected', String((item.dataset.value || '') === value));
      });
      const wheel = col.querySelector('.cv-cam-wheel');
      if (wheel) {
        wheel.title = `点击选择${group.label}：当前 ${cameraSetupOption(key, value).name}`;
        wheel.setAttribute('aria-label', `选择${group.label}，当前 ${cameraSetupOption(key, value).name}`);
      }
      col.querySelectorAll('.cv-cam-options button').forEach((btn) => {
        btn.classList.toggle('on', (btn.dataset.value || '') === value);
      });
    });
    paintCameraSetupPreview();
  }

  /** 机身 / 镜头的实拍素材（来自 presets/camera，缺失时回退到矢量图） */
  function cameraPhotoPath(groupKey, id) {
    if (groupKey === 'body') return `presets/camera/body-${id || 'auto'}.jpg`;
    if (groupKey === 'lens') return `presets/camera/lens-${id || 'auto'}.jpg`;
    return '';
  }

  /** 品牌型号找不到实拍图时，按机型归类的矢量回退 */
  const CAMERA_ART_FALLBACK = {
    'arri-alexa-35': 'cinema',
    'arri-alexa-mini-lf': 'cinema',
    'sony-venice-2': 'cinema',
    'sony-fx9': 'cinema',
    'sony-fx3': 'cinema',
    'red-v-raptor': 'cinema',
    'red-komodo-x': 'cinema',
    'bmd-ursa-12k': 'cinema',
    'bmd-pocket-6k': 'cinema',
    'canon-eos-c400': 'cinema',
    'canon-eos-c70': 'cinema',
    'panasonic-varicam': 'cinema',
    'kodak-16mm': 'film16',
    'imax-65': 'imax65',
  };

  const CAMERA_LENS_ART_FALLBACK = {
    'arri-signature-47': 'prime-50',
    'arri-ultra-24': 'prime-35',
    'cooke-s4-50': 'prime-50',
    'cooke-s5-32': 'prime-35',
    'zeiss-supreme-35': 'prime-35',
    'zeiss-cp3-50': 'prime-50',
    'angenieux-24-290': 'zoom-70-200',
    'angenieux-15-40': 'zoom-16-35',
    'sony-cinealta-50': 'prime-50',
    'canon-cne-50': 'prime-50',
    'sigma-cine-35': 'prime-35',
    'dzofilm-vespid-25': 'prime-35',
    'tokina-vista-50': 'prime-50',
    'panavision-anamorphic': 'anamorphic-40',
    'laowa-24-probe': 'probe-macro',
    'laowa-8-fisheye': 'fisheye-8',
  };

  function cameraVectorArt(groupKey, option) {
    if (groupKey === 'body') {
      const id = CAMERA_ART_FALLBACK[option.id] || option.id;
      return (CAMERA_BODY_ART[id] || CAMERA_BODY_ART.auto)();
    }
    if (groupKey === 'lens') return cameraLensArt(CAMERA_LENS_ART_FALLBACK[option.id] || option.id);
    return cameraApertureArt(option.id);
  }

  /** 滚轮单项内容：焦距用大号数字，机身/镜头用实拍图，光圈用叶片矢量图 */
  function cameraWheelItemContent(group, option) {
    const wrap = document.createElement('span');
    wrap.className = 'cv-cam-wheel-face';
    if (group.key === 'focal') {
      if (option.value) {
        const num = document.createElement('span');
        num.className = 'cv-cam-wheel-num';
        num.textContent = String(option.value);
        const unit = document.createElement('span');
        unit.className = 'cv-cam-wheel-unit';
        unit.textContent = 'mm';
        wrap.append(num, unit);
      } else {
        const text = document.createElement('span');
        text.className = 'cv-cam-wheel-text';
        text.textContent = 'Auto';
        wrap.appendChild(text);
      }
      return wrap;
    }
    const photo = cameraPhotoPath(group.key, option.id);
    if (photo) {
      const box = document.createElement('span');
      box.className = 'cv-cam-wheel-photo';
      const img = document.createElement('img');
      img.src = photo;
      img.alt = option.name;
      img.draggable = false;
      img.onerror = () => {
        box.className = 'cv-cam-wheel-icon';
        box.innerHTML = cameraVectorArt(group.key, option);
      };
      box.appendChild(img);
      wrap.appendChild(box);
      return wrap;
    }
    const art = document.createElement('span');
    art.className = 'cv-cam-wheel-icon';
    art.innerHTML = cameraVectorArt(group.key, option);
    wrap.appendChild(art);
    return wrap;
  }

  function buildCameraSetupDials() {
    const host = $('cvCamDials');
    if (host.dataset.ready === '1') return;
    host.replaceChildren();
    CAMERA_SETUP_GROUPS.forEach((group) => {
      const col = document.createElement('div');
      col.className = 'cv-cam-dial';
      col.dataset.group = group.key;

      const arrow = (dir, symbol, label) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cv-cam-arrow';
        btn.dataset.dir = String(dir);
        btn.textContent = symbol;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.onclick = (event) => {
          event.stopPropagation();
          cycleCameraSetupValue(group.key, dir);
        };
        return btn;
      };

      // 垂直滚轮：每项 90px 高，容器 94px，通过 translateY 把当前项滚到正中（参照画布同款）
      const wheel = document.createElement('div');
      wheel.className = 'cv-cam-wheel';
      wheel.tabIndex = 0;
      wheel.setAttribute('role', 'listbox');
      const inner = document.createElement('div');
      inner.className = 'cv-cam-wheel-inner';
      const track = document.createElement('div');
      track.className = 'cv-cam-wheel-track';
      group.options.forEach((option) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'cv-cam-wheel-item';
        item.dataset.value = option.id;
        item.setAttribute('role', 'option');
        item.title = option.name;
        item.append(cameraWheelItemContent(group, option));
        // 焦距项本身已是「数字 + mm」，不再重复显示名称
        if (group.key !== 'focal') {
          const label = document.createElement('span');
          label.className = 'cv-cam-wheel-name';
          label.textContent = option.name;
          item.appendChild(label);
        }
        item.onclick = (event) => {
          event.stopPropagation();
          if (cameraSetupState.setup) cameraSetupState.setup[group.key] = option.id;
          closeCameraSetupOptions();
          renderCameraSetup();
        };
        track.appendChild(item);
      });
      inner.appendChild(track);
      wheel.appendChild(inner);
      // 点滚轮本体：弹出完整列表，长列表也能快速定位
      wheel.onclick = (event) => {
        event.stopPropagation();
        toggleCameraSetupOptions(col, group);
      };
      wheel.onkeydown = (event) => {
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          cycleCameraSetupValue(group.key, 1);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          cycleCameraSetupValue(group.key, -1);
        }
      };

      const name = document.createElement('div');
      name.className = 'cv-cam-dial-name';
      name.textContent = group.label;

      const options = document.createElement('div');
      options.className = 'cv-cam-options';

      col.append(arrow(1, '︿', `上一个${group.label}`), wheel, arrow(-1, '﹀', `下一个${group.label}`), name, options);
      host.appendChild(col);
    });
    host.dataset.ready = '1';
  }

  function cycleCameraSetupValue(key, step) {
    const setup = cameraSetupState.setup;
    if (!setup) return;
    const group = cameraSetupGroup(key);
    const size = group.options.length;
    const index = group.options.findIndex((option) => option.id === (setup[key] || ''));
    const next = (((index < 0 ? 0 : index) + step) % size + size) % size;
    setup[key] = group.options[next].id;
    renderCameraSetup();
  }

  function cycleCameraSetupBar(key) {
    const setup = cameraSetupState.setup;
    if (!setup) return;
    const list = key === 'ratio' ? CAMERA_SETUP_RATIOS : (key === 'iso' ? CAMERA_SETUP_ISO : CAMERA_SETUP_WB);
    const index = list.indexOf(setup[key]);
    setup[key] = list[(index + 1) % list.length] || list[0];
    renderCameraSetup();
  }

  /** 「全部重置」：六项参数回到 Auto，仅保留当前画幅比例 */
  function resetCameraSetup() {
    const setup = cameraSetupState.setup;
    if (!setup) return;
    setup.body = '';
    setup.lens = '';
    setup.focal = '';
    setup.aperture = '';
    setup.iso = 'Auto';
    setup.wb = 'Auto';
    closeCameraSetupOptions();
    renderCameraSetup();
  }

  function closeCameraSetupOptions() {
    document.querySelectorAll('#cvCamDials .cv-cam-options.show').forEach((panel) => panel.classList.remove('show'));
  }

  /** 点圆环弹出直选列表，避免只能一格一格循环 */
  function toggleCameraSetupOptions(col, group) {
    const panel = col.querySelector('.cv-cam-options');
    if (!panel) return;
    const show = !panel.classList.contains('show');
    closeCameraSetupOptions();
    if (!show) return;
    const setup = cameraSetupState.setup;
    panel.replaceChildren();
    group.options.forEach((option) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.value = option.id;
      btn.textContent = option.name;
      btn.classList.toggle('on', option.id === ((setup && setup[group.key]) || ''));
      btn.onclick = (event) => {
        event.stopPropagation();
        if (cameraSetupState.setup) cameraSetupState.setup[group.key] = option.id;
        closeCameraSetupOptions();
        renderCameraSetup();
      };
      panel.appendChild(btn);
    });
    panel.classList.add('show');
    const picked = panel.querySelector('button.on');
    if (picked) picked.scrollIntoView({ block: 'nearest' });
  }

  function openCameraSetup(node, prompt, onApplied) {
    if (!node) return;
    closeImageNodePopovers();
    cameraSetupState.node = node;
    cameraSetupState.prompt = prompt || null;
    cameraSetupState.onApplied = typeof onApplied === 'function' ? onApplied : null;
    cameraSetupState.returnFocus = document.activeElement;
    cameraSetupState.setup = normalizeCameraSetup(node.cameraSetup, node);
    // 先建好滚轮并定位再显示，避免每次打开都播放一次滚动动画
    buildCameraSetupDials();
    closeCameraSetupOptions();
    renderCameraSetup();
    paintCameraSetupShot();
    $('cvCameraSetup').classList.add('show');
    $('cvCamApply').focus();
  }

  /** ×、Esc、点遮罩：本次旋钮改动只存在内存副本，直接关闭即等同于丢弃 */
  function closeCameraSetup() {
    const modal = $('cvCameraSetup');
    if (!modal || !modal.classList.contains('show')) return false;
    modal.classList.remove('show');
    closeCameraSetupOptions();
    const returnFocus = cameraSetupState.returnFocus;
    cameraSetupState.node = null;
    cameraSetupState.prompt = null;
    cameraSetupState.onApplied = null;
    cameraSetupState.returnFocus = null;
    cameraSetupState.setup = null;
    if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
    return true;
  }

  function applyCameraSetup() {
    const state = cameraSetupState;
    if (!state.node || !state.setup) return;
    const node = state.node;
    const prompt = state.prompt;
    const setup = state.setup;
    const affix = cameraSetupAffix(setup);
    const previousAffix = node.cameraSetup ? cameraSetupAffix(normalizeCameraSetup(node.cameraSetup, node)) : '';
    const source = prompt ? prompt.value : (node.prompt || '');
    let next = removeVisualPresetAffix(source, previousAffix).replace(/\s+$/, '');
    if (affix) next = next ? next + '\n' + affix : affix;
    node.cameraSetup = Object.assign({}, setup);
    node.ratio = setup.ratio;
    node.prompt = next;
    if (prompt) prompt.value = next;
    const onApplied = state.onApplied;
    if (onApplied) onApplied();
    pushHistory();
    scheduleSave();
    closeCameraSetup();
    if (prompt) prompt.focus();
    toast('相机设置已应用');
  }

  /** 弹窗左下「镜头语言预设…」：保留原 8 项镜头语言预设库入口 */
  function openCameraLensPresetGallery() {
    const node = cameraSetupState.node;
    const prompt = cameraSetupState.prompt;
    const onApplied = cameraSetupState.onApplied;
    const category = VIDEO_PRESET_CATEGORIES.find((item) => item.key === 'camera');
    closeCameraSetup();
    if (!node || !prompt || !category) return;
    openImagePresetGallery(category, node, prompt, onApplied || undefined);
  }

  function bindCameraSetup() {
    $('cvCamSetupClose').onclick = closeCameraSetup;
    $('cvCamApply').onclick = applyCameraSetup;
    $('cvCamReset').onclick = resetCameraSetup;
    $('cvCamRatio').onclick = () => cycleCameraSetupBar('ratio');
    $('cvCamIso').onclick = () => cycleCameraSetupBar('iso');
    $('cvCamWb').onclick = () => cycleCameraSetupBar('wb');
    $('cvCamLensPresets').onclick = openCameraLensPresetGallery;
    $('cvCameraSetup').addEventListener('mousedown', (event) => {
      if (event.target === $('cvCameraSetup')) closeCameraSetup();
    });
    document.addEventListener('mousedown', (event) => {
      if (event.target.closest('#cvCamDials .cv-cam-options') || event.target.closest('#cvCamDials .cv-cam-wheel')) return;
      closeCameraSetupOptions();
    });
  }

  /** 清晰度为长边基准，按比例换算为后端接受的偶数尺寸。 */
  function imageNodeSize(ratio, quality) {
    const base = { '1K': 1024, '2K': 2048, '4K': 4096 }[quality] || 1024;
    const parts = String(ratio || '1:1').split(':').map(Number);
    const rw = parts[0] > 0 ? parts[0] : 1;
    const rh = parts[1] > 0 ? parts[1] : 1;
    const even = (value) => Math.max(2, Math.round(value / 2) * 2);
    return rw >= rh
      ? `${base}x${even((base * rh) / rw)}`
      : `${even((base * rw) / rh)}x${base}`;
  }

  function closeImageNodePopovers(except) {
    let closed = false;
    document.querySelectorAll('.cv-img-pop.show').forEach((pop) => {
      if (pop === except) return;
      pop.classList.remove('show');
      closed = true;
    });
    document.querySelectorAll('#cvImgEditorCard.cv-pop-open,#cvTextEditorCard.cv-pop-open,#cvVideoEditorCard.cv-pop-open').forEach((host) => {
      if (!host.querySelector('.cv-img-pop.show')) host.classList.remove('cv-pop-open');
    });
    return closed;
  }

  function toggleImageNodePopover(pop) {
    const show = !pop.classList.contains('show');
    closeImageNodePopovers(pop);
    pop.classList.toggle('show', show);
    const host = pop.closest('#cvImgEditorCard,#cvTextEditorCard,#cvVideoEditorCard');
    if (host) host.classList.toggle('cv-pop-open', !!host.querySelector('.cv-img-pop.show'));
  }

  function imageNodeRefs(node) {
    const ids = Array.isArray(node.refIds) ? node.refIds : [];
    return ids
      .map((id) => cv.nodes.find((item) => item.id === id && item.type === 'image' && item.src && item.id !== node.id))
      .filter(Boolean)
      .slice(0, 3);
  }

  function addImageNodeRef(node, id) {
    const refs = imageNodeRefs(node).map((item) => item.id);
    if (refs.includes(id)) return true;
    if (refs.length >= 3) return false;
    refs.push(id);
    node.refIds = refs;
    return true;
  }

  function renderImageModelList(list) {
    const isSelect = list.tagName === 'SELECT';
    const current = isSelect ? (list.dataset.modelValue ?? list.value) : '';
    list.innerHTML = '';
    if (isSelect) list.appendChild(new Option('默认模型', ''));
    const seen = new Set();
    const configured = ((presetCat.data && presetCat.data.image) || []);
    const builtIn = [...DIRECT_IMAGE_MODELS, ...RECOMMEND_IMAGE_MODELS]
      .map((item) => ({ model: item.id, displayName: item.name }));
    [...configured, ...builtIn].forEach((item) => {
      const value = String(item.model || item.id || '').trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      const label = item.displayName || item.name || value;
      const option = document.createElement('option');
      option.value = value;
      option.label = label;
      if (isSelect) option.textContent = label;
      list.appendChild(option);
    });
    if (!isSelect) return;
    if (current && !seen.has(current)) list.appendChild(new Option(current, current));
    list.appendChild(new Option('自定义模型…', '__custom'));
    list.value = current;
  }

  function refreshImageModelLists() {
    document.querySelectorAll('datalist.cv-img-model-list,select.cv-img-model-list').forEach(renderImageModelList);
  }

  function imageNodeEditor(node) {
    const foot = generatorEditor();
    foot.classList.add('cv-img-editor');
    const running = cv.running.has(node.id);

    const tabs = document.createElement('div');
    tabs.className = 'cv-img-tabs';
    const tools = document.createElement('div');
    tools.className = 'cv-img-tools';
    const promptWrap = document.createElement('div');
    promptWrap.className = 'cv-img-prompt-wrap';
    const prompt = document.createElement('textarea');
    prompt.className = 'cv-ta cv-img-prompt';
    prompt.rows = 3;
    prompt.placeholder = '描述你想要生成的画面内容，@引用素材';
    prompt.value = node.prompt || '';
    bindGeneratorInput(prompt, node, 'prompt');
    const mention = document.createElement('div');
    mention.className = 'cv-pop cv-img-pop cv-img-mention';
    promptWrap.append(prompt, mention);

    const params = document.createElement('div');
    params.className = 'cv-img-params';
    const status = document.createElement('div');
    status.className = 'cv-gen-status cv-img-status';
    status.textContent = running ? '正在生成…' : (hasImageKey() ? '' : '请先在设置 → 模型接入配置图片 Key');

    const tabButtons = {};
    const updateTabs = () => {
      IMAGE_NODE_PRESETS.forEach((category) => {
        const selected = visualPresetById(category, node[category.key] || '');
        const tab = tabButtons[category.key];
        tab.querySelector('.cv-img-tab-name').textContent = category.label;
        tab.querySelector('.cv-img-tab-current').textContent = selected ? selected.name : '默认';
        // 选项卡缩略图：优先本地 AI 缩略图，其次内置示例图，未选预设时用该分类代表图
        paintVideoPresetThumb(tab.querySelector('.cv-img-tab-thumb'), category, selected);
      });
    };
    IMAGE_NODE_PRESETS.forEach((category) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'cv-img-tab cv-img-chip';
      tab.dataset.preset = category.key;
      tab.title = `打开${category.label}预设库`;
      tab.innerHTML = '<span class="cv-img-tab-thumb" aria-hidden="true"></span><span class="cv-img-tab-copy"><span class="cv-img-tab-name"></span><span class="cv-img-tab-current"></span></span>';
      tabButtons[category.key] = tab;
      tab.onclick = (event) => {
        event.stopPropagation();
        openImagePresetGallery(category, node, prompt, updateTabs);
      };
      tabs.appendChild(tab);
    });
    updateTabs();

    const leftTools = document.createElement('div');
    leftTools.className = 'cv-img-tools-group';
    const rightTools = document.createElement('div');
    rightTools.className = 'cv-img-tools-group cv-img-tools-right';
    const toolButton = (label, title, icon) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-mini cv-img-tool cv-img-pop-btn' + (icon ? ' cv-img-icon' : '');
      btn.textContent = label;
      btn.dataset.idleLabel = label;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      return btn;
    };

    const upload = toolButton('⇧ 上传', '上传图片并回填当前节点');
    upload.onclick = (e) => {
      e.stopPropagation();
      uploadImageNode(node, status);
    };
    leftTools.appendChild(upload);

    const refWrap = document.createElement('div');
    refWrap.className = 'cv-img-pop-wrap';
    const refBtn = toolButton('▧ 画布参考', '选择其他图片节点作为参考，最多 3 张');
    const refPop = document.createElement('div');
    refPop.className = 'cv-pop cv-img-pop cv-img-tool-pop cv-img-ref-pop';
    const updateRefButton = () => {
      const count = imageNodeRefs(node).length;
      refBtn.textContent = count ? `▧ 画布参考 ${count}/3` : '▧ 画布参考';
    };
    updateRefButton();
    refBtn.onclick = (e) => {
      e.stopPropagation();
      renderImageReferenceMenu(node, refPop, updateRefButton);
      toggleImageNodePopover(refPop);
    };
    refWrap.append(refBtn, refPop);
    leftTools.appendChild(refWrap);

    const tplWrap = document.createElement('div');
    tplWrap.className = 'cv-img-pop-wrap';
    const tplBtn = toolButton('▤ 预设提示词', '从提示词模板库插入');
    const tplPop = document.createElement('div');
    tplPop.className = 'cv-pop cv-img-pop cv-img-tool-pop cv-img-template-pop';
    tplWrap.append(tplBtn, tplPop);
    leftTools.appendChild(tplWrap);

    const optimize = toolButton('✦', '使用已配置的大语言模型优化提示词', true);
    optimize.onclick = (e) => {
      e.stopPropagation();
      optimizeImageNodePrompt(node, prompt, optimize, status);
    };
    rightTools.appendChild(optimize);

    const advWrap = document.createElement('div');
    advWrap.className = 'cv-img-pop-wrap';
    const advBtn = toolButton('⚙', '高级参数：种子与负面提示词', true);
    const advPop = document.createElement('div');
    advPop.className = 'cv-pop cv-img-pop cv-img-tool-pop cv-img-advanced-pop';
    const seedLabel = document.createElement('label');
    seedLabel.className = 'cv-img-field-label';
    seedLabel.textContent = '种子（留空随机）';
    const seed = document.createElement('input');
    seed.className = 'cv-inp';
    seed.type = 'number';
    seed.step = '1';
    seed.placeholder = '留空随机';
    seed.value = node.seed ?? '';
    bindGeneratorInput(seed, node, 'seed');
    const negativeLabel = document.createElement('label');
    negativeLabel.className = 'cv-img-field-label';
    negativeLabel.textContent = '负面提示词';
    const negative = document.createElement('textarea');
    negative.className = 'cv-ta';
    negative.rows = 2;
    negative.placeholder = '不希望出现的内容';
    negative.value = node.negative || '';
    bindGeneratorInput(negative, node, 'negative');
    advPop.append(seedLabel, seed, negativeLabel, negative);
    advBtn.onclick = (e) => {
      e.stopPropagation();
      toggleImageNodePopover(advPop);
    };
    advWrap.appendChild(advPop);
    rightTools.appendChild(advBtn);
    tools.append(leftTools, rightTools);

    prompt.addEventListener('input', () => {
      renderImageMentionMenu(node, prompt, mention, updateRefButton);
    });
    prompt.addEventListener('blur', () => {
      setTimeout(() => {
        mention.classList.remove('show');
        const host = mention.closest('#cvImgEditorCard');
        if (host && !host.querySelector('.cv-img-pop.show')) host.classList.remove('cv-pop-open');
      }, 160);
    });

    const row = document.createElement('div');
    row.className = 'cv-row cv-img-param-row';
    const modelWrap = document.createElement('div');
    modelWrap.className = 'cv-img-model-wrap';
    const model = document.createElement('select');
    model.className = 'cv-sel cv-img-model cv-img-model-list';
    model.title = '图片模型';
    model.dataset.modelValue = node.model || '';
    const customModel = document.createElement('input');
    customModel.className = 'cv-inp cv-img-custom-model';
    customModel.placeholder = '输入自定义模型，留空用默认';
    customModel.title = '自定义图片模型';
    customModel.autocomplete = 'off';
    customModel.value = node.model || '';
    customModel.style.display = 'none';
    const modelList = document.createElement('datalist');
    modelList.id = 'cvImageModels-' + uuid();
    modelList.className = 'cv-img-model-list';
    customModel.setAttribute('list', modelList.id);
    renderImageModelList(model);
    renderImageModelList(modelList);
    model.onchange = () => {
      if (model.value === '__custom') {
        customModel.value = node.model || '';
        model.style.display = 'none';
        customModel.style.display = '';
        renderImageModelList(modelList);
        customModel.focus();
        customModel.select();
        return;
      }
      node.model = model.value;
      model.dataset.modelValue = model.value;
      pushHistory();
      scheduleSave();
    };
    bindGeneratorInput(customModel, node, 'model');
    customModel.addEventListener('input', () => {
      model.dataset.modelValue = customModel.value;
    });
    customModel.addEventListener('focus', () => renderImageModelList(modelList));
    customModel.addEventListener('blur', () => {
      customModel.style.display = 'none';
      model.style.display = '';
      renderImageModelList(model);
    });
    customModel.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        customModel.blur();
      }
    });
    modelWrap.append(model, customModel, modelList);

    const ratioLabel = document.createElement('span');
    ratioLabel.className = 'cv-gen-note';
    ratioLabel.textContent = '比例';
    const ratio = generatorSelect(['1:1', '16:9', '9:16', '4:3', '3:4'], node.ratio || '16:9');
    ratio.title = '图片比例';
    ratio.onchange = () => {
      node.ratio = ratio.value;
      pushHistory();
      scheduleSave();
    };
    const qualityLabel = document.createElement('span');
    qualityLabel.className = 'cv-gen-note';
    qualityLabel.textContent = '清晰度';
    const quality = generatorSelect(['1K', '2K', '4K'], node.quality || '2K');
    quality.title = '清晰度（长边基准）';
    quality.onchange = () => {
      node.quality = quality.value;
      pushHistory();
      scheduleSave();
    };
    const countLabel = document.createElement('span');
    countLabel.className = 'cv-gen-note';
    countLabel.textContent = '张数';
    const count = generatorSelect([1, 2, 3, 4], node.count || 1, ' 张');
    count.title = '生成张数';
    count.onchange = () => {
      node.count = Number(count.value);
      pushHistory();
      scheduleSave();
    };
    const bottomSettings = toolButton('⚙', '高级参数设置', true);
    bottomSettings.onclick = (e) => {
      e.stopPropagation();
      toggleImageNodePopover(advPop);
    };
    const bottomOptimize = toolButton('✦', '优化提示词', true);
    bottomOptimize.onclick = (e) => {
      e.stopPropagation();
      optimizeImageNodePrompt(node, prompt, bottomOptimize, status);
    };
    const bottomParams = toolButton('☷', '高级参数', true);
    bottomParams.onclick = (e) => {
      e.stopPropagation();
      toggleImageNodePopover(advPop);
    };
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'cv-mini primary cv-img-run';
    run.textContent = running ? '生成中…' : '⚡ 生成';
    run.disabled = running || !hasImageKey();
    run.title = hasImageKey() ? '按顺序生成图片' : '请先在设置 → 模型接入配置图片 Key';
    run.onclick = (e) => {
      e.stopPropagation();
      runImageGenerator(node, run, status);
    };
    const bottomActions = document.createElement('div');
    bottomActions.className = 'cv-img-bottom-actions';
    bottomActions.append(bottomOptimize, bottomParams, run, advWrap);
    row.append(modelWrap, ratioLabel, ratio, qualityLabel, quality, countLabel, count, bottomSettings, bottomActions);
    params.append(row);

    tplBtn.onclick = (e) => {
      e.stopPropagation();
      renderPromptTemplateMenu(node, prompt, tplPop, ratio, 'prompt');
      toggleImageNodePopover(tplPop);
    };

    foot.append(tabs, tools, promptWrap, params, status);
    return foot;
  }

  function renderImageReferenceMenu(node, pop, onChange) {
    pop.innerHTML = '';
    const images = cv.nodes.filter((item) => item.type === 'image' && item.id !== node.id && item.src);
    if (!images.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-pop-row';
      empty.textContent = '画布中还没有其他图片节点';
      pop.appendChild(empty);
      return;
    }
    const selected = new Set(Array.isArray(node.refIds) ? node.refIds : []);
    images.forEach((item) => {
      const choice = document.createElement('button');
      choice.type = 'button';
      const checked = selected.has(item.id);
      choice.className = 'cv-img-choice' + (checked ? ' on' : '');
      choice.textContent = (checked ? '✓ ' : '') + (item.title || '图片节点');
      choice.title = item.title || item.src;
      choice.onclick = (e) => {
        e.stopPropagation();
        const refs = new Set(imageNodeRefs(node).map((ref) => ref.id));
        if (refs.has(item.id)) refs.delete(item.id);
        else {
          if (refs.size >= 3) return toast('画布参考最多选择 3 张图片');
          refs.add(item.id);
        }
        node.refIds = Array.from(refs);
        pushHistory();
        scheduleSave();
        onChange();
        renderImageReferenceMenu(node, pop, onChange);
      };
      pop.appendChild(choice);
    });
  }

  function renderPromptTemplateMenu(node, prompt, pop, ratio, field) {
    pop.innerHTML = '';
    const templates = (presetCat.data && presetCat.data.promptTemplates) || [];
    if (!templates.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-pop-row';
      empty.textContent = presetCat.error
        ? '模板读取失败：' + presetCat.error
        : (presetCat.data ? '没有读取到提示词模板' : (presetCat.ready ? '提示词模板接口不可用' : '正在读取提示词模板…'));
      pop.appendChild(empty);
      return;
    }
    templates.forEach((tpl) => {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.className = 'cv-img-choice';
      choice.textContent = (tpl.name || tpl.id) + (tpl.group ? ' · ' + tpl.group : '');
      choice.title = tpl.desc || '';
      choice.onclick = (e) => {
        e.stopPropagation();
        const text = String(tpl.prompt || '').trim();
        if (!text) {
          toast('这个模板没有正文');
          return;
        }
        const current = prompt.value.trim();
        prompt.value = current ? prompt.value.replace(/\s+$/, '') + '\n\n' + text : text;
        node[field] = prompt.value;
        if (ratio && tpl.suggestRatio && Array.from(ratio.options).some((option) => option.value === tpl.suggestRatio)) {
          ratio.value = tpl.suggestRatio;
          node.ratio = tpl.suggestRatio;
          if (typeof ratio.syncValue === 'function') ratio.syncValue();
        }
        if (field === 'text') updateTextNodePreview(node);
        closeImageNodePopovers();
        pushHistory();
        scheduleSave();
        prompt.focus();
        toast('已插入模板：' + (tpl.name || '提示词模板'));
      };
      pop.appendChild(choice);
    });
  }

  function renderImageMentionMenu(node, prompt, menu, onRefsChanged) {
    const caret = prompt.selectionStart || 0;
    const match = /@([^\s@]*)$/.exec(prompt.value.slice(0, caret));
    if (!match) {
      closeImageNodePopovers();
      return;
    }
    const key = match[1].toLowerCase();
    const allowed = new Set(['image', 'video', 'audio', 'text', 'script']);
    const items = cv.nodes.filter((item) => {
      if (item.id === node.id || !allowed.has(item.type)) return false;
      const label = item.title || item.name || typeLabel(item.type);
      return label.toLowerCase().includes(key);
    }).slice(0, 8);
    menu.innerHTML = '';
    if (!items.length) {
      closeImageNodePopovers();
      return;
    }
    items.forEach((item) => {
      const label = item.title || item.name || typeLabel(item.type);
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.textContent = label + ' · ' + typeLabel(item.type);
      choice.onmousedown = (e) => e.preventDefault();
      choice.onclick = (e) => {
        e.stopPropagation();
        prompt.value = prompt.value.slice(0, caret).replace(/@([^\s@]*)$/, '@' + label + ' ') + prompt.value.slice(caret);
        node.prompt = prompt.value;
        if (item.type === 'image' && !addImageNodeRef(node, item.id)) {
          toast('已插入引用；参考图最多 3 张，未加入画布参考');
        }
        onRefsChanged();
        closeImageNodePopovers();
        pushHistory();
        scheduleSave();
        prompt.focus();
        const nextCaret = caret - match[0].length + label.length + 2;
        prompt.setSelectionRange(nextCaret, nextCaret);
      };
      menu.appendChild(choice);
    });
    if (!menu.classList.contains('show')) toggleImageNodePopover(menu);
  }

  async function uploadImageNode(node, status) {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    try {
      const files = await api.canvasImport(id);
      if (!files || !files.length) return;
      const file = files.find((item) => item.kind === 'image');
      if (!file) {
        status.textContent = '没有选中图片文件';
        return toast('没有选中图片文件');
      }
      node.src = file.path;
      const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
      refreshNodeImage(node, el);
      pushHistory();
      scheduleSave();
      status.textContent = '已上传图片';
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      status.textContent = '上传失败：' + message;
      toast('上传失败：' + message);
    }
  }

  async function optimizeImageNodePrompt(node, prompt, btn, status) {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    if (!(typeof state !== 'undefined' && state.info && state.info.hasKey)) {
      status.textContent = '未配置大语言模型，请先在设置 → 模型接入完成配置';
      return toast('未配置大语言模型，请先在设置 → 模型接入完成配置');
    }
    const source = String(prompt.value || '').trim();
    if (!source) {
      status.textContent = '请先填写需要优化的提示词';
      return toast('请先填写需要优化的提示词');
    }
    btn.disabled = true;
    btn.textContent = '优化中…';
    status.textContent = '正在优化提示词…';
    try {
      const res = await api.aiJson({
        projectId: id,
        system: '你是图片生成提示词专家。优化用户提示词，保留已有画面约束和 @素材引用，只输出 JSON 对象 {"prompt":"优化后的提示词"}，不要 Markdown 或解释。',
        prompt: source,
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '提示词优化接口未知错误');
      const optimized = res.data && typeof res.data.prompt === 'string' ? res.data.prompt.trim() : '';
      if (!optimized) throw new Error('模型没有返回有效的 prompt 字段');
      prompt.value = optimized;
      node.prompt = optimized;
      pushHistory();
      scheduleSave();
      status.textContent = '提示词已优化';
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      status.textContent = '优化失败：' + message;
      toast('提示词优化失败：' + message);
    } finally {
      btn.disabled = false;
      btn.textContent = btn.dataset.idleLabel || '提示词优化';
    }
  }

  function renderTextModelList(select) {
    const current = String((typeof state !== 'undefined' && state.info && state.info.model) || '').trim();
    const catalog = (presetCat.data && Array.isArray(presetCat.data.modelCatalog)) ? presetCat.data.modelCatalog : [];
    const currentItem = catalog.find((item) => item && item.id === current);
    select.innerHTML = '';
    select.appendChild(new Option(
      current ? `${(currentItem && currentItem.name) || current} · 当前配置` : '未配置 LLM · 请去设置',
      current,
    ));
    const group = document.createElement('optgroup');
    group.label = '参照画布 LLM 预设（显示）';
    catalog.forEach((item) => {
      if (!item || !item.id || item.id === current) return;
      const option = new Option(item.name || item.id, item.id);
      option.disabled = true;
      group.appendChild(option);
    });
    if (group.childElementCount) select.appendChild(group);
    select.value = current;
    select.title = current
      ? `实际调用使用当前配置模型：${current}；可在设置 → 模型接入中切换`
      : '请先在设置 → 模型接入中配置大语言模型';
  }

  function refreshTextModelLists() {
    document.querySelectorAll('select.cv-text-model').forEach(renderTextModelList);
  }

  /** 视频模型预设加载完成后重建已打开的视频卡片，让模型下拉与圆点立即生效 */
  function refreshVideoModelLists() {
    const card = $('cvVideoEditorCard');
    if (!card || !card.classList.contains('show')) return;
    card._editorNode = null;
    syncVideoEditorCard();
  }

  async function runTextNodeLlm(node, prompt, btn, status, mode) {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    if (!(typeof state !== 'undefined' && state.info && state.info.hasKey)) {
      status.textContent = '未配置大语言模型，请先在设置 → 模型接入完成配置';
      return toast('未配置大语言模型，请先在设置 → 模型接入完成配置');
    }
    const source = String(prompt.value || '').trim();
    if (!source) {
      status.textContent = '请先填写文本内容';
      return toast('请先填写文本内容');
    }
    const translating = mode === 'translate';
    const target = /[\u4e00-\u9fff]/.test(source) ? '英文' : '中文';
    const idleLabel = btn.dataset.idleLabel || (translating ? '翻译' : '⚡ 生成');
    btn.disabled = true;
    btn.textContent = translating ? '翻译中…' : '生成中…';
    status.textContent = translating ? `正在翻译为${target}…` : '正在续写并完善文本…';
    try {
      const system = translating
        ? `你是专业翻译。把用户文本完整翻译为${target}，保留原有换行与含义，只输出 JSON 对象 {"text":"翻译后的文本"}，不要 Markdown 或解释。`
        : '你是影视创作与叙事专家。根据用户已有文本续写并完善为更完整、具体、可执行的画面或故事描述，保留原意和已有约束，只输出 JSON 对象 {"text":"完善后的完整文本"}，不要 Markdown 或解释。';
      const res = await api.aiJson({ projectId: id, system, prompt: source });
      if (!res || !res.ok) throw new Error((res && res.error) || '大语言模型接口未知错误');
      const next = res.data && typeof res.data.text === 'string' ? res.data.text.trim() : '';
      if (!next) throw new Error('模型没有返回有效的 text 字段');
      prompt.value = next;
      node.text = next;
      updateTextNodePreview(node);
      pushHistory();
      scheduleSave();
      status.textContent = translating ? `已翻译为${target}` : '文本已续写并完善';
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      status.textContent = (translating ? '翻译失败：' : '生成失败：') + message;
      toast((translating ? '翻译失败：' : '文本生成失败：') + message);
    } finally {
      btn.disabled = false;
      btn.textContent = idleLabel;
    }
  }

  function textNodeEditor(node) {
    const foot = generatorEditor();
    foot.classList.add('cv-text-editor');

    const tools = document.createElement('div');
    tools.className = 'cv-row cv-text-tools';
    const tplWrap = document.createElement('div');
    tplWrap.className = 'cv-img-pop-wrap';
    const tplBtn = document.createElement('button');
    tplBtn.type = 'button';
    tplBtn.className = 'cv-mini cv-img-tool cv-img-pop-btn';
    tplBtn.textContent = '▤ 预设提示词';
    tplBtn.title = '从提示词模板库插入';
    const tplPop = document.createElement('div');
    tplPop.className = 'cv-pop cv-img-pop cv-img-tool-pop cv-img-template-pop';
    tplWrap.append(tplBtn, tplPop);
    tools.appendChild(tplWrap);
    // 有文本后空态入口收起，这里保留同样的三个动作，避免功能失效
    const quickActions = document.createElement('div');
    quickActions.className = 'cv-text-actions';
    [['video', '▶ 文生视频'], ['reverse', '▣ 图片反推提示词'], ['music', '♫ 文字生音乐']].forEach(([action, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cv-mini cv-img-tool';
      b.textContent = label;
      b.onclick = () => textNodeAction(node, action);
      quickActions.appendChild(b);
    });
    tools.appendChild(quickActions);

    const prompt = document.createElement('textarea');
    prompt.className = 'cv-ta cv-text-prompt';
    prompt.rows = 4;
    prompt.placeholder = '编写画面或故事描述，也可用生成续写完善';
    prompt.value = textNodeValue(node);
    prompt.addEventListener('input', () => {
      node.text = prompt.value;
      updateTextNodePreview(node);
      scheduleSave();
      clearTimeout(cv.textTimer);
      cv.textTimer = setTimeout(pushHistory, 1200);
    });

    const status = document.createElement('div');
    status.className = 'cv-gen-status cv-text-status';
    status.setAttribute('role', 'status');
    status.textContent = typeof state !== 'undefined' && state.info && state.info.hasKey
      ? ''
      : '未配置大语言模型，请先在设置 → 模型接入完成配置';

    const bottom = document.createElement('div');
    bottom.className = 'cv-row cv-text-bottom';
    const model = document.createElement('select');
    model.className = 'cv-sel cv-text-model';
    model.setAttribute('aria-label', '大语言模型');
    renderTextModelList(model);
    const actions = document.createElement('div');
    actions.className = 'cv-text-actions';
    const translate = document.createElement('button');
    translate.type = 'button';
    translate.className = 'cv-mini';
    translate.textContent = '翻译';
    translate.dataset.idleLabel = '翻译';
    translate.title = '使用当前配置的大语言模型进行中英互译';
    translate.onclick = (event) => {
      event.stopPropagation();
      void runTextNodeLlm(node, prompt, translate, status, 'translate');
    };
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'cv-mini primary';
    run.textContent = '⚡ 生成';
    run.dataset.idleLabel = '⚡ 生成';
    run.title = '使用当前配置的大语言模型续写并完善文本';
    run.onclick = (event) => {
      event.stopPropagation();
      void runTextNodeLlm(node, prompt, run, status, 'generate');
    };
    actions.append(translate, run);
    bottom.append(model, actions);

    tplBtn.onclick = (event) => {
      event.stopPropagation();
      renderPromptTemplateMenu(node, prompt, tplPop, null, 'text');
      toggleImageNodePopover(tplPop);
    };
    foot.append(tools, prompt, bottom, status);
    return foot;
  }

  function createVideoFromText(node) {
    const created = addNode({
      id: uuid(),
      type: 'video',
      prompt: textNodeValue(node).trim(),
      ratio: '16:9',
      duration: 10,
      resolution: '1080P',
      count: 1,
      mode: 'text',
      engine: 'direct',
      model: '',
      style: '',
      color: '',
      comp: '',
      rhythm: '',
      camera: '',
      move: '',
      workflow: '',
      workflowName: '',
      frameRefIds: [],
      x: Math.round(node.x + (node.w || 280) + 90),
      y: Math.round(node.y),
      w: 520,
    });
    if (!created) return;
    cv.edges.push({ id: 'e' + uuid(), from: node.id, to: created.id });
    selectOnly(created.id);
    drawEdges();
    pushHistory();
    scheduleSave();
    toast('已创建文生视频节点并连线');
  }

  /** 文本节点卡片的行内状态区（卡片可能已重建，统一按当前 DOM 取） */
  function textNodeStatusEl(node) {
    const card = $('cvTextEditorCard');
    return card && card.dataset.nodeId === node.id ? card.querySelector('.cv-text-status') : null;
  }

  function pickTextReverseImage(node) {
    selectOnly(node.id);
    const images = cv.nodes.filter((item) => item.type === 'image' && item.src);
    const status = textNodeStatusEl(node);
    if (!images.length) {
      if (status) status.textContent = '画布上没有可反推的图片节点，先添加一张图片';
      return toast('画布上没有可反推的图片节点');
    }
    if (!(typeof state !== 'undefined' && state.info && state.info.hasKey)) {
      const message = '未配置大语言模型，请先到设置 → 模型接入配置视觉模型';
      if (status) status.textContent = message;
      return toast(message);
    }
    openRefPicker('选择要反推提示词的画布图片', images.map((item, index) => ({
      kind: 'image',
      path: item.src,
      label: item.title || `图片节点 ${index + 1}`,
      node: item,
    })), (picked) => {
      void applyTextReverseImage(node, picked && picked.node);
    });
  }

  /** 读图反推提示词：真调大语言模型，结果追加进文本节点，不覆盖已写内容 */
  async function applyTextReverseImage(node, source) {
    const setStatus = (text) => {
      const el = textNodeStatusEl(node);
      if (el) el.textContent = text;
    };
    const id = projectId();
    if (!id) {
      setStatus('先打开或新建一个项目');
      return toast('先打开或新建一个项目');
    }
    if (!source || !source.src) {
      setStatus('请选择一张有图的图片节点');
      return toast('请选择一张有图的图片节点');
    }
    setStatus('正在用大语言模型读图反推提示词…');
    let res = null;
    try {
      res = await api.describeImage({ id, file: nodeFilePath(source) });
    } catch (err) {
      const message = (err && err.message) || '反推失败';
      setStatus(message);
      return toast(message);
    }
    if (!res || !res.ok) {
      const message = (res && res.error) || '反推失败';
      setStatus(message);
      return toast(message);
    }
    const text = String(res.prompt || '').trim();
    if (!text) {
      setStatus('反推没有返回内容，当前模型可能不支持图片输入');
      return toast('反推没有返回内容');
    }
    const current = textNodeValue(node).trim();
    node.text = current ? `${current}\n${text}` : text;
    updateTextNodePreview(node);
    const card = $('cvTextEditorCard');
    if (card && card.dataset.nodeId === node.id) {
      const area = card.querySelector('.cv-text-prompt');
      if (area) area.value = node.text;
    }
    pushHistory();
    scheduleSave();
    setStatus('已反推并写入本节点：' + text);
    toast('图片提示词已反推并写入文本节点');
  }

  function sendTextToMusic(node) {
    const text = textNodeValue(node).trim();
    if (!text) return toast('请先填写文本内容');
    const style = $('muStyle');
    if (!style) return toast('音频页配乐提示词不可用');
    let custom = style.querySelector('option[data-text-node-prompt]');
    if (!custom) {
      custom = new Option('文本节点提示词', '');
      custom.dataset.textNodePrompt = 'true';
      style.appendChild(custom);
    }
    custom.value = text;
    style.value = text;
    style.title = text;
    go('audio');
    $('muStatus').textContent = '已写入文本节点内容，生成配乐时将加入提示词';
    $('musicCard').scrollIntoView({ block: 'center' });
    style.focus();
  }

  function textNodeAction(node, action) {
    if (action === 'write') {
      selectOnly(node.id);
      requestAnimationFrame(() => {
        const card = $('cvTextEditorCard');
        const prompt = card && card.dataset.nodeId === node.id ? card.querySelector('.cv-text-prompt') : null;
        if (!prompt) return;
        prompt.focus();
        prompt.setSelectionRange(prompt.value.length, prompt.value.length);
      });
    } else if (action === 'video') {
      createVideoFromText(node);
    } else if (action === 'reverse') {
      pickTextReverseImage(node);
    } else if (action === 'music') {
      sendTextToMusic(node);
    }
  }

  /* ── 视频节点：预览框 + 悬浮大编辑卡片 ── */
  const DEFAULT_VIDEO_CAPABILITIES = {
    ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    duration: { min: 4, max: 30, default: 10 },
    resolutions: [{ id: '480P', label: '480P' }, { id: '720P', label: '720P' }, { id: '1080P', label: '1080P' }, { id: '4K', label: '4K' }],
    counts: [1, 2, 4],
    modes: ['text', 'omni', 'image', 'frames', 'reference', 'edit', 'extend'],
    referenceLimits: {
      omni: { image: 30, video: 10, audio: 10 },
      reference: { image: 30, video: 0, audio: 0 },
      edit: { image: 30, video: 10, audio: 10, minVideo: 1 },
      extend: { image: 30, video: 10, audio: 10, minVideo: 1 },
    },
    modeRules: {
      image: { ratio: 'adaptive' }, frames: { ratio: 'adaptive' },
      edit: { ratio: 'adaptive', duration: -1 }, extend: { ratio: 'adaptive' },
    },
  };

  function videoCapabilities(model) {
    const all = presetCat.data && Array.isArray(presetCat.data.video) ? presetCat.data.video : [];
    const found = all.find((item) => item.id === model && item.capabilities);
    if (found) return found.capabilities;
    const provider = videoModelProvider(model);
    if (provider === 'kling') {
      return {
        ...DEFAULT_VIDEO_CAPABILITIES,
        duration: { min: 3, max: 45, default: 10 },
        resolutions: [{ id: '480P', label: '480P（样片）' }, { id: '1080P', label: '1080P' }],
        modes: ['text', 'image'], referenceLimits: {}, modeRules: {},
      };
    }
    if (provider === 'happywan') {
      return {
        ...DEFAULT_VIDEO_CAPABILITIES,
        duration: { min: 2, max: 45, default: 10 },
        resolutions: model === 'happywan-prime' ? DEFAULT_VIDEO_CAPABILITIES.resolutions : DEFAULT_VIDEO_CAPABILITIES.resolutions.slice(0, 3),
        referenceLimits: {
          omni: { image: 50, video: 10, audio: 10 }, reference: { image: 50, video: 0, audio: 0 },
          edit: { image: 50, video: 10, audio: 10, minVideo: 1 },
          extend: { image: 0, video: 10, audio: 0, minVideo: 1 },
        },
        modeRules: { edit: { ratio: 'adaptive', duration: -1 }, extend: { ratio: 'adaptive' } },
      };
    }
    if (model === 'star-video2.5-flash' || model === 'star-video2.6-flash') {
      return {
        ...DEFAULT_VIDEO_CAPABILITIES,
        resolutions: DEFAULT_VIDEO_CAPABILITIES.resolutions.slice(0, 3),
        referenceLimits: {
          omni: { image: 10, video: 5, audio: 5 }, reference: { image: 10, video: 0, audio: 0 },
          edit: { image: 10, video: 5, audio: 5, minVideo: 1 },
          extend: { image: 10, video: 5, audio: 5, minVideo: 1 },
        },
      };
    }
    if (model === 'star-video2.6') {
      return { ...DEFAULT_VIDEO_CAPABILITIES, resolutions: DEFAULT_VIDEO_CAPABILITIES.resolutions.slice(1) };
    }
    return DEFAULT_VIDEO_CAPABILITIES;
  }

  function videoMode(node) {
    const capabilities = videoCapabilities(node.model);
    const candidates = [String(node.mode || ''), videoFramePath(node, 1) ? 'frames' : '', videoFramePath(node, 0) ? 'image' : '', 'text'];
    return candidates.find((mode) => mode && capabilities.modes.includes(mode)) || capabilities.modes[0] || 'text';
  }

  function normalizeVideoOptions(node) {
    const capabilities = videoCapabilities(node.model);
    const mode = videoMode(node);
    const rule = capabilities.modeRules[mode] || {};
    node.mode = mode;
    node.ratio = rule.ratio || (capabilities.ratios.includes(node.ratio) ? node.ratio : '16:9');
    const rawDuration = Number(node.duration);
    const requested = rawDuration > 0 ? Math.round(rawDuration) : capabilities.duration.default;
    node.duration = rule.duration ?? Math.min(capabilities.duration.max, Math.max(capabilities.duration.min, requested));
    const resolutionIds = capabilities.resolutions.map((item) => item.id);
    node.resolution = resolutionIds.includes(node.resolution)
      ? node.resolution
      : (resolutionIds.includes('1080P') ? '1080P' : resolutionIds[0]);
    node.count = capabilities.counts.includes(Number(node.count)) ? Number(node.count) : 1;
    return node;
  }

  function videoReferences(node) {
    return (Array.isArray(node.references) ? node.references : []).filter((item) => item && ['image', 'video', 'audio'].includes(item.kind));
  }

  function videoReferencePath(reference) {
    const linked = reference.nodeId && cv.nodes.find((item) => item.id === reference.nodeId && item.type === reference.kind && item.src);
    const value = linked ? nodeFilePath(linked) : String(reference.path || '');
    return /^(https?:\/\/|asset:\/\/|oss:\/\/)/i.test(value) ? value : localImagePath(value);
  }

  function setVideoNodeMode(node, mode) {
    node.mode = mode;
    normalizeVideoOptions(node);
    pushHistory();
    scheduleSave();
    selectOnly(node.id);
    // 强制重建卡片，让模式、参数规则与素材区立刻同步
    const card = $('cvVideoEditorCard');
    if (card) card._editorNode = null;
    syncVideoEditorCard();
  }

  /** 画布参考里选中的图片节点：0=首帧，1=尾帧 */
  function videoFrameRef(node, index) {
    const refs = Array.isArray(node.frameRefIds) ? node.frameRefIds : [];
    const id = refs[index];
    if (!id) return null;
    return cv.nodes.find((item) => item.id === id && item.type === 'image' && item.src) || null;
  }

  function localImagePath(value) {
    const text = String(value || '');
    if (!text) return '';
    return safeDecode(text.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
  }

  function videoFramePath(node, index) {
    const ref = videoFrameRef(node, index);
    if (ref) return nodeFilePath(ref);
    const local = index === 0 ? node.firstFrameSrc : node.lastFrameSrc;
    if (local) return localImagePath(local);
    if (index === 0) {
      const upstreamImage = videoFirstFrame(node);
      if (upstreamImage) return nodeFilePath(upstreamImage);
    }
    return '';
  }

  function videoFrameLabel(node, index) {
    const ref = videoFrameRef(node, index);
    if (ref) return ref.title || ref.name || '画布图片节点';
    const local = index === 0 ? node.firstFrameSrc : node.lastFrameSrc;
    if (local) {
      const name = String(local).split(/[\\/]/).pop() || '本地图片';
      return '上传 · ' + name;
    }
    if (index === 0) {
      const upstreamImage = videoFirstFrame(node);
      if (upstreamImage) return (upstreamImage.title || upstreamImage.name || '图片节点') + '（上游连线）';
    }
    return '';
  }

  /** 模型所属服务商；空值默认方舟，历史方舟模型保持直连，其余返回空（走 ComfyUI） */
  function videoModelProvider(model) {
    const value = String(model || '').trim();
    if (!value) return 'ark';
    if (VIDEO_MODEL_PROVIDER[value]) return VIDEO_MODEL_PROVIDER[value];
    return /seedance|star-video|doubao-seedance/i.test(value) ? 'ark' : '';
  }

  function videoProviderMeta(provider) {
    return VIDEO_PROVIDER_META[provider] || VIDEO_PROVIDER_META.ark;
  }

  /* ── 视频节点运行时：字段归一化 / 格式判定 / 自定义播放器 ── */
  const VIDEO_MIME = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
  };

  /** 视频节点新增字段的默认值（旧 canvas.json 无需迁移） */
  function normalizeVideoNode(node) {
    if (!node || node.type !== 'video') return node;
    if (node.srcKind !== 'url' && node.srcKind !== 'file') {
      node.srcKind = /^https?:/i.test(String(node.src || '')) ? 'url' : 'file';
    }
    if (!node.fps) node.fps = 24;
    if (typeof node.poster !== 'string') node.poster = '';
    node.playback = Object.assign({ muted: false, loop: false, rate: 1, volume: 1 }, node.playback || {});
    if (!node.videoMeta || typeof node.videoMeta !== 'object') node.videoMeta = null;
    return node;
  }

  function videoExtOf(node) {
    const m = /\.([a-z0-9]+)(?:\?|#|$)/i.exec(String((node && node.src) || ''));
    return m ? m[1].toLowerCase() : '';
  }

  /** file:// 地址 → 本地路径（另存为 / 外部打开用）；远程地址返回空串 */
  function videoLocalPath(node) {
    const src = String((node && node.src) || '');
    if (!src || /^https?:/i.test(src)) return '';
    return decodeURIComponent(src.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
  }

  /** 'gif' | 'ok' | 'unsupported' */
  function videoPlayability(node) {
    const ext = videoExtOf(node);
    if (ext === 'gif') return 'gif';
    // mkv/avi 即使 canPlayType 返回可疑值，Chromium 也无法解封装，直接走降级
    if (ext === 'mkv' || ext === 'avi') return 'unsupported';
    const mime = VIDEO_MIME[ext];
    if (!mime) return /^https?:/i.test(String(node.src || '')) ? 'ok' : 'unsupported';
    return document.createElement('video').canPlayType(mime) ? 'ok' : 'unsupported';
  }

  function videoClock(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  /** 卡片信息行文本：分辨率 · 真实时长 · 格式（时长异常时省略） */
  function videoInfoText(node) {
    const meta = node.videoMeta || {};
    const parts = [];
    if (meta.w && meta.h) parts.push(`${meta.w}×${meta.h}`);
    const duration = Number(meta.duration);
    if (Number.isFinite(duration) && duration > 0 && duration < 36000) parts.push(videoClock(duration));
    const ext = videoExtOf(node);
    if (ext) parts.push(ext.toUpperCase());
    return parts.join(' · ') || '视频已生成';
  }

  /** 按视频元数据调整节点高度，保持节点当前宽度 */
  function applyVideoAspect(node, el, meta) {
    if (!node || !el || !meta || !meta.w || !meta.h) return;
    const width = (cv.sizes[node.id] && cv.sizes[node.id].w) || node.w || 520;
    const height = Math.max(160, Math.round(width * (meta.h / meta.w)));
    node.h = height;
    el.style.height = height + 'px';
    cv.sizes[node.id] = { w: width, h: height };
    drawEdges();
    positionEditorCards();
  }

  /** 无法内播时的降级卡（格式不支持 / 文件缺失） */
  function videoFallbackCard(node, reason) {
    const card = document.createElement('div');
    card.className = 'cv-vid-fallback';
    const icon = document.createElement('div');
    icon.className = 'cv-vid-fallback-ic';
    icon.textContent = '▣';
    const title = document.createElement('div');
    title.className = 'cv-vid-fallback-title';
    title.textContent = reason === 'missing' ? '文件不存在或已移动' : '无法在应用内播放';
    const desc = document.createElement('div');
    desc.className = 'cv-vid-fallback-desc';
    const ext = videoExtOf(node);
    desc.textContent = reason === 'missing'
      ? '原文件可能被移动或删除，可重新生成或换一个视频源。'
      : `此格式（${ext || '未知'}）的编码不受内置播放器支持，可改用系统播放器。`;
    card.append(icon, title, desc);
    const local = videoLocalPath(node);
    if (local) {
      const acts = document.createElement('div');
      acts.className = 'cv-vid-fallback-acts';
      const primary = document.createElement('button');
      primary.type = 'button';
      primary.className = 'cv-vid-fallback-btn primary';
      primary.textContent = '用系统播放器打开';
      primary.onclick = (e) => {
        e.stopPropagation();
        void api.open('path', local);
      };
      const secondary = document.createElement('button');
      secondary.type = 'button';
      secondary.className = 'cv-vid-fallback-btn';
      secondary.textContent = '在文件夹中显示';
      secondary.onclick = (e) => {
        e.stopPropagation();
        void api.open('path', local.replace(/[\\/][^\\/]+$/, ''));
      };
      acts.append(primary, secondary);
      card.appendChild(acts);
    }
    return card;
  }

  /** 自定义播放器：播放/暂停、进度、时间码、逐帧、音量、循环、倍速、全屏、另存为 */
  function buildVideoPlayer(node, el, box) {
    const video = document.createElement('video');
    video.className = 'cv-vid-media';
    video.src = node.src;
    video.preload = 'metadata';
    video.playsInline = true;
    video.loop = !!node.playback.loop;
    video.volume = Number(node.playback.volume) || 1;
    video.muted = !!node.playback.muted;
    video.playbackRate = Number(node.playback.rate) || 1;

    const overlay = document.createElement('button');
    overlay.type = 'button';
    overlay.className = 'cv-vid-play-overlay';
    overlay.textContent = '▶';
    overlay.title = '播放视频';
    overlay.setAttribute('aria-label', '播放视频');

    const stop = (e) => e.stopPropagation();
    const bar = document.createElement('div');
    bar.className = 'cv-vid-bar';
    const mkBtn = (title, text, extra) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cv-vid-bar-btn' + (extra ? ' ' + extra : '');
      b.title = title;
      b.setAttribute('aria-label', title);
      b.textContent = text;
      return b;
    };

    const btnPlay = mkBtn('播放 / 暂停', '▶');
    const seekWrap = document.createElement('div');
    seekWrap.className = 'cv-vid-seek';
    const buf = document.createElement('i');
    buf.className = 'cv-vid-seek-buf';
    const fill = document.createElement('i');
    fill.className = 'cv-vid-seek-fill';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '1000';
    range.step = '1';
    range.value = '0';
    range.setAttribute('aria-label', '播放进度');
    seekWrap.append(buf, fill, range);

    const time = document.createElement('span');
    time.className = 'cv-vid-time';
    time.textContent = '00:00 / 00:00';

    const btnPrev = mkBtn('上一帧', '❮');
    const btnNext = mkBtn('下一帧', '❯');
    const btnMute = mkBtn('静音', '🔊');
    const vol = document.createElement('input');
    vol.type = 'range';
    vol.className = 'cv-vid-vol';
    vol.min = '0';
    vol.max = '100';
    vol.value = String(Math.round(video.volume * 100));
    vol.setAttribute('aria-label', '音量');
    const btnLoop = mkBtn('循环播放', '⟲');
    const btnRate = mkBtn('播放速度', '1x', 'cv-vid-rate');
    const btnFull = mkBtn('全屏', '⛶');
    const btnSave = mkBtn('另存为', '⤓');

    bar.append(btnPlay, seekWrap, time, btnPrev, btnNext, btnMute, vol, btnLoop, btnRate, btnFull, btnSave);

    const syncIcons = () => {
      btnPlay.textContent = video.paused ? '▶' : '⏸';
      btnMute.textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
      btnLoop.classList.toggle('on', video.loop);
      btnRate.textContent = (video.playbackRate === 1 ? '1x' : video.playbackRate + 'x');
      box.classList.toggle('playing', !video.paused);
    };
    const syncTime = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      time.textContent = `${videoClock(cur)} / ${videoClock(dur)}`;
      const p = dur ? Math.min(1, cur / dur) : 0;
      fill.style.width = `${p * 100}%`;
      if (document.activeElement !== range) range.value = String(Math.round(p * 1000));
    };

    video.addEventListener('loadedmetadata', () => {
      node.videoMeta = {
        w: video.videoWidth,
        h: video.videoHeight,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        mime: VIDEO_MIME[videoExtOf(node)] || '',
      };
      el.classList.add('has-src');
      applyVideoAspect(node, el, node.videoMeta);
      syncTime();
      syncIcons();
      scheduleSave();
    });
    // webm 等容器首帧时可能给出估算时长，音频/视频解析完成后再校正一次
    video.addEventListener('durationchange', () => {
      if (!Number.isFinite(video.duration)) return;
      node.videoMeta = Object.assign({}, node.videoMeta || {}, { duration: video.duration });
      const cardEl = $('cvVideoEditorCard');
      if (cardEl && cardEl.dataset.nodeId === node.id) {
        const text = cardEl.querySelector('.cv-vid-info-text');
        if (text) text.textContent = videoInfoText(node);
      }
      syncTime();
    });
    video.addEventListener('timeupdate', syncTime);
    video.addEventListener('progress', () => {
      try {
        if (video.buffered.length && video.duration) {
          const end = video.buffered.end(video.buffered.length - 1);
          buf.style.width = `${Math.min(100, (end / video.duration) * 100)}%`;
        }
      } catch {
        /* 缓冲信息不可用时忽略 */
      }
    });
    video.addEventListener('play', () => {
      overlay.classList.add('hidden');
      syncIcons();
    });
    video.addEventListener('pause', () => {
      overlay.classList.remove('hidden');
      syncIcons();
    });
    video.addEventListener('ended', () => {
      if (!video.loop) overlay.classList.remove('hidden');
      syncIcons();
    });
    video.addEventListener('playbackratechange', syncIcons);
    video.addEventListener('volumechange', () => {
      node.playback.muted = video.muted;
      node.playback.volume = video.volume;
      syncIcons();
    });
    video.addEventListener('error', () => {
      const reason = node.srcKind === 'file' ? 'missing' : 'decode';
      box.replaceChildren(videoFallbackCard(node, reason));
      toast('视频无法播放：' + (reason === 'missing' ? '文件不存在或已移动' : '格式或编码不受支持'));
    });

    const toggle = () => {
      if (video.paused) void video.play();
      else video.pause();
    };
    overlay.addEventListener('mousedown', stop);
    overlay.onclick = (e) => {
      stop(e);
      toggle();
    };
    video.addEventListener('click', (e) => {
      stop(e);
      toggle();
    });
    video.addEventListener('dblclick', () => {
      if (video.requestFullscreen) void video.requestFullscreen();
    });
    bar.addEventListener('mousedown', stop);
    bar.addEventListener('click', stop);

    btnPlay.onclick = toggle;
    range.addEventListener('input', () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      if (dur) video.currentTime = (Number(range.value) / 1000) * dur;
      syncTime();
    });
    btnPrev.onclick = () => {
      video.pause();
      video.currentTime = Math.max(0, video.currentTime - 1 / (Number(node.fps) || 24));
    };
    btnNext.onclick = () => {
      video.pause();
      video.currentTime = Math.min(video.duration || 0, video.currentTime + 1 / (Number(node.fps) || 24));
    };
    btnMute.onclick = () => {
      video.muted = !video.muted;
    };
    vol.addEventListener('input', () => {
      video.volume = Number(vol.value) / 100;
      video.muted = video.volume === 0;
    });
    btnLoop.onclick = () => {
      video.loop = !video.loop;
      node.playback.loop = video.loop;
      syncIcons();
      scheduleSave();
    };
    btnRate.onclick = () => {
      const steps = [0.5, 1, 1.5, 2];
      const index = steps.indexOf(video.playbackRate);
      const next = steps[(index + 1) % steps.length] || 1;
      video.playbackRate = next;
      node.playback.rate = next;
      syncIcons();
      scheduleSave();
    };
    btnFull.onclick = () => {
      if (video.requestFullscreen) void video.requestFullscreen();
    };
    btnSave.onclick = async () => {
      const file = videoLocalPath(node);
      if (!file) {
        toast('仅支持本地视频另存');
        return;
      }
      const res = await api.mediaSaveAs({ file, name: node.title || '' });
      if (res && res.ok) toast('已另存到 ' + res.path);
      else if (res && res.error) toast('另存失败：' + res.error);
    };

    box.append(video, overlay, bar);
    syncIcons();
    return box;
  }

  function videoNodePreview(node, el) {
    const box = document.createElement('div');
    box.className = 'cv-vid-preview';
    normalizeVideoNode(node);
    if (node.src) {
      const kind = videoPlayability(node);
      if (kind === 'gif') {
        const gif = document.createElement('img');
        gif.className = 'cv-vid-media';
        gif.src = node.src;
        gif.alt = node.title || 'GIF';
        gif.draggable = false;
        box.appendChild(gif);
        return box;
      }
      if (kind === 'unsupported') {
        box.appendChild(videoFallbackCard(node, 'unsupported'));
        return box;
      }
      return buildVideoPlayer(node, el, box);
    }
    const firstRef = videoFrameRef(node, 0);
    const thumbSrc = node.poster || (firstRef && firstRef.src) || node.firstFrameSrc || '';
    if (thumbSrc) {
      const thumb = document.createElement('img');
      thumb.className = 'cv-vid-first-thumb';
      // 懒加载：节点可能一屏里几十个，首帧图滚到附近再加载
      thumbLazy.setSrc(thumb, thumbSrc);
      thumb.draggable = false;
      thumb.title = '首帧：' + (videoFrameLabel(node, 0) || '已选择');
      box.appendChild(thumb);
    }
    const play = document.createElement('div');
    play.className = 'cv-vid-play';
    const tries = document.createElement('div');
    tries.className = 'cv-vid-try';
    const title = document.createElement('div');
    title.className = 'cv-vid-try-title';
    title.textContent = '尝试：';
    tries.appendChild(title);
    [['frames', '◈ 首尾帧生成视频'], ['image', '✦ 首帧生成视频']].forEach(([mode, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-vid-try-item';
      btn.textContent = label;
      btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      btn.onclick = (event) => {
        event.stopPropagation();
        setVideoNodeMode(node, mode);
      };
      tries.appendChild(btn);
    });
    box.append(play, tries);
    return box;
  }

  /** 重新渲染单个视频节点（首帧缩略 / 视频预览变化后立即生效） */
  function refreshVideoNode(node) {
    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    if (!el) return;
    const fresh = renderNode(node);
    el.replaceWith(fresh);
    applySelection();
    cv.sizes[node.id] = { w: fresh.offsetWidth, h: fresh.offsetHeight };
    drawEdges();
    positionEditorCards();
  }

  function paintVideoPresetThumb(thumb, category, item) {
    thumb.replaceChildren();
    thumb.style.background = '';
    // 未选预设时用该分类的代表图，保持与参照画布截图中「每个选项卡都有画面」一致
    const representative = item && item.id
      ? item
      : (category.options || []).find((option) => option.thumbPrompt);
    if (category.key === 'color' && item && Array.isArray(item.colors) && item.colors.length) {
      const palette = document.createElement('div');
      palette.className = 'cv-vid-tab-palette';
      item.colors.forEach((color) => {
        const swatch = document.createElement('i');
        swatch.style.background = color;
        palette.appendChild(swatch);
      });
      thumb.appendChild(palette);
    } else if (category.key === 'comp') {
      const diagram = document.createElement('div');
      diagram.className = 'cv-vid-tab-diagram';
      diagram.dataset.diagram = (item && item.diagram) || 'default';
      diagram.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
      thumb.appendChild(diagram);
    } else {
      thumb.style.background = presetGradient((item && item.id) || category.key);
    }
    attachPresetThumbImage(thumb, representative || item);
  }

  function videoModelList() {
    const all = presetCat.data && Array.isArray(presetCat.data.video) ? presetCat.data.video.filter((item) => item && item.id) : [];
    // 只保留白名单里的 8 个模型，顺序固定；目录缺失时用内置名称兜底
    return VIDEO_MODEL_ALLOW.map((id) => all.find((item) => item.id === id) || { id, displayName: VIDEO_MODEL_NAMES[id] || id });
  }

  /** 默认视频模型：实时读取设置，保存配置后新节点立即生效 */
  async function videoDefaultModel() {
    let model = '';
    try {
      const res = await api.apiConfigList();
      const configs = (res && res.configs) || {};
      for (const provider of Object.keys(VIDEO_PROVIDER_META)) {
        const cfg = configs[videoProviderMeta(provider).slot] || {};
        const value = String(cfg.model || '').trim();
        const baseUrl = String(cfg.baseUrl || '').trim();
        // 只认已填好 Key、地址可用的槽位，避免把仅预置未启用的 HappyWan 当默认模型
        if (value && VIDEO_MODEL_ALLOW.indexOf(value) >= 0
          && baseUrl && !baseUrl.includes('{') && String(cfg.apiKey || '').trim()) {
          model = value;
          break;
        }
      }
    } catch {
      // 读不到配置时回落到白名单第一个，不影响出图
    }
    if (!model) {
      const first = videoModelList()[0];
      model = first ? first.id : '';
    }
    return model;
  }

  /** 生成前置校验：模型所属服务商的槽位必须填好地址与 Key */
  async function videoConfigIssue(provider) {
    const meta = videoProviderMeta(provider);
    let cfg = null;
    try {
      const res = await api.apiConfigList();
      cfg = res && res.configs ? res.configs[meta.slot] : null;
    } catch {
      return '';
    }
    const baseUrl = String((cfg && cfg.baseUrl) || '').trim();
    if (!baseUrl) return `请先在 设置 → 模型接入 → ${meta.slotLabel} 填写接口地址`;
    if (baseUrl.includes('{')) return '接口地址里的 {WorkspaceId} 还没替换，请到 设置 → 模型接入 补全业务空间 ID';
    if (!String((cfg && cfg.apiKey) || '').trim()) return `请先在 设置 → 模型接入 → ${meta.slotLabel} 填写 API Key`;
    return '';
  }

  function videoModelLabel(item, model) {
    if (item && item.displayName) return item.displayName;
    const value = String(model || '').trim();
    if (!value) return '选择模型';
    if (VIDEO_MODEL_NAMES[value]) return VIDEO_MODEL_NAMES[value];
    const all = presetCat.data && Array.isArray(presetCat.data.video) ? presetCat.data.video : [];
    const found = all.find((entry) => entry && entry.id === value);
    return (found && found.displayName) || value;
  }

  function videoNodeEditor(node) {
    const card = $('cvVideoEditorCard');
    const foot = generatorEditor();
    foot.classList.add('cv-vid-editor');
    normalizeVideoOptions(node);
    const capabilities = videoCapabilities(node.model);
    const running = cv.running.has(node.id);

    const tabs = document.createElement('div');
    tabs.className = 'cv-vid-tabs';
    const promptWrap = document.createElement('div');
    promptWrap.className = 'cv-img-prompt-wrap cv-vid-prompt-wrap';
    const prompt = document.createElement('textarea');
    prompt.className = 'cv-ta cv-vid-prompt';
    prompt.rows = 3;
    prompt.placeholder = '描述你想要生成的画面内容，@引用素材';
    prompt.value = node.prompt || '';
    bindGeneratorInput(prompt, node, 'prompt');
    const mention = document.createElement('div');
    mention.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-mention';
    promptWrap.append(prompt, mention);

    const divider = document.createElement('div');
    divider.className = 'cv-vid-divider';

    const tools = document.createElement('div');
    tools.className = 'cv-vid-tools';
    const leftTools = document.createElement('div');
    leftTools.className = 'cv-vid-tools-group';
    const rightTools = document.createElement('div');
    rightTools.className = 'cv-vid-tools-group cv-vid-tools-right';

    const status = document.createElement('div');
    status.className = 'cv-vid-status';
    const statusFirst = document.createElement('span');
    const statusLast = document.createElement('span');
    const workflowBtn = document.createElement('button');
    workflowBtn.type = 'button';
    workflowBtn.className = 'cv-vid-workflow';
    const statusMsg = document.createElement('span');
    statusMsg.className = 'cv-gen-status cv-vid-status-msg';
    const statusHint = document.createElement('span');
    statusHint.className = 'cv-vid-status-hint';
    status.append(statusFirst, statusLast, workflowBtn, statusMsg, statusHint);

    // 5 个预设选项卡：风格 / 配色 / 构图 / 节奏 / 相机
    const tabButtons = {};
    const updateTabs = () => {
      VIDEO_PRESET_CATEGORIES.forEach((category) => {
        const tab = tabButtons[category.key];
        if (!tab) return;
        const selected = visualPresetById(category, node[category.key] || '');
        const cameraSummary = category.key === 'camera' ? cameraSetupSummary(node.cameraSetup) : '';
        tab.querySelector('.cv-vid-tab-name').textContent = category.label;
        tab.querySelector('.cv-vid-tab-current').textContent = cameraSummary || (selected ? selected.name : '默认');
        tab.classList.toggle('on', category.key === 'camera' ? !!cameraSummary : !!String(node[category.key] || ''));
        paintVideoPresetThumb(tab.querySelector('.cv-vid-tab-thumb'), category, selected);
      });
    };
    VIDEO_PRESET_CATEGORIES.forEach((category) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'cv-vid-chip';
      tab.dataset.preset = category.key;
      tab.title = category.key === 'camera' ? '打开相机设置' : `打开${category.label}预设库`;
      tab.innerHTML = '<span class="cv-vid-tab-thumb" aria-hidden="true"></span><span class="cv-vid-tab-copy"><span class="cv-vid-tab-name"></span><span class="cv-vid-tab-current"></span></span>';
      tabButtons[category.key] = tab;
      tab.onclick = (event) => {
        event.stopPropagation();
        if (category.key === 'camera') openCameraSetup(node, prompt, updateTabs);
        else openImagePresetGallery(category, node, prompt, updateTabs);
      };
      tabs.appendChild(tab);
    });
    // 缩略图补齐入口：5 个分类共用一次生成，不用分别进 5 个弹窗找按钮
    const thumbFixBtn = document.createElement('button');
    thumbFixBtn.type = 'button';
    thumbFixBtn.className = 'cv-vid-chip cv-vid-thumb-fix';
    thumbFixBtn.title = '按预设提示词补齐缺失的缩略图（需先在 设置 → 模型接入 配图片 Key）';
    thumbFixBtn.innerHTML = '<span class="cv-vid-tab-copy"><span class="cv-vid-tab-name">补缩略图</span><span class="cv-vid-tab-current">缺图时点这里</span></span>';
    thumbFixBtn.onclick = (event) => {
      event.stopPropagation();
      if (presetGalleryState.generating) return;
      void generatePresetThumbnails().then(() => updateTabs()).catch(() => undefined);
    };
    tabs.appendChild(thumbFixBtn);
    updateTabs();
    void ensurePresetThumbnailDir().then(updateTabs).catch(() => {});

    const toolButton = (label, title, icon) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-mini cv-vid-tool' + (icon ? ' cv-vid-icon' : '');
      btn.textContent = label;
      btn.dataset.idleLabel = label;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      return btn;
    };

    const paintMeta = (hideHint) => {
      const firstLabel = videoFrameLabel(node, 0) || '';
      const lastLabel = videoFrameLabel(node, 1) || '';
      const isComfy = (node.engine || 'direct') === 'comfy';
      statusFirst.textContent = firstLabel ? '首帧：' + firstLabel : '';
      statusLast.textContent = lastLabel ? '尾帧：' + lastLabel : '';
      statusFirst.hidden = !firstLabel;
      statusLast.hidden = !lastLabel;
      workflowBtn.hidden = !isComfy;
      const mode = videoMode(node);
      let hint = '';
      if (!hideHint) {
        if (isComfy && !node.workflow) hint = '请先选择 ComfyUI 工作流 JSON';
        else if ((mode === 'image' || mode === 'frames') && !videoFramePath(node, 0)) hint = '图生视频需要首帧：请上传首帧或连接图片节点';
        else if (mode === 'frames' && !videoFramePath(node, 1)) hint = '首尾帧生成需要尾帧：请在画布参考中选择第 2 张图片';
        else if (capabilities.referenceLimits[mode] && !videoReferences(node).length) hint = '当前模式需要参考素材：请上传或从画布选择';
        else if (!videoModelProvider(node.model)) hint = '该模型需绑定 ComfyUI 工作流或配置对应直连';
        else if (Array.isArray(node.subjectIds) && node.subjectIds.length) {
          hint = `已选 ${node.subjectIds.length} 个角色：名称与锚点已写入提示词；如需角色参考图，请在素材区明确选择`;
        }
      }
      statusHint.textContent = hint;
      // 无首尾帧、非 ComfyUI、无提示与进度时整行隐藏，保持与参照画布截图一致
      status.hidden = !(firstLabel || lastLabel || isComfy || hint || statusMsg.textContent.trim());
    };
    const paintStatus = (message, isError) => {
      if (message !== undefined) {
        statusMsg.textContent = message || '';
        statusMsg.classList.toggle('error', !!isError);
      }
      paintMeta(!!statusMsg.textContent.trim());
    };

    // 上传首帧
    const upload = toolButton('+ 上传', '上传首帧图片，模式自动切换为图生视频');
    upload.onclick = async (event) => {
      event.stopPropagation();
      const id = projectId();
      if (!id) return toast('先打开或新建一个项目');
      try {
        const files = await api.canvasImport(id);
        const file = (files || []).find((item) => item.kind === 'image');
        if (!file) return toast('没有选中图片文件');
        node.firstFrameSrc = file.path;
        node.mode = 'image';
        normalizeVideoOptions(node);
        if (Array.isArray(node.frameRefIds) && node.frameRefIds.length) node.frameRefIds[0] = '';
        pushHistory();
        scheduleSave();
        refreshVideoNode(node);
        syncModeSelect();
        paintStatus();
        toast('已上传首帧，模式切换为图生视频');
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        paintStatus('上传失败：' + message, true);
        toast('上传失败：' + message);
      }
    };
    leftTools.appendChild(upload);

    // 画布参考：第 1 张=首帧，第 2 张=尾帧
    const refWrap = document.createElement('div');
    refWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap';
    const refBtn = toolButton('▧ 画布参考', '选择画布图片节点：第 1 张作为首帧，第 2 张作为尾帧');
    const refPop = document.createElement('div');
    refPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-ref-pop';
    const frameRefs = () => (Array.isArray(node.frameRefIds) ? node.frameRefIds.slice(0, 2) : []);
    const updateRefButton = () => {
      const count = frameRefs().filter(Boolean).length;
      refBtn.textContent = count ? `▧ 画布参考 ${count}/2` : '▧ 画布参考';
      refBtn.dataset.idleLabel = refBtn.textContent;
    };
    const applyFrameRefs = () => {
      const count = frameRefs().filter(Boolean).length;
      node.mode = count >= 2 ? 'frames' : (count === 1 ? 'image' : (node.firstFrameSrc ? 'image' : 'text'));
      normalizeVideoOptions(node);
      pushHistory();
      scheduleSave();
      updateRefButton();
      syncModeSelect();
      paramsBtn.syncValue();
      paintStatus();
      refreshVideoNode(node);
    };
    const renderFrameRefMenu = () => {
      refPop.replaceChildren();
      const images = cv.nodes.filter((item) => item.type === 'image' && item.src && item.id !== node.id);
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'cv-img-choice';
      clear.textContent = '✕ 清除首帧 / 尾帧';
      clear.onclick = (event) => {
        event.stopPropagation();
        node.frameRefIds = [];
        node.firstFrameSrc = '';
        node.lastFrameSrc = '';
        applyFrameRefs();
        renderFrameRefMenu();
      };
      refPop.appendChild(clear);
      if (!images.length) {
        const empty = document.createElement('div');
        empty.className = 'cv-pop-row';
        empty.textContent = '画布中还没有可用图片节点';
        refPop.appendChild(empty);
        return;
      }
      images.forEach((item) => {
        const slot = frameRefs().indexOf(item.id);
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-img-choice' + (slot >= 0 ? ' on' : '');
        choice.textContent = (slot === 0 ? '首帧 ✓ ' : slot === 1 ? '尾帧 ✓ ' : '') + (item.title || '图片节点');
        choice.title = item.src;
        choice.onclick = (event) => {
          event.stopPropagation();
          const next = frameRefs().filter((ref) => ref && ref !== item.id);
          if (slot < 0) {
            if (next.length >= 2) return toast('首帧与尾帧已满，请先取消一张');
            next.push(item.id);
          }
          node.frameRefIds = next;
          applyFrameRefs();
          renderFrameRefMenu();
        };
        refPop.appendChild(choice);
      });
    };
    updateRefButton();
    refBtn.onclick = (event) => {
      event.stopPropagation();
      renderFrameRefMenu();
      toggleImageNodePopover(refPop);
    };
    refWrap.append(refBtn, refPop);
    leftTools.appendChild(refWrap);

    // 高级模式：多模态素材上传 / 画布多选；普通图生仍使用上面的首帧工具
    const advancedMode = Boolean(capabilities.referenceLimits[videoMode(node)]);
    upload.hidden = advancedMode;
    refWrap.hidden = advancedMode;
    let referenceBar = null;
    if (advancedMode) {
      const referenceRule = capabilities.referenceLimits[videoMode(node)];
      const currentReferences = () => videoReferences(node);
      const canAddReference = (kind) => currentReferences().filter((item) => item.kind === kind).length < referenceRule[kind];
      const paintReferenceBar = () => {
        if (!referenceBar) return;
        referenceBar.replaceChildren();
        const provider = videoModelProvider(node.model);
        const labels = { image: '图', video: '视频', audio: '音频' };
        currentReferences().forEach((item, index) => {
          const sameKindIndex = currentReferences().slice(0, index).filter((ref) => ref.kind === item.kind).length + 1;
          const chip = document.createElement('span');
          chip.className = 'cv-vid-ref-chip';
          const alias = provider === 'happywan' ? `${labels[item.kind]}${sameKindIndex}` : `@${item.kind}${sameKindIndex}`;
          const text = document.createElement('span');
          text.textContent = `${alias} · ${item.name || '素材'}`;
          text.title = item.path || item.nodeId || '';
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.textContent = '×';
          remove.title = '移除参考素材';
          remove.onclick = (event) => {
            event.stopPropagation();
            node.references = currentReferences().filter((ref) => ref !== item);
            pushHistory();
            scheduleSave();
            paintReferenceBar();
            paintStatus();
          };
          chip.append(text, remove);
          referenceBar.appendChild(chip);
        });
        const hint = document.createElement('span');
        hint.className = 'cv-vid-ref-hint';
        hint.textContent = provider === 'happywan'
          ? '提示词中用「图1 / 视频1 / 音频1」引用；编辑/续写至少含 1 个视频'
          : '提示词中用 @image1 / @video1 / @audio1 引用；编辑/续写至少含 1 个视频';
        referenceBar.appendChild(hint);
      };
      referenceBar = document.createElement('div');
      referenceBar.className = 'cv-vid-reference-bar';

      const uploadRefs = toolButton('+ 上传素材', '上传当前模式允许的图片、视频或音频');
      uploadRefs.onclick = async (event) => {
        event.stopPropagation();
        const id = projectId();
        if (!id) return toast('先打开或新建一个项目');
        try {
          const files = await api.canvasImport(id);
          const next = currentReferences().slice();
          for (const file of files || []) {
            if (referenceRule[file.kind] <= 0) continue;
            if (next.filter((item) => item.kind === file.kind).length >= referenceRule[file.kind]) {
              return toast(`${file.kind} 素材已达到当前模型上限`);
            }
            if (next.some((item) => item.path === file.path)) continue;
            next.push({ kind: file.kind, name: file.name, path: file.path });
          }
          node.references = next;
          pushHistory();
          scheduleSave();
          paintReferenceBar();
          paintStatus();
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          paintStatus('上传失败：' + message, true);
        }
      };
      leftTools.appendChild(uploadRefs);

      const mediaWrap = document.createElement('div');
      mediaWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap';
      const mediaBtn = toolButton('▧ 画布素材', '选择当前模式允许的画布图片、视频或音频节点');
      const mediaPop = document.createElement('div');
      mediaPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-media-pop';
      const renderMediaMenu = () => {
        mediaPop.replaceChildren();
        const available = cv.nodes.filter((item) => item.id !== node.id && item.src && referenceRule[item.type] > 0);
        if (!available.length) {
          const empty = document.createElement('div');
          empty.className = 'cv-pop-row';
          empty.textContent = '画布中没有当前模式可用的素材节点';
          mediaPop.appendChild(empty);
          return;
        }
        available.forEach((item) => {
          const selected = currentReferences().some((ref) => ref.nodeId === item.id);
          const choice = document.createElement('button');
          choice.type = 'button';
          choice.className = 'cv-img-choice' + (selected ? ' on' : '');
          choice.textContent = `${selected ? '✓ ' : ''}${item.title || item.name || item.type} · ${item.type}`;
          choice.title = item.src;
          choice.onclick = (event) => {
            event.stopPropagation();
            if (selected) {
              node.references = currentReferences().filter((ref) => ref.nodeId !== item.id);
            } else {
              if (!canAddReference(item.type)) return toast(`${item.type} 素材已达到当前模型上限`);
              node.references = currentReferences().concat({ kind: item.type, name: item.title || item.name || item.type, nodeId: item.id });
            }
            pushHistory();
            scheduleSave();
            paintReferenceBar();
            paintStatus();
            renderMediaMenu();
          };
          mediaPop.appendChild(choice);
        });
      };
      mediaBtn.onclick = (event) => {
        event.stopPropagation();
        renderMediaMenu();
        toggleImageNodePopover(mediaPop);
      };
      mediaWrap.append(mediaBtn, mediaPop);
      leftTools.appendChild(mediaWrap);
      paintReferenceBar();
    }

    // 角色库：勾选主体节点，追加「角色：名称/锚点」
    const subjectWrap = document.createElement('div');
    subjectWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap';
    const subjectBtn = toolButton('☺ 角色库', '勾选画布主体节点，把角色名称与外貌锚点写进提示词');
    const subjectPop = document.createElement('div');
    subjectPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-subject-pop';
    const subjectIds = () => (Array.isArray(node.subjectIds) ? node.subjectIds.filter(Boolean) : []);
    const renderSubjectMenu = () => {
      subjectPop.replaceChildren();
      const subjects = cv.nodes.filter((item) => item.type === 'subject' && item.id !== node.id);
      if (!subjects.length) {
        const empty = document.createElement('div');
        empty.className = 'cv-pop-row';
        empty.textContent = '画布中还没有主体节点';
        subjectPop.appendChild(empty);
        return;
      }
      subjects.forEach((item) => {
        const picked = subjectIds().includes(item.id);
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-img-choice' + (picked ? ' on' : '');
        choice.textContent = (picked ? '✓ ' : '') + (item.name || '主体') + (item.anchor ? ' · ' + item.anchor.slice(0, 12) : '');
        choice.title = item.anchor || item.src || '';
        choice.onclick = (event) => {
          event.stopPropagation();
          const name = item.name || '角色';
          // 当前造型（造型台里的服饰提示词）一并写进提示词，换装后重新勾选即生效
          const outfit = characterOutfitPrompt(item);
          const tag = '角色：' + name + (item.anchor ? '/' + item.anchor : '') + (outfit ? '/造型：' + outfit : '');
          const current = String(node.prompt || '');
          if (picked) {
            node.subjectIds = subjectIds().filter((id) => id !== item.id);
            node.prompt = current.split('\n').filter((line) => line.trim() !== tag).join('\n');
          } else {
            node.subjectIds = subjectIds().concat(item.id);
            node.prompt = current.trim() ? current.replace(/\s+$/, '') + '\n' + tag : tag;
          }
          prompt.value = node.prompt;
          pushHistory();
          scheduleSave();
          paintStatus();
          renderSubjectMenu();
        };
        subjectPop.appendChild(choice);
      });
    };
    subjectBtn.onclick = (event) => {
      event.stopPropagation();
      renderSubjectMenu();
      toggleImageNodePopover(subjectPop);
    };
    subjectWrap.append(subjectBtn, subjectPop);
    leftTools.appendChild(subjectWrap);

    // 运镜：CAMERA_MOVES，写入 node.move 并追加词缀
    const moveWrap = document.createElement('div');
    moveWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap';
    const moveBtn = toolButton('▭ 运镜', '选择运镜方式，自动追加对应运镜词缀');
    const movePop = document.createElement('div');
    movePop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-move-pop';
    const renderMoveMenu = () => {
      movePop.replaceChildren();
      CAMERA_MOVES.forEach((item) => {
        const picked = (node.move || '') === item.id;
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-img-choice' + (picked ? ' on' : '');
        choice.textContent = (picked ? '✓ ' : '') + item.name;
        choice.title = item.affix;
        choice.onclick = (event) => {
          event.stopPropagation();
          const previous = CAMERA_MOVES.find((move) => move.id === (node.move || ''));
          let next = removeVisualPresetAffix(prompt.value, previous && previous.affix).replace(/\s+$/, '');
          if (item.affix) next = next ? next + '\n' + item.affix : item.affix;
          node.move = item.id;
          node.prompt = next;
          prompt.value = next;
          pushHistory();
          scheduleSave();
          moveBtn.textContent = '▭ 运镜 · ' + item.name;
          paintStatus();
          renderMoveMenu();
          closeImageNodePopovers();
        };
        movePop.appendChild(choice);
      });
    };
    if (node.move) {
      const selected = CAMERA_MOVES.find((item) => item.id === node.move);
      if (selected) moveBtn.textContent = '▭ 运镜 · ' + selected.name;
    }
    moveBtn.onclick = (event) => {
      event.stopPropagation();
      renderMoveMenu();
      toggleImageNodePopover(movePop);
    };
    moveWrap.append(moveBtn, movePop);
    leftTools.appendChild(moveWrap);

    // 预设提示词
    const tplWrap = document.createElement('div');
    tplWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap';
    const tplBtn = toolButton('▤ 预设提示词', '从提示词模板库插入');
    const tplPop = document.createElement('div');
    tplPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-template-pop';
    tplWrap.append(tplBtn, tplPop);
    leftTools.appendChild(tplWrap);

    // 右侧：收起/展开选项卡行、放大卡片
    const collapse = toolButton('»', '收起 / 展开选项卡行', true);
    collapse.onclick = (event) => {
      event.stopPropagation();
      foot.classList.toggle('cv-vid-min');
      positionEditorCards();
    };
    const zoom = toolButton('⤢', '放大卡片（大窗编辑）', true);
    zoom.onclick = (event) => {
      event.stopPropagation();
      toggleVideoCardBig();
    };
    rightTools.append(collapse, zoom);
    tools.append(leftTools, rightTools);

    // 底部行：模型 / 模式 / 比例 / 分辨率 / 时长 / 数量 + 翻译 / 全屏 / 生成
    const bottom = document.createElement('div');
    bottom.className = 'cv-vid-bottom';
    const modelWrap = document.createElement('div');
    modelWrap.className = 'cv-vid-model-wrap';
    const modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = 'cv-vid-model-btn';
    modelBtn.innerHTML = '<i class="cv-vid-dot" aria-hidden="true"></i><span class="cv-vid-model-name"></span><span class="cv-vid-caret">⌄</span>';
    const modelPop = document.createElement('div');
    modelPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-model-pop';

    // 能力对照面板：模型菜单每行的 ⓘ 打开，官方能力 / 本应用两栏对比
    const capPanel = document.createElement('div');
    capPanel.className = 'cv-pop cv-img-pop cv-vid-pop cv-vcap';
    const closeCapPanel = () => {
      capPanel.classList.remove('show');
      const host = $('cvVideoEditorCard');
      if (host && !host.querySelector('.cv-img-pop.show')) host.classList.remove('cv-pop-open');
    };
    const openCapPanel = (modelId) => {
      const family = VIDEO_MODEL_FAMILY[modelId];
      const caps = family ? VIDEO_MODEL_CAPS[family] : null;
      capPanel.replaceChildren();
      const head = document.createElement('div');
      head.className = 'cv-vcap-head';
      const title = document.createElement('span');
      title.className = 'cv-vcap-title';
      title.textContent = caps ? caps.title : (VIDEO_MODEL_NAMES[modelId] || modelId || '模型能力');
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'cv-vcap-close';
      close.textContent = '×';
      close.title = '关闭';
      close.onclick = (event) => {
        event.stopPropagation();
        closeCapPanel();
      };
      head.append(title, close);
      capPanel.appendChild(head);
      const variant = VIDEO_MODEL_VARIANT[modelId];
      if (variant) {
        const note = document.createElement('div');
        note.className = 'cv-vcap-variant';
        note.textContent = variant;
        capPanel.appendChild(note);
      }
      const grid = document.createElement('div');
      grid.className = 'cv-vcap-grid';
      ['参数', '官方能力', '本应用'].forEach((text) => {
        const cell = document.createElement('span');
        cell.className = 'cv-vcap-th';
        cell.textContent = text;
        grid.appendChild(cell);
      });
      (caps ? caps.rows : []).forEach((row) => {
        const [key, official, app, diff] = row;
        const keyCell = document.createElement('span');
        keyCell.className = 'cv-vcap-k' + (diff ? ' cv-vcap-diff' : '');
        keyCell.textContent = key;
        const officialCell = document.createElement('span');
        officialCell.className = 'cv-vcap-o' + (diff ? ' cv-vcap-diff' : '');
        officialCell.textContent = official;
        const appCell = document.createElement('span');
        appCell.className = 'cv-vcap-a';
        appCell.textContent = app;
        grid.append(keyCell, officialCell, appCell);
      });
      capPanel.appendChild(grid);
      const foot = document.createElement('div');
      foot.className = 'cv-vcap-foot';
      const source = document.createElement('span');
      source.className = 'cv-vcap-src-text';
      source.textContent = '来源：' + (caps ? caps.source : '厂商官方文档');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cv-vcap-src-btn';
      open.textContent = '打开文档';
      open.disabled = !(caps && /^https?:\/\//i.test(caps.url || '')) || typeof api.openExternal !== 'function';
      open.onclick = (event) => {
        event.stopPropagation();
        if (caps && caps.url) api.openExternal(caps.url);
      };
      foot.append(source, open);
      capPanel.appendChild(foot);
      closeImageNodePopovers(capPanel);
      toggleImageNodePopover(capPanel);
    };

    const paintModelButton = () => {
      const models = videoModelList();
      const current = models.find((item) => item.id === node.model) || null;
      modelBtn.querySelector('.cv-vid-model-name').textContent = videoModelLabel(current, node.model);
      const provider = videoModelProvider(node.model);
      modelBtn.querySelector('.cv-vid-dot').dataset.tone = node.model ? (provider ? 'green' : 'blue') : 'gray';
      modelBtn.title = !node.model
        ? '选择视频模型：常用四系 8 个模型都支持直连'
        : (provider
          ? `${videoProviderMeta(provider).name} 直连 · 换模型点这里`
          : '该模型需绑定 ComfyUI 工作流');
    };
    /** 弹层跟随按钮：下方空间不足时向上弹出，并按可用空间限高滚动 */
    const placeModelPop = () => {
      const rect = modelBtn.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const up = below < 220 && above > below;
      modelPop.classList.toggle('up', up);
      modelPop.style.maxHeight = Math.max(150, Math.min(320, up ? above : below)) + 'px';
    };
    const renderModelMenu = () => {
      modelPop.replaceChildren();
      const models = videoModelList();
      if (!models.length) {
        const empty = document.createElement('div');
        empty.className = 'cv-pop-row';
        empty.textContent = presetCat.error ? '视频模型读取失败：' + presetCat.error : '没有读取到视频模型预设';
        modelPop.appendChild(empty);
        return;
      }
      // 按服务商分组：Seedance（火山方舟）/ 可灵 / HappyWan，行内标服务商小标
      VIDEO_PROVIDER_GROUPS.forEach((group) => {
        const items = models.filter((item) => videoModelProvider(item.id) === group.provider);
        if (!items.length) return;
        const meta = videoProviderMeta(group.provider);
        const head = document.createElement('div');
        head.className = 'cv-pop-group';
        head.textContent = group.title;
        modelPop.appendChild(head);
        items.forEach((item) => {
          const picked = (node.model || '') === item.id;
          const row = document.createElement('div');
          row.className = 'cv-vid-model-row';
          const choice = document.createElement('button');
          choice.type = 'button';
          choice.className = 'cv-img-choice' + (picked ? ' on' : '');
          const dot = document.createElement('i');
          dot.className = 'cv-vid-dot';
          dot.dataset.tone = 'green';
          const label = document.createElement('span');
          label.className = 'cv-vid-model-item';
          label.textContent = (picked ? '✓ ' : '') + videoModelLabel(item, item.id);
          const tag = document.createElement('span');
          tag.className = 'cv-vid-model-tag';
          tag.textContent = meta.tag;
          choice.append(dot, label, tag);
          choice.title = `${meta.name} 直连 · 生成前需在设置里填好 ${meta.slotLabel} 的 API Key`;
          choice.onclick = (event) => {
            event.stopPropagation();
            node.model = item.id;
            // 服务商由模型 ID 统一推导，不在节点上重复持久化 provider
            node.engine = 'direct';
            normalizeVideoOptions(node);
            pushHistory();
            scheduleSave();
            closeImageNodePopovers();
            card._editorNode = null;
            syncVideoEditorCard();
          };
          const info = document.createElement('button');
          info.type = 'button';
          info.className = 'cv-vcap-btn';
          info.textContent = 'ⓘ';
          info.title = '查看官方参数能力（与本应用对比）';
          info.onclick = (event) => {
            event.stopPropagation();
            openCapPanel(item.id);
          };
          row.append(choice, info);
          modelPop.appendChild(row);
        });
      });
    };
    paintModelButton();
    // 未指定模型时回填默认模型，避免按钮显示成「默认视频模型」
    if (!node.model) {
      void videoDefaultModel().then((model) => {
        if (!model || node.model) return;
        node.model = model;
        node.engine = videoModelProvider(model) ? 'direct' : 'comfy';
        normalizeVideoOptions(node);
        scheduleSave();
        card._editorNode = null;
        syncVideoEditorCard();
      });
    }
    modelBtn.onclick = (event) => {
      event.stopPropagation();
      placeModelPop();
      renderModelMenu();
      toggleImageNodePopover(modelPop);
      if (modelPop.classList.contains('show')) {
        const picked = modelPop.querySelector('.cv-img-choice.on');
        if (picked) picked.scrollIntoView({ block: 'nearest' });
      }
    };
    modelWrap.append(modelBtn, modelPop, capPanel);

    const modeWrap = document.createElement('div');
    modeWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap cv-vid-mode-wrap';
    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'cv-sel cv-vid-mode';
    const modePop = document.createElement('div');
    modePop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-mode-pop';
    const syncModeSelect = () => {
      const current = VIDEO_MODES.find((item) => item.id === videoMode(node));
      modeBtn.textContent = (current ? current.name : '文生视频') + ' ⌄';
      modeBtn.title = '生成模式';
    };
    const renderModeMenu = () => {
      modePop.replaceChildren();
      VIDEO_MODES.filter((item) => capabilities.modes.includes(item.id)).forEach((item) => {
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-img-choice' + (videoMode(node) === item.id ? ' on' : '');
        choice.textContent = (videoMode(node) === item.id ? '✓ ' : '') + item.name;
        choice.onclick = (event) => {
          event.stopPropagation();
          setVideoNodeMode(node, item.id);
        };
        modePop.appendChild(choice);
      });
    };
    modeBtn.onclick = (event) => {
      event.stopPropagation();
      renderModeMenu();
      toggleImageNodePopover(modePop);
    };
    modeWrap.append(modeBtn, modePop);
    syncModeSelect();

    const paramsWrap = document.createElement('div');
    paramsWrap.className = 'cv-img-pop-wrap cv-vid-pop-wrap cv-vid-params-wrap';
    const paramsBtn = document.createElement('button');
    paramsBtn.type = 'button';
    paramsBtn.className = 'cv-vid-params-btn';
    const paramsPop = document.createElement('div');
    paramsPop.className = 'cv-pop cv-img-pop cv-vid-pop cv-vid-params-pop';
    const paintParamsSummary = () => {
      const ratioText = node.ratio === 'adaptive' ? '自适应' : node.ratio;
      const durationText = node.duration === -1 ? '智能' : `${node.duration}s`;
      paramsBtn.textContent = `${ratioText}  ${node.resolution}  ${durationText}  ${node.count}个`;
      paramsBtn.value = node.ratio;
      paramsBtn.title = '按当前模型调整比例、时长、分辨率与生成数量';
    };
    paramsBtn.options = capabilities.ratios.map((value) => ({ value }));
    paramsBtn.syncValue = () => {
      normalizeVideoOptions(node);
      paintParamsSummary();
    };
    const optionChanged = () => {
      normalizeVideoOptions(node);
      pushHistory();
      scheduleSave();
      paintParamsSummary();
      paintStatus();
    };
    const optionSection = (title, value) => {
      const section = document.createElement('section');
      section.className = 'cv-vid-param-section';
      const head = document.createElement('div');
      head.className = 'cv-vid-param-head';
      const label = document.createElement('span');
      label.textContent = title;
      head.appendChild(label);
      if (value) {
        const current = document.createElement('strong');
        current.className = 'cv-vid-param-value';
        current.textContent = value;
        head.appendChild(current);
      }
      section.appendChild(head);
      return section;
    };
    const lockedNote = (text) => {
      const note = document.createElement('div');
      note.className = 'cv-vid-param-lock';
      note.textContent = text;
      return note;
    };
    const renderParamsPop = () => {
      paramsPop.replaceChildren();
      const rule = capabilities.modeRules[videoMode(node)] || {};
      const ratioSection = optionSection('比例');
      if (rule.ratio === 'adaptive') {
        ratioSection.appendChild(lockedNote('自适应 · 当前模式自动匹配素材宽高比'));
      } else {
        const grid = document.createElement('div');
        grid.className = 'cv-vid-ratio-grid';
        capabilities.ratios.forEach((value) => {
          const choice = document.createElement('button');
          choice.type = 'button';
          choice.className = 'cv-vid-ratio-choice' + (node.ratio === value ? ' on' : '');
          choice.dataset.ratio = value;
          const icon = document.createElement('i');
          const [w, h] = value.split(':').map(Number);
          icon.style.aspectRatio = `${w}/${h}`;
          const text = document.createElement('span');
          text.textContent = value;
          choice.append(icon, text);
          choice.onclick = (event) => {
            event.stopPropagation();
            node.ratio = value;
            optionChanged();
            renderParamsPop();
          };
          grid.appendChild(choice);
        });
        ratioSection.appendChild(grid);
      }
      paramsPop.appendChild(ratioSection);

      const durationSection = optionSection('时长', node.duration === -1 ? '智能' : `${node.duration}s`);
      if (rule.duration === -1) {
        durationSection.appendChild(lockedNote('智能 · 视频编辑自动保持原视频时长'));
      } else {
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.className = 'cv-vid-duration-range';
        slider.min = String(capabilities.duration.min);
        slider.max = String(capabilities.duration.max);
        slider.step = '1';
        slider.value = String(node.duration);
        slider.addEventListener('input', () => {
          node.duration = Number(slider.value);
          durationSection.querySelector('.cv-vid-param-value').textContent = `${node.duration}s`;
          paintParamsSummary();
          scheduleSave();
        });
        slider.addEventListener('change', () => {
          pushHistory();
          paintStatus();
        });
        durationSection.appendChild(slider);
      }
      paramsPop.appendChild(durationSection);

      const resolutionSection = optionSection('分辨率');
      const resolutionRow = document.createElement('div');
      resolutionRow.className = 'cv-vid-param-choices';
      capabilities.resolutions.forEach((item) => {
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-vid-param-choice' + (node.resolution === item.id ? ' on' : '');
        choice.dataset.resolution = item.id;
        choice.textContent = item.label;
        choice.onclick = (event) => {
          event.stopPropagation();
          node.resolution = item.id;
          optionChanged();
          renderParamsPop();
        };
        resolutionRow.appendChild(choice);
      });
      resolutionSection.appendChild(resolutionRow);
      paramsPop.appendChild(resolutionSection);

      const countSection = optionSection('生成数量');
      const countRow = document.createElement('div');
      countRow.className = 'cv-vid-param-choices';
      capabilities.counts.forEach((value) => {
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'cv-vid-param-choice' + (node.count === value ? ' on' : '');
        choice.dataset.count = String(value);
        choice.textContent = `${value}个`;
        choice.onclick = (event) => {
          event.stopPropagation();
          node.count = value;
          optionChanged();
          renderParamsPop();
        };
        countRow.appendChild(choice);
      });
      countSection.appendChild(countRow);
      paramsPop.appendChild(countSection);
    };
    paramsBtn.onclick = (event) => {
      event.stopPropagation();
      renderParamsPop();
      toggleImageNodePopover(paramsPop);
    };
    paramsWrap.append(paramsBtn, paramsPop);
    paintParamsSummary();

    const actions = document.createElement('div');
    actions.className = 'cv-vid-actions';
    const translate = toolButton('A文', '用当前配置的大语言模型中英互译提示词', true);
    translate.onclick = async (event) => {
      event.stopPropagation();
      const id = projectId();
      if (!id) return toast('先打开或新建一个项目');
      if (!(typeof state !== 'undefined' && state.info && state.info.hasKey)) {
        paintStatus('未配置大语言模型，请先在设置 → 模型接入完成配置', true);
        return toast('未配置大语言模型，请先在设置 → 模型接入完成配置');
      }
      const source = String(prompt.value || '').trim();
      if (!source) {
        paintStatus('请先填写需要翻译的提示词', true);
        return toast('请先填写提示词');
      }
      const target = /[\u4e00-\u9fff]/.test(source) ? '英文' : '中文';
      translate.disabled = true;
      translate.textContent = '翻译中…';
      try {
        const res = await api.aiJson({
          projectId: id,
          system: `你是专业影视提示词翻译。把用户提示词完整翻译为${target}，保留 @素材引用与换行结构，只输出 JSON 对象 {"prompt":"翻译后的提示词"}，不要 Markdown 或解释。`,
          prompt: source,
        });
        if (!res || !res.ok) throw new Error((res && res.error) || '翻译接口未知错误');
        const next = res.data && typeof res.data.prompt === 'string' ? res.data.prompt.trim() : '';
        if (!next) throw new Error('模型没有返回有效的 prompt 字段');
        prompt.value = next;
        node.prompt = next;
        pushHistory();
        scheduleSave();
        paintStatus(`已翻译为${target}`);
        syncRunState();
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        paintStatus('翻译失败：' + message, true);
        toast('翻译失败：' + message);
      } finally {
        translate.disabled = false;
        translate.textContent = translate.dataset.idleLabel || 'A文';
      }
    };
    const fullscreen = toolButton('⤢', '全屏编辑提示词', true);
    fullscreen.onclick = (event) => {
      event.stopPropagation();
      toggleVideoCardBig();
      prompt.focus();
    };
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'cv-vid-run';
    run.textContent = running ? '生成中…' : '⚡ 生成';
    const syncRunState = () => {
      const hasPrompt = !!String(prompt.value || '').trim();
      const needsWorkflow = (node.engine || 'direct') === 'comfy' && !node.workflow;
      const busy = cv.running.has(node.id);
      run.disabled = busy ? false : (!projectId() || !hasPrompt || needsWorkflow);
      run.classList.toggle('running', busy);
      run.textContent = busy ? '取消生成' : '⚡ 生成';
      run.title = busy
        ? '点击取消本次生成'
        : (!projectId()
          ? '先打开或新建一个项目'
          : (!hasPrompt ? '请先填写提示词' : (needsWorkflow ? '请先选择 ComfyUI 工作流 JSON' : '按当前设置生成视频')));
    };
    run.onclick = (event) => {
      event.stopPropagation();
      if (!cv.running.has(node.id)) paintStatus('正在提交视频任务…');
      void runVideoGenerator(node, run, statusMsg).then(() => {
        syncRunState();
        syncModeSelect();
        paintMeta(!!statusMsg.textContent);
      });
    };
    actions.append(translate, fullscreen, run);

    // 视频信息行：分辨率 · 时长 · 格式 + 另存为 / 系统播放器
    const info = document.createElement('div');
    info.className = 'cv-vid-info';
    const paintInfo = () => {
      info.replaceChildren();
      const local = videoLocalPath(node);
      if (!node.src) {
        info.hidden = true;
        return;
      }
      info.hidden = false;
      const label = document.createElement('span');
      label.className = 'cv-vid-info-text';
      label.textContent = videoInfoText(node);
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'cv-vid-info-btn';
      save.textContent = '另存为';
      save.disabled = !local;
      save.onclick = async (e) => {
        e.stopPropagation();
        if (!local) return;
        const res = await api.mediaSaveAs({ file: local, name: node.title || '' });
        if (res && res.ok) toast('已另存到 ' + res.path);
        else if (res && res.error) toast('另存失败：' + res.error);
      };
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cv-vid-info-btn';
      open.textContent = '系统播放器';
      open.disabled = !local;
      open.onclick = (e) => {
        e.stopPropagation();
        if (local) void api.open('path', local);
      };
      info.append(label, save, open);
    };
    paintInfo();

    // 生成进度条（--p 由主进程进度事件驱动）
    const progress = document.createElement('div');
    progress.className = 'cv-vid-progress';
    const progressFill = document.createElement('i');
    progress.appendChild(progressFill);
    progress.hidden = !cv.running.has(node.id);

    // 失败错误条 + 重试
    const errorBar = document.createElement('div');
    errorBar.className = 'cv-vid-error';
    const errorText = document.createElement('span');
    errorText.className = 'cv-vid-error-text';
    const errorRetry = document.createElement('button');
    errorRetry.type = 'button';
    errorRetry.className = 'cv-vid-error-retry';
    errorRetry.textContent = '重试';
    errorRetry.onclick = (event) => {
      event.stopPropagation();
      if (cv.running.has(node.id)) return;
      paintStatus('正在提交视频任务…');
      void runVideoGenerator(node, run, statusMsg).then(() => {
        syncRunState();
        paintStatus();
      });
    };
    errorBar.append(errorText, errorRetry);
    const paintError = () => {
      const message = String(node.genError || '');
      errorBar.hidden = !message;
      errorText.textContent = message;
    };
    paintError();

    prompt.addEventListener('input', () => {
      renderImageMentionMenu(node, prompt, mention, updateRefButton);
      syncRunState();
    });
    prompt.addEventListener('blur', () => {
      setTimeout(() => {
        mention.classList.remove('show');
        if (card && !card.querySelector('.cv-img-pop.show')) card.classList.remove('cv-pop-open');
      }, 160);
    });

    workflowBtn.onclick = async (event) => {
      event.stopPropagation();
      try {
        const workflow = await api.comfyPickWorkflow();
        if (!workflow) return;
        node.workflow = workflow.text;
        node.workflowName = workflow.name;
        node.workflowPath = workflow.path;
        node.engine = 'comfy';
        pushHistory();
        scheduleSave();
        paintStatus('已选择工作流：' + (workflow.name || '未命名'));
        paintWorkflow();
        syncRunState();
      } catch (err) {
        paintStatus('工作流选择失败：' + (err && err.message ? err.message : String(err)), true);
      }
    };

    tplBtn.onclick = (event) => {
      event.stopPropagation();
      renderPromptTemplateMenu(node, prompt, tplPop, paramsBtn, 'prompt');
      toggleImageNodePopover(tplPop);
    };

    bottom.append(modelWrap, modeWrap, paramsWrap, actions);
    foot.append(tabs, tools, promptWrap, divider, bottom, info, progress, errorBar, status);
    if (referenceBar) foot.insertBefore(referenceBar, divider);

    const paintWorkflow = () => {
      workflowBtn.textContent = node.workflowName ? `工作流：${node.workflowName}` : '工作流：未选择（点击选择）';
      workflowBtn.title = node.workflowPath || node.workflowName || '选择 ComfyUI 工作流 JSON';
    };

    paintWorkflow();
    paintStatus(running ? '正在生成…' : '');
    syncRunState();
    prompt.placeholder = '描述你想要生成的画面内容，@引用素材';
    return foot;
  }

  function toggleVideoCardBig() {
    const card = $('cvVideoEditorCard');
    if (!card) return;
    card.classList.toggle('big');
    positionEditorCards();
  }

  function videoFirstFrame(node) {
    return upstream(node.id).find((item) => item.type === 'image' && item.src) || null;
  }

  function addGeneratorResult(generator, item, index) {
    const isVideo = item.type === 'video';
    const width = isVideo ? 520 : 280;
    const colWidth = isVideo ? 588 : 348;
    const col = index % 2;
    const row = Math.floor(index / 2);
    const created = addNode({
      id: uuid(),
      type: item.type,
      title: item.title || (isVideo ? '生成视频' : '生成图片'),
      src: item.path,
      prompt: item.prompt || generator.prompt || '',
      ratio: generator.ratio,
      x: Math.round(generator.x + (generator.w || 320) + 56 + col * colWidth),
      y: Math.round(generator.y + row * 360),
      w: width,
    });
    if (!created) return null;
    cv.edges.push({ id: 'e' + uuid(), from: generator.id, to: created.id });
    drawEdges();
    pushHistory();
    scheduleSave();
    return created;
  }

  async function runImageGenerator(node, btn, status) {
    if (cv.running.has(node.id)) return;
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    if (!hasImageKey()) {
      status.textContent = '请先在设置 → 模型接入配置图片 Key';
      return;
    }
    const prompt = String(node.prompt || '').trim();
    if (!prompt) {
      status.textContent = '请先填写提示词';
      return toast('先写提示词');
    }
    const requestedRefs = Array.isArray(node.refIds) ? node.refIds.filter(Boolean) : [];
    const refs = imageNodeRefs(node);
    if (requestedRefs.length && !refs.length) {
      status.textContent = '参考图片已删除或没有图片文件，请重新选择画布参考';
      return toast('参考图片不可用，请重新选择画布参考');
    }
    const refPath = refs.length ? nodeFilePath(refs[0]) : '';
    const count = Math.min(4, Math.max(1, Number(node.count) || 1));
    const model = String(node.model || '').trim() || undefined;
    const size = imageNodeSize(node.ratio || '16:9', node.quality || '2K');
    const negative = String(node.negative || '').trim() || undefined;
    const parsedSeed = String(node.seed ?? '').trim() ? Number(node.seed) : undefined;
    const seed = Number.isFinite(parsedSeed) ? parsedSeed : undefined;
    let done = 0;
    let firstError = '';
    cv.running.add(node.id);
    btn.disabled = true;
    btn.textContent = '生成中…';
    try {
      for (let index = 0; index < count; index++) {
        status.textContent = `正在生成 ${index + 1}/${count}…`;
        try {
          const payload = { id, prompt, size, model, negative, seed };
          const res = refPath
            ? await api.editImage(Object.assign({ file: refPath }, payload))
            : await api.generate(payload);
          if (!res || !res.ok) throw new Error((res && res.error) || '未知错误');
          if (!res.path) throw new Error('图片接口未返回图片路径');
          if (index === 0) {
            node.src = res.path;
            const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
            refreshNodeImage(node, el);
            pushHistory();
            scheduleSave();
          } else {
            const created = addNode({
              id: uuid(),
              type: 'image',
              title: res.name || `生成图片 ${index + 1}`,
              src: res.path,
              prompt,
              model: node.model || '',
              ratio: node.ratio || '16:9',
              quality: node.quality || '2K',
              count: 1,
              style: node.style || '',
              color: node.color || '',
              comp: node.comp || '',
              refIds: Array.isArray(node.refIds) ? node.refIds.slice(0, 3) : [],
              seed: node.seed ?? '',
              negative: node.negative || '',
              x: Math.round(node.x + (node.w || 280) + 56 + (index - 1) * 396),
              y: Math.round(node.y),
              w: 280,
            });
            if (!created) throw new Error('图片已生成，但画布节点已达上限，未加入画布');
            cv.edges.push({ id: 'e' + uuid(), from: node.id, to: created.id });
            drawEdges();
            pushHistory();
            scheduleSave();
          }
          done++;
        } catch (err) {
          if (!firstError) firstError = err && err.message ? err.message : String(err);
        }
      }
      status.textContent = firstError
        ? (done ? `已生成 ${done} 张；部分失败：${firstError}` : '生成失败：' + firstError)
        : `已生成 ${done} 张`;
    } finally {
      cv.running.delete(node.id);
      btn.disabled = !hasImageKey();
      btn.textContent = '⚡ 生成';
    }
  }

  /** ComfyUI 工作流占位替换：{{first_frame}} 复用单图上传通道，尾帧缺失或后端不支持时如实提示 */
  function videoComfyWorkflow(node, firstPath, lastPath) {
    let workflow = String(node.workflow || '');
    if (!workflow) throw new Error('请先选择 ComfyUI 工作流 JSON');
    const needsFirst = /\{\{\s*first_frame\s*\}\}/.test(workflow);
    const needsLast = /\{\{\s*last_frame\s*\}\}/.test(workflow);
    if (needsLast) {
      throw new Error(lastPath
        ? '工作流使用 {{last_frame}} 尾帧占位：当前 ComfyUI 后端一次只能上传一张参考图，无法传入尾帧，请改用 Seedance 直连首尾帧或换用首帧工作流'
        : '工作流使用 {{last_frame}} 尾帧占位：请先在画布参考中选择尾帧图片');
    }
    if (needsFirst && !firstPath) throw new Error('工作流使用 {{first_frame}} 首帧占位：请先上传首帧或连接图片节点');
    if (needsFirst) workflow = workflow.replace(/\{\{\s*first_frame\s*\}\}/g, '{{image}}');
    return { workflow, imageFile: firstPath || undefined };
  }

  async function runVideoGenerator(node, btn, status) {
    if (cv.running.has(node.id)) {
      // 生成中再次点击 = 取消
      if (typeof api.videoCancel === 'function') void api.videoCancel(node.id);
      status.textContent = '正在取消…';
      return;
    }
    const id = projectId();
    if (!id) {
      status.textContent = '先打开或新建一个项目';
      return toast('先打开或新建一个项目');
    }
    const prompt = String(node.prompt || '').trim();
    if (!prompt) {
      status.textContent = '请先填写提示词';
      return toast('先写提示词');
    }
    const engine = (node.engine || 'direct') === 'comfy' ? 'comfy' : 'direct';
    const provider = videoModelProvider(String(node.model || '').trim()) || 'ark';
    if (engine === 'comfy' && !node.workflow) {
      status.textContent = '请先选择 ComfyUI 工作流 JSON';
      return toast('请先选择 ComfyUI 工作流');
    }
    if (engine === 'direct') {
      // 生成前确认模型所属服务商的槽位已填好地址与 Key
      const issue = await videoConfigIssue(provider);
      if (issue) {
        status.textContent = issue;
        return toast(issue);
      }
    }
    normalizeVideoOptions(node);
    const capabilities = videoCapabilities(node.model);
    const mode = videoMode(node);
    const firstPath = videoFramePath(node, 0);
    const lastPath = videoFramePath(node, 1);
    if (engine === 'comfy' && !['text', 'image', 'frames'].includes(mode)) {
      status.textContent = 'ComfyUI 工作流仅支持文生、图生和首尾帧';
      return toast('当前工作流不支持该模式');
    }
    if ((mode === 'image' || mode === 'frames') && !firstPath) {
      status.textContent = '图生视频需要首帧：请先上传首帧或连接图片节点';
      return toast('缺少首帧图片');
    }
    if (mode === 'frames' && !lastPath) {
      status.textContent = '首尾帧生成需要尾帧：请在画布参考中选择第 2 张图片';
      return toast('缺少尾帧图片');
    }
    const referenceRule = capabilities.referenceLimits[mode];
    const references = videoReferences(node).map((item) => ({ ...item, path: videoReferencePath(item) }));
    if (referenceRule) {
      if (!references.length || references.some((item) => !item.path)) {
        status.textContent = '请补齐当前模式需要的参考素材';
        return toast('参考素材缺失或所在节点没有内容');
      }
      for (const kind of ['image', 'video', 'audio']) {
        const count = references.filter((item) => item.kind === kind).length;
        if (count > referenceRule[kind]) {
          status.textContent = `当前模式最多允许 ${referenceRule[kind]} 项${{ image: '图片', video: '视频', audio: '音频' }[kind]}素材`;
          return toast(status.textContent);
        }
      }
      if (referenceRule.minVideo && references.filter((item) => item.kind === 'video').length < referenceRule.minVideo) {
        status.textContent = '视频编辑 / 续写至少需要一个参考视频';
        return toast(status.textContent);
      }
    }
    const count = node.count;
    const resolution = node.resolution;
    const duration = node.duration;
    const ratio = node.ratio;
    let done = 0;
    let firstError = '';
    let resultIndex = 0;
    let lastCreated = null;
    let canceled = false;
    cv.running.add(node.id);
    node.genError = '';
    node.genState = { stage: 'queued', percent: 0, startedAt: Date.now() };
    btn.disabled = false;
    btn.classList.add('running');
    btn.textContent = '取消生成';
    let activeIndex = 0;
    const stageText = { uploading: '上传素材', queued: '排队中', running: '生成中', downloading: '下载中', done: '完成' };
    const offProgress = typeof api.onVideoProgress === 'function'
      ? api.onVideoProgress((p) => {
          if (!p || (p.nodeId ? p.nodeId !== node.id : p.id !== node.id)) return;
          const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
          node.genState = {
            stage: p.stage,
            percent: pct,
            elapsed: p.elapsed,
            startedAt: (node.genState && node.genState.startedAt) || Date.now(),
          };
          btn.textContent = p.stage === 'downloading' ? '下载中…' : `生成中 ${pct}%`;
          status.textContent = `${stageText[p.stage] || '生成中'} ${pct}%（${Math.round(Number(p.elapsed) || 0)}s）· 第 ${Math.min(activeIndex + 1, count)}/${count} 个`;
          const nodeEl = document.querySelector(`.cv-video-node[data-id="${node.id}"]`);
          if (nodeEl) nodeEl.style.setProperty('--p', `${pct}%`);
          const cardEl = $('cvVideoEditorCard');
          if (cardEl && cardEl.dataset.nodeId === node.id) {
            const wrap = cardEl.querySelector('.cv-vid-progress');
            const fillEl = wrap && wrap.querySelector('i');
            if (wrap) wrap.hidden = false;
            if (fillEl) fillEl.style.width = `${pct}%`;
          }
        })
      : () => {};
    const callDirect = async (params) => {
      let lastErr = null;
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        try {
          const res = await api.videoGenerate(params);
          if (res && res.canceled) {
            const err = new Error('已取消');
            err.canceled = true;
            throw err;
          }
          if (!res || !res.ok) throw new Error((res && res.error) || '未知错误');
          if (!res.path) throw new Error('视频接口未返回视频路径');
          return res;
        } catch (err) {
          lastErr = err;
          if (err && err.canceled) throw err;
          if (attempt === 0) {
            status.textContent = '生成失败，正在重试（1/1）…';
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
        }
      }
      throw lastErr;
    };
    try {
      for (let index = 0; index < count; index++) {
        activeIndex = index;
        status.textContent = `正在生成 ${index + 1}/${count}…`;
        try {
          if (engine === 'direct') {
            const res = await callDirect({
              id,
              nodeId: node.id,
              provider,
              prompt,
              ratio,
              duration,
              resolution,
              model: String(node.model || '').trim() || undefined,
              mode,
              imageFile: mode === 'image' || mode === 'frames' ? (firstPath || undefined) : undefined,
              lastFrameFile: mode === 'frames' ? (lastPath || undefined) : undefined,
              references: referenceRule ? references.map((item) => ({ kind: item.kind, name: item.name, path: item.path })) : undefined,
              camera: videoCameraParam(node, provider),
            });
            const created = addGeneratorResult(node, {
              type: 'video',
              path: res.path,
              title: res.name || `${videoModelLabel(null, node.model)} 视频`,
              prompt,
            }, resultIndex);
            resultIndex += 1;
            if (!created) throw new Error('视频已生成，但画布节点已达上限，未加入画布');
            lastCreated = created;
            done += 1;
          } else {
            const prepared = videoComfyWorkflow(node, firstPath, lastPath);
            const res = await api.comfyRun({
              projectId: id,
              workflow: prepared.workflow,
              prompt,
              imageFile: prepared.imageFile,
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '未知错误');
            const items = Array.isArray(res.items) ? res.items : [];
            let added = 0;
            let skipped = 0;
            items.forEach((item) => {
              const fileName = String(item.name || item.path || '');
              const match = /\.([^.]+)$/.exec(fileName);
              const ext = match ? match[1].toLowerCase() : '';
              const type = ['mp4', 'webm', 'gif', 'mov', 'mkv'].includes(ext)
                ? 'video'
                : (['png', 'jpg', 'jpeg', 'webp'].includes(ext) ? 'image' : null);
              if (!type) return;
              const created = addGeneratorResult(node, {
                type,
                path: item.path,
                title: item.name || (type === 'video' ? 'ComfyUI 视频' : 'ComfyUI 图片'),
                prompt,
              }, resultIndex);
              resultIndex += 1;
              if (!created) {
                skipped += 1;
                return;
              }
              added += 1;
              if (type === 'video') lastCreated = created;
            });
            if (!added) throw new Error(skipped ? '产出已生成，但画布节点已达上限，未加入画布' : 'ComfyUI 运行完成，但没有可加入画布的图片或视频产出');
            done += 1;
            if (index === count - 1 && res.seed !== undefined) {
              status.textContent = `正在生成 ${index + 1}/${count}…（种子 ${res.seed}）`;
            }
          }
        } catch (err) {
          if (err && err.canceled) {
            canceled = true;
            break;
          }
          if (!firstError) firstError = err && err.message ? err.message : String(err);
        }
      }
      status.textContent = canceled
        ? (done ? `已取消：已生成 ${done}/${count} 个` : '已取消生成')
        : firstError
          ? (done ? `已生成 ${done}/${count} 个视频；失败：${firstError}` : '生成失败：' + firstError)
          : `已生成 ${done}/${count} 个视频`;
      // 生成后会自动选中新视频节点并重绘卡片，用 toast 保证结果可见
      toast(canceled
        ? (done ? `已取消：已生成 ${done}/${count} 个` : '已取消生成')
        : firstError
          ? (done ? `已生成 ${done}/${count} 个视频；失败：${firstError}` : '视频生成失败：' + firstError)
          : `已生成 ${done}/${count} 个视频`);
    } catch (err) {
      firstError = err && err.message ? err.message : String(err);
      status.textContent = '生成失败：' + firstError;
    } finally {
      node.genError = canceled || !firstError ? '' : firstError;
      node.genState = null;
      cv.running.delete(node.id);
      offProgress();
      btn.disabled = false;
      btn.classList.remove('running');
      btn.textContent = '⚡ 生成';
      const nodeEl = document.querySelector(`.cv-video-node[data-id="${node.id}"]`);
      if (nodeEl) nodeEl.style.removeProperty('--p');
      const cardEl = $('cvVideoEditorCard');
      if (cardEl && cardEl.dataset.nodeId === node.id) {
        const wrap = cardEl.querySelector('.cv-vid-progress');
        if (wrap) wrap.hidden = true;
        const errEl = cardEl.querySelector('.cv-vid-error');
        const errText = cardEl.querySelector('.cv-vid-error-text');
        if (errEl) errEl.hidden = !node.genError;
        if (errText) errText.textContent = node.genError || '';
        const infoEl = cardEl.querySelector('.cv-vid-info');
        if (infoEl && !node.genError) infoEl.hidden = !node.src;
      }
      if (lastCreated) selectOnly(lastCreated.id);
      scheduleSave();
    }
  }

  /* ── 节点内生成：上游连线自动注入上下文 / 参考图 ── */
  function upstream(nodeId) {
    return cv.edges
      .filter((edge) => edge.to === nodeId)
      .map((edge) => cv.nodes.find((n) => n.id === edge.from))
      .filter(Boolean);
  }

  function refreshNodeImage(node, el) {
    if (!el) return;
    const holder = el.querySelector('.ph');
    let img = el.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.draggable = false;
    }
    if (node.type === 'image') img.className = 'cv-img-preview';
    img.onload = () => {
      cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
      scheduleMeasure();
      updateSelbar();
    };
    img.src = node.src;
    if (holder) holder.replaceWith(img);
    else if (!img.parentElement) {
      const anchor = el.querySelector(node.type === 'image' ? '.cv-port' : '.cv-foot');
      el.insertBefore(img, anchor);
    }
  }

  async function pickSubjectRef(node, el) {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    const file = (files || []).find((item) => item.kind === 'image');
    if (!file) return toast('没有选中图片');
    node.src = file.path;
    refreshNodeImage(node, el);
    pushHistory();
    scheduleSave();
  }

  function removeNode(node) {
    if (node.locked) return toast('节点已锁定，先解锁再删除');
    cv.nodes = cv.nodes.filter((n) => n.id !== node.id);
    cv.edges = cv.edges.filter((edge) => edge.from !== node.id && edge.to !== node.id);
    pruneGroups();
    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    if (el) el.remove();
    nodeEls.delete(node.id);
    culled.delete(node.id);
    cv.sel.delete(node.id);
    applySelection();
    drawEdges();
    pushHistory();
    scheduleSave();
  }

  /* 尺寸测量合并到下一帧统一执行：N 个节点只重绘一次连线，避免 O(N×E) 的重复计算 */
  let measureQueued = false;

  function scheduleMeasure() {
    if (measureQueued) return;
    measureQueued = true;
    requestAnimationFrame(() => {
      measureQueued = false;
      const nodes = new Map();
      wd().querySelectorAll('.cv-node').forEach((el) => nodes.set(el.dataset.id, el));
      cv.nodes.forEach((node) => {
        const el = nodes.get(node.id);
        // 隐藏节点量不到尺寸，沿用节点自身宽高，避免连线与分组框错位
        if (!el || !isNodeVisible(node)) return;
        // 被视口裁掉的节点 offsetHeight 是 0，量了会把上一轮实测值冲掉
        if (culled.has(node.id)) return;
        cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
      });
      drawEdges();
      positionEditorCards();
    });
  }

  function renderAll() {
    pruneGroups();
    [...wd().querySelectorAll('.cv-node')].forEach((el) => el.remove());
    cv.sizes = {};
    // 元素全部重建：裁剪记录与元素索引整体作废，否则会对着已销毁的元素写 style
    culled.clear();
    nodeEls.clear();
    cv.nodes.forEach((node, index) => {
      if (!node.z) node.z = index + 1;
      const el = renderNode(node);
      wd().appendChild(el);
      nodeEls.set(node.id, el);
    });
    scheduleMeasure();
    applySelection();
    $('cvEmpty').style.display = cv.nodes.length ? 'none' : 'block';
    const count = $('cvNodeCount');
    if (count) count.textContent = '节点 ' + cv.nodes.length;
    const setInfo = $('cvSetInfo');
    if (setInfo) setInfo.textContent = `· 节点 ${cv.nodes.length}`;
    updateCvActions();
    applyView();
    drawEdges();
    // 剪辑坞常驻：节点增删后同步片段块
    if ($('cvDockTimeline') && $('cvDockTimeline').classList.contains('show')) renderCvTimeline();
    // 画布首帧：只在第一次渲染后打一次，作为启动度量的终点阶段
    if (!cv.firstFrameMarked && typeof api?.perfMark === 'function') {
      cv.firstFrameMarked = true;
      requestAnimationFrame(() => { api.perfMark('canvas-first-frame').catch(() => undefined); });
    }
  }

  function applySelection() {
    document.querySelectorAll('.cv-node').forEach((el) => {
      el.classList.toggle('sel', cv.sel.has(el.dataset.id));
    });
    // 节点与连线选中互斥：选中节点时放弃连线选中，避免删除键删错对象
    if (cv.sel.size) cv.edgeSel.clear();
    updateSelbar();
    drawGroups();
    updateGroupPanel();
    // 图层面板打开时同步选中高亮与层级
    const layers = $('cvLayersPanel');
    if (layers && layers.classList.contains('show')) renderLayers();
  }

  /* ── 编组：同组节点的虚线框（仅选中时显示） ── */
  /* ── 分组框脏区化（B2 续） ──
     一个分组框只是一个 div，位置/尺寸签名没变就不碰 style；
     拖节点时只有它所在分组的那一个框会真的改四个属性。 */
  let groupLayerEl = null;
  const groupFrames = new Map(); // groupId -> { el, sig }

  function clearGroupFrames() {
    groupFrames.forEach((entry) => entry.el.remove());
    groupFrames.clear();
    groupLayerEl = null;
  }

  function drawGroups() {
    const layer = $('cvGroups');
    if (!layer) return;
    if (groupLayerEl !== layer) {
      groupFrames.clear();
      groupLayerEl = layer;
    }
    const groups = new Map();
    cv.nodes.forEach((node) => {
      if (!node.group) return;
      if (!isNodeVisible(node)) return;
      const size = nodeSize(node);
      const box = groups.get(node.group) || { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, ids: [] };
      box.minX = Math.min(box.minX, node.x);
      box.minY = Math.min(box.minY, node.y);
      box.maxX = Math.max(box.maxX, node.x + size.w);
      box.maxY = Math.max(box.maxY, node.y + size.h);
      box.ids.push(node.id);
      groups.set(node.group, box);
    });
    const alive = new Set();
    groups.forEach((box, gid) => {
      if (!box.ids.some((id) => cv.sel.has(id))) return;
      alive.add(gid);
      const left = Math.round(box.minX - 10);
      const top = Math.round(box.minY - 10);
      const width = Math.round(box.maxX - box.minX + 20);
      const height = Math.round(box.maxY - box.minY + 20);
      const sig = `${left},${top},${width},${height}`;
      const existing = groupFrames.get(gid);
      if (!existing) {
        const el = document.createElement('div');
        el.className = 'cv-group-frame';
        el.style.left = left + 'px';
        el.style.top = top + 'px';
        el.style.width = width + 'px';
        el.style.height = height + 'px';
        layer.appendChild(el);
        groupFrames.set(gid, { el, sig });
        return;
      }
      if (existing.sig === sig) return;
      existing.sig = sig;
      existing.el.style.left = left + 'px';
      existing.el.style.top = top + 'px';
      existing.el.style.width = width + 'px';
      existing.el.style.height = height + 'px';
    });
    // 取消选中/解组的分组：只在真的不该显示时移除
    [...groupFrames.keys()].forEach((gid) => {
      if (alive.has(gid)) return;
      const entry = groupFrames.get(gid);
      if (entry) entry.el.remove();
      groupFrames.delete(gid);
    });
  }

  /** 普通组少于两个节点时自动解开；分镜组允许保留单个镜头，空组元数据会被清理。 */
  function pruneGroups() {
    cv.groups = Array.isArray(cv.groups) ? cv.groups : [];
    const counts = new Map();
    cv.nodes.forEach((node) => {
      if (node.group) counts.set(node.group, (counts.get(node.group) || 0) + 1);
    });
    const storyboards = new Set(cv.groups.filter((group) => group.kind === 'storyboard').map((group) => group.id));
    cv.nodes.forEach((node) => {
      if (node.group && (counts.get(node.group) || 0) < 2 && !storyboards.has(node.group)) delete node.group;
    });
    cv.groups = cv.groups.filter((group) => counts.has(group.id));
  }

  function groupSelected() {
    if (cv.sel.size < 2) return toast('选中两个以上节点再编组');
    const gid = 'g' + uuid();
    cv.nodes.forEach((node) => {
      if (cv.sel.has(node.id)) node.group = gid;
    });
    pruneGroups();
    drawGroups();
    pushHistory();
    scheduleSave();
    toast(`已编组 ${cv.sel.size} 个节点（Ctrl+Shift+G 取消编组）`);
  }

  function ungroupSelected() {
    const gids = new Set(cv.nodes.filter((n) => cv.sel.has(n.id) && n.group).map((n) => n.group));
    if (!gids.size) return toast('选中的节点没有编组');
    cv.nodes.forEach((node) => {
      if (gids.has(node.group)) delete node.group;
    });
    pruneGroups();
    drawGroups();
    pushHistory();
    scheduleSave();
    toast('已取消编组');
  }

  function groupNodes(groupId) {
    return cv.nodes.filter((node) => node.group === groupId);
  }

  function selectedGroupIds() {
    return [...new Set(cv.nodes.filter((node) => cv.sel.has(node.id) && node.group).map((node) => node.group))];
  }

  function selectedStoryboardGroups() {
    const ids = new Set(selectedGroupIds());
    return cv.groups.filter((group) => group.kind === 'storyboard' && ids.has(group.id));
  }

  function currentStoryboardGroup() {
    const ids = selectedGroupIds();
    const groups = selectedStoryboardGroups();
    return ids.length === 1 && groups.length === 1 ? groups[0] : null;
  }

  function createStoryboardGroup(lines, origin, name) {
    if (!projectId()) {
      toast('先打开或新建一个项目');
      return null;
    }
    const ratio = '16:9';
    const [pixelW, pixelH] = ratioSize(ratio).split('x').map(Number);
    const cellW = 280;
    const cellH = Math.max(220, Math.round(cellW * pixelH / pixelW) + 150);
    const stepX = cellW + 40;
    const stepY = cellH + 40;
    const cols = Math.ceil(Math.sqrt(lines.length));
    const gid = 'g' + uuid();
    const baseZ = Math.max(0, ...cv.nodes.map((node) => node.z || 1));
    const group = {
      id: gid,
      kind: 'storyboard',
      name: name || `分镜组 ${cv.groups.filter((item) => item.kind === 'storyboard').length + 1}`,
    };
    const nodes = lines.map((line, index) => ({
      id: uuid(),
      type: 'image',
      title: `分镜 ${index + 1}`,
      prompt: line,
      ratio,
      visible: true,
      group: gid,
      x: Math.round(origin.x + (index % cols) * stepX),
      y: Math.round(origin.y + Math.floor(index / cols) * stepY),
      w: cellW,
      z: baseZ + index + 1,
    }));
    cv.groups.push(group);
    cv.nodes.push(...nodes);
    cv.sel = new Set(nodes.map((node) => node.id));
    renderAll();
    pushHistory();
    scheduleSave();
    return { group, nodes };
  }

  function createStoryboardFromScript(node) {
    const lines = String(node.text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) return toast('请先在脚本节点填写内容，每行一个镜头或段落');
    const origin = { x: node.x + nodeSize(node).w + 60, y: node.y };
    const created = createStoryboardGroup(lines, origin, `${node.title || '脚本'} · 分镜组`);
    if (created) toast(`已生成 ${created.nodes.length} 个分镜图片节点并自动打组`);
  }

  let groupRunning = false;

  function updateGroupPanel() {
    const panel = $('cvGroupPanel');
    if (!panel) return;
    const ids = selectedGroupIds();
    const selectedStories = selectedStoryboardGroups();
    const group = currentStoryboardGroup();
    const nodes = group ? groupNodes(group.id) : [];
    const images = nodes.filter((node) => node.type === 'image');
    const hasKey = !!(typeof state !== 'undefined' && state.info && state.info.hasImageKey);
    const name = $('grpName');
    name.disabled = !group || groupRunning;
    name.value = group ? group.name || '未命名分镜组' : '';
    if (group) {
      $('grpMeta').textContent = `图片节点 ${images.length} 个 · 全部节点 ${nodes.length} 个`;
    } else if (selectedStories.length > 1) {
      $('grpMeta').textContent = `已选 ${selectedStories.length} 个分镜组，可合并`;
    } else if (ids.length > 1) {
      $('grpMeta').textContent = `已选 ${ids.length} 个组，可合并为分镜组`;
    } else if (ids.length === 1) {
      $('grpMeta').textContent = '当前选择不是分镜组';
    } else {
      $('grpMeta').textContent = '未选择分镜组';
    }
    $('grpRun').disabled = groupRunning || !group || !images.length || !hasKey;
    $('grpDup').disabled = groupRunning || !group || !nodes.length;
    $('grpMerge').disabled = groupRunning || ids.length < 2;
    $('grpSort').disabled = groupRunning || !group || !nodes.length;
    $('grpDelete').disabled = groupRunning || !group;
    $('grpRun').title = !hasKey ? '请先在设置 → 模型接入配置图片 Key' : !images.length ? '分镜组内没有图片节点' : '按节点提示词逐张生成';
    if (groupRunning || !panel.classList.contains('show')) return;
    if (!hasKey) $('grpStatus').textContent = '请先在设置 → 模型接入配置图片 Key';
    else if (!ids.length) $('grpStatus').textContent = '选中分镜组内的节点后可管理；选中多个组可合并。';
    else if (!group && ids.length < 2) $('grpStatus').textContent = '当前选中的是普通组或非分镜组节点，请选择分镜组。';
    else if (!group && ids.length > 1) $('grpStatus').textContent = '可将当前选中的多个组合并为一个分镜组。';
    else if (group && !images.length) $('grpStatus').textContent = '当前分镜组没有图片节点，无法整组执行。';
  }

  function openGroupPanel() {
    const panel = $('cvGroupPanel');
    const show = !panel.classList.contains('show');
    closeOtherPanels('cvGroupPanel');
    panel.classList.toggle('show', show);
    if (!show) return;
    $('grpDeleteChoices').style.display = 'none';
    $('grpStatus').textContent = '';
    updateGroupPanel();
  }

  function renameCurrentStoryboard() {
    const group = currentStoryboardGroup();
    if (!group) return updateGroupPanel();
    const input = $('grpName');
    const value = input.value.trim();
    if (!value) {
      input.value = group.name || '未命名分镜组';
      return toast('分镜组名称不能为空');
    }
    if (value === group.name) return;
    group.name = value;
    pushHistory();
    scheduleSave();
    toast('分镜组已重命名');
  }

  async function runCurrentStoryboard() {
    if (groupRunning) return;
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const hasKey = !!(typeof state !== 'undefined' && state.info && state.info.hasImageKey);
    if (!hasKey) {
      updateGroupPanel();
      return toast('请先在设置 → 模型接入配置图片 Key');
    }
    const group = currentStoryboardGroup();
    if (!group) return toast('先选中一个分镜组');
    const images = groupNodes(group.id).filter((node) => node.type === 'image');
    if (!images.length) return toast('当前分镜组没有图片节点');
    const settings = ensureSettings();
    const seedValue = settings.seed === 0 || settings.seed ? Number(settings.seed) : NaN;
    const seed = Number.isFinite(seedValue) ? seedValue : undefined;
    const negative = String(settings.negative || '').trim() || undefined;
    const failures = [];
    let succeeded = 0;
    groupRunning = true;
    $('grpDeleteChoices').style.display = 'none';
    updateGroupPanel();
    try {
      for (let index = 0; index < images.length; index++) {
        const node = images[index];
        $('grpStatus').textContent = `正在生成 ${index + 1}/${images.length}…`;
        try {
          const prompt = String(node.prompt || node.title || '').trim();
          if (!prompt) throw new Error('节点没有提示词或标题');
          const res = await api.generate({
            id,
            prompt,
            size: ratioSize(node.ratio || '16:9'),
            model: node.model || undefined,
            negative,
            seed,
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '图片生成失败');
          if (!res.path) throw new Error('图片接口未返回文件路径');
          node.src = res.path;
          refreshNodeImage(node, document.querySelector(`.cv-node[data-id="${node.id}"]`));
          succeeded++;
          pushHistory();
          scheduleSave();
        } catch (err) {
          failures.push({ node, error: err && err.message ? err.message : String(err) });
        }
      }
      let summary = `整组执行完成：成功 ${succeeded}/${images.length}`;
      if (failures.length) {
        summary += '\n失败节点：\n' + failures.map((item) => `- ${item.node.title || item.node.id}：${item.error}`).join('\n');
      }
      $('grpStatus').textContent = summary;
      toast(failures.length ? `整组执行完成，${failures.length} 个节点失败` : '分镜组整组执行完成');
    } catch (err) {
      $('grpStatus').textContent = '整组执行失败：' + (err && err.message ? err.message : String(err));
    } finally {
      groupRunning = false;
      updateGroupPanel();
    }
  }

  function duplicateCurrentStoryboard() {
    const group = currentStoryboardGroup();
    if (!group) return toast('先选中一个分镜组');
    const picked = groupNodes(group.id);
    if (!picked.length) return toast('当前分镜组没有子节点');
    const gid = 'g' + uuid();
    const baseZ = Math.max(0, ...cv.nodes.map((node) => node.z || 1));
    const copies = picked.map((node, index) => {
      const copy = JSON.parse(JSON.stringify(node));
      copy.id = uuid();
      copy.group = gid;
      copy.x += 48;
      copy.y += 48;
      copy.z = baseZ + index + 1;
      delete copy.locked;
      ensureNodeVisible(copy);
      return copy;
    });
    cv.groups.push({ id: gid, kind: 'storyboard', name: `${group.name || '分镜组'} 副本` });
    cv.nodes.push(...copies);
    cv.sel = new Set(copies.map((node) => node.id));
    renderAll();
    pushHistory();
    scheduleSave();
    toast(`已复制分镜组，共 ${copies.length} 个节点`);
  }

  function mergeSelectedGroups() {
    const ids = selectedGroupIds();
    if (ids.length < 2) return toast('请先选中两个以上的组');
    const nodes = cv.nodes.filter((node) => ids.includes(node.group));
    if (!nodes.length) return toast('选中的组没有可合并节点');
    const stories = selectedStoryboardGroups();
    const gid = 'g' + uuid();
    cv.groups = cv.groups.filter((group) => !ids.includes(group.id));
    nodes.forEach((node) => {
      node.group = gid;
    });
    cv.groups.push({
      id: gid,
      kind: 'storyboard',
      name: stories[0] ? `${stories[0].name || '分镜组'} · 合并` : '合并分镜组',
    });
    cv.sel = new Set(nodes.map((node) => node.id));
    $('grpDeleteChoices').style.display = 'none';
    $('grpStatus').textContent = '';
    renderAll();
    pushHistory();
    scheduleSave();
    toast(`已把 ${ids.length} 个组合并为分镜组`);
  }

  function sortCurrentStoryboard() {
    const group = currentStoryboardGroup();
    if (!group) return toast('先选中一个分镜组');
    const nodes = groupNodes(group.id);
    if (!nodes.length) return toast('当前分镜组没有子节点');
    const sorted = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x);
    const startX = Math.min(...nodes.map((node) => node.x));
    const startY = Math.min(...nodes.map((node) => node.y));
    const cols = Math.ceil(Math.sqrt(nodes.length));
    const cellW = Math.max(280, ...nodes.map((node) => nodeSize(node).w));
    const cellH = Math.max(180, ...nodes.map((node) => nodeSize(node).h));
    sorted.forEach((node, index) => {
      node.x = startX + (index % cols) * (cellW + 36);
      node.y = startY + Math.floor(index / cols) * (cellH + 36);
    });
    renderAll();
    pushHistory();
    scheduleSave();
    toast('已按原 x/y 位置顺序重排为网格');
  }

  function deleteCurrentStoryboard(removeNodes) {
    const group = currentStoryboardGroup();
    if (!group) {
      $('grpDeleteChoices').style.display = 'none';
      updateGroupPanel();
      return toast('先选中一个分镜组');
    }
    const nodes = groupNodes(group.id);
    cv.groups = cv.groups.filter((item) => item.id !== group.id);
    if (removeNodes) {
      const ids = new Set(nodes.map((node) => node.id));
      cv.nodes = cv.nodes.filter((node) => !ids.has(node.id));
      cv.edges = cv.edges.filter((edge) => !ids.has(edge.from) && !ids.has(edge.to));
      cv.sel.clear();
    } else {
      nodes.forEach((node) => {
        delete node.group;
      });
      cv.sel = new Set(nodes.map((node) => node.id));
    }
    $('grpDeleteChoices').style.display = 'none';
    $('grpStatus').textContent = '';
    renderAll();
    pushHistory();
    scheduleSave();
    toast(removeNodes ? `已删除分镜组及 ${nodes.length} 个子节点` : '已解除分组，子节点保留');
  }

  let versionBusy = false;

  function versionTime(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value || '未知时间') : date.toLocaleString('zh-CN', { hour12: false });
  }

  async function refreshVersions() {
    const list = $('verList');
    const id = projectId();
    if (!id) {
      list.textContent = '先打开或新建一个项目';
      return;
    }
    list.textContent = '正在读取版本…';
    try {
      const versions = await api.canvasSnapshotList(id);
      if (!Array.isArray(versions)) throw new Error((versions && versions.error) || '版本列表读取失败');
      list.innerHTML = '';
      if (!versions.length) {
        const empty = document.createElement('div');
        empty.className = 'cv-dock-empty';
        empty.textContent = '还没有保存版本';
        list.appendChild(empty);
        return;
      }
      versions.forEach((version) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:9px;padding:8px 2px;border-bottom:1px solid var(--border)';
        const info = document.createElement('div');
        info.style.cssText = 'flex:1;min-width:0';
        const name = document.createElement('div');
        name.style.cssText = 'font-size:12px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        name.textContent = version.name || version.file || '未命名版本';
        name.title = version.file || '';
        const meta = document.createElement('div');
        meta.style.cssText = 'font-size:10.5px;color:var(--muted);margin-top:2px';
        meta.textContent = `${versionTime(version.createdAt)} · 节点 ${Number(version.nodes) || 0} 个`;
        info.append(name, meta);
        const restoreButton = document.createElement('button');
        restoreButton.className = 'btn';
        restoreButton.textContent = '恢复';
        restoreButton.onclick = () => restoreVersion(version);
        const deleteButton = document.createElement('button');
        deleteButton.className = 'btn';
        deleteButton.style.color = 'var(--red)';
        deleteButton.textContent = '删除';
        deleteButton.onclick = () => deleteVersion(version);
        row.append(info, restoreButton, deleteButton);
        list.appendChild(row);
      });
    } catch (err) {
      list.textContent = '';
      $('verStatus').textContent = '版本列表读取失败：' + (err && err.message ? err.message : String(err));
    }
  }

  async function openVersionPanel() {
    const panel = $('cvVersionPanel');
    const show = !panel.classList.contains('show');
    closeOtherPanels('cvVersionPanel');
    panel.classList.toggle('show', show);
    if (!show) return;
    $('verStatus').textContent = '';
    await refreshVersions();
  }

  async function saveVersion() {
    if (versionBusy) return;
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const name = $('verName').value.trim();
    if (!name) return toast('请先填写版本名称');
    versionBusy = true;
    $('verSave').disabled = true;
    $('verStatus').textContent = '正在保存当前画布与版本…';
    try {
      const saved = await save();
      if (!saved || !saved.ok) throw new Error((saved && saved.error) || '当前画布保存失败');
      const res = await api.canvasSnapshotSave(id, name);
      if (!res || !res.ok) throw new Error((res && res.error) || '版本保存失败');
      $('verName').value = '';
      await refreshVersions();
      if (!$('verStatus').textContent.startsWith('版本列表读取失败')) {
        $('verStatus').textContent = '已保存版本：' + (res.name || name);
      }
      toast('画布版本已保存');
    } catch (err) {
      $('verStatus').textContent = '版本保存失败：' + (err && err.message ? err.message : String(err));
    } finally {
      versionBusy = false;
      $('verSave').disabled = false;
    }
  }

  async function restoreVersion(version) {
    if (versionBusy) return;
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const name = version.name || version.file || '未命名版本';
    if (!window.confirm(`确定恢复版本「${name}」吗？\n恢复前会自动备份当前画布。`)) return;
    versionBusy = true;
    $('verSave').disabled = true;
    $('verStatus').textContent = '正在恢复版本…';
    try {
      const saved = await save();
      if (!saved || !saved.ok) throw new Error((saved && saved.error) || '当前画布保存失败');
      const res = await api.canvasSnapshotRestore(id, version.file);
      if (!res || !res.ok) throw new Error((res && res.error) || '版本恢复失败');
      await window.mcodexCanvas.reload();
      await refreshVersions();
      if (!$('verStatus').textContent.startsWith('版本列表读取失败')) {
        $('verStatus').textContent = `已恢复版本「${name}」，原画布已自动备份`;
      }
      toast('版本已恢复，原画布已自动备份');
    } catch (err) {
      $('verStatus').textContent = '版本恢复失败：' + (err && err.message ? err.message : String(err));
    } finally {
      versionBusy = false;
      $('verSave').disabled = false;
    }
  }

  async function deleteVersion(version) {
    if (versionBusy) return;
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const name = version.name || version.file || '未命名版本';
    if (!window.confirm(`确定删除版本「${name}」吗？`)) return;
    versionBusy = true;
    $('verSave').disabled = true;
    $('verStatus').textContent = '正在删除版本…';
    try {
      const res = await api.canvasSnapshotDelete(id, version.file);
      if (!res || !res.ok) throw new Error((res && res.error) || '版本删除失败');
      await refreshVersions();
      if (!$('verStatus').textContent.startsWith('版本列表读取失败')) {
        $('verStatus').textContent = `已删除版本「${name}」`;
      }
      toast('画布版本已删除');
    } catch (err) {
      $('verStatus').textContent = '版本删除失败：' + (err && err.message ? err.message : String(err));
    } finally {
      versionBusy = false;
      $('verSave').disabled = false;
    }
  }

  /** 单选一张图片/视频节点时，在节点上方浮出的工具条 */
  function selTarget() {
    if (cv.sel.size !== 1) return null;
    const node = cv.nodes.find((n) => cv.sel.has(n.id));
    if (!node || (node.type !== 'image' && node.type !== 'video')) return null;
    return node;
  }

  let cardAutoPan = false;

  function positionEditorCards() {
    [
      { id: 'cvImgEditorCard', type: 'image', width: 660 },
      { id: 'cvTextEditorCard', type: 'text', width: 520 },
      { id: 'cvVideoEditorCard', type: 'video', width: 660 },
    ].forEach(({ id, type, width }) => {
      const card = $(id);
      if (!card || !card.classList.contains('show')) return;
      const node = cv.nodes.find((item) => item.id === card.dataset.nodeId && item.type === type);
      const el = node && document.querySelector(`.cv-node[data-id="${node.id}"]`);
      if (!node || !el) return;
      const size = {
        w: el.offsetWidth || nodeSize(node).w,
        h: el.offsetHeight || nodeSize(node).h,
      };
      cv.sizes[node.id] = size;
      const view = vp();
      const cardWidth = card.offsetWidth || Math.min(width, Math.max(0, view.clientWidth - 80));
      card.style.maxHeight = Math.max(220, view.clientHeight - 24) + 'px';
      card.style.overflowY = 'auto';
      // 放大态：居中做大窗编辑
      if (card.classList.contains('big')) {
        const cardHeight = Math.min(card.offsetHeight || 320, Math.max(220, view.clientHeight - 24));
        card.style.left = Math.round(Math.max(12, (view.clientWidth - cardWidth) / 2)) + 'px';
        card.style.top = Math.round(Math.max(12, (view.clientHeight - cardHeight) / 2)) + 'px';
        return;
      }
      const centerX = cv.view.x + (node.x + size.w / 2) * cv.view.k;
      const maxLeft = Math.max(12, view.clientWidth - cardWidth - 12);
      const left = Math.max(12, Math.min(centerX - cardWidth / 2, maxLeft));
      const below = cv.view.y + (node.y + size.h) * cv.view.k + 14;
      const cardHeight = card.offsetHeight || 320;
      const nodeTop = cv.view.y + node.y * cv.view.k;
      // 下方放不下时优先上移画布（与参照画布一致：卡片始终在节点下方，不遮挡节点）
      if (below + cardHeight > view.clientHeight - 12 && !cardAutoPan && card.dataset.fitted !== node.id) {
        const need = below + cardHeight + 12 - view.clientHeight;
        cardAutoPan = true;
        card.dataset.fitted = node.id;
        cv.view.y -= need;
        applyView();
        cardAutoPan = false;
        return;
      }
      let top = below;
      if (below + cardHeight > view.clientHeight - 12) {
        // 画布已无可移动空间时兜底：贴底并允许内部滚动
        top = Math.max(12, view.clientHeight - cardHeight - 12);
      }
      card.style.left = Math.round(left) + 'px';
      card.style.top = Math.round(top) + 'px';
    });
  }

  function syncImageEditorCard() {
    const card = $('cvImgEditorCard');
    if (!card) return false;
    const page = $('page-canvas');
    const selected = page && page.classList.contains('active') && cv.sel.size === 1
      ? cv.nodes.find((node) => cv.sel.has(node.id))
      : null;
    const node = selected && selected.type === 'image' ? selected : null;
    if (!node) {
      if (card.childElementCount) closeImageNodePopovers();
      card.classList.remove('show', 'cv-pop-open');
      card.replaceChildren();
      card._editorNode = null;
      delete card.dataset.nodeId;
      return false;
    }
    if (card.dataset.nodeId !== node.id || card._editorNode !== node || !card.querySelector('.cv-img-editor')) {
      closeImageNodePopovers();
      card.replaceChildren(imageNodeEditor(node));
      card.dataset.nodeId = node.id;
      card._editorNode = node;
    }
    card.classList.add('show');
    positionEditorCards();
    return true;
  }

  function syncTextEditorCard() {
    const card = $('cvTextEditorCard');
    if (!card) return false;
    const page = $('page-canvas');
    const selected = page && page.classList.contains('active') && cv.sel.size === 1
      ? cv.nodes.find((node) => cv.sel.has(node.id))
      : null;
    const node = selected && selected.type === 'text' ? selected : null;
    if (!node) {
      if (card.childElementCount) closeImageNodePopovers();
      card.classList.remove('show', 'cv-pop-open');
      card.replaceChildren();
      card._editorNode = null;
      delete card.dataset.nodeId;
      return false;
    }
    if (card.dataset.nodeId !== node.id || card._editorNode !== node || !card.querySelector('.cv-text-editor')) {
      closeImageNodePopovers();
      card.replaceChildren(textNodeEditor(node));
      card.dataset.nodeId = node.id;
      card._editorNode = node;
    }
    card.classList.add('show');
    positionEditorCards();
    return true;
  }

  function syncVideoEditorCard() {
    const card = $('cvVideoEditorCard');
    if (!card) return false;
    const page = $('page-canvas');
    const selected = page && page.classList.contains('active') && cv.sel.size === 1
      ? cv.nodes.find((node) => cv.sel.has(node.id))
      : null;
    const node = selected && selected.type === 'video' ? selected : null;
    if (!node) {
      if (card.childElementCount) closeImageNodePopovers();
      card.classList.remove('show', 'cv-pop-open', 'big');
      card.replaceChildren();
      card._editorNode = null;
      delete card.dataset.nodeId;
      return false;
    }
    if (card.dataset.nodeId !== node.id || card._editorNode !== node || !card.querySelector('.cv-vid-editor')) {
      closeImageNodePopovers();
      card.classList.remove('big');
      card.replaceChildren(videoNodeEditor(node));
      card.dataset.nodeId = node.id;
      card._editorNode = node;
    }
    card.classList.add('show');
    positionEditorCards();
    return true;
  }

  function updateSelbar() {
    const bar = $('cvSelbar');
    syncImageEditorCard();
    syncTextEditorCard();
    syncVideoEditorCard();
    const target = selTarget();
    if (bar) {
      if (!target) {
        bar.classList.remove('show');
      } else {
        const left = cv.view.x + target.x * cv.view.k;
        // 图片/文本/视频节点标题悬浮在框上方 22px，工具条再上移避免遮挡标题
        const titleGap = target.type === 'image' || target.type === 'text' || target.type === 'video' ? 30 : 0;
        const top = cv.view.y + target.y * cv.view.k - 42 - titleGap;
        bar.style.left = Math.round(left) + 'px';
        bar.style.top = Math.round(Math.max(6, top)) + 'px';
        bar.classList.add('show');
      }
    }
    updateCvActions();
  }

  function selectOnly(id) {
    cv.sel.clear();
    cv.sel.add(id);
    applySelection();
  }

  /* ── 画布设置 / 整理 / 重命名 ── */
  const DEFAULT_SETTINGS = { bg: 'dot', edges: 'show', snap: true, mini: true, negative: '', seed: '' };

  function ensureSettings() {
    cv.settings = Object.assign({}, DEFAULT_SETTINGS, cv.settings || {});
    return cv.settings;
  }

  function applySettings() {
    const s = ensureSettings();
    vp().dataset.bg = s.bg;
    const mini = $('cvMini');
    if (mini) mini.style.display = s.mini ? '' : 'none';
    if ($('cvBg')) $('cvBg').value = s.bg;
    if ($('cvEdgeMode')) $('cvEdgeMode').value = s.edges;
    if ($('cvSnap')) $('cvSnap').checked = canvasPrefs().snap;
    if ($('cvMiniCk')) $('cvMiniCk').checked = s.mini;
    if ($('cvMiniToggle')) $('cvMiniToggle').classList.toggle('active', s.mini);
    if ($('cvEdgeToggle')) $('cvEdgeToggle').classList.toggle('active', s.edges !== 'hidden');
    drawEdges();
    applyCanvasPrefs();
  }

  function nodeSize(node) {
    // 测量缓存可能是 0：画布页隐藏时 offsetWidth/offsetHeight 全是 0，若直接采信，
    // 3D-BOX 的卡片会被缩放到 0（真实发生过：视口里只剩线框）。零值一律回落到节点自身尺寸。
    const cached = cv.sizes[node.id];
    if (cached && cached.w > 0 && cached.h > 0) return cached;
    return {
      w: (cached && cached.w > 0 ? cached.w : 0) || node.w || 260,
      h: (cached && cached.h > 0 ? cached.h : 0) || node.h || 160,
    };
  }

  function arrange(kind) {
    if (!cv.nodes.length) return toast('画布上还没有节点');
    const gap = 36;
    if (kind === 'flow') {
      const level = new Map();
      const walk = (node, depth, guard) => {
        if (guard.has(node.id)) return;
        guard.add(node.id);
        level.set(node.id, Math.max(level.get(node.id) ?? 0, depth));
        cv.edges
          .filter((edge) => edge.from === node.id)
          .forEach((edge) => {
            const next = cv.nodes.find((n) => n.id === edge.to);
            if (next) walk(next, depth + 1, guard);
          });
      };
      cv.nodes.forEach((node) => walk(node, 0, new Set()));
      const cursor = new Map();
      const startY = Math.min(...cv.nodes.map((n) => n.y));
      const startX = Math.min(...cv.nodes.map((n) => n.x));
      [...cv.nodes]
        .sort((a, b) => (level.get(a.id) ?? 0) - (level.get(b.id) ?? 0) || a.y - b.y)
        .forEach((node) => {
          const col = level.get(node.id) ?? 0;
          const y = cursor.get(col) ?? startY;
          node.x = startX + col * 340;
          node.y = y;
          cursor.set(col, y + nodeSize(node).h + gap);
        });
    } else if (kind === 'h') {
      const sorted = [...cv.nodes].sort((a, b) => a.x - b.x);
      const y = Math.min(...sorted.map((n) => n.y));
      let x = Math.min(...sorted.map((n) => n.x));
      sorted.forEach((node) => {
        node.x = x;
        node.y = y;
        x += nodeSize(node).w + gap;
      });
    } else if (kind === 'v') {
      const sorted = [...cv.nodes].sort((a, b) => a.y - b.y);
      const x = Math.min(...sorted.map((n) => n.x));
      let y = Math.min(...sorted.map((n) => n.y));
      sorted.forEach((node) => {
        node.x = x;
        node.y = y;
        y += nodeSize(node).h + gap;
      });
    } else {
      const cols = Math.ceil(Math.sqrt(cv.nodes.length));
      const startX = Math.min(...cv.nodes.map((n) => n.x));
      const startY = Math.min(...cv.nodes.map((n) => n.y));
      cv.nodes.forEach((node, index) => {
        node.x = startX + (index % cols) * 320;
        node.y = startY + Math.floor(index / cols) * 340;
      });
    }
    const minX = Math.min(...cv.nodes.map((n) => n.x));
    if (minX < 80) cv.nodes.forEach((node) => (node.x += 80 - minX));
    renderAll();
    pushHistory();
    scheduleSave();
    toast('已整理');
    fit();
  }

  function focusSelected() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id));
    if (!picked.length) return toast('先选中节点再居中');
    const box = vp().getBoundingClientRect();
    const minX = Math.min(...picked.map((node) => node.x));
    const minY = Math.min(...picked.map((node) => node.y));
    const maxX = Math.max(...picked.map((node) => node.x + nodeSize(node).w));
    const maxY = Math.max(...picked.map((node) => node.y + nodeSize(node).h));
    const w = Math.max(120, maxX - minX);
    const h = Math.max(120, maxY - minY);
    cv.view.k = Math.min(2, Math.max(0.2, Math.min((box.width - 160) / w, (box.height - 160) / h)));
    cv.view.x = box.width / 2 - (minX + w / 2) * cv.view.k;
    cv.view.y = box.height / 2 - (minY + h / 2) * cv.view.k;
    applyView();
    scheduleSave();
  }

  /** 在视口中心找一块不重叠的落点，避免新节点堆在一起 */
  function freeSpot(w, h) {
    const base = viewCenter();
    let x = base.x - w / 2;
    let y = base.y - h / 2;
    const overlap = () =>
      cv.nodes.some((node) => {
        const size = nodeSize(node);
        return x < node.x + size.w + 16 && x + w + 16 > node.x && y < node.y + size.h + 16 && y + h + 16 > node.y;
      });
    for (let step = 0; step < 60 && overlap(); step++) {
      x += 44;
      y += 34;
      if (step % 9 === 8) {
        x = base.x - w / 2;
        y += 320;
      }
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  function addTag(node) {
    const head = document.querySelector(`.cv-node[data-id="${node.id}"] .hd`);
    if (!head || head.querySelector('.cv-tagin')) return;
    const input = document.createElement('input');
    input.className = 'cv-tagin';
    input.placeholder = '标签';
    head.appendChild(input);
    input.focus();
    const commit = () => {
      const value = input.value.trim();
      if (value) {
        node.tags = [...(node.tags || []), value];
        renderAll();
        pushHistory();
        scheduleSave();
      } else {
        input.remove();
      }
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') input.remove();
    });
    input.addEventListener('mousedown', (e) => e.stopPropagation());
  }

  function renameNode(node) {
    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    if (!el) return;
    const nm = el.querySelector('.hd .nm');
    if (!nm || nm.querySelector('input')) return;
    const input = document.createElement('input');
    input.className = 'cv-rename';
    input.value = node.title || node.name || '';
    nm.textContent = '';
    nm.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      const value = input.value.trim();
      if (value) {
        node.title = value;
        if (node.type === 'subject') node.name = value;
      }
      renderAll();
      pushHistory();
      scheduleSave();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') {
        done = true;
        renderAll();
      }
    });
    input.addEventListener('blur', commit);
    input.addEventListener('mousedown', (e) => e.stopPropagation());
  }

  /* ── 连线 ── */
  function portPos(node, side) {
    const size = cv.sizes[node.id] || { w: node.w || 260, h: 160 };
    return side === 'out'
      ? { x: node.x + size.w, y: node.y + size.h / 2 }
      : { x: node.x, y: node.y + size.h / 2 };
  }

  function curve(a, b) {
    const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
    const o = 5000;
    return `M ${a.x + o} ${a.y + o} C ${a.x + o + dx} ${a.y + o}, ${b.x + o - dx} ${b.y + o}, ${b.x + o} ${b.y + o}`;
  }

  /** 清理已不存在的连线选中项（节点被删、撤销、载入新画布后都会发生） */
  function pruneEdgeSel() {
    if (!cv.edgeSel.size) return;
    const alive = new Set(cv.edges.map((edge) => edge.id));
    [...cv.edgeSel].forEach((id) => {
      if (!alive.has(id)) cv.edgeSel.delete(id);
    });
  }

  /** 点选连线：普通点击单选，Shift/Ctrl/⌘ 点击追加或取消；与节点选中互斥 */
  function toggleEdgeSelection(edgeId, additive) {
    if (!additive) {
      const only = cv.edgeSel.size === 1 && cv.edgeSel.has(edgeId);
      cv.edgeSel.clear();
      if (!only) cv.edgeSel.add(edgeId);
    } else if (cv.edgeSel.has(edgeId)) {
      cv.edgeSel.delete(edgeId);
    } else {
      cv.edgeSel.add(edgeId);
    }
    if (cv.edgeSel.size) cv.sel.clear();
    applySelection();
    drawEdges();
    updateSelbar();
  }

  /**
   * 断开连线：先播淡出动画再改数据，保证画面与数据同时收敛。
   * 批量传入多个 id 时统一提交，只触发一次历史快照与一次保存。
   */
  function detachEdges(ids) {
    const set = new Set(ids);
    const removed = cv.edges.filter((edge) => set.has(edge.id));
    if (!removed.length) return 0;
    const paths = [...layer().querySelectorAll('path.cv-edge')].filter((path) => set.has(path.dataset.edgeId));
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const commit = () => {
      cv.edges = cv.edges.filter((edge) => !set.has(edge.id));
      set.forEach((id) => cv.edgeSel.delete(id));
      drawEdges();
      pushHistory();
      scheduleSave();
      applySelection();
      updateSelbar();
      toast(removed.length > 1 ? `已断开 ${removed.length} 条连线` : '已断开连线');
      // 断开后画布可能已空，此时回到初始视图，避免停留在空白区域
      if (!cv.nodes.length && !cv.edges.length) {
        cv.view = { x: 40, y: 40, k: 1 };
        applyView();
      }
    };
    if (reduceMotion || !paths.length) {
      commit();
      return removed.length;
    }
    paths.forEach((path) => path.classList.add('cv-edge-out'));
    setTimeout(commit, 180);
    return removed.length;
  }

  /* ── 连线脏区化（B2） ──
     原来每帧 `innerHTML = ''` 把整层连线删掉重建：E 条边 × 5 个 SVG 节点 + 事件监听，
     拖一个节点时 99% 的边其实没动。现在给每条边算一个几何签名（两端取整 + 选中态），
     签名没变就完全不碰 DOM，只有真的变了的边才改属性；消失的边才 remove。 */
  let edgeLayerEl = null;
  const edgeGroups = new Map(); // edgeId -> { group, path, ends, kill, sig }

  function edgeSignature(start, end, selected) {
    return `${Math.round(start.x)},${Math.round(start.y)}|${Math.round(end.x)},${Math.round(end.y)}|${selected ? 1 : 0}`;
  }

  function clearEdgeGroups() {
    edgeGroups.forEach((entry) => entry.group.remove());
    edgeGroups.clear();
    edgeLayerEl = null;
  }

  function updateEdgeGroup(entry, start, end, selected) {
    const sig = edgeSignature(start, end, selected);
    if (entry.sig === sig) return false;
    entry.sig = sig;
    entry.path.setAttribute('d', curve(start, end));
    entry.path.setAttribute('class', `cv-edge${selected ? ' selected' : ''}`);
    entry.group.setAttribute('class', `cv-edge-group${selected ? ' selected' : ''}`);
    entry.ends[0].setAttribute('transform', `translate(${start.x},${start.y})`);
    entry.ends[1].setAttribute('transform', `translate(${end.x},${end.y})`);
    entry.kill.setAttribute('transform', `translate(${(start.x + end.x) / 2},${(start.y + end.y) / 2})`);
    return true;
  }

  function createEdgeGroup(layerEl, edge, start, end, selected) {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('class', `cv-edge-group${selected ? ' selected' : ''}`);
    group.dataset.edgeId = edge.id;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', curve(start, end));
    path.setAttribute('class', `cv-edge${selected ? ' selected' : ''}`);
    path.dataset.edgeId = edge.id;
    path.style.pointerEvents = 'stroke';
    path.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleEdgeSelection(edge.id, event.shiftKey || event.metaKey || event.ctrlKey);
    });
    path.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      detachEdges([edge.id]);
    });
    group.appendChild(path);

    // 两端节点交互区各一个断开入口：hover 连线时浮现，点击断开这一条
    const ends = [['out', start], ['in', end]].map(([side, point]) => {
      const endpoint = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      endpoint.setAttribute('class', 'cv-edge-endpoint');
      endpoint.dataset.edgeId = edge.id;
      endpoint.dataset.end = String(side);
      endpoint.setAttribute('transform', `translate(${point.x},${point.y})`);
      const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      ring.setAttribute('r', '7');
      const cross = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      cross.setAttribute('d', 'M-2.6,-2.6 L2.6,2.6 M2.6,-2.6 L-2.6,2.6');
      endpoint.append(ring, cross);
      endpoint.addEventListener('click', (event) => {
        event.stopPropagation();
        detachEdges([edge.id]);
      });
      group.appendChild(endpoint);
      return endpoint;
    });

    // 选中态在中点给出一个断开按钮，便于不确定按哪个键时直接点
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    const kill = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    kill.setAttribute('class', 'cv-edge-kill');
    kill.dataset.edgeId = edge.id;
    kill.setAttribute('transform', `translate(${mid.x},${mid.y})`);
    const killRing = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    killRing.setAttribute('r', '8');
    const killCross = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    killCross.setAttribute('d', 'M-3,-3 L3,3 M3,-3 L-3,3');
    kill.append(killRing, killCross);
    kill.addEventListener('click', (event) => {
      event.stopPropagation();
      detachEdges([edge.id]);
    });
    group.appendChild(kill);

    layerEl.appendChild(group);
    return { group, path, ends, kill, sig: edgeSignature(start, end, selected) };
  }

  function drawEdges() {
    // 节点位置/尺寸变化后重新判定小地图是否需要让位（内部已按帧合并）
    updateMiniAvoidance();
    const g = layer();
    // 换画布/重建层时旧 group 已经不在文档里，缓存必须整体作废
    if (edgeLayerEl !== g) {
      edgeGroups.clear();
      edgeLayerEl = g;
    }
    pruneEdgeSel();
    if (!canvasPrefs().showEdges || ensureSettings().edges === 'hidden') {
      clearEdgeGroups();
      return;
    }
    // 两端节点用索引查：原来每条边 find 一次是 O(E×N)，而拖拽时每帧都要跑
    const byId = new Map(cv.nodes.map((n) => [n.id, n]));
    const alive = new Set();
    cv.edges.forEach((edge) => {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) return;
      // 任一端被隐藏时，连线一起隐藏
      if (!isNodeVisible(from) || !isNodeVisible(to)) return;
      const start = portPos(from, 'out');
      const end = portPos(to, 'in');
      const selected = cv.edgeSel.has(edge.id);
      alive.add(edge.id);
      const existing = edgeGroups.get(edge.id);
      if (!existing) {
        edgeGroups.set(edge.id, createEdgeGroup(g, edge, start, end, selected));
        return;
      }
      updateEdgeGroup(existing, start, end, selected);
    });
    // 已经断开的边：只在真正消失的那一帧 remove
    [...edgeGroups.keys()].forEach((id) => {
      if (alive.has(id)) return;
      const entry = edgeGroups.get(id);
      if (entry) entry.group.remove();
      edgeGroups.delete(id);
    });
  }

  function startConnect(event, node) {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    const temp = $('cvTemp');
    const move = (e) => {
      const box = wd().getBoundingClientRect();
      temp.setAttribute('d', curve(portPos(node, 'out'), {
        x: (e.clientX - box.left) / cv.view.k,
        y: (e.clientY - box.top) / cv.view.k,
      }));
    };
    const up = (e) => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      temp.removeAttribute('d');
      const target = document.elementFromPoint(e.clientX, e.clientY);
      const host = target && target.closest ? target.closest('.cv-node') : null;
      if (host && host.dataset.id !== node.id) {
        cv.edges.push({ id: 'e' + uuid(), from: node.id, to: host.dataset.id });
        drawEdges();
        pushHistory();
        scheduleSave();
      } else if (!host) {
        const box = vp().getBoundingClientRect();
        const created = addNode({
          id: uuid(),
          type: 'image',
          title: '新镜头',
          prompt: '',
          ratio: '16:9',
          x: Math.round((e.clientX - box.left - cv.view.x) / cv.view.k - 80),
          y: Math.round((e.clientY - box.top - cv.view.y) / cv.view.k - 80),
          w: 280,
        });
        if (created) {
          cv.edges.push({ id: 'e' + uuid(), from: node.id, to: created.id });
          selectOnly(created.id);
          drawEdges();
          pushHistory();
          scheduleSave();
        }
      }
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  function connectSelected() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id)).sort((a, b) => a.x - b.x || a.y - b.y);
    if (picked.length < 2) return toast('至少选中两个节点');
    for (let i = 0; i < picked.length - 1; i++) {
      const exists = cv.edges.some((e) => e.from === picked[i].id && e.to === picked[i + 1].id);
      if (!exists) cv.edges.push({ id: 'e' + uuid(), from: picked[i].id, to: picked[i + 1].id });
    }
    drawEdges();
    pushHistory();
    scheduleSave();
  }

  /* ── 拖动 / 多选 / 吸附 ── */
  function onNodeMouseDown(event, node) {
    event.stopPropagation();
    // 右键只做选中（菜单由 contextmenu 负责），不进入拖拽；其余非左键一律忽略
    if (event.button === 2) {
      if (!cv.sel.has(node.id)) selectOnly(node.id);
      return;
    }
    if (event.button !== 0) return;
    if (event.shiftKey) {
      if (cv.sel.has(node.id)) cv.sel.delete(node.id);
      else cv.sel.add(node.id);
      applySelection();
      return;
    }
    if (node.group && !cv.sel.has(node.id)) {
      // 点组内任一节点 = 选中整组，拖动时一起走
      cv.sel.clear();
      cv.nodes.forEach((n) => {
        if (n.group === node.group) cv.sel.add(n.id);
      });
      applySelection();
    } else if (!cv.sel.has(node.id)) {
      selectOnly(node.id);
    }
    startDrag(event, node, document.querySelector(`.cv-node[data-id="${node.id}"]`));
  }

  function visibleRect() {
    const box = vp().getBoundingClientRect();
    return {
      x: -cv.view.x / cv.view.k,
      y: -cv.view.y / cv.view.k,
      w: box.width / cv.view.k,
      h: box.height / cv.view.k,
    };
  }

  function drawGuides(guides) {
    const layer = $('cvGuides');
    if (!layer) return;
    layer.innerHTML = '';
    if (!guides.length) return;
    const vis = visibleRect();
    guides.forEach((g) => {
      const line = document.createElement('i');
      if (g.axis === 'x') {
        line.style.left = Math.round(g.at) + 'px';
        line.style.top = Math.round(vis.y) + 'px';
        line.style.width = '1px';
        line.style.height = Math.round(vis.h) + 'px';
      } else {
        line.style.top = Math.round(g.at) + 'px';
        line.style.left = Math.round(vis.x) + 'px';
        line.style.height = '1px';
        line.style.width = Math.round(vis.w) + 'px';
      }
      layer.appendChild(line);
    });
  }

  /** 拖动时的吸附：把整组的左/中/右、上/中/下对齐到其他节点的对应线 */
  function snapMove(picked, origin, dx, dy) {
    if (!canvasPrefs().snap || !picked.length) return { dx, dy, guides: [] };
    const tol = 6 / cv.view.k;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    picked.forEach((node) => {
      const base = origin.get(node.id);
      const size = nodeSize(node);
      const x = base.x + dx;
      const y = base.y + dy;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + size.w);
      maxY = Math.max(maxY, y + size.h);
    });
    const selectedIds = new Set(picked.map((n) => n.id));
    const others = cv.nodes
      .filter((n) => !selectedIds.has(n.id) && isNodeVisible(n))
      .map((n) => {
        const size = nodeSize(n);
        return { x: n.x, y: n.y, w: size.w, h: size.h };
      });
    const nearest = (axis) => {
      const mine = axis === 'x' ? [minX, (minX + maxX) / 2, maxX] : [minY, (minY + maxY) / 2, maxY];
      let best = null;
      others.forEach((o) => {
        const theirs = axis === 'x' ? [o.x, o.x + o.w / 2, o.x + o.w] : [o.y, o.y + o.h / 2, o.y + o.h];
        theirs.forEach((tv) => {
          mine.forEach((mv) => {
            const d = tv - mv;
            if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: tv };
          });
        });
      });
      return best;
    };
    const bx = nearest('x');
    const by = nearest('y');
    const guides = [];
    let nextDx = dx;
    let nextDy = dy;
    if (bx) {
      nextDx = dx + bx.d;
      guides.push({ axis: 'x', at: bx.at });
    }
    if (by) {
      nextDy = dy + by.d;
      guides.push({ axis: 'y', at: by.at });
    }
    return { dx: nextDx, dy: nextDy, guides };
  }

  function startDrag(event, node, el) {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!cv.sel.has(node.id)) selectOnly(node.id);
    if (node.locked) {
      toast('节点已锁定，右键可解锁');
      return;
    }    const startX = event.clientX;
    const startY = event.clientY;
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id) && !n.locked);
    const origin = new Map(picked.map((n) => [n.id, { x: n.x, y: n.y }]));
    // 拖拽中的节点钉住不裁：拖到视口外（或帧尾重排时）也不能被 display:none 掉
    picked.forEach((n) => dragIds.add(n.id));
    // 节点元素按 id 只查一次：拖拽期间每个 pointermove 都做属性选择器，
    // 120 个节点 × 每秒上百个事件就是每秒上万次查询
    const elements = new Map();
    const elementOf = (id) => {
      if (!elements.has(id)) elements.set(id, document.querySelector(`.cv-node[data-id="${id}"]`));
      return elements.get(id);
    };
    let guides = [];
    /* 每个事件只写节点自身位置（直接写 left/top，便宜且必须当帧生效）；
       连线 SVG 全量重建、分组框、参考线、编辑卡片定位这些重活合并到帧尾，
       一帧只做一次——同一帧里做 N 次看到的结果还是最后一份。 */
    function paintDragFrame() {
      drawEdges();
      drawGroups();
      drawGuides(guides);
      positionEditorCards();
    }
    const move = (e) => {
      const rawDx = (e.clientX - startX) / cv.view.k;
      const rawDy = (e.clientY - startY) / cv.view.k;
      const snapped = snapMove(picked, origin, rawDx, rawDy);
      const dx = snapped.dx;
      const dy = snapped.dy;
      picked.forEach((n) => {
        const base = origin.get(n.id);
        n.x = base.x + dx;
        n.y = base.y + dy;
        const target = elementOf(n.id);
        if (target) {
          target.style.left = n.x + 'px';
          target.style.top = n.y + 'px';
        }
      });
      guides = snapped.guides;
      frameBatch.schedule('drag', paintDragFrame);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      picked.forEach((n) => dragIds.delete(n.id));
      // 先把最后一帧的重活落地，再清参考线：否则待执行任务会把参考线又画回来
      frameBatch.flush();
      drawGuides([]);
      pushHistory();
      scheduleSave();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
    if (el) el.style.cursor = 'move';
  }

  function startResize(event, node, el) {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    if (node.locked) return toast('节点已锁定，右键可解锁');
    // 缩放中的节点钉住不裁（同拖拽）
    dragIds.add(node.id);
    const startX = event.clientX;
    const startW = node.w || (node.type === 'video' ? 520 : (node.type === 'image' ? 280 : 260));
    const isImage = node.type === 'image';
    const isVideo = node.type === 'video';
    const move = (e) => {
      const raw = Math.round(startW + (e.clientX - startX) / cv.view.k);
      // 视频预览框可拖拽 320–860，高度按预览比例自动跟随
      node.w = isVideo
        ? Math.max(320, Math.min(860, raw))
        : (isImage ? Math.max(240, Math.min(760, raw)) : Math.max(120, raw));
      el.style.width = node.w + 'px';
      // offsetWidth 强制同步布局，连线重建也是整层重算：都合到帧尾，一帧只做一次
      frameBatch.schedule('resize', paintResizeFrame);
    };
    function paintResizeFrame() {
      cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
      drawEdges();
      positionEditorCards();
    }
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      dragIds.delete(node.id);
      frameBatch.flush();
      cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
      drawEdges();
      positionEditorCards();
      pushHistory();
      scheduleSave();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  /* ── 视图交互 ── */
  function bindViewport() {
    const view = vp();

    view.addEventListener('mousedown', (e) => {
      if (e.target.closest('.cv-node') || e.target.closest('#cvImgEditorCard,#cvTextEditorCard,#cvVideoEditorCard') || e.target.closest('.cv-bar') || e.target.closest('.cv-gen') || e.target.closest('.cv-menu') || e.target.closest('.cv-mini')) return;

      // 右键空白：只呼出画布菜单，不参与平移 / 框选
      if (e.button === 2) {
        e.preventDefault();
        openCanvasMenu(e.clientX, e.clientY);
        return;
      }
      if (e.button !== 0 && e.button !== 1) return;
      // 框选只认 Shift+左键
      if (e.shiftKey && e.button === 0) {
        startMarquee(e);
        return;
      }
      // 左键/中键点空白：先取消选择，再进入平移（中键平移是画布通用习惯）
      if (cv.sel.size) {
        cv.sel.clear();
        applySelection();
      }
      view.classList.add('panning');
      const startX = e.clientX;
      const startY = e.clientY;
      const ox = cv.view.x;
      const oy = cv.view.y;
      const move = (ev) => {
        cv.view.x = ox + (ev.clientX - startX);
        cv.view.y = oy + (ev.clientY - startY);
        applyView();
      };
      const up = () => {
        view.classList.remove('panning');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        scheduleSave();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });

    view.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        // 与主流 AI 画布一致：Ctrl/⌘+滚轮 或 双指捏合才缩放
        const box = view.getBoundingClientRect();
        zoomAt(e.clientX - box.left, e.clientY - box.top, e.deltaY < 0 ? 1.12 : 1 / 1.12);
      } else {
        // 普通滚轮/触控板双指 = 平移画布
        cv.view.x -= e.deltaX;
        cv.view.y -= e.deltaY;
        applyView();
      }
      scheduleSave();
    }, { passive: false });

    view.addEventListener('dblclick', (e) => {
      if (e.target.closest('.cv-node') || e.target.closest('#cvImgEditorCard,#cvTextEditorCard,#cvVideoEditorCard') || e.target.closest('.cv-bar') || e.target.closest('.cv-gen') || e.target.closest('.cv-menu')) return;
      // 双击空白：在鼠标位置弹出「添加节点」菜单，按需选类型（不再固定建图片节点）
      openAddMenu(e.clientX, e.clientY);
    });

    view.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });

    view.addEventListener('drop', async (e) => {
      e.preventDefault();
      const id = projectId();
      if (!id) return toast('先打开或新建一个项目');
      const paths = [...e.dataTransfer.files].map((f) => f.path).filter(Boolean);
      if (!paths.length) return;
      const box = wd().getBoundingClientRect();
      const point = { x: (e.clientX - box.left) / cv.view.k, y: (e.clientY - box.top) / cv.view.k };
      const files = await api.canvasAddPaths(id, paths);
      let added = 0;
      files.forEach((file, index) => {
        const node = addNode({
          id: uuid(),
          type: file.kind,
          title: file.name,
          src: file.path,
          x: point.x + index * 26,
          y: point.y + index * 26,
          w: file.kind === 'video' ? 520 : (file.kind === 'image' ? 280 : 260),
        });
        if (node) added++;
      });
      if (added) toast(`已拖入 ${added} 个文件`);
    });
  }

  function startMarquee(event) {
    const view = vp();
    const box = view.getBoundingClientRect();
    const startX = event.clientX - box.left;
    const startY = event.clientY - box.top;
    const el = document.createElement('div');
    el.className = 'cv-marquee';
    el.style.left = startX + 'px';
    el.style.top = startY + 'px';
    el.style.width = '0px';
    el.style.height = '0px';
    view.appendChild(el);
    // 框选期间冻结视口裁剪：选框内的节点必须始终是可见的
    holdCulling(true);

    const move = (e) => {
      const curX = e.clientX - box.left;
      const curY = e.clientY - box.top;
      el.style.left = Math.min(startX, curX) + 'px';
      el.style.top = Math.min(startY, curY) + 'px';
      el.style.width = Math.abs(curX - startX) + 'px';
      el.style.height = Math.abs(curY - startY) + 'px';
    };
    const up = (e) => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      holdCulling(false);
      const rect = {
        x1: Math.min(startX, e.clientX - box.left),
        y1: Math.min(startY, e.clientY - box.top),
        x2: Math.max(startX, e.clientX - box.left),
        y2: Math.max(startY, e.clientY - box.top),
      };
      el.remove();
      if (rect.x2 - rect.x1 < 4 && rect.y2 - rect.y1 < 4) return;
      if (!e.ctrlKey) cv.sel.clear();
      cv.nodes.forEach((node) => {
        if (!isNodeVisible(node)) return;
        const size = cv.sizes[node.id] || { w: node.w || 260, h: 160 };
        const left = node.x * cv.view.k + cv.view.x;
        const top = node.y * cv.view.k + cv.view.y;
        const right = left + size.w * cv.view.k;
        const bottom = top + size.h * cv.view.k;
        const hit = right > rect.x1 && left < rect.x2 && bottom > rect.y1 && top < rect.y2;
        if (hit) cv.sel.add(node.id);
      });
      applySelection();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  /* ── 右键菜单 ── */
  let menuTarget = null;

  /**
   * 把菜单放到鼠标位置。
   * 菜单是 position:absolute，坐标系是它的 offsetParent，而事件给的是视口坐标，
   * 直接写 clientX/clientY 会整体偏出父容器的左上偏移（表现为"不跟随鼠标"）。
   * 这里统一换算，并在右/下越界时把菜单收回到视口内。
   */
  function placeMenu(menu, x, y) {
    menu.classList.add('show');
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const vx = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - width - 8));
    const vy = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - height - 8));
    const parent = menu.offsetParent || document.body;
    const base = parent.getBoundingClientRect();
    menu.style.left = Math.round(vx - base.left - parent.clientLeft + parent.scrollLeft) + 'px';
    menu.style.top = Math.round(vy - base.top - parent.clientTop + parent.scrollTop) + 'px';
  }

  function openMenu(x, y) {
    const menu = $('cvMenu');
    closeCanvasMenu();
    menuTarget = [...cv.sel][0] || null;
    const target = cv.nodes.find((n) => n.id === menuTarget);
    const lockBtn = menu.querySelector('button[data-act="lock"]');
    if (lockBtn) lockBtn.textContent = target && target.locked ? '解锁节点' : '锁定节点';
    const groupBtn = menu.querySelector('button[data-act="group"]');
    if (groupBtn) groupBtn.style.display = cv.sel.size >= 2 ? '' : 'none';
    const ungroupBtn = menu.querySelector('button[data-act="ungroup"]');
    if (ungroupBtn) {
      ungroupBtn.style.display = cv.nodes.some((n) => cv.sel.has(n.id) && n.group) ? '' : 'none';
    }
    placeMenu(menu, x, y);
  }

  function closeMenu() {
    $('cvMenu').classList.remove('show');
  }

  /* ── 画布空白右键菜单：新建 / 粘贴 / 全选 / 整理 / 适应 / 设置 / 快捷键 ── */
  let canvasMenuPoint = { x: 0, y: 0 };

  function openCanvasMenu(x, y) {
    const menu = $('cvCanvasMenu');
    if (!menu) return;
    closeMenu();
    canvasMenuPoint = { x, y };
    placeMenu(menu, x, y);
  }

  function closeCanvasMenu() {
    const menu = $('cvCanvasMenu');
    if (menu) menu.classList.remove('show');
  }

  /* ── 添加节点菜单：双击空白处呼出，位置跟随鼠标 ── */
  function openAddMenu(x, y) {
    const menu = $('cvAddMenu');
    if (!menu) return;
    closeMenu();
    closeCanvasMenu();
    placeMenu(menu, x, y);
  }

  function closeAddMenu() {
    const menu = $('cvAddMenu');
    if (menu) menu.classList.remove('show');
  }

  /* ── 左栏分组二级菜单：图片 / 视频 / 音频 ── */
  const RAIL_GROUPS = {
    image: () => [
      { label: '导入图片', run: () => void addMedia() },
      { label: '图片生成', run: () => addKind('imageGen') },
    ],
    video: () => [
      { label: '导入视频', run: () => void addVideoNode() },
      { label: '视频生成', run: () => addKind('video') },
    ],
    audio: () => [
      { label: '导入音频', run: () => void addAudioNode() },
      { label: '配音（本地语音生成）', run: () => openTtsPanel() },
    ],
  };

  function closeGroupMenu() {
    const menu = $('cvGroupMenu');
    if (menu) menu.classList.remove('show');
  }

  let groupAnchorId = '';

  function openGroupMenu(kind, anchor) {
    const menu = $('cvGroupMenu');
    if (!menu || !anchor || !RAIL_GROUPS[kind]) return;
    // 再点同一个分组按钮视为收起
    if (menu.classList.contains('show') && groupAnchorId === anchor.id) { closeGroupMenu(); return; }
    groupAnchorId = anchor.id;
    closeMenu();
    closeCanvasMenu();
    closeAddMenu();
    menu.textContent = '';
    RAIL_GROUPS[kind]().forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = item.label;
      btn.onclick = () => { closeGroupMenu(); item.run(); };
      menu.appendChild(btn);
    });
    const rect = anchor.getBoundingClientRect();
    placeMenu(menu, rect.right + 8, rect.top);
  }

  /** 菜单项复用左侧工具栏与顶栏已有的动作，不重复实现 */
  function bindAddMenu() {
    const menu = $('cvAddMenu');
    if (!menu) return;
    menu.addEventListener('mousedown', (e) => e.stopPropagation());
    menu.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-add]');
      if (!btn) return;
      const kind = btn.dataset.add;
      closeAddMenu();
      if (kind === 'text') return addText();
      if (kind === 'script') return addKind('script');
      if (kind === 'image') return void addMedia();
      if (kind === 'imageGen') return addKind('imageGen');
      if (kind === 'video') return void addVideoNode();
      if (kind === 'videoGen') return addKind('video');
      if (kind === 'audio') return void addAudioNode();
      if (kind === 'tts') return openTtsPanel();
      if (kind === 'director') return addKind('director');
      if (kind === 'box3d') return addKind('box3d');
      if (kind === 'subject') return addKind('subject');
      if (kind === '3d') return open3D();
      if (kind === 'timeline') return openCvTimeline();
      if (kind === 'comfy') return $('cvComfy') ? $('cvComfy').click() : undefined;
      if (kind === 'library') return openCvAssets();
      if (kind === 'capture') return $('cvCapture') ? $('cvCapture').click() : undefined;
      return undefined;
    });
  }

  /* ── 顶栏精简：被隐藏的 13 个按钮挂到「更多」菜单，行为与原按钮完全一致 ── */
  const TOPBAR_MORE_PROXY = [
    'cvTbAssets', 'cvTutorial', 'cvTransform', 'cvStitch', 'cvPano', 'cvVideoTools',
    'cvStory', 'cvGroup', 'cvNodesBtn', 'cvTbHistory', 'cvAssetSquare', 'cvPublish', 'cv3DBox',
  ];

  function syncTopbarMore() {
    const menu = $('cvMoreMenu');
    if (!menu) return;
    TOPBAR_MORE_PROXY.forEach((id) => {
      const src = $(id);
      if (!src || menu.querySelector(`[data-more-proxy="${id}"]`)) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.moreProxy = id;
      btn.textContent = (src.textContent || '').trim() || id;
      if (src.title) btn.title = src.title;
      btn.onclick = () => {
        menu.classList.remove('show');
        if (src.disabled) return;
        src.click();
      };
      menu.appendChild(btn);
    });
  }

  function bindCanvasMenu() {
    const menu = $('cvCanvasMenu');
    if (!menu) return;
    // 菜单内的按下不再冒泡到 document，否则会被「点外部关闭」立刻关掉
    menu.addEventListener('mousedown', (e) => e.stopPropagation());
    menu.addEventListener('click', (e) => {
      const act = e.target.dataset ? e.target.dataset.canvasAct : null;
      if (!act) return;
      closeCanvasMenu();
      if (act === 'newnode') {
        const box = wd().getBoundingClientRect();
        const created = addNode({
          id: uuid(),
          type: 'image',
          title: '新镜头',
          ratio: '16:9',
          x: Math.round((canvasMenuPoint.x - box.left - cv.view.x) / cv.view.k - 140),
          y: Math.round((canvasMenuPoint.y - box.top - cv.view.y) / cv.view.k - 96),
          w: 280,
        });
        if (created) selectOnly(created.id);
      } else if (act === 'paste') {
        pasteClipboard();
      } else if (act === 'all') {
        if (!cv.nodes.length) return toast('画布上还没有节点');
        cv.sel = new Set(cv.nodes.map((n) => n.id));
        applySelection();
      } else if (act === 'arrange') {
        arrange('grid');
      } else if (act === 'fit') {
        fit();
      } else if (act === 'settings') {
        openCanvasSettingsPanel();
      } else if (act === 'shortcuts') {
        openShortcutsPanel();
      }
    });
    document.addEventListener('mousedown', (e) => {
      // 右键按下本身就是「在哪里打开菜单」，不参与关闭；左键/中键点外部才关
      if (e.button === 2) return;
      if (!e.target.closest('#cvCanvasMenu')) closeCanvasMenu();
      if (!e.target.closest('#cvAddMenu')) closeAddMenu();
      if (!e.target.closest('#cvGroupMenu') && !e.target.closest('.cv-rb[data-group]')) closeGroupMenu();
    });
  }

  function bindMenu() {
    $('cvMenu').addEventListener('click', (e) => {
      const act = e.target.dataset ? e.target.dataset.act : null;
      if (!act) return;
      const ids = [...cv.sel];
      if (act === 'del') {
        const removable = new Set(cv.nodes.filter((n) => cv.sel.has(n.id) && !n.locked).map((n) => n.id));
        if (!removable.size) {
          closeMenu();
          return toast('节点已锁定，先解锁再删除');
        }
        cv.nodes = cv.nodes.filter((n) => !removable.has(n.id));
        cv.edges = cv.edges.filter((x) => !removable.has(x.from) && !removable.has(x.to));
        cv.sel.clear();
        renderAll();
      } else if (act === 'dup' || act === 'copy') {
        duplicateSelected();
      } else if (act === 'paste') {
        pasteClipboard();
      } else if (act === 'all') {
        cv.sel = new Set(cv.nodes.map((n) => n.id));
        applySelection();
      } else if (act === 'group') {
        groupSelected();
      } else if (act === 'ungroup') {
        ungroupSelected();
      } else if (act === 'tag') {
        const node = cv.nodes.find((n) => ids.includes(n.id));
        if (node) addTag(node);
      } else if (act === 'lock') {
        const node = cv.nodes.find((n) => ids.includes(n.id));
        if (node) toggleLock(node);
      } else if (act === 'rename') {
        const node = cv.nodes.find((n) => ids.includes(n.id));
        if (node) renameNode(node);
      } else if (act === 'focus') {
        focusSelected();
      } else if (act === 'refs') {
        const related = new Set();
        ids.forEach((id) => {
          cv.edges.forEach((edge) => {
            if (edge.from === id) related.add(edge.to);
            if (edge.to === id) related.add(edge.from);
          });
        });
        if (!related.size) {
          toast('这个节点没有引用关系');
        } else {
          cv.sel = related;
          applySelection();
          focusSelected();
          toast('已显示 ' + related.size + ' 个引用节点');
        }
      } else if (act === 'solo') {
        const node = cv.nodes.find((n) => ids.includes(n.id));
        if (node) openSolo(node);
      } else if (act === 'saveas') {
        saveToOtherCanvas();
      } else if (act === 'front' || act === 'back') {
        const maxZ = Math.max(0, ...cv.nodes.map((n) => n.z || 1));
        ids.forEach((id) => {
          const node = cv.nodes.find((n) => n.id === id);
          if (node) node.z = act === 'front' ? maxZ + 1 : 0;
        });
        renderAll();
      } else if (act === 'open') {
        const node = cv.nodes.find((n) => ids.includes(n.id) && n.src);
        if (node) {
          const abs = decodeURIComponent(node.src.replace('file:///', '').replace(/\//g, '\\'));
          api.open('path', abs.slice(0, abs.lastIndexOf('\\')));
        }
      } else if (act === 'edit') {
        const node = cv.nodes.find((n) => ids.includes(n.id) && n.type === 'image' && n.src);
        if (node) openImageTools(node);
        else toast('先选中一张有图的图片节点');
      }
      closeMenu();
      pushHistory();
      scheduleSave();
    });
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.cv-menu')) closeMenu();
    });
  }

  function duplicateSelected() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id));
    if (!picked.length) return;
    const copies = picked.map((node) => {
      const copy = {
        ...node,
        id: uuid(),
        x: node.x + 24,
        y: node.y + 24,
        z: Math.max(0, ...cv.nodes.map((n) => n.z || 1)) + 1,
      };
      delete copy.group; // 副本不继承原来的编组
      delete copy.locked; // 副本保持可编辑
      ensureNodeVisible(copy);
      return copy;
    });
    cv.nodes.push(...copies);
    cv.sel = new Set(copies.map((n) => n.id));
    renderAll();
    pushHistory();
    scheduleSave();
  }

  /** 粘贴剪贴板节点到当前视图中心附近 */
  function pasteClipboard() {
    if (!clip) return toast('剪贴板里还没有节点');
    const copies = JSON.parse(clip).map((node) => {
      const copy = {
        ...node,
        id: uuid(),
        x: node.x + 28,
        y: node.y + 28,
        z: Math.max(0, ...cv.nodes.map((n) => n.z || 1)) + 1,
      };
      delete copy.group;
      delete copy.locked;
      ensureNodeVisible(copy);
      return copy;
    });
    cv.nodes.push(...copies);
    cv.sel = new Set(copies.map((node) => node.id));
    renderAll();
    pushHistory();
    scheduleSave();
    toast(`已粘贴 ${copies.length} 个节点`);
  }

  /** 锁定 / 解锁节点：锁定后不可拖动、缩放、删除 */
  function toggleLock(node) {
    if (!node) return;
    node.locked = !node.locked;
    renderAll();
    pushHistory();
    scheduleSave();
    toast(node.locked ? '节点已锁定，右键可解锁' : '节点已解锁');
  }

  /** 快捷键 L：锁定 / 解锁全部选中节点 */
  function lockSelected() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id));
    if (!picked.length) return toast('先选中节点再锁定');
    const lock = !picked.every((n) => n.locked);
    picked.forEach((node) => {
      node.locked = lock;
    });
    renderAll();
    pushHistory();
    scheduleSave();
    toast(lock ? `已锁定 ${picked.length} 个节点` : `已解锁 ${picked.length} 个节点`);
  }

  /* ── 图层面板：按 z 从高到低列出全部节点（含隐藏节点） ── */
  const LAYER_ICON_EYE = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M1.6 8S3.9 3.9 8 3.9 14.4 8 14.4 8 12.1 12.1 8 12.1 1.6 8 1.6 8Z"/><circle cx="8" cy="8" r="1.9"/></svg>';
  const LAYER_ICON_EYE_OFF = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.4 6.1C1.9 6.7 1.6 8 1.6 8S3.9 12.1 8 12.1c1 0 1.9-.2 2.7-.6"/><path d="M6.1 4.2c.6-.2 1.2-.3 1.9-.3 4.1 0 6.4 4.1 6.4 4.1s-.5.9-1.3 1.9"/><path d="M2.8 2.8l10.4 10.4"/></svg>';
  const LAYER_ICON_LOCK = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.6" y="7" width="8.8" height="6.4" rx="1.4"/><path d="M5.7 7V5.4a2.3 2.3 0 0 1 4.6 0V7"/></svg>';
  const LAYER_ICON_UNLOCK = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.6" y="7" width="8.8" height="6.4" rx="1.4"/><path d="M5.7 7V5.4a2.3 2.3 0 0 1 4.4-.7"/></svg>';
  let layerDragId = null;

  /** 图层名：标题优先，其次文件名（截断显示） */
  function layerName(node) {
    const raw = node.title || node.name || (node.src ? decodeURIComponent(String(node.src).split('/').pop() || '') : '');
    const text = String(raw || typeLabel(node.type) || '节点').trim() || '节点';
    return text.length > 18 ? text.slice(0, 18) + '…' : text;
  }

  /** 把视图中心移到指定节点（隐藏节点也能定位） */
  function centerOnNode(node) {
    if (!node) return;
    const box = vp().getBoundingClientRect();
    const size = nodeSize(node);
    cv.view.x = box.width / 2 - (node.x + size.w / 2) * cv.view.k;
    cv.view.y = box.height / 2 - (node.y + size.h / 2) * cv.view.k;
    applyView();
    scheduleSave();
  }

  function toggleNodeVisible(node) {
    if (!node) return;
    node.visible = !isNodeVisible(node);
    if (!node.visible) cv.sel.delete(node.id);
    renderAll();
    pushHistory();
    scheduleSave();
    toast(node.visible ? '图层已显示' : '图层已隐藏');
  }

  /** 拖动行调整层级：把新的上下顺序写回 node.z */
  function moveLayer(fromId, toId, after) {
    if (!fromId || fromId === toId) return;
    const ordered = [...cv.nodes].sort((a, b) => (b.z || 1) - (a.z || 1));
    const from = ordered.findIndex((node) => node.id === fromId);
    if (from < 0) return;
    const [moved] = ordered.splice(from, 1);
    const to = ordered.findIndex((node) => node.id === toId);
    if (to < 0) return;
    ordered.splice(after ? to + 1 : to, 0, moved);
    // 列表从上到下 z 递减
    ordered.forEach((node, index) => {
      node.z = ordered.length - index;
    });
    renderAll();
    pushHistory();
    scheduleSave();
  }

  function renderLayers() {
    const list = $('cvLayersList');
    if (!list) return;
    const ordered = [...cv.nodes].sort((a, b) => (b.z || 1) - (a.z || 1));
    const count = $('cvLayersCount');
    if (count) count.textContent = `${ordered.length} 层`;
    list.innerHTML = '';
    if (!ordered.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-layers-empty';
      empty.textContent = '画布上还没有节点';
      list.appendChild(empty);
      return;
    }
    ordered.forEach((node, index) => {
      const visible = isNodeVisible(node);
      const row = document.createElement('div');
      row.className = 'cv-layers-row';
      row.dataset.id = node.id;
      row.draggable = true;
      if (cv.sel.has(node.id)) row.classList.add('sel');
      if (!visible) row.classList.add('off');

      const no = document.createElement('span');
      no.className = 'cv-layers-no';
      no.textContent = String(index + 1);

      const type = document.createElement('span');
      type.className = 'cv-layers-type';
      type.textContent = typeLabel(node.type);

      const name = document.createElement('span');
      name.className = 'cv-layers-name';
      name.textContent = layerName(node);
      name.title = node.title || node.name || node.src || layerName(node);

      const eye = document.createElement('button');
      eye.type = 'button';
      eye.className = 'cv-layers-btn';
      eye.title = visible ? '隐藏图层' : '显示图层';
      eye.dataset.act = 'visible';
      eye.innerHTML = visible ? LAYER_ICON_EYE : LAYER_ICON_EYE_OFF;
      eye.onclick = (event) => {
        event.stopPropagation();
        toggleNodeVisible(node);
      };

      const lock = document.createElement('button');
      lock.type = 'button';
      lock.className = 'cv-layers-btn';
      lock.title = node.locked ? '解锁图层' : '锁定图层';
      lock.dataset.act = 'lock';
      lock.innerHTML = node.locked ? LAYER_ICON_LOCK : LAYER_ICON_UNLOCK;
      lock.onclick = (event) => {
        event.stopPropagation();
        toggleLock(node);
      };

      row.addEventListener('click', () => {
        selectOnly(node.id);
        centerOnNode(node);
      });
      row.addEventListener('dragstart', (event) => {
        layerDragId = node.id;
        row.classList.add('dragging');
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', node.id);
        }
      });
      row.addEventListener('dragend', () => {
        layerDragId = null;
        row.classList.remove('dragging');
        list.querySelectorAll('.cv-layers-row').forEach((item) => item.classList.remove('drop-before', 'drop-after'));
      });
      row.addEventListener('dragover', (event) => {
        if (!layerDragId || layerDragId === node.id) return;
        event.preventDefault();
        const rect = row.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        row.classList.toggle('drop-before', before);
        row.classList.toggle('drop-after', !before);
      });
      row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        if (!layerDragId) return;
        const rect = row.getBoundingClientRect();
        moveLayer(layerDragId, node.id, event.clientY >= rect.top + rect.height / 2);
      });

      row.append(no, type, name, eye, lock);
      list.appendChild(row);
    });
  }

  /* ── 节点操作 ── */
  function addNode(node) {
    const id = projectId();
    if (!id) {
      toast('先打开或新建一个项目');
      return null;
    }
    if (node.type === 'imageGen') node.type = 'image';
    if (node.type === 'image' && !node.w) node.w = 280;
    ensureNodeVisible(node);
    node.z = Math.max(0, ...cv.nodes.map((n) => n.z || 1)) + 1;
    cv.nodes.push(node);
    const el = renderNode(node);
    wd().appendChild(el);
    requestAnimationFrame(() => {
      cv.sizes[node.id] = { w: el.offsetWidth, h: el.offsetHeight };
      drawEdges();
      positionEditorCards();
    });
    $('cvEmpty').style.display = 'none';
    const count = $('cvNodeCount');
    if (count) count.textContent = '节点 ' + cv.nodes.length;
    const setInfo = $('cvSetInfo');
    if (setInfo) setInfo.textContent = `· 节点 ${cv.nodes.length}`;
    pushHistory();
    scheduleSave();
    return node;
  }

  function viewCenter() {
    const box = vp().getBoundingClientRect();
    return {
      x: (box.width / 2 - cv.view.x) / cv.view.k,
      y: (box.height / 2 - cv.view.y) / cv.view.k,
    };
  }

  async function addMedia() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    if (!files.length) return;
    const base = viewCenter();
    let added = 0;
    files.forEach((file, index) => {
      const node = addNode({
        id: uuid(),
        type: file.kind,
        title: file.name,
        src: file.path,
        x: base.x - 130 + index * 26,
        y: base.y - 90 + index * 26,
        w: file.kind === 'video' ? 520 : (file.kind === 'image' ? 280 : 260),
      });
      if (node) added++;
    });
    if (added) toast(`已加入 ${added} 个`);
  }

  function addText() {
    const spot = freeSpot(280, 200);
    const node = addNode({ id: uuid(), type: 'text', text: '', x: spot.x, y: spot.y, w: 280 });
    if (node) selectOnly(node.id);
  }

  function addKind(kind) {
    if (kind === 'imageGen') {
      const spot = freeSpot(280, 200);
      addNode({
        id: uuid(),
        type: 'image',
        title: '图片',
        prompt: '',
        model: '',
        ratio: '16:9',
        quality: '2K',
        count: 1,
        style: '',
        color: '',
        comp: '',
        refIds: [],
        seed: '',
        negative: '',
        x: spot.x,
        y: spot.y,
        w: 280,
      });
    } else if (kind === 'video') {
      const spot = freeSpot(520, 250);
      addNode({
        id: uuid(),
        type: 'video',
        prompt: '',
        ratio: '16:9',
        duration: 10,
        resolution: '1080P',
        count: 1,
        mode: 'text',
        engine: 'direct',
        model: '',
        style: '',
        color: '',
        comp: '',
        rhythm: '',
        camera: '',
        move: '',
        workflow: '',
        workflowName: '',
        frameRefIds: [],
        x: spot.x,
        y: spot.y,
        w: 520,
      });
    } else if (kind === 'script') {
      const spot = freeSpot(320, 290);
      addNode({ id: uuid(), type: 'script', title: '脚本', text: '', x: spot.x, y: spot.y, w: 320 });
    } else if (kind === 'director') {
      const spot = freeSpot(300, 190);
      addNode({ id: uuid(), type: 'director', title: '导演台', camera: { pan: 0, tilt: 0, zoom: 100 }, x: spot.x, y: spot.y, w: 300 });
    } else if (kind === 'box3d') {
      const spot = freeSpot(280, 300);
      const node = addNode({ id: uuid(), type: 'box3d', title: '3D-BOX', boxId: '', prompt: '', coverUrl: '', threeDBoxScene: null, ratio: '16:9', duration: -1, model: 'local', refIds: [], x: spot.x, y: spot.y, w: 380 });
      if (node) selectOnly(node.id);
    } else if (kind === 'subject') {
      const spot = freeSpot(260, 220);
      addNode({ id: uuid(), type: 'subject', name: '角色', anchor: '', x: spot.x, y: spot.y, w: 260 });
    } else if (kind === 'table') {
      const spot = freeSpot(280, 200);
      addNode({
        id: uuid(),
        type: 'table',
        text: '表格节点：可承载结构化数据（分镜表 / 角色表）',
        x: spot.x,
        y: spot.y,
        w: 280,
      });
    }
  }

  async function addAudioNode() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    const file = (files || []).find((item) => item.kind === 'audio');
    if (!file) return toast('没有选中音频文件');
    const spot = freeSpot(260, 120);
    addNode({ id: uuid(), type: 'audio', title: file.name, src: file.path, x: spot.x, y: spot.y, w: 260 });
  }

  /* ── 本地语音生成：本机 Edge-TTS 合成后落成音频节点（音乐生成不在此范围） ── */
  const CV_TTS_FALLBACK = [
    { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声', langLabel: '中文（普通话）' },
    { id: 'zh-CN-YunxiNeural', name: '云希 · 男声', langLabel: '中文（普通话）' },
    { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 女声', langLabel: '中文（普通话）' },
    { id: 'zh-CN-YunjianNeural', name: '云健 · 男声', langLabel: '中文（普通话）' },
  ];
  let ttsVoiceRows = [];
  let ttsVoicesLoaded = false;

  function ttsVolumeArg() {
    const value = Number($('cvTtsVolume') ? $('cvTtsVolume').value : 0) || 0;
    const clamped = Math.max(-50, Math.min(50, Math.round(value)));
    return `${clamped >= 0 ? '+' : ''}${clamped}%`;
  }

  function paintTtsVoices() {
    const select = $('cvTtsVoice');
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '';
    const groups = new Map();
    ttsVoiceRows.forEach((voice) => {
      const label = voice.langLabel || voice.locale || '其它';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(voice);
    });
    groups.forEach((voices, label) => {
      const group = document.createElement('optgroup');
      group.label = label;
      voices.forEach((voice) => {
        const opt = document.createElement('option');
        opt.value = voice.id;
        opt.textContent = voice.name || voice.id;
        group.appendChild(opt);
      });
      select.appendChild(group);
    });
    if (Array.from(select.options).some((opt) => opt.value === previous)) select.value = previous;
  }

  async function loadTtsVoices(refresh) {
    const select = $('cvTtsVoice');
    if (!select) return;
    if (ttsVoicesLoaded && !refresh) return;
    ttsVoicesLoaded = true;
    $('cvTtsVoiceHint').textContent = '正在读取本机音色…';
    let rows = [];
    try {
      const fn = refresh && typeof api.ttsVoicesRefresh === 'function' ? api.ttsVoicesRefresh : api.ttsVoices;
      const data = typeof fn === 'function' ? await fn() : null;
      const list = Array.isArray(data) ? data : (data && Array.isArray(data.voices) ? data.voices : []);
      rows = list
        .map((voice) => ({
          id: voice.id || voice.name || '',
          name: voice.name || voice.id || '',
          langLabel: voice.langLabel || voice.locale || '',
        }))
        .filter((voice) => voice.id);
    } catch (err) {
      rows = [];
      $('cvTtsVoiceHint').textContent = '读取音色失败：' + (err && err.message ? err.message : String(err));
    }
    if (!rows.length && typeof audioState !== 'undefined' && Array.isArray(audioState.voices)) {
      rows = audioState.voices.map((voice) => ({
        id: voice.id,
        name: voice.name || voice.id,
        langLabel: voice.langLabel || voice.locale || '',
      }));
    }
    if (!rows.length) rows = CV_TTS_FALLBACK.slice();
    ttsVoiceRows = rows;
    paintTtsVoices();
    if (!$('cvTtsVoiceHint').textContent.startsWith('读取音色失败')) {
      $('cvTtsVoiceHint').textContent = `本机音色 ${rows.length} 个`;
    }
  }

  /** 音频时长：后端 ffmpeg 波形接口读真实时长，失败再退回 audio 元素元数据 */
  async function probeAudioSeconds(file) {
    const id = projectId();
    if (!id || !file) return 0;
    try {
      const res = await api.audioWaveform({ id, file, peaks: 8 });
      if (res && res.ok && Number(res.duration) > 0) return Number(res.duration);
    } catch {
      /* 退回元数据 */
    }
    return new Promise((resolve) => {
      const audio = document.createElement('audio');
      const done = (value) => resolve(Number.isFinite(value) && value > 0 ? value : 0);
      audio.addEventListener('loadedmetadata', () => done(audio.duration), { once: true });
      audio.addEventListener('error', () => done(0), { once: true });
      setTimeout(() => done(0), 3000);
      audio.src = `file:///${String(file).replace(/\\/g, '/')}`;
    });
  }

  async function openTtsPanel() {
    const node = cv.nodes.find((item) => cv.sel.has(item.id) && item.type === 'text' && textNodeValue(item).trim());
    if (node && !$('cvTtsText').value.trim()) $('cvTtsText').value = textNodeValue(node).slice(0, 600);
    $('cvTtsStatus').textContent = '';
    $('cvTtsSegs').textContent = '';
    closeOtherPanels('cvTtsPanel');
    $('cvTtsPanel').classList.add('show');
    await loadTtsVoices(false);
  }

  function ttsSegments() {
    const text = String($('cvTtsText').value || '');
    if ($('cvTtsSplit').checked) {
      return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
    const one = text.trim();
    return one ? [one] : [];
  }

  function paintTtsSegments(rows) {
    const box = $('cvTtsSegs');
    box.textContent = '';
    rows.forEach((row) => {
      const line = document.createElement('div');
      line.className = 'cv-tts-seg';
      const no = document.createElement('span');
      no.textContent = `#${row.index}`;
      const text = document.createElement('b');
      text.textContent = row.text.length > 22 ? `${row.text.slice(0, 22)}…` : row.text;
      const sec = document.createElement('span');
      sec.className = 'cv-tts-sec';
      sec.textContent = `${row.seconds.toFixed(2)}s`;
      const note = document.createElement('span');
      note.textContent = row.nodeId ? '已落成音频节点' : (row.error ? `失败：${row.error}` : '');
      line.append(no, text, sec, note);
      box.appendChild(line);
    });
  }

  async function runTtsGenerate() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const segments = ttsSegments();
    if (!segments.length) return toast('先写台词或旁白');
    if (segments.length > 12) {
      $('cvTtsStatus').textContent = `最多一次生成 12 段，当前 ${segments.length} 段，请拆分后再试`;
      return toast('最多一次生成 12 段');
    }
    if (segments.some((text) => text.length > 1200)) {
      $('cvTtsStatus').textContent = '单段文本超过 1200 字，请拆分后再生成';
      return toast('单段文本过长');
    }
    const voice = $('cvTtsVoice').value;
    if (!voice) {
      $('cvTtsStatus').textContent = '还没有可用音色，点「刷新音色」或检查本机 edge-tts 安装';
      return toast('先选择音色');
    }
    const rate = $('cvTtsRate').value || '+0%';
    const volume = ttsVolumeArg();
    $('cvTtsRun').disabled = true;
    $('cvTtsSegs').textContent = '';
    const rows = [];
    const nodes = [];
    let failed = '';
    try {
      for (let i = 0; i < segments.length; i += 1) {
        $('cvTtsStatus').textContent = `合成第 ${i + 1}/${segments.length} 段…`;
        const res = await api.ttsSpeak({ projectId: id, text: segments[i], voice, rate, volume });
        if (!res || !res.ok) {
          failed = (res && res.error) || '配音接口没有返回结果';
          rows.push({ index: i + 1, text: segments[i], seconds: 0, nodeId: '', error: failed });
          break;
        }
        const seconds = await probeAudioSeconds(res.raw);
        const spot = freeSpot(280, 132);
        const node = addNode({
          id: uuid(),
          type: 'audio',
          title: `配音 ${i + 1} · ${voice.split('-').pop()}`,
          src: res.path,
          duration: seconds || undefined,
          tts: { voice, rate, volume, seconds, text: segments[i].slice(0, 200) },
          x: spot.x,
          y: spot.y,
          w: 280,
        });
        if (!node) {
          failed = '画布节点已达上限，后面的段落没有落成节点';
          rows.push({ index: i + 1, text: segments[i], seconds, nodeId: '', error: failed });
          break;
        }
        nodes.push(node.id);
        rows.push({ index: i + 1, text: segments[i], seconds, nodeId: node.id });
        paintTtsSegments(rows);
      }
      if (failed) {
        paintTtsSegments(rows);
        $('cvTtsStatus').textContent = `失败：${failed}（可改用左下「音频」导入本地音频）`;
        toast('语音生成失败：' + failed);
      } else {
        const total = rows.reduce((sum, row) => sum + row.seconds, 0);
        $('cvTtsStatus').textContent = `已生成 ${rows.length} 段音频，共 ${total.toFixed(2)}s，已插入画布：${rows.map((row) => row.seconds.toFixed(2) + 's').join(' / ')}`;
        toast(`已生成 ${rows.length} 段配音并加入画布`);
      }
    } finally {
      $('cvTtsRun').disabled = false;
    }
  }


  async function addVideoNode() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    const file = (files || []).find((item) => item.kind === 'video');
    if (!file) return toast('没有选中视频文件');
    const spot = freeSpot(520, 250);
    addNode({ id: uuid(), type: 'video', title: file.name, src: file.path, x: spot.x, y: spot.y, w: 520 });
  }

  async function genImage(prompt, size, model, base, refPath, extra) {
    const id = projectId();
    const node = addNode({
      id: uuid(),
      type: 'image',
      title: prompt.slice(0, 18),
      model: model || '',
      x: base.x,
      y: base.y,
      w: 280,
    });
    if (!node) return { ok: false, error: '画布节点已达上限，可在画布设置中调整' };

    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    const negative = extra && extra.negative ? extra.negative : undefined;
    const seed = extra && Number.isFinite(extra.seed) ? extra.seed : undefined;
    try {
      const res = refPath
        ? await api.editImage({ id, file: toLocalPath(refPath), prompt, size, model: model || undefined, negative, seed })
        : await api.generate({ id, prompt, size, model: model || undefined, negative, seed });
      if (res.ok) {
        node.src = res.path;
        refreshNodeImage(node, el);
        pushHistory();
        scheduleSave();
        return { ok: true, name: res.name };
      }
      cv.nodes = cv.nodes.filter((n) => n.id !== node.id);
      if (el) el.remove();
      drawEdges();
      pushHistory();
      scheduleSave();
      return { ok: false, error: res.error };
    } catch (err) {
      cv.nodes = cv.nodes.filter((n) => n.id !== node.id);
      if (el) el.remove();
      drawEdges();
      pushHistory();
      scheduleSave();
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  /* ── 批量生图 ── */
  let batchStop = false;

  function openBatch() {
    closeOtherPanels('cvBatchPanel');
    $('cvBatchPanel').classList.toggle('show');
  }

  async function batchGenerate() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const lines = $('cvBatchPrompts').value
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) return toast('先写提示词，每行一条');
    const size = $('cvBatchSize').value;
    batchStop = false;
    $('cvBatchRun').disabled = true;
    const base = viewCenter();
    let done = 0;
    for (let i = 0; i < lines.length; i++) {
      if (batchStop) break;
      $('cvBatchStat').textContent = `生成中 ${i + 1}/${lines.length}…`;
      const pos = {
        x: base.x - 130 + (i % 3) * 300,
        y: base.y - 90 + Math.floor(i / 3) * 300,
      };
      const res = await genImage(lines[i], size, '', pos);
      if (res.ok) done++;
      $('cvBatchStat').textContent = `已完成 ${i + 1}/${lines.length}，成功 ${done}`;
    }
    $('cvBatchRun').disabled = false;
    $('cvBatchStat').textContent = batchStop
      ? `已停止，成功 ${done} 张`
      : `全部完成，成功 ${done} 张`;
    toast(`批量生成结束：${done}/${lines.length}`);
  }

  /* ── 时间线导出成片 ── */
  function exportNodes() {
    return cv.nodes
      .filter((n) => isNodeVisible(n) && (n.type === 'image' || n.type === 'video') && n.src)
      .sort((a, b) => a.x - b.x || a.y - b.y);
  }

  function toLocalPath(src) {
    return src.replace(/^file:\/\/\//, '').replace(/\//g, '\\');
  }

  /** 比例 × 分辨率档 → 输出像素；后端对任意 WxH 做 scale+pad，所以这三种比例都真实支持 */
  function exportSize(ratio, baseSize) {
    const [bw, bh] = String(baseSize || '1280x720').split('x').map((n) => parseInt(n, 10) || 0);
    const base = Math.min(bw || 1280, bh || 720) || 720;
    const even = (value) => Math.max(2, Math.round(value / 2) * 2);
    if (ratio === '9:16') return `${even(base)}x${even((base * 16) / 9)}`;
    if (ratio === '1:1') return `${even(base)}x${even(base)}`;
    return `${even((base * 16) / 9)}x${even(base)}`;
  }

  function exportImagesOnly(nodes) {
    return nodes.length > 0 && nodes.every((node) => node.type === 'image');
  }

  /* ── 导出画质档：CRF 数值 ↔ 档名 / x264 preset ── */
  const EXP_CRF_LEVELS = [18, 23, 28];

  function exportCrf() {
    const raw = Number($('exQuality') ? $('exQuality').value : 23);
    return EXP_CRF_LEVELS.includes(raw) ? raw : 23;
  }

  function exportPreset(crf) {
    if (crf <= 18) return 'slow';
    if (crf <= 23) return 'medium';
    return 'fast';
  }

  function exportQualityLabel(crf) {
    if (crf <= 18) return '高';
    if (crf <= 23) return '中';
    return '低';
  }

  function exportGifFormat() {
    return ($('exFormat') ? $('exFormat').value : 'mp4') === 'gif';
  }

  /** 导出失败时带上的 ffmpeg 尾部日志，便于直接看出是哪一步炸的 */
  function exportTailText() {
    const lines = exportTail.slice(-3).map((line) => String(line).trim()).filter(Boolean);
    return lines.length ? `（日志尾部：${lines.join(' | ')}）` : '';
  }
  let exportTail = [];

  /** 后端按每个片段自己的时长拼接，没有整片时长参数：纯图片时间线按总时长平均分配 */
  function applyExportDuration(total) {
    const nodes = exportNodes();
    if (!nodes.length || !exportImagesOnly(nodes)) return;
    const seconds = Math.min(600, Math.max(1, Number(total) || 0));
    const each = Math.min(20, Math.max(0.2, seconds / nodes.length));
    const rows = [...document.querySelectorAll('#expList .exp-row')];
    rows.forEach((row, i) => {
      if (!nodes[i] || nodes[i].type !== 'image') return;
      const dur = row.querySelector('.dur');
      if (dur) dur.value = each.toFixed(1);
    });
  }

  function exportHint() {
    const hint = $('exHint');
    if (!hint) return;
    const nodes = exportNodes();
    const size = exportSize($('exRatio').value, $('expSize').value);
    const fps = $('exFps').value;
    const total = Number($('exDuration').value) || 0;
    const crf = exportCrf();
    const gif = exportGifFormat();
    const parts = [];
    if (gif) {
      parts.push(`输出 GIF（palettegen + paletteuse 两遍）· ${$('exGifWidth').value}px 宽 · ${$('exGifFps').value}fps · ${$('exGifLoop').checked ? '循环' : '不循环'}`);
      const videos = nodes.filter((node) => node.type === 'video');
      if (!videos.length) parts.push('画布上没有视频节点：GIF 导出需要至少 1 个视频节点');
      else parts.push(`${videos.length} 个视频片段参与合成`);
    } else {
      parts.push(`输出 ${size} · ${fps}fps · MP4（H.264）· 画质 ${exportQualityLabel(crf)} CRF${crf} preset ${exportPreset(crf)}`);
      if (exportImagesOnly(nodes)) {
        const each = Math.min(20, Math.max(0.2, total / Math.max(1, nodes.length)));
        parts.push(`${nodes.length} 个图片片段，每个约 ${each.toFixed(1)}s`);
      } else if (nodes.length) {
        parts.push('含视频片段：总时长由片段自身时长决定，总时长设置对视频不生效');
      } else {
        parts.push('画布上还没有图片或视频节点');
      }
    }
    hint.textContent = parts.join('；');
  }

  /** GIF 三个参数只在 GIF 格式下出现，避免 MP4 导出被无关设置干扰 */
  function syncExportGifRow() {
    const row = $('exGifRow');
    if (!row) return;
    row.style.display = exportGifFormat() ? 'grid' : 'none';
  }

  function fillExportDefaults() {
    const exp = canvasPrefs().exportDefaults || {};
    if ($('exRatio')) $('exRatio').value = ['16:9', '9:16', '1:1'].includes(exp.ratio) ? exp.ratio : '16:9';
    if ($('exFps')) $('exFps').value = [24, 25, 30, 60].includes(Number(exp.fps)) ? String(exp.fps) : '30';
    if ($('exDuration')) $('exDuration').value = String(Number(exp.duration) || 10);
    if ($('exQuality')) {
      // 旧存档里的 standard/high/original 映射到新 CRF 档位
      const legacy = { standard: '23', high: '18', original: '18' };
      const value = String(exp.quality || '');
      $('exQuality').value = EXP_CRF_LEVELS.map(String).includes(value) ? value : legacy[value] || '23';
    }
    if ($('exFormat')) $('exFormat').value = exp.format === 'gif' ? 'gif' : 'mp4';
    if ($('exGifFps') && [8, 12, 15].includes(Number(exp.gifFps))) $('exGifFps').value = String(exp.gifFps);
    if ($('exGifWidth') && [480, 720].includes(Number(exp.gifWidth))) $('exGifWidth').value = String(exp.gifWidth);
    if ($('exGifLoop')) $('exGifLoop').checked = exp.gifLoop !== false;
    syncExportGifRow();
    applyExportDuration($('exDuration') ? $('exDuration').value : 10);
    exportHint();
  }

  async function saveExportDefaults(patch) {
    try {
      await saveCanvasPrefs({ exportDefaults: Object.assign({}, canvasPrefs().exportDefaults, patch) });
      exportHint();
    } catch (err) {
      toast('导出默认值保存失败：' + (err && err.message ? err.message : String(err)));
      fillExportDefaults();
    }
  }

  function openExport() {
    $('cvBatchPanel').classList.remove('show');
    $('cvComfyPanel').classList.remove('show');
    closeOtherPanels('cvExportPanel');
    const nodes = exportNodes();
    const list = $('expList');
    list.innerHTML = '';
    $('expCount').textContent = nodes.length ? `· ${nodes.length} 个片段` : '';
    if (!nodes.length) {
      list.innerHTML = '<div style="color:var(--gray-400);font-size:12px;padding:8px 0">画布上没有图片或视频节点</div>';
    }
    nodes.forEach((node, i) => {
      const row = document.createElement('div');
      row.className = 'exp-row';
      row.innerHTML =
        '<span class="idx"></span><span class="nm"></span><span class="tag"></span>' +
        '<input class="start" type="number" min="0" step="0.1" title="视频起始秒" style="width:52px;background:#141414;border:1px solid var(--border);border-radius:6px;padding:3px 5px;color:#ddd;font-size:11px;outline:none" />' +
        '<input class="dur" type="number" min="0" max="20" step="0.1" title="时长秒" />';
      row.children[0].textContent = String(i + 1);
      row.children[1].textContent = node.title || (node.src.split('/').pop() || '');
      row.children[2].textContent = node.type === 'video' ? '视频' : '图片';
      const start = row.querySelector('.start');
      const dur = row.querySelector('.dur');
      if (node.type === 'video') {
        start.value = '0';
        dur.value = '';
        dur.placeholder = '全片';
      } else {
        start.style.display = 'none';
        dur.value = '1.5';
      }
      list.appendChild(row);
    });
    $('expLog').classList.remove('show');
    $('expLog').textContent = '';
    fillExportDefaults();
    $('cvExportPanel').classList.add('show');
  }

  let expVoicePath = '';
  let expBgmPath = '';
  let expSubPath = '';

  async function doExport() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const nodes = exportNodes();
    if (!nodes.length) return toast('没有可导出的片段');
    const crf = exportCrf();
    const gif = exportGifFormat();
    if (gif && !nodes.some((node) => node.type === 'video')) {
      return toast('GIF 导出需要画布上至少有一个视频节点；当前只有图片，请先加入视频或改用 MP4');
    }
    const rows = [...document.querySelectorAll('#expList .exp-row')];
    const items = nodes.map((node, i) => {
      const row = rows[i];
      const durInput = row ? row.querySelector('.dur') : null;
      const startInput = row ? row.querySelector('.start') : null;
      const isVideo = node.type === 'video';
      const duration = durInput && durInput.value ? parseFloat(durInput.value) : isVideo ? 0 : 1.5;
      const start = startInput && startInput.value ? parseFloat(startInput.value) : 0;
      return {
        path: toLocalPath(node.src),
        kind: isVideo ? 'video' : 'image',
        duration: duration || undefined,
        start: start || undefined,
      };
    });
    const audios = [];
    if (expVoicePath) {
      audios.push({ path: expVoicePath, volume: parseFloat($('expVoiceVol').value) || 1 });
    }
    if (expBgmPath) {
      audios.push({ path: expBgmPath, volume: parseFloat($('expBgmVol').value) || 0.6 });
    }
    const log = $('expLog');
    log.classList.add('show');
    exportTail = [];
    const level = `${exportQualityLabel(crf)} CRF${crf} · preset ${exportPreset(crf)}`;
    log.textContent = gif
      ? `开始导出 GIF（${$('exGifWidth').value}px · ${$('exGifFps').value}fps）…\n`
      : `开始导出（画质 ${level}）…\n`;
    $('cvExportRun').disabled = true;
    try {
      const res = await api.exportCanvas({
        id,
        items,
        size: exportSize($('exRatio').value, $('expSize').value),
        fps: Number($('exFps').value) || 30,
        audios,
        subtitle: expSubPath || undefined,
        fade: $('expFade').checked,
        crf,
        preset: exportPreset(crf),
        format: gif ? 'gif' : 'mp4',
        gif: gif
          ? { fps: Number($('exGifFps').value) || 12, width: Number($('exGifWidth').value) || 480, loop: $('exGifLoop').checked }
          : undefined,
      });
      if (res.ok) {
        const note = gif
          ? `完成：${res.path}（GIF ${$('exGifWidth').value}px · ${$('exGifFps').value}fps · ${$('exGifLoop').checked ? '循环' : '不循环'}）`
          : `完成：${res.path}（画质 ${level}）`;
        if (!log.textContent.includes('完成：')) log.textContent += '\n' + note + '\n';
        toast(gif ? 'GIF 已导出' : `成片已导出（画质 ${exportQualityLabel(crf)} CRF${crf}）`);
        api.assetsReveal(res.path);
      } else {
        log.textContent += '\n失败：' + res.error + '\n';
        toast('导出失败：' + res.error + exportTailText());
      }
    } catch (err) {
      log.textContent += '\n失败：' + (err && err.message ? err.message : String(err)) + '\n';
      toast('导出失败' + exportTailText());
    } finally {
      $('cvExportRun').disabled = false;
      log.scrollTop = log.scrollHeight;
    }
  }

  /* ── 图片工具：超分 / 擦除 / 重绘 ── */
  let imgTarget = null;
  let imgMaskPath = '';

  function safeDecode(text) {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }

  function nodeFilePath(node) {
    return safeDecode(node.src.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
  }

  function openImageTools(node) {
    imgTarget = node;
    $('imgTarget').textContent = '· ' + (node.title || '图片');
    $('imgStatus').textContent = '';
    $('imgMaskName').value = '';
    imgMaskPath = '';
    if ($('opSegs')) setOutpaintMode('local');
    closeOtherPanels('cvImagePanel');
    $('cvImagePanel').classList.add('show');
  }

  function addResultNode(res, title) {
    const base = viewCenter();
    addNode({
      id: uuid(),
      type: 'image',
      title: title + ' · ' + (imgTarget ? imgTarget.title || '' : ''),
      src: res.path,
      x: base.x - 130,
      y: base.y - 90,
      w: 280,
    });
  }

  async function runUpscale() {
    if (!imgTarget) return;
    $('imgStatus').textContent = '超分处理中…';
    const res = await api.processImage({
      id: projectId(),
      action: 'upscale',
      file: nodeFilePath(imgTarget),
      factor: Number($('imgFactor').value) || 2,
    });
    $('imgStatus').textContent = res.ok ? '已完成，已生成新节点' : '失败：' + res.error;
    if (res.ok) addResultNode(res, '超分' + $('imgFactor').value + '×');
  }

  async function runDelogo() {
    if (!imgTarget) return;
    $('imgStatus').textContent = '擦除处理中…';
    const res = await api.processImage({
      id: projectId(),
      action: 'delogo',
      file: nodeFilePath(imgTarget),
      region: {
        x: Number($('imgX').value) || 0,
        y: Number($('imgY').value) || 0,
        w: Number($('imgW').value) || 2,
        h: Number($('imgH').value) || 2,
      },
    });
    $('imgStatus').textContent = res.ok ? '已完成，已生成新节点' : '失败：' + res.error;
    if (res.ok) addResultNode(res, '擦除');
  }

  async function runEdit() {
    if (!imgTarget) return;
    const prompt = $('imgPrompt').value.trim();
    if (!prompt) return toast('先写重绘提示词');
    $('imgStatus').textContent = '重绘请求中，通常 10–40 秒…';
    const res = await api.editImage({
      id: projectId(),
      file: nodeFilePath(imgTarget),
      prompt,
      mask: imgMaskPath || undefined,
    });
    $('imgStatus').textContent = res.ok ? '已完成，已生成新节点' : '失败：' + res.error;
    if (res.ok) addResultNode(res, '重绘');
  }

  async function runImageOp(buttonId, action, title, options) {
    if (!imgTarget || imgTarget.type !== 'image' || !imgTarget.src || cv.nodes.indexOf(imgTarget) < 0) return toast('先选中一张有图的图片节点');
    const button = $(buttonId);
    button.disabled = true;
    $('imgStatus').textContent = title + '处理中…';
    try {
      const res = await api.imageOps(Object.assign({
        id: projectId(),
        action,
        files: [nodeFilePath(imgTarget)],
      }, options || {}));
      if (!res || !res.ok) throw new Error((res && res.error) || '本地处理失败');
      addResultNode(res, title);
      $('imgStatus').textContent = '已完成，已生成新节点';
    } catch (err) {
      $('imgStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      button.disabled = false;
    }
  }

  function runErase() {
    return runImageOp('imgRunErase', 'erase', '消除', {
      region: {
        x: Math.max(0, Math.round(Number($('imgX').value) || 0)),
        y: Math.max(0, Math.round(Number($('imgY').value) || 0)),
        w: Math.max(2, Math.round(Number($('imgW').value) || 2)),
        h: Math.max(2, Math.round(Number($('imgH').value) || 2)),
      },
    });
  }

  function runCutout() {
    return runImageOp('imgRunCutout', 'cutout', '抠图');
  }

  function runWhite() {
    return runImageOp('imgRunWhite', 'whitemodel', '白模');
  }

  function runOutpaint() {
    const pad = Math.min(512, Math.max(1, Math.round(Number($('opPad').value) || 128)));
    $('opPad').value = String(pad);
    return runImageOp('imgRunOutpaint', 'outpaint', '扩图', { pad, mode: $('opMode').value });
  }

  /** 扩图两种方式同一面板分段：本地延展（像素）与 AI 扩图（图片接口补内容）互不覆盖 */
  function setOutpaintMode(mode) {
    const ai = mode === 'ai';
    document.querySelectorAll('#opSegs .cv-seg-btn').forEach((btn) => {
      const on = (btn.dataset.op === 'ai') === ai;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if ($('opLocal')) $('opLocal').style.display = ai ? 'none' : 'block';
    if ($('opAi')) $('opAi').style.display = ai ? 'block' : 'none';
    if (ai && $('opAiPad')) {
      $('opAiPad').value = String(Math.min(512, Math.max(1, Math.round(Number($('opPad').value) || 128))));
    }
    if (!ai) $('imgStatus').textContent = '';
  }

  function runAiOutpaint() {
    if (!imgTarget) return toast('先选中一张有图的图片节点');
    const pad = Math.min(512, Math.max(1, Math.round(Number($('opAiPad').value) || 128)));
    $('opAiPad').value = String(pad);
    // 走 runCloudImageOp 同一条 image:edit 管线：先本地延展到目标尺寸，再让接口补边
    return runCloudImageOp('outpaintAI', imgTarget, {
      pad,
      mode: $('opMode').value,
      prompt: $('opAiPrompt') ? $('opAiPrompt').value.trim() : '',
      statusHook: (text) => { $('imgStatus').textContent = text; },
    });
  }

  /* ── 云端图片能力：抠图 / 智能抠像 / 高清 / 多角度 / 图层分离 / 元素替换 / 主体消除 / 重绘 / 提示词反推
        9 项共用 runCloudImageOp 一条管线：参数组装 → IPC → 进度与失败提示 → 新节点（原节点不动） ── */
  let cloudTarget = null;
  let cloudOp = '';
  let cloudMaskFile = '';
  let cloudBusy = false;
  /* 面板外来调用（图片工具面板的 AI 扩图）把状态同步到自己那一行 */
  let cloudStatusHook = null;

  function setCloudStatus(text) {
    const el = $('cvCloudStatus');
    if (el) el.textContent = text || '';
    if (cloudStatusHook) cloudStatusHook(text || '');
  }

  function cloudFail(message) {
    setCloudStatus('失败：' + message);
    toast(message);
    return { ok: false, error: message };
  }

  function renderCloudParams(spec) {
    const box = $('cvCloudParams');
    if (!box) return;
    box.textContent = '';
    if (spec.llm) return;
    const label = document.createElement('div');
    label.className = 'sect-t';
    label.textContent = spec.requirePrompt ? '替换指令' : '提示词';
    const area = document.createElement('textarea');
    area.id = 'cvCloudPrompt';
    area.rows = 3;
    area.value = spec.prompt || '';
    area.placeholder = spec.placeholder || '描述希望得到的结果';
    area.style.cssText = 'width:100%;margin-top:5px;background:#141414;border:1px solid var(--border);border-radius:8px;padding:7px 9px;color:#dcdcdc;font-size:12px;outline:none;font-family:inherit';
    box.append(label, area);
    (spec.fields || []).forEach((field) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:10px';
      const name = document.createElement('span');
      name.style.cssText = 'font-size:11.5px;color:var(--muted);flex:none;width:64px';
      name.textContent = field.label;
      const select = document.createElement('select');
      select.className = 'mini-input';
      select.id = 'cvCloudField-' + field.key;
      select.style.flex = '1';
      field.options.forEach(([value, text]) => select.appendChild(new Option(text, value)));
      select.value = field.value;
      row.append(name, select);
      box.appendChild(row);
    });
    if (spec.angle) renderAnglePicks(box);
  }

  /** 多角度批量：7 个视角多选（默认全选），单个视角仍可用上面的下拉逐次生成 */
  function renderAnglePicks(box) {
    const wrap = document.createElement('div');
    wrap.id = 'cvCloudAnglePick';
    wrap.style.cssText = 'margin-top:10px';
    const title = document.createElement('div');
    title.className = 'sect-t';
    title.textContent = '批量视角（可多选）';
    const grid = document.createElement('div');
    grid.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px 10px;margin-top:5px';
    CV_CLOUD_ANGLES.forEach(([value], index) => {
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--gray-250)';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = value;
      input.id = 'cvAnglePick-' + index;
      input.checked = true;
      input.style.cssText = 'width:13px;height:13px';
      label.append(input, document.createTextNode(value));
      grid.appendChild(label);
    });
    wrap.append(title, grid);
    box.appendChild(wrap);
  }

  function openCloudImageOp(op, node) {
    const spec = CV_CLOUD_OPS[op];
    if (!spec) return toast('未知的云端图片能力');
    if (!node || node.type !== 'image' || !node.src) return toast('先选中一张有图的图片节点');
    cloudTarget = node;
    cloudOp = op;
    cloudMaskFile = '';
    $('cvCloudTitle').textContent = spec.name;
    $('cvCloudTarget').textContent = '· ' + (node.title || '图片');
    $('cvCloudMaskRow').style.display = spec.mask ? 'block' : 'none';
    $('cvCloudMaskName').value = '';
    $('cvCloudMaskSkip').checked = false;
    $('cvCloudHint').textContent = spec.hint || '';
    // 两个增强入口只在对应能力下出现：多角度批量、图层分离本地导出
    $('cvCloudBatch').style.display = spec.angle ? 'block' : 'none';
    $('cvCloudBatch').disabled = false;
    $('cvCloudLayers').style.display = op === 'layers' ? 'block' : 'none';
    $('cvCloudLayers').disabled = false;
    if (op === 'layers') $('cvCloudLayers').title = '把主体层与背景层导出为 PNG + layers.json + PSD';
    renderCloudParams(spec);
    closeOtherPanels('cvCloudPanel');
    $('cvCloudPanel').classList.add('show');
    const missing = spec.llm
      ? !(typeof state !== 'undefined' && state.info && state.info.hasKey)
      : !hasImageKey();
    setCloudStatus(missing
      ? (spec.llm ? '请先在设置 → 模型接入配置大语言模型' : '请先在设置 → 模型接入配置图片接口')
      : '');
  }

  function cloudCollectOptions() {
    const promptEl = $('cvCloudPrompt');
    const field = (key) => {
      const el = $('cvCloudField-' + key);
      return el ? el.value : '';
    };
    return {
      prompt: promptEl ? promptEl.value.trim() : '',
      factor: field('factor') || '2',
      angle: field('angle') || '左前 45°',
      mask: cloudMaskFile || undefined,
      skipMask: Boolean($('cvCloudMaskSkip') && $('cvCloudMaskSkip').checked),
    };
  }

  /** 组装提示词：提示词 + 视角 + 水印约束，统一在这里拼，各能力不再各拼一套 */
  function cloudPromptText(spec, opts) {
    const parts = [];
    if (spec.angle) parts.push(`${spec.prompt}，视角：${opts.angle || '左前 45°'}`);
    else parts.push(spec.prompt || '');
    if (spec.requirePrompt && opts.prompt) parts.push(opts.prompt);
    else if (!spec.requirePrompt && opts.prompt && opts.prompt !== spec.prompt) parts.push(opts.prompt);
    return parts.filter(Boolean).join('；');
  }

  /** 结果落成新节点：排在原节点右侧，原节点保持不动 */
  function addCloudResultNode(res, title, node) {
    return addNode({
      id: uuid(),
      type: 'image',
      title: `${title} · ${node.title || node.name || '图片'}`,
      src: res.path,
      x: Math.round(node.x + (Number(node.w) || 280) + 32),
      y: Math.round(node.y),
      w: Number(node.w) || 280,
    });
  }

  /** 采样缩略图判断结果图是否带透明像素 */
  async function cloudHasAlpha(src) {
    const img = await loadLocalImage(src);
    const w = Math.max(1, Math.min(256, img.naturalWidth || 1));
    const h = Math.max(1, Math.min(256, img.naturalHeight || 1));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) return true;
    }
    return false;
  }

  /** 核心管线：op 决定语义，options 来自面板内联参数 */
  async function runCloudImageOp(op, node, options) {
    const spec = CV_CLOUD_OPS[op];
    // 面板外调用（图片工具面板的 AI 扩图）：前置校验失败也要把状态写回调用方那一行
    const hook = options && typeof options.statusHook === 'function' ? options.statusHook : null;
    const fail = (message) => {
      cloudStatusHook = hook;
      const result = cloudFail(message);
      cloudStatusHook = null;
      return result;
    };
    if (!spec) return fail('未知的云端图片能力：' + op);
    const id = projectId();
    if (!id) return fail('先打开或新建一个项目');
    // 角色造型室用主体节点（角色卡）当图生图输入，默认仍只接受有图的图片节点
    const subjectInput = Boolean(options && options.allowSubject) && node && node.type === 'subject' && node.src;
    if (!node || cv.nodes.indexOf(node) < 0 || !node.src || (node.type !== 'image' && !subjectInput)) {
      return fail('先选中一张有图的图片节点');
    }
    const hasLlm = !!(typeof state !== 'undefined' && state.info && state.info.hasKey);
    if (spec.llm ? !hasLlm : !hasImageKey()) {
      return fail(spec.llm ? '请先在设置 → 模型接入配置大语言模型' : '请先在设置 → 模型接入配置图片接口');
    }
    if (cloudBusy) return fail('上一次请求还在进行，稍后再试');
    const opts = options || (cloudOp === op ? cloudCollectOptions() : {});
    const button = $('cvCloudRun');
    cloudBusy = true;
    cloudStatusHook = hook;
    if (button) button.disabled = true;
    try {
      let file = nodeFilePath(node);
      let size;
      let original = null;
      if (spec.upscale) {
        const factor = Math.max(1, Math.min(4, Number(opts.factor) || 2));
        original = await loadLocalImage(node.src);
        const tw = Math.max(1, Math.round((original.naturalWidth || 1) * factor));
        const th = Math.max(1, Math.round((original.naturalHeight || 1) * factor));
        size = `${tw}x${th}`;
      }
      // AI 扩图：先按目标尺寸本地延展，再让图片接口补全被扩出的边缘内容
      if (spec.outpaint) {
        const pad = Math.max(1, Math.min(512, Math.round(Number(opts.pad) || 128)));
        const img = await loadLocalImage(node.src);
        const tw = Math.max(16, (img.naturalWidth || 1) + pad * 2);
        const th = Math.max(16, (img.naturalHeight || 1) + pad * 2);
        setCloudStatus(`正在本地延展到 ${tw}×${th}…`);
        const pre = await api.imageOps({
          id,
          action: 'outpaint',
          files: [file],
          pad,
          mode: opts.mode === 'reflect' ? 'reflect' : 'replicate',
        });
        if (!pre || !pre.ok) throw new Error((pre && pre.error) || '本地延展失败');
        file = toLocalPath(pre.path);
        size = `${tw}x${th}`;
      }
      if (spec.llm) {
        setCloudStatus('正在用大语言模型读图反推提示词…');
        const res = await api.describeImage({ id, file });
        if (!res || !res.ok) throw new Error((res && res.error) || '反推失败');
        const text = String(res.prompt || '').trim();
        if (!text) throw new Error('反推没有返回内容');
        node.prompt = text;
        const card = $('cvImgEditorCard');
        if (card && card.dataset.nodeId === node.id) {
          const area = card.querySelector('.cv-img-prompt');
          if (area) area.value = text;
        }
        pushHistory();
        scheduleSave();
        setCloudStatus('已完成，提示词已写入该图片节点：' + text);
        toast('图片提示词已反推并填入节点');
        return { ok: true, prompt: text };
      }
      if (spec.requirePrompt && !String(opts.prompt || '').trim()) {
        throw new Error('先写替换指令，例如「把桌上的红杯子换成蓝色玻璃杯」');
      }
      const mask = spec.mask && !opts.skipMask ? (opts.mask || cloudMaskFile || undefined) : undefined;
      if (spec.mask && !opts.skipMask && !mask) {
        throw new Error('先在掩膜里涂抹要处理的范围，或勾选「不涂抹，交给后端按提示词处理」');
      }
      const prompts = spec.prompts || [cloudPromptText(spec, opts)];
      const created = [];
      for (let i = 0; i < prompts.length; i += 1) {
        setCloudStatus(`${spec.name}请求中${prompts.length > 1 ? `（第 ${i + 1}/${prompts.length} 张）` : ''}，通常 10–40 秒…`);
        const res = await api.editImage({ id, file, prompt: prompts[i], mask, size });
        if (!res || !res.ok) throw new Error((res && res.error) || '图片接口没有返回结果');
        const label = prompts.length > 1 ? `${spec.name} 第 ${i + 1} 层` : spec.name;
        const newNode = addCloudResultNode(res, label, node);
        if (!newNode) throw new Error('画布节点已达上限，结果未加入画布');
        created.push({ res, node: newNode });
      }
      // 透明与放大是后端能力，按真实返回结果说明，不伪造成功
      const notes = [];
      if (spec.transparent && !(await cloudHasAlpha(created[0].res.path))) {
        notes.push('当前图片接口不支持透明输出（返回图为不透明 PNG）');
      }
      if (spec.upscale && original) {
        const out = await loadLocalImage(created[0].res.path);
        const [tw] = String(size).split('x').map(Number);
        if ((out.naturalWidth || 0) < Math.max(1, Math.round(tw * 0.95))) {
          notes.push(`当前图片接口不支持 ${opts.factor || 2}× 放大（请求 ${size}，返回 ${out.naturalWidth}×${out.naturalHeight}）`);
        }
      }
      if (spec.outpaint && size) {
        const out = await loadLocalImage(created[0].res.path);
        const [tw, th] = String(size).split('x').map(Number);
        if ((out.naturalWidth || 0) < Math.max(1, Math.round(tw * 0.95))
          || (out.naturalHeight || 0) < Math.max(1, Math.round(th * 0.95))) {
          notes.push(`当前图片接口不支持 ${size} 输出（返回 ${out.naturalWidth}×${out.naturalHeight}，扩出的边缘可能被压缩）`);
        }
      }
      if (notes.length) {
        setCloudStatus(`${spec.name}已完成，但${notes.join('；')}`);
        toast(notes[0]);
        if (op === 'layers' && created.length >= 2) rememberLayerPair(created, node);
        return { ok: true, results: created, notes };
      }
      setCloudStatus(`${spec.name}已完成，已生成 ${created.length} 个新节点（原节点未改动）`);
      toast(`${spec.name}已完成`);
      if (op === 'layers' && created.length >= 2) rememberLayerPair(created, node);
      return { ok: true, results: created };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      // 失败原因原文透传：后端返回什么就显示什么
      setCloudStatus('失败：' + message);
      toast(`${spec.name}失败：${message}`);
      return { ok: false, error: message };
    } finally {
      cloudBusy = false;
      cloudStatusHook = null;
      if (button) button.disabled = false;
    }
  }

  /* ── 多角度批量：按勾选顺序逐个调 runCloudImageOp，失败不中断并汇总 ── */
  let cloudAngleBusy = false;

  function cloudAnglePicked() {
    return [...document.querySelectorAll('#cvCloudAnglePick input[type=checkbox]')]
      .filter((input) => input.checked)
      .map((input) => input.value);
  }

  async function runAngleBatch() {
    const node = cloudTarget;
    if (!node) return toast('先选中一张有图的图片节点');
    if (cv.nodes.indexOf(node) < 0) return toast('源节点已不在画布上，请重新选中再试');
    const picked = cloudAnglePicked();
    if (!picked.length) {
      setCloudStatus('至少勾选一个视角');
      return toast('至少勾选一个视角');
    }
    // 未配置图片接口直接拦下，不发请求
    if (!hasImageKey()) {
      return setCloudStatus('请先在设置 → 模型接入配置图片接口');
    }
    if (cloudBusy || cloudAngleBusy) return toast('上一次请求还在进行，稍后再试');
    cloudAngleBusy = true;
    $('cvCloudBatch').disabled = true;
    const okAngles = [];
    const failed = [];
    const step = Math.round(((cv.sizes[node.id] && cv.sizes[node.id].h) || 220) + 28);
    const baseX = Math.round(node.x + (Number(node.w) || 280) + 32);
    const baseY = Math.round(node.y);
    const promptText = $('cvCloudPrompt') ? $('cvCloudPrompt').value.trim() : '';
    try {
      for (let i = 0; i < picked.length; i += 1) {
        const angle = picked[i];
        setCloudStatus(`第 ${i + 1}/${picked.length} 个视角：${angle} …`);
        const res = await runCloudImageOp('angle', node, { angle, prompt: promptText });
        if (res && res.ok && res.results && res.results.length) {
          const created = res.results[0].node;
          if (created) {
            created.x = baseX;
            created.y = baseY + i * step;
            created.angle = angle;
          }
          okAngles.push(angle);
        } else {
          failed.push(`${angle}${res && res.error ? '：' + res.error : ''}`);
        }
        setCloudStatus(`已完成 ${i + 1}/${picked.length} 个视角（成功 ${okAngles.length}）`);
      }
      if (okAngles.length) {
        // 视角列表写回源节点，方便回看这次批量用了哪些机位
        node.angles = okAngles.slice();
        pushHistory();
        scheduleSave();
        renderAll();
      }
      if (failed.length) {
        setCloudStatus(`批量完成 ${okAngles.length}/${picked.length} 个视角，失败 ${failed.length} 个：${failed.join('；')}`);
        toast(`多角度批量：成功 ${okAngles.length}，失败 ${failed.length}`);
      } else {
        setCloudStatus(`批量完成 ${okAngles.length} 个视角，已全部落成新节点（angles 已写回源节点）`);
        toast(`多角度批量完成：${okAngles.length} 个视角`);
      }
      return { ok: !failed.length, okAngles, failed };
    } finally {
      cloudAngleBusy = false;
      if ($('cvCloudBatch')) $('cvCloudBatch').disabled = false;
    }
  }

  /* ── 图层分离本地导出：主体层 + 背景层 → 两张 PNG + layers.json + 最小 PSD ── */
  let cloudLayerPair = null;

  function rememberLayerPair(created, source) {
    // created[0] 是主体层（透明），created[1] 是背景层；顺序由 CV_CLOUD_OPS.layers.prompts 决定
    cloudLayerPair = {
      foreground: created[0].node.id,
      background: (created[1] && created[1].node.id) || '',
      source: source ? source.id : '',
    };
    if ($('cvCloudLayers')) $('cvCloudLayers').disabled = false;
  }

  /** canvas 像素 → base64 RGBA，供主进程直接写 PSD 通道 */
  function canvasRgbaBase64(canvas) {
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < data.length; i += chunk) {
      binary += String.fromCharCode.apply(null, data.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function layerCanvas(img, W, H) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    if (img) ctx.drawImage(img, 0, 0);
    return canvas;
  }

  async function exportLayerFiles() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const pair = cloudLayerPair;
    const fgNode = pair && cv.nodes.find((node) => node.id === pair.foreground);
    const bgNode = pair && cv.nodes.find((node) => node.id === pair.background);
    if (!fgNode || !bgNode) {
      setCloudStatus('先执行一次「图层分离」，成功拿到主体层与背景层后再导出分层文件');
      return toast('先执行图层分离');
    }
    setCloudStatus('正在合成分层文件…');
    $('cvCloudLayers').disabled = true;
    try {
      const [fgImg, bgImg] = await Promise.all([loadLocalImage(fgNode.src), loadLocalImage(bgNode.src)]);
      const W = Math.max(fgImg.naturalWidth || 0, bgImg.naturalWidth || 0);
      const H = Math.max(fgImg.naturalHeight || 0, bgImg.naturalHeight || 0);
      if (!W || !H) throw new Error('图层尺寸读取失败');
      if (W * H > 4096 * 4096) throw new Error(`图层尺寸 ${W}×${H} 超过 4096×4096，暂不支持`);
      const bgCanvas = layerCanvas(bgImg, W, H);
      const fgCanvas = layerCanvas(fgImg, W, H);
      const compCanvas = layerCanvas(null, W, H);
      const compCtx = compCanvas.getContext('2d');
      compCtx.drawImage(bgCanvas, 0, 0);
      compCtx.drawImage(fgCanvas, 0, 0);
      const res = await api.exportLayers({
        id,
        width: W,
        height: H,
        layers: [
          { name: '背景', role: 'background', visible: true, order: 0, png: bgCanvas.toDataURL('image/png'), rgba: canvasRgbaBase64(bgCanvas) },
          { name: '主体（透明）', role: 'foreground', visible: true, order: 1, png: fgCanvas.toDataURL('image/png'), rgba: canvasRgbaBase64(fgCanvas) },
        ],
        composite: canvasRgbaBase64(compCanvas),
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '分层导出失败');
      setCloudStatus(`分层文件已导出：${res.dir}（${res.files.join(' / ')}）`);
      toast('分层文件已导出：' + res.dir);
      api.assetsReveal(res.dir);
      return res;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      setCloudStatus('分层导出失败：' + message);
      toast('分层导出失败：' + message);
      return { ok: false, error: message };
    } finally {
      if ($('cvCloudLayers')) $('cvCloudLayers').disabled = false;
    }
  }

  /* ── 云端视频能力：创意片头 / 视频提示词反推 / 多语种翻配 / 深度动作捕捉
        4 项共用 runCloudVideoOp 一条管线：配置校验 → IPC → 进度与失败提示 ── */
  let cloudVideoTarget = null;
  let cloudVideoOp = '';
  let cloudVideoBusy = false;

  function setCloudVideoStatus(text) {
    const el = $('cvCloudVideoStatus');
    if (el) el.textContent = text || '';
  }

  function cloudVideoFail(message) {
    setCloudVideoStatus('失败：' + message);
    toast(message);
    return { ok: false, error: message };
  }

  async function cloudVideoConfigs() {
    try {
      const res = await api.apiConfigList();
      return (res && res.configs) || {};
    } catch {
      return {};
    }
  }

  /** 槽位可用：地址里没有 {占位} 且填了 Key */
  function cloudVideoSlotReady(cfg) {
    const baseUrl = String((cfg && cfg.baseUrl) || '').trim();
    if (!baseUrl || baseUrl.includes('{')) return false;
    return Boolean(String((cfg && cfg.apiKey) || '').trim());
  }

  /** 按固定顺序挑一个已配置的视频服务商 */
  function cloudVideoPick(configs) {
    for (const provider of ['ark', 'kling', 'happywan']) {
      const meta = VIDEO_PROVIDER_META[provider];
      const cfg = configs ? configs[meta.slot] : null;
      if (cloudVideoSlotReady(cfg)) return { provider, meta, cfg };
    }
    return null;
  }

  /** 视频接口附加参数 / 请求头里是否出现动作驱动类键名 */
  function cloudVideoMotionKeys(configs) {
    const hits = [];
    ['video', 'videoKling', 'videoHappywan'].forEach((slot) => {
      const cfg = configs ? configs[slot] : null;
      if (!cfg) return;
      ['extra', 'headers'].forEach((field) => {
        const text = String(cfg[field] || '').trim();
        if (!text) return;
        try {
          Object.keys(JSON.parse(text) || {}).forEach((key) => {
            if (CV_MOTION_KEY.test(key)) hits.push(`${slot}.${key}`);
          });
        } catch {
          if (CV_MOTION_KEY.test(text)) hits.push(`${slot}.${field}`);
        }
      });
    });
    return hits;
  }

  function cloudVideoSelectedVideo() {
    return cv.nodes.find((n) => cv.sel.has(n.id) && n.type === 'video' && n.src) || null;
  }

  function cloudVideoFillSelect(select, nodes, emptyText) {
    if (!select) return;
    const current = select.value;
    select.innerHTML = '';
    if (!nodes.length) {
      select.appendChild(new Option(emptyText, ''));
      return;
    }
    nodes.forEach((node, index) => {
      select.appendChild(new Option(node.title || `${node.type === 'video' ? '视频' : '图片'} ${index + 1}`, node.id));
    });
    if (nodes.some((node) => node.id === current)) select.value = current;
  }

  /** 动作捕捉：驱动视频与目标素材都从画布节点里选，默认带上当前选中节点 */
  function refreshCloudVideoNodes() {
    const selected = cv.nodes.find((n) => cv.sel.has(n.id)) || null;
    const videos = cv.nodes.filter((n) => n.type === 'video' && n.src);
    const subjects = cv.nodes.filter((n) => (n.type === 'image' || n.type === 'video') && n.src);
    const driver = $('cvCloudVideoDriver');
    const subject = $('cvCloudVideoSubject');
    cloudVideoFillSelect(driver, videos, '暂无视频节点');
    cloudVideoFillSelect(subject, subjects, '暂无图片 / 视频节点');
    if (driver && selected && selected.type === 'video' && selected.src) driver.value = selected.id;
    const driverId = driver ? driver.value : '';
    if (subject && selected && selected.id !== driverId && (selected.type === 'image' || selected.type === 'video') && selected.src) {
      subject.value = selected.id;
    }
    if (subject && subject.value === driverId) {
      const other = subjects.find((node) => node.id !== driverId);
      if (other) subject.value = other.id;
    }
  }

  function renderCloudVideoParams(spec) {
    const box = $('cvCloudVideoParams');
    if (!box) return;
    box.textContent = '';
    if (spec.askPrompt) {
      const label = document.createElement('div');
      label.className = 'sect-t';
      label.textContent = '主题 / 风格提示词';
      const area = document.createElement('textarea');
      area.id = 'cvCloudVideoPrompt';
      area.rows = 3;
      area.placeholder = spec.placeholder || '描述希望的画面';
      area.style.cssText = 'width:100%;margin-top:5px;background:#141414;border:1px solid var(--border);border-radius:8px;padding:7px 9px;color:#dcdcdc;font-size:12px;outline:none;font-family:inherit';
      box.append(label, area);
    }
    (spec.fields || []).forEach((field) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:10px';
      const name = document.createElement('span');
      name.style.cssText = 'font-size:11.5px;color:var(--muted);flex:none;width:64px';
      name.textContent = field.label;
      const select = document.createElement('select');
      select.className = 'mini-input';
      select.id = 'cvCloudVideoField-' + field.key;
      select.style.flex = '1';
      field.options.forEach(([value, text]) => select.appendChild(new Option(text, value)));
      select.value = field.value;
      row.append(name, select);
      box.appendChild(row);
    });
  }

  function cloudVideoCollectOptions() {
    const promptEl = $('cvCloudVideoPrompt');
    const field = (key) => {
      const el = $('cvCloudVideoField-' + key);
      return el ? el.value : '';
    };
    return {
      prompt: promptEl ? promptEl.value.trim() : '',
      duration: Number(field('duration')) || 5,
      ratio: field('ratio') || '16:9',
      frames: Number(field('frames')) || 4,
      lang: field('lang') || 'en',
    };
  }

  /** 打开面板时的能力提示：未配置就明说，不假装可用 */
  function cloudVideoReadyIssue(op, configs) {
    const spec = CV_CLOUD_VIDEO_OPS[op];
    if (!spec) return '未知的云端视频能力';
    if (op === 'intro') return cloudVideoPick(configs) ? '' : '请先在设置 → 模型接入配置视频接口';
    if ((op === 'vprompt' || op === 'dub') && !cloudVideoTarget) return `先选中一个视频节点，再执行${spec.name}`;
    if (op === 'vprompt') {
      const llmReady = !!(typeof state !== 'undefined' && state.info && state.info.hasKey) || cloudVideoSlotReady(configs.llm);
      return llmReady ? '' : '请先在设置 → 模型接入配置大语言模型';
    }
    if (op === 'dub') {
      const ready = cloudVideoSlotReady(configs.asr) && cloudVideoSlotReady(configs.tts);
      return ready ? '' : CV_DUB_MISSING;
    }
    const hasDriver = Boolean($('cvCloudVideoDriver') && $('cvCloudVideoDriver').value);
    const hasSubject = Boolean($('cvCloudVideoSubject') && $('cvCloudVideoSubject').value);
    if (!hasDriver || !hasSubject) return '先在画布中放入驱动视频节点与目标图片 / 视频节点';
    return cloudVideoMotionKeys(configs).length ? '' : CV_MOCAP_MISSING;
  }

  async function openCloudVideoOp(op, node) {
    const spec = CV_CLOUD_VIDEO_OPS[op];
    if (!spec) return toast('未知的云端视频能力');
    cloudVideoOp = op;
    const usable = node && cv.nodes.indexOf(node) >= 0 ? node : null;
    cloudVideoTarget = spec.needNode === 'video'
      ? (usable && usable.type === 'video' && usable.src ? usable : cloudVideoSelectedVideo())
      : null;
    $('cvCloudVideoTitle').textContent = spec.name;
    $('cvCloudVideoTarget').textContent = cloudVideoTarget ? '· ' + (cloudVideoTarget.title || '视频') : '';
    renderCloudVideoParams(spec);
    $('cvCloudVideoNodes').style.display = op === 'mocap' ? 'block' : 'none';
    if (op === 'mocap') refreshCloudVideoNodes();
    $('cvCloudVideoHint').textContent = spec.hint || '';
    closeOtherPanels('cvCloudVideoPanel');
    $('cvCloudVideoPanel').classList.add('show');
    const configs = await cloudVideoConfigs();
    setCloudVideoStatus(cloudVideoReadyIssue(op, configs));
  }

  /** 创意片头：拼提示词交给现有视频生成通道，结果落成新视频节点 */
  async function cloudVideoIntro(id, opts, configs) {
    const pick = cloudVideoPick(configs);
    if (!pick) throw new Error('请先在设置 → 模型接入配置视频接口');
    const theme = String(opts.prompt || '').trim();
    if (!theme) throw new Error('先写片头主题，例如「赛博朋克城市夜景开场，霓虹扫过片名」');
    const caps = videoCapabilities(pick.cfg.model);
    const asked = Math.max(3, Math.min(10, Number(opts.duration) || 5));
    const duration = Math.min(caps.duration.max, Math.max(caps.duration.min, asked));
    const note = duration !== asked ? `（该模型把时长收敛为 ${duration} 秒）` : '';
    const ratio = ['9:16', '1:1', '16:9'].includes(opts.ratio) ? opts.ratio : '16:9';
    const prompt = `创意片头：${theme}；画面比例 ${ratio}；时长 ${duration} 秒；节奏明快、构图简洁，画面中不出现水印、台标或字幕。`;
    setCloudVideoStatus(`正在通过${pick.meta.name}生成片头，通常 1–3 分钟…`);
    const res = await api.videoGenerate({
      id,
      nodeId: 'intro-' + Date.now(),
      provider: pick.provider,
      prompt,
      ratio,
      duration,
      model: String(pick.cfg.model || '').trim() || undefined,
      mode: 'text',
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '视频接口没有返回结果');
    const base = viewCenter();
    const created = addNode({
      id: uuid(),
      type: 'video',
      title: '创意片头 · ' + theme.slice(0, 10),
      src: res.path,
      prompt,
      ratio,
      x: Math.round(base.x - 260),
      y: Math.round(base.y - 150),
      w: 520,
    });
    if (!created) throw new Error('画布节点已达上限，结果未加入画布');
    setCloudVideoStatus(`创意片头已完成：${pick.meta.name} · ${duration} 秒 · ${ratio}${note}，已生成新视频节点`);
    toast('创意片头已生成');
    return { ok: true, node: created, note };
  }

  /** 视频提示词反推：本地抽帧 + 视觉模型，结果写回该视频节点的提示词 */
  async function cloudVideoReversePrompt(id, node, opts, configs) {
    if (!node || node.type !== 'video' || !node.src || cv.nodes.indexOf(node) < 0) {
      throw new Error('先选中一个视频节点，再执行视频提示词反推');
    }
    const llmReady = !!(typeof state !== 'undefined' && state.info && state.info.hasKey)
      || cloudVideoSlotReady(configs && configs.llm);
    if (!llmReady) throw new Error('请先在设置 → 模型接入配置大语言模型');
    const frames = Math.max(3, Math.min(5, Number(opts.frames) || 4));
    setCloudVideoStatus(`正在本地抽取 ${frames} 帧，并交给大语言模型读图…`);
    const res = await api.videoAi({ op: 'vprompt', id, file: nodeFilePath(node), frames });
    if (!res || !res.ok) throw new Error((res && res.error) || '视频提示词反推失败');
    const text = String(res.prompt || '').trim();
    if (!text) throw new Error('反推没有返回内容');
    node.prompt = text;
    const card = $('cvVideoEditorCard');
    if (card && card.dataset.nodeId === node.id) {
      const area = card.querySelector('.cv-vid-prompt');
      if (area) area.value = text;
    }
    pushHistory();
    scheduleSave();
    setCloudVideoStatus(`已完成：已抽 ${res.frames || frames} 帧，提示词已写入该视频节点：` + text);
    toast('视频提示词已反推并填入节点');
    return { ok: true, prompt: text, frames: res.frames || frames };
  }

  /** 多语种翻配：主进程按「云端优先、本地兜底」执行，翻译仍需要语言模型 */
  async function cloudVideoDub(id, node, opts, configs) {
    if (!node || node.type !== 'video' || !node.src || cv.nodes.indexOf(node) < 0) {
      throw new Error('先选中一个视频节点，再执行多语种翻配');
    }
    const localNote = cloudVideoSlotReady(configs.asr) && cloudVideoSlotReady(configs.tts)
      ? '云端语音识别 + 云端语音合成'
      : '本机 faster-whisper + Edge-TTS';
    const lang = ['en', 'ja', 'ko', 'es', 'zh'].includes(opts.lang) ? opts.lang : 'en';
    const langLabel = { en: '英语', ja: '日语', ko: '韩语', es: '西班牙语', zh: '中文' }[lang];
    setCloudVideoStatus(`翻配中（${localNote}）：抽音轨 → 语音识别 → 翻译 → 语音合成 → 与画面合成…`);
    const res = await api.videoAi({ op: 'dub', id, file: nodeFilePath(node), lang });
    if (!res || !res.ok) throw new Error((res && res.error) || '多语种翻配失败');
    const created = addNode({
      id: uuid(),
      type: 'video',
      title: `多语种翻配 · ${langLabel} · ${node.title || '视频'}`,
      src: res.path,
      x: Math.round(node.x + (Number(node.w) || 520) + 32),
      y: Math.round(node.y),
      w: 520,
    });
    if (!created) throw new Error('画布节点已达上限，结果未加入画布');
    setCloudVideoStatus(`已完成（${langLabel}）：${(res.steps || []).join(' → ')}`);
    toast(`多语种翻配已完成（${langLabel}）`);
    return { ok: true, node: created, lang, steps: res.steps || [] };
  }

  /** 深度动作捕捉：校验驱动视频与目标素材并构造请求；接口无动作驱动参数时如实拒绝 */
  async function cloudVideoMocap(id, configs) {
    const driverId = $('cvCloudVideoDriver') ? $('cvCloudVideoDriver').value : '';
    const subjectId = $('cvCloudVideoSubject') ? $('cvCloudVideoSubject').value : '';
    const driver = cv.nodes.find((n) => n.id === driverId);
    const subject = cv.nodes.find((n) => n.id === subjectId);
    if (!driver || driver.type !== 'video' || !driver.src) throw new Error('先选择一个驱动视频节点（需已放入视频素材）');
    if (!subject || !subject.src || (subject.type !== 'image' && subject.type !== 'video')) {
      throw new Error('先选择一个目标图片或视频节点');
    }
    if (driver.id === subject.id) throw new Error('驱动视频与目标素材不能是同一个节点');
    const pick = cloudVideoPick(configs);
    setCloudVideoStatus('正在校验驱动视频与目标素材…');
    const res = await api.videoAi({
      op: 'mocap',
      id,
      driver: nodeFilePath(driver),
      subject: nodeFilePath(subject),
      subjectKind: subject.type,
      provider: pick ? pick.provider : undefined,
      model: pick ? String(pick.cfg.model || '').trim() : undefined,
    });
    const detail = `请求已构造并校验：驱动视频 ${nodeFilePath(driver)} → 目标${subject.type === 'image' ? '图片' : '视频'} ${nodeFilePath(subject)}，后端支持动作驱动后可直接发送`;
    if (!res || !res.ok) {
      const message = (res && res.error) || CV_MOCAP_MISSING;
      toast(message);
      // 能力缺失不是"操作失败"：把已构造并校验的请求一并展示，后端支持动作驱动后可直接发送
      throw new Error(`${message}；${detail}`);
    }
    const created = addNode({
      id: uuid(),
      type: 'video',
      title: `动作捕捉 · ${subject.title || '目标素材'}`,
      src: res.path,
      x: Math.round(subject.x + (Number(subject.w) || 520) + 32),
      y: Math.round(subject.y),
      w: 520,
    });
    if (!created) throw new Error('画布节点已达上限，结果未加入画布');
    setCloudVideoStatus('动作捕捉已完成，已生成新视频节点');
    return { ok: true, node: created };
  }

  /** 核心管线：op 决定语义，options 来自面板内联参数 */
  async function runCloudVideoOp(op, node, options) {
    const spec = CV_CLOUD_VIDEO_OPS[op];
    if (!spec) return cloudVideoFail('未知的云端视频能力：' + op);
    const id = projectId();
    if (!id) return cloudVideoFail('先打开或新建一个项目');
    if (cloudVideoBusy) return cloudVideoFail('上一次请求还在进行，稍后再试');
    const target = node && cv.nodes.indexOf(node) >= 0 ? node : null;
    const opts = options || cloudVideoCollectOptions();
    const configs = await cloudVideoConfigs();
    const button = $('cvCloudVideoRun');
    cloudVideoBusy = true;
    if (button) button.disabled = true;
    try {
      if (op === 'intro') return await cloudVideoIntro(id, opts, configs);
      if (op === 'vprompt') return await cloudVideoReversePrompt(id, target, opts, configs);
      if (op === 'dub') return await cloudVideoDub(id, target, opts, configs);
      return await cloudVideoMocap(id, configs);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      // 失败原因原文透传：接口返回什么就显示什么
      setCloudVideoStatus('失败：' + message);
      toast(`${spec.name}失败：${message}`);
      return { ok: false, error: message };
    } finally {
      cloudVideoBusy = false;
      if (button) button.disabled = false;
    }
  }

  /* ── 视频工具：本地 FFmpeg 裁剪 / 变速 / 调色 / 去字幕 / 音轨 / 转场 / 画面裁切 / 片段截图 ── */
  let videoTarget = null;
  let videoRunning = false;
  const videoRunButtonIds = ['vdRunTrim', 'vdRunSpeed', 'vdRunGrade', 'vdRunRemoveSub', 'vdRunAudio', 'vdRunTransition',
    'vdRunCrop', 'vdRunShot', 'vdRunUpscale', 'vdRunChroma', 'vdRunCard', 'vdRunAudioSpeed', 'vdRunSplit', 'vdCutDetect',
    'vdRunObjectRemove', 'vdRunElementReplace', 'vdRunMotionBrush', 'vdRunMatteAI', 'vdRunUpscaleAI',
    'vdCutSpeech', 'vdCutApply', 'vdWaveLoad', 'vdWaveApply'];

  function updateVideoRunButtons() {
    videoRunButtonIds.forEach((id) => {
      const btn = $(id);
      if (btn) btn.disabled = videoRunning;
    });
    if (!videoRunning && $('vdSecond') && !$('vdSecond').value) $('vdRunTransition').disabled = true;
  }

  function refreshVideoSecondList() {
    const select = $('vdSecond');
    select.innerHTML = '';
    const candidates = cv.nodes.filter((node) => node.type === 'video' && node.src && (!videoTarget || node.id !== videoTarget.id));
    if (!candidates.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '暂无其他视频节点';
      select.appendChild(option);
    } else {
      candidates.forEach((node, index) => {
        const option = document.createElement('option');
        option.value = node.id;
        option.textContent = node.title || `视频 ${index + 1}`;
        select.appendChild(option);
      });
    }
    updateVideoRunButtons();
    return candidates.length;
  }

  function openVideoTools(anchor) {
    const targets = cv.nodes.filter((node) => cv.sel.has(node.id) && node.src && (node.type === 'video' || node.type === 'audio'));
    if (cv.sel.size !== 1 || targets.length !== 1) return toast('先选中一个有 src 的视频或音频节点');
    videoTarget = targets[0];
    const isAudio = videoTarget.type === 'audio';
    $('vdTarget').textContent = (isAudio ? '· 音频 ' : '· ') + (videoTarget.title || '素材');
    // 视频组 / 音频组按节点类型切换，避免把视频参数套到音频上
    $('vdVideoGroup').style.display = isAudio ? 'none' : '';
    $('vdAudioGroup').style.display = isAudio ? '' : 'none';
    const hasSecond = isAudio ? 0 : refreshVideoSecondList();
    $('vdStatus').textContent = !isAudio && !hasSecond ? '画布中没有其他可用视频节点，无法制作转场' : '';
    closeOtherPanels('cvVideoPanel');
    $('cvVideoPanel').classList.add('show');
    // 工具箱入口传锚点 id：打开面板后滚到对应分区；顶栏按钮传的是事件对象，忽略
    if (typeof anchor === 'string' && anchor) {
      const el = $(anchor);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    }
    if (isAudio) {
      // 换目标就清空上一份切点，波形异步加载不挡面板
      resetAudioCuts();
      waveData = null;
      waveSel = { start: 0, end: 0 };
      syncWaveInputs();
      drawWaveform();
      $('vdWaveInfo').textContent = '';
      void loadWaveform(true);
    }
  }

  function videoInputError(message) {
    $('vdStatus').textContent = '提示：' + message;
  }

  function videoStatus(message) {
    $('vdStatus').textContent = message;
  }

  function currentVideoTarget() {
    if (!videoTarget || videoTarget.type !== 'video' || !videoTarget.src || cv.nodes.indexOf(videoTarget) < 0) {
      videoInputError('当前视频节点已失效，请重新选中视频并打开工具');
      return null;
    }
    return videoTarget;
  }

  function addVideoResultNode(res, title, type, source) {
    const base = viewCenter();
    const isVideo = type === 'video';
    return addNode({
      id: uuid(),
      type,
      title: title + ' · ' + (source.title || (isVideo ? '视频' : '音频')),
      src: res.path,
      x: Math.round(base.x - (isVideo ? 160 : 130)),
      y: Math.round(base.y - (isVideo ? 100 : 60)),
      w: isVideo ? 320 : 260,
    });
  }

  // 超分链路的中文名：分档后同一个入口可能落到三条不同的引擎，状态栏必须说清这次用的是哪条
  const UPSCALE_ROUTE_LABEL = {
    'nanovsr-quality': 'NanoVSR 时序画质档',
    'nanovsr-highres': 'NanoVSR 时序分辨率档',
    realesrgan: 'Real-ESRGAN 逐帧',
    interpolate: '插值放大（权重缺失已降级）',
  };

  async function runVideoOp(action, title, options) {
    // sourceNode：运动笔刷的输入是图片节点，不依赖「当前选中的视频节点」
    const node = (options && options.sourceNode) || currentVideoTarget();
    if (!node || videoRunning) return { ok: false, error: '当前没有可处理的视频节点' };
    if (!projectId()) {
      videoInputError('先打开或新建一个项目');
      return { ok: false, error: '先打开或新建一个项目' };
    }
    videoRunning = true;
    updateVideoRunButtons();
    $('vdStatus').textContent = 'FFmpeg 处理中…';
    try {
      const res = await api.videoOps(Object.assign({
        id: projectId(),
        action,
        file: nodeFilePath(node),
      }, options || {}));
      if (!res || !res.ok) throw new Error((res && res.error) || '视频处理失败');
      const created = addVideoResultNode(res, title, action === 'extractAudio' ? 'audio' : 'video', node);
      if (!created) throw new Error('结果文件已生成，但画布节点已达上限，未加入画布');
      refreshVideoSecondList();
      // 超分走哪条引擎由后端按分辨率分档决定，这里如实回显，避免用户以为每次都是同一个模型
      const upscale = res.upscale || null;
      const routeLabel = upscale && upscale.route ? (UPSCALE_ROUTE_LABEL[upscale.route] || upscale.route) : '';
      $('vdStatus').textContent = routeLabel ? `已完成，已生成新节点（${routeLabel}）` : '已完成，已生成新节点';
      return { ok: true, res, node: created, upscale };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      $('vdStatus').textContent = '失败：' + message;
      return { ok: false, error: message };
    } finally {
      videoRunning = false;
      updateVideoRunButtons();
    }
  }

  function runVideoTrim() {
    const startText = $('vdStart').value.trim();
    const endText = $('vdEnd').value.trim();
    const start = Number(startText);
    const end = Number(endText);
    if (!startText || !Number.isFinite(start) || start < 0) return videoInputError('裁剪开始时间需为大于或等于 0 的数字');
    if (!endText || !Number.isFinite(end) || end <= start) return videoInputError('裁剪结束时间需为数字，且必须大于开始时间');
    return runVideoOp('trim', '裁剪', { start, end });
  }

  function runVideoSpeed() {
    const factor = Number($('vdFactor').value);
    if (![0.25, 0.5, 0.75, 1.25, 1.5, 2, 3, 4].includes(factor)) return videoInputError('请选择有效倍速（0.25–4）');
    return runVideoOp('speed', '变速', { factor });
  }

  function runVideoGrade() {
    const preset = $('vdPreset').value;
    if (!['cinema', 'fresh', 'mono', 'contrast', 'warm', 'cool'].includes(preset)) return videoInputError('请选择有效的调色预设');
    return runVideoOp('grade', '调色', { preset });
  }

  function runVideoRemoveSub() {
    const ids = ['vdX', 'vdY', 'vdW', 'vdH'];
    const texts = ids.map((id) => $(id).value.trim());
    const values = texts.map(Number);
    if (texts.some((text) => !text) || values.some((value) => !Number.isFinite(value) || !Number.isInteger(value))) {
      return videoInputError('去字幕坐标与尺寸均需填写整数');
    }
    const [x, y, w, h] = values;
    if (x < 0 || y < 0 || w <= 0 || h <= 0) return videoInputError('去字幕 X/Y 需大于或等于 0，宽/高需大于 0');
    return runVideoOp('removeSub', '去字幕', { region: { x, y, w, h } });
  }

  function runVideoAudio() {
    return runVideoOp('extractAudio', '分离音轨');
  }

  function runVideoTransition() {
    const secondId = $('vdSecond').value;
    const second = cv.nodes.find((node) => node.id === secondId && node.type === 'video' && node.src);
    if (!second || (videoTarget && second.id === videoTarget.id)) return videoInputError('请选择画布中另一段有 src 的视频节点');
    return runVideoOp('transition', '转场', { file2: nodeFilePath(second) });
  }

  /* ── 本地处理：画面裁切 / 片段截图 / 音频变速 / 自定义切分 / 智能切分 ── */
  const CV_CROP_RATIOS = ['9:16', '1:1', '16:9', '4:5'];
  const CV_AUDIO_FACTORS = [0.5, 0.75, 1.25, 1.5, 2];

  function currentAudioTarget() {
    if (!videoTarget || videoTarget.type !== 'audio' || !videoTarget.src || cv.nodes.indexOf(videoTarget) < 0) {
      videoInputError('当前音频节点已失效，请重新选中音频并打开工具');
      return null;
    }
    return videoTarget;
  }

  /** 本地处理产物落成新节点：按序右移，避免多段切分叠在一起 */
  function addLocalResultNode(res, title, type, index) {
    const base = viewCenter();
    const isVideo = type === 'video';
    const step = Number(index) || 0;
    return addNode({
      id: uuid(),
      type,
      title: title + ' · ' + ((videoTarget && videoTarget.title) || (isVideo ? '视频' : type === 'audio' ? '音频' : '图片')),
      src: res.path,
      x: Math.round(base.x - (isVideo ? 160 : 130) + step * 300),
      y: Math.round(base.y - (isVideo ? 100 : 60)),
      w: isVideo ? 320 : type === 'image' ? 280 : 260,
    });
  }

  async function runLocalOp(kind, title, options) {
    if (videoRunning) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    const isAudio = kind === 'audioSpeed' || kind === 'audioTrim' || kind === 'audioSplit';
    const node = isAudio ? currentAudioTarget() : currentVideoTarget();
    if (!node) return;
    videoRunning = true;
    updateVideoRunButtons();
    $('vdStatus').textContent = '本地处理中…';
    try {
      const req = Object.assign({ id: projectId(), file: nodeFilePath(node) }, options || {});
      let res;
      if (kind === 'crop') res = await api.mediaCrop(req);
      else if (kind === 'frame') res = await api.mediaFrame(req);
      else if (kind === 'upscale') res = await api.mediaUpscale(req);
      else if (kind === 'chroma') res = await api.mediaChroma(req);
      else if (kind === 'audioSpeed') res = await api.audioSpeed(req);
      else if (kind === 'audioTrim') res = await api.audioTrim(req);
      else res = await api.audioSmartSplit(req);
      if (!res || !res.ok) throw new Error((res && res.error) || '本地处理失败');
      if (kind === 'audioSplit') {
        const items = Array.isArray(res.items) ? res.items : [];
        let created = 0;
        items.forEach((item, index) => {
          if (addLocalResultNode(item, `智能切分 ${index + 1}`, 'audio', index)) created += 1;
        });
        if (!created) throw new Error('切分完成但画布节点已达上限，未加入画布');
        $('vdStatus').textContent = `已切成 ${items.length} 段，生成 ${created} 个音频节点`
          + (created < items.length ? '（其余受节点上限限制未加入）' : '')
          + (res.truncated ? '（超过 10 段的部分未处理）' : '');
      } else {
        const type = kind === 'frame' ? 'image' : isAudio ? 'audio' : 'video';
        const created = addLocalResultNode(res, title, type, 0);
        if (!created) throw new Error('结果文件已生成，但画布节点已达上限，未加入画布');
        // 超分与抠像把关键事实写回状态区：真实尺寸变化、候选容器与是否带 Alpha
        const detail = kind === 'upscale' && res.size
          ? `（${res.from || '原尺寸'} → ${res.size}）`
          : kind === 'chroma'
            ? `（${res.container === 'mov' ? 'ProRes 4444' : 'VP9 WebM'} · ${res.pixFmt}${res.alpha ? ' · 含 Alpha' : ' · 无 Alpha'}）`
            : '';
        $('vdStatus').textContent = '已完成，已生成新节点' + detail;
      }
      if (kind === 'crop') refreshVideoSecondList();
    } catch (err) {
      $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      videoRunning = false;
      updateVideoRunButtons();
    }
  }

  function runVideoCrop() {
    const ratio = $('vdCropRatio').value;
    if (CV_CROP_RATIOS.indexOf(ratio) < 0) return videoInputError('请选择有效裁切比例（9:16 / 1:1 / 16:9 / 4:5）');
    return runLocalOp('crop', '裁切 ' + ratio, { ratio });
  }

  function runVideoShot() {
    const text = $('vdShotTime').value.trim();
    const at = Number(text);
    if (!text || !Number.isFinite(at) || at < 0) return videoInputError('截图时间点需为大于或等于 0 的数字');
    return runLocalOp('frame', '截图 ' + at + 's', { at });
  }

  /** 视频超分：本地 lanczos 重采样 + 锐化，不做 AI 超分 */
  /** 区域级本地处理（主体消除 / 元素替换）共用的框选校验 */
  function videoRegionInput() {
    const ids = ['vdX', 'vdY', 'vdW', 'vdH'];
    const texts = ids.map((id) => $(id).value.trim());
    const values = texts.map(Number);
    if (texts.some((text) => !text) || values.some((value) => !Number.isFinite(value) || !Number.isInteger(value))) return null;
    const [x, y, w, h] = values;
    if (x < 0 || y < 0 || w < 8 || h < 8) return null;
    return { x, y, w, h };
  }

  /** 主体消除：逐帧按区域做时域中值背景重建，静止区域保留原始细节 */
  function runVideoObjectRemove() {
    const region = videoRegionInput();
    if (!region) return videoInputError('主体消除需要先框选区域：X/Y ≥ 0，宽高 ≥ 8 像素');
    return runVideoOp('objectRemove', '主体消除', { region });
  }

  /** 元素替换：框选区域贴入选中的图片，边缘羽化后逐帧合成 */
  function runVideoElementReplace() {
    const region = videoRegionInput();
    if (!region) return videoInputError('元素替换需要先框选区域：X/Y ≥ 0，宽高 ≥ 8 像素');
    const images = cv.nodes.filter((item) => item.type === 'image' && item.src);
    if (!images.length) return videoInputError('画布上没有可用的替换图片，先添加一张图片节点');
    openRefPicker('选择替换用的图片（贴进框选区域）', images.map((item, index) => ({
      kind: 'image',
      path: item.src,
      label: item.title || `图片节点 ${index + 1}`,
      node: item,
    })), (picked) => {
      const node = picked && picked.node;
      if (!node) return;
      void runVideoOp('elementReplace', '元素替换', { region, image: nodeFilePath(node) });
    });
  }

  /** 运动笔刷：选一张图片，按框选区域 + 方向 + 强度生成局部运动短视频（本机渲染） */
  function runVideoMotionBrush() {
    const region = videoRegionInput();
    if (!region) return videoInputError('运动笔刷需要先框选区域：X/Y ≥ 0，宽高 ≥ 8 像素');
    const images = cv.nodes.filter((item) => item.type === 'image' && item.src);
    if (!images.length) return videoInputError('画布上没有可用的图片节点');
    const dir = String(($('vdMotionDir') && $('vdMotionDir').value) || 'right');
    const dirs = {
      right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1],
      'up-right': [1, -1], 'up-left': [-1, -1], 'down-right': [1, 1], 'down-left': [-1, 1],
    };
    const [dx, dy] = dirs[dir] || dirs.right;
    const power = Math.max(2, Math.min(400, Number($('vdMotionPower') && $('vdMotionPower').value) || 28));
    const duration = Math.max(0.5, Math.min(20, Number($('vdMotionSec') && $('vdMotionSec').value) || 3));
    openRefPicker('选择要做局部运动的图片', images.map((item, index) => ({
      kind: 'image',
      path: item.src,
      label: item.title || `图片节点 ${index + 1}`,
      node: item,
    })), (picked) => {
      const node = picked && picked.node;
      if (!node) return;
      void runVideoOp('motionBrush', '运动笔刷', { region, motion: { dx, dy, power, duration }, file: nodeFilePath(node), sourceNode: node });
    });
  }

  /** 镜头控制：与服务商能力表保持一致（videoProviders.ts 的 CAMERA_SUPPORTED_PROVIDERS） */
  const CV_CAMERA_SUPPORT = { kling: true, ark: false, happywan: false };
  const CV_CAMERA_LABEL = {
    '': '无', push_in: '推近', pull_out: '拉远', pan_left: '左摇', pan_right: '右摇',
    tilt_up: '上摇', tilt_down: '下摇', orbit_left: '左环绕', orbit_right: '右环绕',
  };

  /** 生成请求里的镜头参数：不支持的服务商不下发，避免发出无效字段被后端忽略或报错 */
  function videoCameraParam(node, provider) {
    const type = String((node && node.cameraMove) || '');
    if (!type || !CV_CAMERA_SUPPORT[provider]) return undefined;
    return { type, strength: Math.max(1, Math.min(10, Math.round(Number(node.cameraStrength) || 5))) };
  }

  /** 把面板上的镜头运动写到当前视频节点，并说明该服务商是否真的接受这个参数 */
  function applyVideoCamera() {
    const node = currentVideoTarget();
    if (!node) return videoInputError('先选中一个视频节点');
    const move = String(($('vdCamMove') && $('vdCamMove').value) || '');
    const strength = Math.max(1, Math.min(10, Math.round(Number($('vdCamStrength') && $('vdCamStrength').value) || 5)));
    node.cameraMove = move;
    node.cameraStrength = strength;
    scheduleSave();
    const provider = String(node.provider || 'ark');
    if (!move) return videoStatus(`已清除镜头运动（${node.title || node.id}）`);
    if (!CV_CAMERA_SUPPORT[provider]) {
      return videoStatus(`已记录镜头运动「${CV_CAMERA_LABEL[move] || move}」，但当前服务商不支持该参数，生成时不会下发；可改选可灵后重新应用`);
    }
    return videoStatus(`已应用镜头运动「${CV_CAMERA_LABEL[move] || move}」强度 ${strength}，生成时会写入 camera_control`);
  }

  /** 抽一帧作为图生视频首帧：续写取末帧、重拍取首帧 */
  async function videoFrameAt(node, seconds) {
    const res = await api.videoOps({ id: projectId(), action: 'frameAt', file: nodeFilePath(node), start: Number(seconds.toFixed(3)) });
    if (!res || !res.ok || !res.path) throw new Error((res && res.error) || '抽帧失败');
    return res.path;
  }

  /** 用指定时间点的帧重新走图生视频，产出新视频节点 */
  async function regenerateFromFrame(node, seconds, title) {
    const provider = videoModelProvider(String(node.model || '').trim()) || 'ark';
    videoStatus(`${title}：正在从 ${seconds.toFixed(2)}s 取帧…`);
    const frame = await videoFrameAt(node, seconds);
    videoStatus(`${title}：已取帧，提交图生视频…`);
    const res = await api.videoGenerate({
      id: projectId(),
      nodeId: `${node.id}-regen-${Date.now()}`,
      provider,
      prompt: String(node.prompt || ''),
      ratio: node.ratio || '16:9',
      duration: node.duration || 5,
      resolution: node.resolution || '720p',
      model: String(node.model || '').trim() || undefined,
      mode: 'image',
      imageFile: frame,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '视频接口没有返回结果');
    addGeneratorResult(node, { type: 'video', path: res.path }, 0);
    videoStatus(`${title}完成：已用 ${seconds.toFixed(2)}s 的帧生成新片段`);
    toast(`${title}完成`);
  }

  /** 续写下一段：取原片段末帧作为首帧继续生成，衔接在原内容之后 */
  function runVideoContinue() {
    const node = currentVideoTarget();
    if (!node || videoRunning) return;
    videoRunning = true;
    const seconds = Math.max(0, (Number(node.duration) || 5) - 0.1);
    regenerateFromFrame(node, seconds, '续写下一段')
      .catch((err) => videoInputError('续写失败：' + (err && err.message ? err.message : String(err))))
      .finally(() => {
        videoRunning = false;
      });
  }

  /** 重拍本段：取原片段首帧按同一参数重新生成整段，用于镜头/动作不理想时重来 */
  function runVideoRetake() {
    const node = currentVideoTarget();
    if (!node || videoRunning) return;
    videoRunning = true;
    regenerateFromFrame(node, 0, '重拍本段')
      .catch((err) => videoInputError('重拍失败：' + (err && err.message ? err.message : String(err))))
      .finally(() => {
        videoRunning = false;
      });
  }

  /** 画布内音乐生成：直接走本机 ComfyUI 工作流，产物落成音频节点（不再强制跳到音频页） */
  function cvMusicWorkflow() {
    try {
      const raw = window.qfPrefs.get('cv.musicWorkflow');
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && parsed.text) return parsed;
    } catch {
      /* 本地缓存损坏时忽略，重新选择工作流 */
    }
    return null;
  }

  /** 音频产物落位：云端与 ComfyUI 两条路径共用同一套建节点动作 */
  async function addAudioNodeFromPath(filePath, title) {
    const spot = freeSpot(280, 132);
    const seconds = await probeAudioSeconds(filePath).catch(() => 0);
    addNode({
      id: uuid(),
      type: 'audio',
      title,
      src: filePath,
      duration: seconds || undefined,
      x: spot.x,
      y: spot.y,
      w: 280,
    });
    drawEdges();
    positionEditorCards();
    pushHistory();
    scheduleSave();
  }

  async function runCanvasMusicMake() {
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    const prompt = String(($('vdMusicPrompt') && $('vdMusicPrompt').value) || '').trim();
    if (!prompt) return videoInputError('先写一句音乐描述（风格 / 情绪 / 乐器 / 时长）');
    const button = $('vdRunMusicMake');
    if (button) button.disabled = true;
    try {
      // ① 云端优先：配了音乐槽位就直接走云端；云端失败不自动回落，避免把配置错误伪装成本机成功
      if (typeof api.audioGenerate === 'function') {
        videoStatus('已提交云端音乐接口，等待产出…');
        const cloud = await api.audioGenerate({ projectId: projectId(), prompt, kind: 'music' });
        if (cloud && cloud.ok && (cloud.path || cloud.raw)) {
          await addAudioNodeFromPath(cloud.path || cloud.raw, `音乐 · ${prompt.slice(0, 14)}`);
          videoStatus(`音乐已生成（云端${cloud.model ? ' ' + cloud.model : ''}）：${cloud.name || cloud.path}`);
          toast('音乐已生成');
          return;
        }
        const reason = String((cloud && cloud.error) || '云端接口没有返回结果');
        if (reason.indexOf('未配置') === -1) {
          videoStatus('云端生成失败：' + reason + '；可在设置里改用本机 ComfyUI 工作流');
          return;
        }
      }
      // ② 未配置云端：保持原有 ComfyUI 工作流路径
      videoStatus('已提交 ComfyUI 音乐工作流，等待产出…');
      let workflow = cvMusicWorkflow();
      if (!workflow) {
        const picked = await api.pickComfyWorkflow();
        if (!picked) return videoInputError('已取消：需要选择一个 ComfyUI 音乐工作流文件（会记住，下次不用再选）');
        if (!picked.text) return videoInputError('工作流文件为空：' + picked.name);
        workflow = { name: picked.name, text: picked.text };
        try {
          window.qfPrefs.set('cv.musicWorkflow', JSON.stringify(workflow));
        } catch {
          /* 配额不足就只在本次使用 */
        }
      }
      const res = await api.comfyRun({ projectId: projectId(), workflow: workflow.text, prompt });
      if (!res || !res.ok) return videoInputError((res && res.error) || 'ComfyUI 音乐生成失败');
      const item = (res.items || []).find((entry) => entry && entry.path);
      if (!item) return videoInputError('已提交任务，但 ComfyUI 没有返回文件路径');
      await addAudioNodeFromPath(item.path, `音乐 · ${prompt.slice(0, 14)}`);
      videoStatus(`音乐已生成并落成音频节点：${item.name || item.path}（工作流 ${workflow.name}）`);
      toast('音乐已生成');
    } finally {
      if (button) button.disabled = false;
    }
  }

  /** 深度动作捕捉（本地段）：DWPose 逐帧提骨架并落盘 skeleton.json，不下发服务商 */
  async function runVideoPoseExtract() {
    const node = currentVideoTarget();
    if (!node || videoRunning) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    videoRunning = true;
    videoStatus('正在逐帧提取骨架（YOLOX 检人 → DWPose 133 关键点）…');
    try {
      const res = await api.videoOps({ id: projectId(), action: 'poseExtract', file: nodeFilePath(node) });
      if (!res || !res.ok) return videoInputError((res && res.error) || '骨架提取失败');
      const info = res.pose || {};
      videoStatus(`骨架已落盘：${info.frames} 帧 / ${info.persons} 人次 / ${info.keypointCount} 关键点（后端 ${info.provider}）→ ${res.name}`);
      toast('骨架数据已生成');
    } finally {
      videoRunning = false;
    }
  }

  /** AI 超分：Real-ESRGAN 分块推理；权重缺失时主进程自动回退插值并在结果里标记 fallback */
  function runVideoUpscaleAI() {
    const factor = Number(($('vdUpscaleFactor') && $('vdUpscaleFactor').value) || 4) === 2 ? 2 : 4;
    return runVideoOp('upscaleAI', `AI 超分 ${factor}×`, { factor });
  }

  /** 发丝级抠像：RMBG-1.4 逐帧出 alpha，输出带 Alpha 的 ProRes 4444（权重缺失时给放置指引） */
  function runVideoMatteAI() {
    return runVideoOp('matteAI', '发丝级抠像');
  }

  function runVideoUpscale() {
    const factor = Number($('vdUpFactor').value);
    if (factor !== 2 && factor !== 4) return videoInputError('请选择放大倍数（2× / 4×）');
    const sharpen = Number($('vdUpSharpen').value);
    if (![0, 0.6, 1.2].includes(sharpen)) return videoInputError('请选择锐化强度');
    return runLocalOp('upscale', '超分 ' + factor + '×', { factor, sharpen });
  }

  /** 视频抠像：CHROMAKEY 抠掉纯色背景，输出容器与像素格式如实回报 */
  function runVideoChroma() {
    const color = ($('vdChromaColor').value || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return videoInputError('键色需为 #RRGGBB');
    const similarity = Number($('vdChromaSim').value);
    const blend = Number($('vdChromaBlend').value);
    if (!Number.isFinite(similarity) || similarity <= 0 || similarity > 1) return videoInputError('相似度需在 0.01–1 之间');
    if (!Number.isFinite(blend) || blend < 0 || blend > 1) return videoInputError('混合度需在 0–1 之间');
    return runLocalOp('chroma', '抠像 色键', { color, similarity, blend });
  }

  /** 创意片头标题卡：本地 Canvas 画渐变背景 + 片名 + 副标题，返回 PNG dataURL */
  function renderCardPng(title, subtitle, theme, ratio) {
    const [w, h] = ratio === '9:16' ? [1080, 1920] : ratio === '1:1' ? [1080, 1080] : [1920, 1080];
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const palettes = {
      dark: ['#0b1020', '#1d2a4a', '#7ea6ff'],
      neon: ['#12001f', '#3a0b57', '#ff3fa4'],
      paper: ['#f6f1e7', '#e6dbc6', '#8a7458'],
    };
    const [start, mid, accent] = palettes[theme] || palettes.dark;
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, start);
    bg.addColorStop(0.6, mid);
    bg.addColorStop(1, start);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    // 顶部斜向光带：霓虹更亮，纸感更淡
    const glow = ctx.createLinearGradient(0, 0, w, h * 0.6);
    glow.addColorStop(0, theme === 'paper' ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.10)');
    glow.addColorStop(0.5, 'rgba(255,255,255,0)');
    glow.addColorStop(1, theme === 'neon' ? 'rgba(255,63,164,0.28)' : 'rgba(255,255,255,0.05)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textColor = theme === 'paper' ? '#2b2318' : '#f5f7ff';
    // 片名：按可用宽度自动缩字号，最多保持两行高度
    const maxWidth = w * 0.8;
    let titleSize = Math.round(h * 0.11);
    do {
      ctx.font = `bold ${titleSize}px "Microsoft YaHei","PingFang SC",sans-serif`;
      if (ctx.measureText(title).width <= maxWidth) break;
      titleSize -= 4;
    } while (titleSize > 28);
    const titleY = subtitle ? h * 0.46 : h * 0.5;
    ctx.fillStyle = textColor;
    ctx.fillText(title, w / 2, titleY);
    // 片名上方装饰线
    ctx.fillStyle = accent;
    const barW = Math.min(w * 0.18, 220);
    ctx.fillRect(w / 2 - barW / 2, titleY - titleSize * 1.15, barW, Math.max(6, Math.round(h * 0.008)));
    if (subtitle) {
      const subSize = Math.round(h * 0.042);
      ctx.font = `${subSize}px "Microsoft YaHei","PingFang SC",sans-serif`;
      ctx.fillStyle = theme === 'paper' ? 'rgba(43,35,24,0.78)' : 'rgba(245,247,255,0.82)';
      ctx.fillText(subtitle, w / 2, titleY + titleSize * 0.95);
    }
    return canvas.toDataURL('image/png');
  }

  /** 创意片头（本地）：标题卡 PNG → ffmpeg 定格 + 淡入淡出，落成新视频节点 */
  async function runVideoCard() {
    if (videoRunning) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    const title = $('vdCardTitle').value.trim();
    if (!title) return videoInputError('片名不能为空');
    const subtitle = $('vdCardSub').value.trim();
    const theme = $('vdCardTheme').value;
    const ratio = $('vdCardRatio').value;
    const duration = Number($('vdCardDuration').value);
    if (!['dark', 'neon', 'paper'].includes(theme)) return videoInputError('请选择片头主题');
    if (!['16:9', '9:16', '1:1'].includes(ratio)) return videoInputError('请选择片头比例');
    if (![3, 5, 8].includes(duration)) return videoInputError('请选择片头时长（3 / 5 / 8 秒）');
    videoRunning = true;
    updateVideoRunButtons();
    $('vdStatus').textContent = '本地渲染片头中…';
    try {
      const dataUrl = renderCardPng(title, subtitle, theme, ratio);
      const res = await api.mediaCard({ id: projectId(), dataUrl, duration, fade: Math.min(1, duration / 6) });
      if (!res || !res.ok) throw new Error((res && res.error) || '片头生成失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'video',
        title: `创意片头 · ${title}`,
        src: res.path,
        x: Math.round(base.x - 160),
        y: Math.round(base.y - 100),
        w: 320,
      });
      if (!created) throw new Error('片头已生成，但画布节点已达上限，未加入画布');
      refreshVideoSecondList();
      const themeLabel = { dark: '深色渐变', neon: '霓虹', paper: '米白纸感' }[theme];
      $('vdStatus').textContent = `已完成，已生成视频节点（${ratio} · ${duration}s · ${themeLabel}）`;
    } catch (err) {
      $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      videoRunning = false;
      updateVideoRunButtons();
    }
  }

  function runAudioSpeed() {
    const factor = Number($('vdAudioFactor').value);
    if (CV_AUDIO_FACTORS.indexOf(factor) < 0) return videoInputError('请选择有效音频倍速（0.5 / 0.75 / 1.25 / 1.5 / 2.0）');
    return runLocalOp('audioSpeed', '变速 ' + factor + '×', { factor });
  }

  function runAudioTrim() {
    const startText = $('vdSplitStart').value.trim();
    const endText = $('vdSplitEnd').value.trim();
    const start = Number(startText);
    const end = Number(endText);
    if (!startText || !Number.isFinite(start) || start < 0) return videoInputError('切分开始秒需为大于或等于 0 的数字');
    if (!endText || !Number.isFinite(end) || end <= start) return videoInputError('切分结束秒需为数字，且必须大于开始秒');
    return runLocalOp('audioTrim', '切分 ' + start + '–' + end + 's', { start, end });
  }

  /* ── 音频：波形选区 + 静音切点预览微调 ── */
  let audioCuts = [];
  let audioCutDefaults = [];
  let audioCutDuration = 0;
  let waveData = null;
  let waveSel = { start: 0, end: 0 };
  let waveDragFrom = null;

  /** 画布内联媒体元素（视频 / 音频各一个） */
  function nodeMediaEl(node) {
    if (!node) return null;
    const sel = node.type === 'audio' ? 'audio' : 'video';
    const el = document.querySelector(`.cv-node[data-id="${node.id}"] ${sel}`);
    return el || null;
  }

  /** 内联播放器跳到指定秒并暂停，用于镜头跳转 */
  function seekNodeMedia(node, time) {
    const media = nodeMediaEl(node);
    if (!media) {
      toast('节点播放器还没准备好，请先在画布上点一下该节点');
      return false;
    }
    const dur = Number.isFinite(media.duration) ? media.duration : 0;
    media.pause();
    media.currentTime = Math.max(0, dur ? Math.min(dur, time) : time);
    return true;
  }

  /** 内联播放器跳到指定秒；给 end 时播到该点自动停，便于试听选区 */
  function playNodeMedia(node, from, end) {
    const media = nodeMediaEl(node);
    if (!media) {
      toast('节点播放器还没准备好，请先在画布上点一下该节点');
      return false;
    }
    const dur = Number.isFinite(media.duration) ? media.duration : 0;
    const at = Math.max(0, dur ? Math.min(dur, from) : from);
    try {
      media.currentTime = at;
    } catch {
      return false;
    }
    if (end && end > at) {
      media.ontimeupdate = () => {
        if (media.currentTime >= end || media.paused) {
          media.pause();
          media.ontimeupdate = null;
        }
      };
    }
    void media.play();
    return true;
  }

  function resetAudioCuts() {
    audioCuts = [];
    audioCutDefaults = [];
    audioCutDuration = 0;
    renderAudioCuts();
  }

  /** 渲染切点列表：时间可输入、±0.1s 微调、试听、删除 */
  function renderAudioCuts() {
    const box = $('vdCutList');
    if (!box) return;
    box.textContent = '';
    if ($('vdCutApply')) $('vdCutApply').disabled = !audioCuts.length;
    if ($('vdCutReset')) $('vdCutReset').disabled = !audioCutDefaults.length;
    audioCuts.forEach((cut, index) => {
      const row = document.createElement('div');
      row.className = 'cv-cut-row';
      row.dataset.cut = String(index);
      const no = document.createElement('span');
      no.className = 'cv-cut-no';
      no.textContent = '#' + (index + 1);
      const input = document.createElement('input');
      input.className = 'mini-input cv-cut-time';
      input.type = 'number';
      input.min = '0';
      input.step = '0.1';
      input.value = Number(cut.time).toFixed(2);
      input.setAttribute('aria-label', `第 ${index + 1} 个切点秒`);
      input.onchange = () => {
        const value = Number(input.value);
        const limit = audioCutDuration || 0;
        if (!Number.isFinite(value) || value <= 0 || (limit && value >= limit)) {
          $('vdStatus').textContent = `提示：切点需在 0 至 ${(limit || 0).toFixed(2)} 秒之间`;
          input.value = Number(cut.time).toFixed(2);
          return;
        }
        cut.time = Number(value.toFixed(3));
        input.value = cut.time.toFixed(2);
        $('vdStatus').textContent = `第 ${index + 1} 个切点已改为 ${cut.time.toFixed(2)}s`;
        drawWaveform();
      };
      const db = document.createElement('span');
      db.className = 'cv-cut-db';
      db.textContent = cut.text
        ? `台词「${cut.text}」`
        : cut.before === null || cut.before === undefined
          ? '能量待测'
          : `前 ${Number(cut.before).toFixed(0)}dB / 后 ${Number(cut.after).toFixed(0)}dB`;
      const ops = document.createElement('span');
      ops.className = 'cv-cut-ops';
      const mkBtn = (text, title, handler) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cv-cut-btn';
        btn.textContent = text;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.onclick = handler;
        return btn;
      };
      ops.append(
        mkBtn('−0.1', '切点提前 0.1 秒', () => nudgeCut(index, -0.1)),
        mkBtn('+0.1', '切点推后 0.1 秒', () => nudgeCut(index, 0.1)),
        mkBtn('试听', '跳到该切点试听', () => {
          const node = currentAudioTarget();
          if (!node) return;
          if (playNodeMedia(node, Math.max(0, cut.time - 0.3), cut.time + 1.2)) {
            $('vdStatus').textContent = `试听第 ${index + 1} 个切点（${cut.time.toFixed(2)}s）`;
          }
        }),
        mkBtn('删除', '删除该切点', () => {
          audioCuts.splice(index, 1);
          renderAudioCuts();
          drawWaveform();
          $('vdStatus').textContent = `已删除第 ${index + 1} 个切点，剩余 ${audioCuts.length} 个`;
        }),
      );
      row.append(no, input, db, ops);
      box.appendChild(row);
    });
  }

  /** ±0.1s 微调切点，越界时夹到可用范围 */
  function nudgeCut(index, delta) {
    const cut = audioCuts[index];
    if (!cut) return;
    const limit = audioCutDuration || 0;
    const next = Math.min((limit ? limit - 0.05 : cut.time + delta), Math.max(0.05, cut.time + delta));
    cut.time = Number(next.toFixed(3));
    renderAudioCuts();
    drawWaveform();
    $('vdStatus').textContent = `第 ${index + 1} 个切点已微调为 ${cut.time.toFixed(2)}s`;
  }

  /** 恢复检测到的默认切点 */
  function restoreAudioCuts() {
    if (!audioCutDefaults.length) return videoInputError('还没有检测结果，先点「检测切点」');
    audioCuts = audioCutDefaults.map((cut) => Object.assign({}, cut));
    renderAudioCuts();
    drawWaveform();
    $('vdStatus').textContent = `已恢复默认切点（${audioCuts.length} 个）`;
  }

  /** 静音切点检测：只拿切点与前后能量，不落盘 */
  async function runAudioSmart() {
    const noise = Number($('vdSilenceDb').value);
    const minSilence = Number($('vdSilenceMin').value);
    if (!Number.isFinite(noise) || noise > -10 || noise < -60) return videoInputError('静音阈值需在 -60 至 -10 dB 之间');
    if (!Number.isFinite(minSilence) || minSilence < 0.1 || minSilence > 5) return videoInputError('最短静音需在 0.1 至 5 秒之间');
    const node = currentAudioTarget();
    if (!node) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    $('vdCutDetect').disabled = true;
    $('vdStatus').textContent = '正在检测静音切点…';
    try {
      const res = await api.audioCutDetect({ id: projectId(), file: nodeFilePath(node), noise, minSilence });
      if (!res || !res.ok) throw new Error((res && res.error) || '静音检测失败');
      audioCutDuration = Number(res.duration) || 0;
      audioCuts = (res.cuts || []).map((cut) => ({
        time: Number(cut.time),
        before: cut.before === null || cut.before === undefined ? null : Number(cut.before),
        after: cut.after === null || cut.after === undefined ? null : Number(cut.after),
        from: Number(cut.from),
        to: Number(cut.to),
      }));
      audioCutDefaults = audioCuts.map((cut) => Object.assign({}, cut));
      renderAudioCuts();
      drawWaveform();
      $('vdStatus').textContent = `检测到 ${audioCuts.length} 个切点（总时长 ${audioCutDuration.toFixed(2)}s），可逐点微调后按切点切分`;
    } catch (err) {
      resetAudioCuts();
      $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      $('vdCutDetect').disabled = false;
    }
  }

  /** 智能切分（台词边界）：本地 faster-whisper 识别每句起止，句首即切点，复用同一份预览与确认流程 */
  async function runAudioSpeech() {
    const node = currentAudioTarget();
    if (!node) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    if (!audioCutDuration) {
      const dur = Number(node.seconds) || 0;
      if (dur > 0) audioCutDuration = dur;
    }
    $('vdCutSpeech').disabled = true;
    $('vdStatus').textContent = '正在本地识别台词（faster-whisper）…';
    try {
      const res = await api.audioSpeechCuts({ id: projectId(), file: nodeFilePath(node) });
      if (!res || !res.ok) throw new Error((res && res.error) || '台词切分失败');
      audioCutDuration = Number(res.duration) || audioCutDuration;
      audioCuts = (res.cuts || []).map((cut) => ({
        time: Number(cut.time),
        before: null,
        after: null,
        from: 0,
        to: 0,
        text: String(cut.text || ''),
      }));
      audioCutDefaults = audioCuts.map((cut) => Object.assign({}, cut));
      renderAudioCuts();
      drawWaveform();
      $('vdStatus').textContent = `识别到 ${(res.segments || []).length} 句台词，给出 ${audioCuts.length} 个句间切点（本地 faster-whisper），可逐点微调后按切点切分`;
    } catch (err) {
      resetAudioCuts();
      $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      $('vdCutSpeech').disabled = false;
    }
  }

  /** 按预览确认的切点切分：切点原样回传主进程，不再重新检测 */
  async function applyAudioCuts() {
    if (videoRunning) return;
    const node = currentAudioTarget();
    if (!node) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    if (!audioCuts.length) return videoInputError('先检测或补上至少 1 个切点');
    const cuts = audioCuts.map((cut) => Number(cut.time)).sort((a, b) => a - b);
    videoRunning = true;
    updateVideoRunButtons();
    $('vdStatus').textContent = '正在按预览切点切分…';
    try {
      const res = await api.audioSplitAt({ id: projectId(), file: nodeFilePath(node), cuts });
      if (!res || !res.ok) throw new Error((res && res.error) || '按切点切分失败');
      const items = Array.isArray(res.items) ? res.items : [];
      let created = 0;
      items.forEach((item, index) => {
        if (addLocalResultNode(item, `切点切分 ${index + 1}`, 'audio', index)) created += 1;
      });
      if (!created) throw new Error('切分完成但画布节点已达上限，未加入画布');
      const total = items.reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
      $('vdStatus').textContent = `已按 ${cuts.length} 个切点切成 ${items.length} 段，合计 ${total.toFixed(2)}s（与预览切点一致）`;
    } catch (err) {
      $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      videoRunning = false;
      updateVideoRunButtons();
    }
  }

  /** 载入波形峰值：按画布宽度抽桶，长音频也不卡 UI */
  async function loadWaveform(silent) {
    const node = currentAudioTarget();
    if (!node) return;
    if (!projectId()) return videoInputError('先打开或新建一个项目');
    const canvas = $('vdWave');
    const width = Math.max(240, Math.round((canvas && canvas.clientWidth) || 480));
    $('vdWaveInfo').textContent = '波形载入中…';
    try {
      const res = await api.audioWaveform({ id: projectId(), file: nodeFilePath(node), peaks: width });
      if (!res || !res.ok) throw new Error((res && res.error) || '波形解析失败');
      waveData = { peaks: Array.isArray(res.peaks) ? res.peaks : [], duration: Number(res.duration) || 0 };
      waveSel = { start: 0, end: waveData.duration };
      syncWaveInputs();
      drawWaveform();
      $('vdWaveInfo').textContent = `${waveData.duration.toFixed(2)}s · ${waveData.peaks.length} 点峰值`;
    } catch (err) {
      waveData = null;
      drawWaveform();
      $('vdWaveInfo').textContent = '';
      if (!silent) $('vdStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    }
  }

  function syncWaveInputs() {
    if (!$('vdSplitStart') || !$('vdSplitEnd')) return;
    $('vdSplitStart').value = waveSel.start.toFixed(2);
    $('vdSplitEnd').value = waveSel.end.toFixed(2);
    $('vdWaveRange').textContent = waveSel.end > waveSel.start
      ? `选区 ${waveSel.start.toFixed(2)}s – ${waveSel.end.toFixed(2)}s（时长 ${(waveSel.end - waveSel.start).toFixed(2)}s）`
      : '在波形上拖动选择起止';
  }

  /** 画波形：选区底色 + 峰值柱 + 切点标记 */
  function drawWaveform() {
    const canvas = $('vdWave');
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(120, Math.round(canvas.clientWidth || 480));
    const h = Math.max(48, Math.round(canvas.clientHeight || 88));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,.03)';
    ctx.fillRect(0, 0, w, h);
    const dur = waveData ? waveData.duration : 0;
    if (!dur || !waveData.peaks.length) {
      ctx.fillStyle = 'rgba(255,255,255,.32)';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('点「载入波形」解析当前音频', 10, h / 2 + 4);
      return;
    }
    const x0 = (waveSel.start / dur) * w;
    const x1 = (waveSel.end / dur) * w;
    ctx.fillStyle = 'rgba(201,169,78,.16)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    const mid = h / 2;
    const barW = w / waveData.peaks.length;
    ctx.fillStyle = 'rgba(201,169,78,.82)';
    waveData.peaks.forEach((peak, index) => {
      const bh = Math.max(1, (Number(peak) || 0) * (h - 10) / 2);
      ctx.fillRect(index * barW, mid - bh, Math.max(1, barW * 0.8), bh * 2);
    });
    ctx.strokeStyle = 'rgba(230,201,138,.85)';
    ctx.lineWidth = 1;
    [x0, x1].forEach((x) => {
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
      ctx.stroke();
    });
    ctx.strokeStyle = 'rgba(120,190,255,.75)';
    audioCuts.forEach((cut) => {
      const cx = (Math.max(0, Math.min(dur, cut.time)) / dur) * w;
      ctx.beginPath();
      ctx.moveTo(cx + 0.5, 0);
      ctx.lineTo(cx + 0.5, h);
      ctx.stroke();
    });
  }

  /** 屏幕坐标 → 秒 */
  function waveTimeAt(clientX) {
    const canvas = $('vdWave');
    const dur = waveData ? waveData.duration : 0;
    if (!canvas || !dur) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return Number((ratio * dur).toFixed(3));
  }

  /** 波形拖拽选区：按下起点、拖动改终点、松手定稿 */
  function bindWaveform() {
    const canvas = $('vdWave');
    if (!canvas) return;
    canvas.addEventListener('mousedown', (event) => {
      if (!waveData) return;
      event.preventDefault();
      waveDragFrom = waveTimeAt(event.clientX);
      waveSel = { start: waveDragFrom, end: waveDragFrom };
      syncWaveInputs();
      drawWaveform();
    });
    window.addEventListener('mousemove', (event) => {
      if (waveDragFrom === null || !waveData) return;
      const at = waveTimeAt(event.clientX);
      waveSel = { start: Math.min(waveDragFrom, at), end: Math.max(waveDragFrom, at) };
      syncWaveInputs();
      drawWaveform();
    });
    window.addEventListener('mouseup', () => {
      if (waveDragFrom === null) return;
      waveDragFrom = null;
      // 单击（几乎没拖动）视为从该点选到结尾，避免选不出可用区间
      if (waveSel.end - waveSel.start < 0.1) {
        const start = waveSel.start;
        waveSel = { start, end: Math.min(waveData.duration, start + 0.1) };
      }
      syncWaveInputs();
      drawWaveform();
    });
  }

  function previewWaveSelection() {
    const node = currentAudioTarget();
    if (!node) return;
    if (!waveData) return videoInputError('先点「载入波形」再试听选区');
    if (waveSel.end <= waveSel.start) return videoInputError('选区为空，先在波形上拖动选择起止');
    if (playNodeMedia(node, waveSel.start, waveSel.end)) {
      $('vdStatus').textContent = `试听选区 ${waveSel.start.toFixed(2)}–${waveSel.end.toFixed(2)}s`;
    }
  }

  /* ── 逐帧拉片：场景切分出镜头表，可跳转与截首帧 ── */
  let shotsTarget = null;

  function openShots() {
    const picked = cv.nodes.filter((node) => node.type === 'video' && node.src && cv.sel.has(node.id));
    if (picked.length === 1) shotsTarget = picked[0];
    if (shotsTarget && cv.nodes.indexOf(shotsTarget) < 0) shotsTarget = null;
    $('shTarget').textContent = shotsTarget ? '· ' + (shotsTarget.title || '视频') : '· 未选中视频';
    const saved = shotsTarget && shotsTarget.shots;
    if (saved && Number(saved.threshold) > 0) $('shThreshold').value = String(saved.threshold);
    closeOtherPanels('cvShotsPanel');
    $('cvShotsPanel').classList.add('show');
    renderShots();
    if (!shotsTarget) {
      $('shStatus').textContent = '提示：先选中一个视频节点，再点「检测镜头」';
    } else if (!saved || !Array.isArray(saved.list) || !saved.list.length) {
      $('shStatus').textContent = '';
    }
  }

  /** 镜头表渲染：序号 / 起止 / 时长 + 跳转与截首帧 */
  function renderShots() {
    const box = $('shList');
    if (!box) return;
    box.textContent = '';
    const saved = shotsTarget && shotsTarget.shots;
    const list = saved && Array.isArray(saved.list) ? saved.list : [];
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-shot-empty';
      empty.textContent = shotsTarget ? '还没有镜头表，点「检测镜头」开始拉片' : '先选中一个视频节点';
      box.appendChild(empty);
      return;
    }
    list.forEach((shot) => {
      const row = document.createElement('div');
      row.className = 'cv-shot-row';
      row.dataset.shot = String(shot.index);
      const no = document.createElement('span');
      no.className = 'cv-shot-no';
      no.textContent = '#' + shot.index;
      const time = document.createElement('span');
      time.className = 'cv-shot-time';
      time.textContent = `${Number(shot.start).toFixed(2)}–${Number(shot.end).toFixed(2)}s`;
      const dur = document.createElement('span');
      dur.className = 'cv-shot-dur';
      dur.textContent = Number(shot.duration).toFixed(2) + 's';
      const ops = document.createElement('span');
      ops.className = 'cv-shot-ops';
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'cv-shot-btn';
      jump.textContent = '跳转';
      jump.title = `跳到第 ${shot.index} 镜起点`;
      jump.setAttribute('aria-label', jump.title);
      jump.onclick = () => {
        if (!shotsTarget) return;
        if (!seekNodeMedia(shotsTarget, Number(shot.start))) return;
        box.querySelectorAll('.cv-shot-row.on').forEach((el) => el.classList.remove('on'));
        row.classList.add('on');
        $('shStatus').textContent = `已跳到第 ${shot.index} 镜 ${Number(shot.start).toFixed(2)}s`;
      };
      const frame = document.createElement('button');
      frame.type = 'button';
      frame.className = 'cv-shot-btn';
      frame.textContent = '截首帧';
      frame.title = `截取第 ${shot.index} 镜首帧为新图片节点`;
      frame.setAttribute('aria-label', frame.title);
      frame.onclick = () => captureShotFrame(shot);
      ops.append(jump, frame);
      row.append(no, time, dur, ops);
      box.appendChild(row);
    });
  }

  /** 检测镜头：写回节点 shots 字段并持久化 */
  async function runShotsDetect() {
    if (!projectId()) return toast('先打开或新建一个项目');
    const node = shotsTarget;
    if (!node || cv.nodes.indexOf(node) < 0) {
      $('shStatus').textContent = '提示：先选中一个视频节点，再点「检测镜头」';
      return;
    }
    const threshold = Number($('shThreshold').value);
    if (!Number.isFinite(threshold) || threshold < 0.1 || threshold > 0.9) {
      $('shStatus').textContent = '提示：镜头阈值需在 0.1 至 0.9 之间';
      return;
    }
    $('shDetect').disabled = true;
    $('shStatus').textContent = '正在做镜头切分…';
    try {
      const res = await api.mediaShots({ id: projectId(), file: nodeFilePath(node), threshold });
      if (!res || !res.ok) throw new Error((res && res.error) || '镜头检测失败');
      const list = Array.isArray(res.shots) ? res.shots : [];
      node.shots = { threshold: Number(res.threshold) || threshold, duration: Number(res.duration) || 0, updatedAt: Date.now(), list };
      pushHistory();
      scheduleSave();
      renderShots();
      $('shStatus').textContent = res.boundaries > 0
        ? `检测到 ${res.boundaries} 个镜头边界，共 ${list.length} 个镜头（总时长 ${Number(res.duration).toFixed(2)}s）`
        : `未检测到镜头切换，整段视为 1 个镜头（${Number(res.duration).toFixed(2)}s）`;
    } catch (err) {
      $('shStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      $('shDetect').disabled = false;
    }
  }

  /** 镜头首帧 → 新图片节点 */
  async function captureShotFrame(shot) {
    const node = shotsTarget;
    if (!node) return;
    if (!projectId()) return toast('先打开或新建一个项目');
    $('shStatus').textContent = `正在截取第 ${shot.index} 镜首帧…`;
    try {
      const res = await api.mediaFrame({ id: projectId(), file: nodeFilePath(node), at: Number(shot.start) });
      if (!res || !res.ok) throw new Error((res && res.error) || '截图失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: `镜头 ${shot.index} 首帧 · ${node.title || '视频'}`,
        src: res.path,
        x: Math.round(base.x - 140 + (Number(shot.index) - 1) * 300),
        y: Math.round(base.y + 140),
        w: 280,
      });
      if (!created) throw new Error('结果文件已生成，但画布节点已达上限，未加入画布');
      $('shStatus').textContent = `第 ${shot.index} 镜首帧已落成图片节点（${Number(shot.start).toFixed(2)}s）`;
    } catch (err) {
      $('shStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    }
  }


  /* ── 变换工具：本地 Canvas 裁剪 / 旋转 / 翻转 / 缩放 ── */
  let tfTargetNode = null;
  let stTargets = [];

  function closeOtherPanels(except) {
    ['cvExportPanel', 'cvBatchPanel', 'cvComfyPanel', 'cvImagePanel', 'cvCloudPanel', 'cvCloudVideoPanel', 'cvTransformPanel', 'cvStitchPanel', 'cvPanoPanel', 'cvRetouchPanel', 'cvStoryPanel', 'cvGroupPanel', 'cvVersionPanel', 'cvVideoPanel', 'cvShotsPanel', 'cvSettingsPanel', 'cvShortcutsPanel', 'cvLayersPanel', 'cvAllFeaturesPanel', 'cvAssetSquarePanel', 'cvPublishPanel', 'cvGridPanel', 'cvAllCanvasPanel', 'cvConfirmPanel', 'cvCharPanel', 'cvScriptSetPanel', 'cvToolboxPanel', 'cvDirectorPanel', 'cvTtsPanel']
      .forEach((id) => {
        if (id !== except) $(id).classList.remove('show');
      });
  }

  function loadLocalImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片读取失败，请确认素材文件还在'));
      img.src = url;
    });
  }

  function toDataUrlSafe(canvas) {
    try {
      return canvas.toDataURL('image/png');
    } catch (err) {
      throw new Error('浏览器阻止读取本地图片像素（画布被判为跨域来源），请重新导入该图片后再试');
    }
  }

  /** 居中裁剪到指定比例；free 表示不裁剪 */
  function ratioCrop(width, height, ratio) {
    const full = { x: 0, y: 0, w: width, h: height };
    if (!ratio || ratio === 'free') return full;
    const [rw, rh] = String(ratio).split(':').map(Number);
    if (!rw || !rh) return full;
    const target = rw / rh;
    const current = width / height;
    if (Math.abs(current - target) < 0.002) return full;
    if (current > target) {
      const w = Math.round(height * target);
      return { x: Math.round((width - w) / 2), y: 0, w, h: height };
    }
    const h = Math.round(width / target);
    return { x: 0, y: Math.round((height - h) / 2), w: width, h };
  }

  function openTransform() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    if (cv.sel.size !== 1 || pics.length !== 1) return toast('先选中一张有图的图片节点');
    tfTargetNode = pics[0];
    $('tfTarget').textContent = '· ' + (tfTargetNode.title || '图片');
    $('tfStatus').textContent = '';
    closeOtherPanels('cvTransformPanel');
    $('cvTransformPanel').classList.add('show');
  }

  async function applyTransform() {
    const node = tfTargetNode;
    if (!node || !node.src || cv.nodes.indexOf(node) < 0) return toast('先选中一张有图的图片节点');
    $('tfApply').disabled = true;
    $('tfStatus').textContent = '正在本地渲染…';
    try {
      const img = await loadLocalImage(node.src);
      const crop = ratioCrop(img.naturalWidth, img.naturalHeight, $('tfRatio').value);
      const rotateMode = $('tfRotate').value;
      let angle = Number(rotateMode) || 0;
      if (rotateMode === 'custom') angle = Math.min(45, Math.max(-45, Number($('tfAngle').value) || 0));
      const flipH = $('tfFlipH').checked;
      const flipV = $('tfFlipV').checked;
      const rad = (angle * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const boundW = Math.max(1, crop.w * cos + crop.h * sin);
      const boundH = Math.max(1, crop.w * sin + crop.h * cos);
      const widthText = ($('tfWidth').value || '').trim();
      const widthNum = Number(widthText);
      const percent = Math.min(400, Math.max(10, Number($('tfScale').value) || 100));
      const scale = widthText && Number.isFinite(widthNum) && widthNum > 0 ? widthNum / boundW : percent / 100;
      const outW = Math.max(1, Math.round(boundW * scale));
      const outH = Math.max(1, Math.round(boundH * scale));
      if (outW * outH > 40000000) throw new Error(`输出尺寸 ${outW}×${outH} 过大，请降低缩放比例`);
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.translate(outW / 2, outH / 2);
      ctx.rotate(rad);
      ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      ctx.drawImage(
        img,
        crop.x, crop.y, crop.w, crop.h,
        (-crop.w * scale) / 2, (-crop.h * scale) / 2, crop.w * scale, crop.h * scale,
      );
      const dataUrl = toDataUrlSafe(canvas);
      if (dataUrl.length * 0.75 > 30 * 1024 * 1024) throw new Error('结果超过 30MB 限制，请降低缩放比例');
      const res = await api.canvasSaveDataUrl(projectId(), 'transform', dataUrl);
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: '变换 · ' + (node.title || '图片'),
        src: assetBase() ? assetBase() + res.name : res.path,
        x: Math.round(base.x + 40),
        y: Math.round(base.y + 40),
        w: 280,
      });
      if (!created) throw new Error('画布节点已达上限，结果文件已保存但未加入画布');
      $('tfStatus').textContent = `✓ 已生成 ${outW}×${outH} PNG（${Math.round(res.bytes / 1024)} KB），原节点保留`;
      toast('已生成变换结果');
    } catch (err) {
      $('tfStatus').textContent = '✗ ' + (err && err.message ? err.message : String(err));
    } finally {
      $('tfApply').disabled = false;
    }
  }

  /* ── 宫格拼接：多选图片 → 一张网格图 ── */
  function openStitch() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    if (pics.length < 2) return toast('先选中至少两张图片节点');
    stTargets = pics;
    $('stTarget').textContent = `· 已选 ${pics.length} 张`;
    $('stStatus').textContent = '';
    closeOtherPanels('cvStitchPanel');
    $('cvStitchPanel').classList.add('show');
  }

  function fitCanvasText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxWidth) out = out.slice(0, -1);
    return out + '…';
  }

  async function applyStitch() {
    const pics = stTargets.filter((node) => cv.nodes.indexOf(node) >= 0 && node.src);
    if (pics.length < 2) {
      toast('先选中至少两张图片节点');
      return false;
    }
    $('stApply').disabled = true;
    $('stStatus').textContent = '正在本地拼接…';
    try {
      const images = await Promise.all(pics.map((node) => loadLocalImage(node.src)));
      const cols = Math.min(5, Math.max(2, Math.round(Number($('stCols').value) || 3)));
      const gap = Math.min(40, Math.max(0, Math.round(Number($('stGap').value) || 0)));
      const bg = $('stBg').value;
      const drawLabel = $('stLabel').checked;
      const cellW = Math.min(1600, Math.max(1, Math.max(...images.map((img) => img.naturalWidth || 1))));
      const rows = Math.ceil(images.length / cols);
      const cells = images.map((img, index) => {
        const k = cellW / (img.naturalWidth || 1);
        return { img, index, w: cellW, h: Math.max(1, Math.round((img.naturalHeight || 1) * k)) };
      });
      const rowHeights = [];
      for (let r = 0; r < rows; r++) {
        rowHeights.push(Math.max(1, ...cells.slice(r * cols, r * cols + cols).map((cell) => cell.h)));
      }
      const totalW = cols * cellW + gap * (cols + 1);
      const totalH = rowHeights.reduce((sum, h) => sum + h, 0) + gap * (rows + 1);
      if (totalW * totalH > 60000000) throw new Error(`输出尺寸 ${totalW}×${totalH} 过大，请减少图片或列数`);
      const canvas = document.createElement('canvas');
      canvas.width = totalW;
      canvas.height = totalH;
      const ctx = canvas.getContext('2d');
      if (bg !== 'transparent') {
        ctx.fillStyle = bg === 'black' ? '#000000' : '#ffffff';
        ctx.fillRect(0, 0, totalW, totalH);
      }
      ctx.imageSmoothingQuality = 'high';
      let cursorY = gap;
      for (let r = 0; r < rows; r++) {
        const rowH = rowHeights[r];
        for (let c = 0; c < cols; c++) {
          const cell = cells[r * cols + c];
          if (!cell) continue;
          const x = gap + c * (cellW + gap);
          const drawY = cursorY + Math.round((rowH - cell.h) / 2);
          ctx.drawImage(cell.img, x, drawY, cell.w, cell.h);
          if (drawLabel) {
            const node = pics[cell.index];
            ctx.font = '600 13px "Microsoft YaHei",system-ui,sans-serif';
            const text = fitCanvasText(
              ctx,
              `${cell.index + 1}. ${node.title || refFileName({ path: node.src, label: '图片' })}`,
              cellW - 18,
            );
            ctx.fillStyle = 'rgba(0,0,0,.62)';
            ctx.fillRect(x + 3, drawY + 3, Math.min(cellW - 6, ctx.measureText(text).width + 12), 20);
            ctx.fillStyle = '#ffffff';
            ctx.fillText(text, x + 9, drawY + 17);
          }
        }
        cursorY += rowH + gap;
      }
      const dataUrl = toDataUrlSafe(canvas);
      if (dataUrl.length * 0.75 > 30 * 1024 * 1024) throw new Error('结果超过 30MB 限制，请减少图片或列数');
      const res = await api.canvasSaveDataUrl(projectId(), 'stitch', dataUrl);
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: `拼接 · ${pics.length} 图`,
        src: assetBase() ? assetBase() + res.name : res.path,
        x: Math.round(base.x + 40),
        y: Math.round(base.y + 40),
        w: 320,
      });
      if (!created) throw new Error('画布节点已达上限，结果文件已保存但未加入画布');
      $('stStatus').textContent = `✓ 已拼接 ${pics.length} 张为 ${totalW}×${totalH}（${cols} 列，间距 ${gap}px）`;
      toast('已生成拼接结果');
      return true;
    } catch (err) {
      $('stStatus').textContent = '✗ ' + (err && err.message ? err.message : String(err));
      return false;
    } finally {
      $('stApply').disabled = false;
    }
  }

  /* ── 宫格切分：本地 canvas 等分图片（2×2 / 3×3 / 4×4），每格落成新图片节点 ── */
  let gsTarget = null;

  function openGridSplit() {
    const node = allfSingleImage();
    if (!node) return toast('先选中一张图片节点');
    gsTarget = node;
    $('gsTarget').textContent = '· ' + (node.title || '图片');
    $('gsStatus').textContent = '';
    closeOtherPanels('cvGridPanel');
    $('cvGridPanel').classList.add('show');
  }

  /** PNG 落盘并返回节点 src：与变换 / 拼接共用 canvasSaveDataUrl，不另建目录 */
  async function savePngAsset(dataUrl, name) {
    const res = await api.canvasSaveDataUrl(projectId(), name, dataUrl);
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    return assetBase() ? assetBase() + res.name : res.path;
  }

  async function applyGridSplit() {
    const node = gsTarget && cv.nodes.indexOf(gsTarget) >= 0 ? gsTarget : null;
    if (!node || !node.src) return toast('先选中一张图片节点');
    const n = Math.min(4, Math.max(2, Math.round(Number($('gsGrid').value) || 3)));
    $('gsApply').disabled = true;
    $('gsStatus').textContent = '正在本地切分…';
    try {
      const img = await loadLocalImage(node.src);
      const iw = img.naturalWidth || 1;
      const ih = img.naturalHeight || 1;
      const cellW = Math.max(1, Math.floor(iw / n));
      const cellH = Math.max(1, Math.floor(ih / n));
      // 新节点按原节点宽度均分，紧贴在原节点右侧、上下居中排布，原节点保持不变
      const tileW = Math.max(90, Math.round((Number(node.w) || 280) / n));
      const gap = 12;
      const stepY = Math.round(tileW * (cellH / cellW)) + 74 + gap;
      const gridH = n * stepY - gap;
      const nodeH = nodeSize(node).h || 200;
      const originX = Math.round(node.x + (Number(node.w) || 280) + 32);
      const originY = Math.round(node.y + (nodeH - gridH) / 2);
      let created = 0;
      for (let i = 0; i < n * n; i += 1) {
        const row = Math.floor(i / n);
        const col = i % n;
        const sx = col * cellW;
        const sy = row * cellH;
        const canvas = document.createElement('canvas');
        // 最后一行 / 列吃掉除不尽的余数，保证拼回去与原图同尺寸
        canvas.width = col === n - 1 ? iw - sx : cellW;
        canvas.height = row === n - 1 ? ih - sy : cellH;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, sx, sy, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
        const src = await savePngAsset(toDataUrlSafe(canvas), `grid-${i + 1}`);
        const tile = addNode({
          id: uuid(),
          type: 'image',
          title: `宫格 ${i + 1}/${n * n} · ${node.title || '图片'}`,
          src,
          x: originX + col * (tileW + gap),
          y: originY + row * stepY,
          w: tileW,
        });
        if (!tile) break;
        created += 1;
      }
      if (!created) throw new Error('切分完成但画布节点已达上限，未加入画布');
      $('gsStatus').textContent = `✓ 已切成 ${created} 张 ${n}×${n}（每格约 ${cellW}×${cellH}），原图保留`;
      toast(`已生成 ${created} 张宫格切片`);
    } catch (err) {
      $('gsStatus').textContent = '✗ ' + (err && err.message ? err.message : String(err));
    } finally {
      $('gsApply').disabled = false;
    }
  }

  /* ── 图片标注：整屏浮层，标注存图像像素坐标，滚轮缩放 / 空格或中键拖拽平移 ── */
  const ANNOT_COLORS = ['#e5484d', '#f5a524', '#ffd60a', '#2fd07a', '#4aa8ff', '#ffffff'];
  const annot = {
    node: null,
    img: null,
    mode: 'annot',
    items: [],
    undoStack: [],
    tool: 'arrow',
    color: ANNOT_COLORS[0],
    widthLevel: 2,
    view: { x: 0, y: 0, k: 1 },
    dpr: 1,
    draft: null,
    dragging: false,
    panning: null,
    spaceDown: false,
    pending: null,
    busy: false,
    // 掩膜模式：图像尺寸的黑白掩膜 + 半透明预览层，输出 PNG 给云端管线
    maskTool: 'brush',
    maskCanvas: null,
    maskCtx: null,
    overlayCanvas: null,
    overlayCtx: null,
    maskStroke: null,
    maskCallback: null,
  };

  function annotateOpen() {
    const panel = $('cvAnnotate');
    return !!(panel && panel.classList.contains('show'));
  }

  /** 线宽以图像像素计，按图幅换算，缩放后与画面观感一致 */
  function annotStrokeWidth() {
    const img = annot.img;
    const minSide = img ? Math.min(img.naturalWidth || 1, img.naturalHeight || 1) : 1000;
    return Math.max(2, Math.round(minSide / 260)) * annot.widthLevel;
  }

  function annotFontSize() {
    const img = annot.img;
    const minSide = img ? Math.min(img.naturalWidth || 1, img.naturalHeight || 1) : 1000;
    return Math.max(14, Math.round(minSide / 22));
  }

  function annotToImage(clientX, clientY) {
    const rect = $('cvAnnotStage').getBoundingClientRect();
    const { x, y, k } = annot.view;
    return { x: (clientX - rect.left - x) / k, y: (clientY - rect.top - y) / k };
  }

  function drawAnnotArrow(ctx, item) {
    const { from, to } = item;
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const head = Math.max(item.width * 3, 6);
    const len = Math.hypot(to.x - from.x, to.y - from.y);
    const shrink = Math.min(len * 0.5, head * 0.8);
    ctx.beginPath();
    ctx.lineWidth = item.width;
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x - Math.cos(angle) * shrink, to.y - Math.sin(angle) * shrink);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - Math.cos(angle - 0.42) * head, to.y - Math.sin(angle - 0.42) * head);
    ctx.lineTo(to.x - Math.cos(angle + 0.42) * head, to.y - Math.sin(angle + 0.42) * head);
    ctx.closePath();
    ctx.fill();
  }

  /** 单个标注：屏幕与导出共用同一套图像坐标绘制逻辑 */
  function drawAnnotItem(ctx, item) {
    if (!item) return;
    ctx.save();
    ctx.strokeStyle = item.color;
    ctx.fillStyle = item.color;
    ctx.lineWidth = item.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (item.tool === 'arrow') {
      drawAnnotArrow(ctx, item);
    } else if (item.tool === 'rect') {
      ctx.strokeRect(
        Math.min(item.from.x, item.to.x), Math.min(item.from.y, item.to.y),
        Math.abs(item.to.x - item.from.x), Math.abs(item.to.y - item.from.y),
      );
    } else if (item.tool === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(
        (item.from.x + item.to.x) / 2, (item.from.y + item.to.y) / 2,
        Math.abs(item.to.x - item.from.x) / 2, Math.abs(item.to.y - item.from.y) / 2,
        0, 0, Math.PI * 2,
      );
      ctx.stroke();
    } else if (item.tool === 'pen') {
      ctx.beginPath();
      (item.points || []).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    } else if (item.tool === 'text') {
      ctx.font = `600 ${item.size}px "Microsoft YaHei",system-ui,sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(item.text, item.x, item.y);
    }
    ctx.restore();
  }

  function annotRedraw() {
    const stage = $('cvAnnotStage');
    const canvas = $('cvAnnotCanvas');
    if (!stage || !canvas || !canvas.getContext) return;
    const ctx = canvas.getContext('2d');
    const dpr = annot.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
    const img = annot.img;
    if (!img) return;
    ctx.save();
    ctx.translate(annot.view.x, annot.view.y);
    ctx.scale(annot.view.k, annot.view.k);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0);
    // 只允许在图片范围内落笔
    ctx.beginPath();
    ctx.rect(0, 0, img.naturalWidth || 1, img.naturalHeight || 1);
    ctx.clip();
    annot.items.concat(annot.draft ? [annot.draft] : []).forEach((item) => drawAnnotItem(ctx, item));
    if (annot.mode === 'mask' && annot.overlayCanvas) ctx.drawImage(annot.overlayCanvas, 0, 0);
    ctx.restore();
  }

  function annotResize() {
    const stage = $('cvAnnotStage');
    const canvas = $('cvAnnotCanvas');
    if (!stage || !canvas) return;
    const w = Math.max(1, stage.clientWidth);
    const h = Math.max(1, stage.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    annot.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    annotRedraw();
  }

  function annotFitView() {
    const stage = $('cvAnnotStage');
    const img = annot.img;
    if (!stage || !img) return;
    const w = Math.max(1, stage.clientWidth);
    const h = Math.max(1, stage.clientHeight);
    const iw = img.naturalWidth || 1;
    const ih = img.naturalHeight || 1;
    const k = Math.min((w - 32) / iw, (h - 32) / ih, 1);
    annot.view = { k, x: (w - iw * k) / 2, y: (h - ih * k) / 2 };
    annotRedraw();
  }

  function syncAnnotToolState() {
    document.querySelectorAll('#cvAnnotTools [data-annot]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.annot === annot.tool);
    });
    document.querySelectorAll('#cvAnnotColors [data-color]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.color === annot.color);
    });
    document.querySelectorAll('#cvAnnotWidths [data-width]').forEach((btn) => {
      btn.classList.toggle('on', Number(btn.dataset.width) === annot.widthLevel);
    });
    document.querySelectorAll('#cvAnnotMaskTools [data-mask]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.mask === annot.maskTool);
    });
    const stage = $('cvAnnotStage');
    if (stage) stage.style.cursor = annot.tool === 'text' && annot.mode !== 'mask' ? 'text' : 'crosshair';
  }

  /** 掩膜笔宽：按图像像素计，粗细档位当笔宽 */
  function annotMaskWidth() {
    const img = annot.img;
    const minSide = img ? Math.min(img.naturalWidth || 1, img.naturalHeight || 1) : 1000;
    return Math.max(6, Math.round(minSide / 90)) * annot.widthLevel;
  }

  /** 初始化图像尺寸的黑白掩膜与预览层（黑=保留，白=处理） */
  function annotMaskInit(img) {
    const w = Math.max(1, img.naturalWidth || 1);
    const h = Math.max(1, img.naturalHeight || 1);
    annot.maskCanvas = document.createElement('canvas');
    annot.maskCanvas.width = w;
    annot.maskCanvas.height = h;
    annot.maskCtx = annot.maskCanvas.getContext('2d');
    annot.maskCtx.fillStyle = '#000';
    annot.maskCtx.fillRect(0, 0, w, h);
    annot.overlayCanvas = document.createElement('canvas');
    annot.overlayCanvas.width = w;
    annot.overlayCanvas.height = h;
    annot.overlayCtx = annot.overlayCanvas.getContext('2d');
  }

  /** 一段涂抹：掩膜落白色，橡皮落黑色，预览层同步红 / 擦除 */
  function annotMaskStroke(from, to) {
    if (!annot.maskCtx || !annot.overlayCtx) return;
    const erasing = annot.maskTool === 'eraser';
    const width = annotMaskWidth();
    const dot = Math.hypot(to.x - from.x, to.y - from.y) < 0.6;
    [['mask', erasing ? '#000000' : '#ffffff', erasing ? 'source-over' : 'source-over'],
      ['overlay', 'rgba(229,72,77,.55)', erasing ? 'destination-out' : 'source-over']].forEach(([target, color, op]) => {
      const ctx = target === 'mask' ? annot.maskCtx : annot.overlayCtx;
      ctx.save();
      ctx.globalCompositeOperation = op;
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (dot) {
        ctx.beginPath();
        ctx.arc(from.x, from.y, width / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  function annotMaskFill(color) {
    if (!annot.maskCtx || !annot.overlayCtx) return;
    const { width: w, height: h } = annot.maskCanvas;
    annot.maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    annot.maskCtx.globalCompositeOperation = 'source-over';
    annot.maskCtx.fillStyle = color;
    annot.maskCtx.fillRect(0, 0, w, h);
    annot.overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
    annot.overlayCtx.globalCompositeOperation = 'source-over';
    annot.overlayCtx.clearRect(0, 0, w, h);
    annotRedraw();
  }

  /** 反选：黑白互换后按新掩膜重建预览层 */
  function annotMaskInvert() {
    if (!annotateOpen() || annot.mode !== 'mask' || !annot.maskCtx) return;
    const { width: w, height: h } = annot.maskCanvas;
    const data = annot.maskCtx.getImageData(0, 0, w, h);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
      const value = px[i] > 127 ? 0 : 255;
      px[i] = value;
      px[i + 1] = value;
      px[i + 2] = value;
      px[i + 3] = 255;
    }
    annot.maskCtx.putImageData(data, 0, 0);
    const over = annot.overlayCtx;
    over.setTransform(1, 0, 0, 1, 0, 0);
    over.clearRect(0, 0, w, h);
    over.globalCompositeOperation = 'source-over';
    over.drawImage(annot.maskCanvas, 0, 0);
    over.globalCompositeOperation = 'source-in';
    over.fillStyle = 'rgba(229,72,77,.55)';
    over.fillRect(0, 0, w, h);
    over.globalCompositeOperation = 'source-over';
    annotRedraw();
  }

  /** 掩膜落盘为黑白 PNG，交给云端管线当 mask 用 */
  async function saveAnnotMask() {
    const button = $('cvAnnotSave');
    if (!annot.maskCanvas || annot.busy) return;
    annot.busy = true;
    if (button) button.disabled = true;
    try {
      const src = await savePngAsset(toDataUrlSafe(annot.maskCanvas), 'mask');
      const file = safeDecode(String(src).replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
      const callback = annot.maskCallback;
      closeAnnotate();
      if (callback) callback(file, src);
    } catch (err) {
      toast(err && err.message ? err.message : String(err));
    } finally {
      annot.busy = false;
      if (button) button.disabled = false;
    }
  }

  function openAnnotate(options) {
    const maskMode = Boolean(options && options.mask);
    const node = (options && options.node) || allfSingleImage();
    if (!node) return toast('先选中一张图片节点');
    const panel = $('cvAnnotate');
    if (!panel) return;
    closeOtherPanels(maskMode ? 'cvCloudPanel' : '');
    annot.node = node;
    annot.img = null;
    annot.mode = maskMode ? 'mask' : 'annot';
    annot.maskCallback = maskMode && options && options.onMask ? options.onMask : null;
    annot.items = [];
    annot.undoStack = [];
    annot.draft = null;
    annot.dragging = false;
    annot.panning = null;
    annot.pending = null;
    annot.maskStroke = null;
    annot.maskCanvas = null;
    annot.maskCtx = null;
    annot.overlayCanvas = null;
    annot.overlayCtx = null;
    annot.view = { x: 0, y: 0, k: 1 };
    $('cvAnnotTitle').textContent = maskMode ? '涂抹掩膜' : '标注';
    $('cvAnnotMaskTools').style.display = maskMode ? 'flex' : 'none';
    $('cvAnnotSave').textContent = maskMode ? '保存掩膜' : '保存为新节点';
    $('cvAnnotName').textContent = '· ' + (node.title || '图片');
    closeAnnotText();
    panel.classList.toggle('mask-mode', maskMode);
    panel.classList.add('show');
    annotResize();
    syncAnnotToolState();
    loadLocalImage(node.src).then((img) => {
      if (annot.node !== node || !annotateOpen()) return;
      annot.img = img;
      if (maskMode) annotMaskInit(img);
      annotFitView();
    }).catch((err) => {
      if (annot.node !== node) return;
      closeAnnotate();
      toast(err && err.message ? err.message : '图片读取失败');
    });
  }

  function closeAnnotate() {
    const panel = $('cvAnnotate');
    if (!panel || !panel.classList.contains('show')) return false;
    panel.classList.remove('show');
    closeAnnotText();
    const canvas = $('cvAnnotCanvas');
    if (canvas && canvas.getContext) {
      const ctx = canvas.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    annot.node = null;
    annot.img = null;
    annot.mode = 'annot';
    annot.items = [];
    annot.undoStack = [];
    annot.draft = null;
    annot.dragging = false;
    annot.panning = null;
    annot.pending = null;
    annot.maskStroke = null;
    annot.maskCanvas = null;
    annot.maskCtx = null;
    annot.overlayCanvas = null;
    annot.overlayCtx = null;
    annot.maskCallback = null;
    panel.classList.remove('mask-mode');
    return true;
  }

  /** 标注内部的撤销栈，与主画布 pushHistory 互不影响 */
  function annotCommit(item) {
    annot.undoStack.push(JSON.stringify(annot.items));
    if (annot.undoStack.length > 40) annot.undoStack.shift();
    annot.items.push(item);
    annot.draft = null;
    annot.dragging = false;
    annotRedraw();
  }

  function annotUndo() {
    if (!annotateOpen()) return;
    if (!annot.undoStack.length) return toast('没有可撤销的标注');
    annot.items = JSON.parse(annot.undoStack.pop());
    annotRedraw();
  }

  function annotClear() {
    if (!annotateOpen()) return;
    if (!annot.items.length) return;
    annot.undoStack.push(JSON.stringify(annot.items));
    annot.items = [];
    annot.draft = null;
    annotRedraw();
  }

  function openAnnotText(clientX, clientY, point) {
    const stage = $('cvAnnotStage');
    const wrap = $('cvAnnotText');
    const rect = stage.getBoundingClientRect();
    annot.pending = point;
    wrap.classList.add('show');
    wrap.style.left = Math.max(8, Math.min(rect.width - 250, clientX - rect.left - 40)) + 'px';
    wrap.style.top = Math.max(8, Math.min(rect.height - 52, clientY - rect.top - 18)) + 'px';
    const input = $('cvAnnotTextInput');
    input.value = '';
    input.focus();
  }

  function closeAnnotText() {
    const wrap = $('cvAnnotText');
    if (wrap) wrap.classList.remove('show');
    annot.pending = null;
  }

  function commitAnnotText() {
    const input = $('cvAnnotTextInput');
    const text = (input ? input.value : '').trim();
    const point = annot.pending;
    closeAnnotText();
    if (!text || !point) return;
    annotCommit({
      tool: 'text',
      color: annot.color,
      width: annotStrokeWidth(),
      size: annotFontSize(),
      x: point.x,
      y: point.y,
      text,
    });
  }

  function annotPointerDown(e) {
    if (!annotateOpen() || !annot.img) return;
    const stage = $('cvAnnotStage');
    // 空格 / 中键 / Alt 拖拽 = 平移，其余在选中的工具下绘制
    if (e.button === 1 || annot.spaceDown || e.altKey) {
      e.preventDefault();
      annot.panning = { sx: e.clientX, sy: e.clientY, ox: annot.view.x, oy: annot.view.y };
      if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
      stage.classList.add('panning');
      return;
    }
    if (e.button !== 0 || annot.pending) return;
    const point = annotToImage(e.clientX, e.clientY);
    // 掩膜模式：按下即落笔，不产生标注图元
    if (annot.mode === 'mask') {
      annot.dragging = true;
      annot.maskStroke = { last: point };
      annotMaskStroke(point, point);
      try { if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId); } catch { /* 合成事件没有真实指针 */ }
      annotRedraw();
      return;
    }
    if (annot.tool === 'text') {
      openAnnotText(e.clientX, e.clientY, point);
      return;
    }
    const width = annotStrokeWidth();
    annot.draft = annot.tool === 'pen'
      ? { tool: 'pen', color: annot.color, width, points: [point] }
      : { tool: annot.tool, color: annot.color, width, from: point, to: point };
    annot.dragging = true;
    if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
    annotRedraw();
  }

  function annotPointerMove(e) {
    if (annot.panning) {
      annot.view.x = annot.panning.ox + (e.clientX - annot.panning.sx);
      annot.view.y = annot.panning.oy + (e.clientY - annot.panning.sy);
      annotRedraw();
      return;
    }
    if (!annot.dragging || !annot.draft) {
      if (annot.mode === 'mask' && annot.dragging && annot.maskStroke) {
        const point = annotToImage(e.clientX, e.clientY);
        annotMaskStroke(annot.maskStroke.last, point);
        annot.maskStroke.last = point;
        annotRedraw();
      }
      return;
    }
    const point = annotToImage(e.clientX, e.clientY);
    if (annot.draft.tool === 'pen') annot.draft.points.push(point);
    else annot.draft.to = point;
    annotRedraw();
  }

  function annotPointerUp() {
    const stage = $('cvAnnotStage');
    if (annot.panning) {
      annot.panning = null;
      if (stage) stage.classList.remove('panning');
      return;
    }
    if (annot.mode === 'mask') {
      annot.dragging = false;
      annot.maskStroke = null;
      return;
    }
    if (!annot.dragging) return;
    annot.dragging = false;
    const draft = annot.draft;
    annot.draft = null;
    if (!draft) {
      annotRedraw();
      return;
    }
    // 屏幕上不足 3px 的拖动视为误触
    const min = 3 / Math.max(0.05, annot.view.k);
    const keep = draft.tool === 'pen'
      ? (draft.points || []).length > 1
      : Math.hypot(draft.to.x - draft.from.x, draft.to.y - draft.from.y) > min;
    if (keep) annotCommit(draft);
    else annotRedraw();
  }

  function annotWheel(e) {
    if (!annotateOpen() || !annot.img) return;
    e.preventDefault();
    const rect = $('cvAnnotStage').getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const k = Math.min(8, Math.max(0.05, annot.view.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    const ratio = k / annot.view.k;
    annot.view.x = px - (px - annot.view.x) * ratio;
    annot.view.y = py - (py - annot.view.y) * ratio;
    annot.view.k = k;
    annotRedraw();
  }

  /** 把标注合成到原图尺寸的新图，落盘后生成新节点，原节点不动 */
  async function saveAnnotate() {
    const node = annot.node;
    const img = annot.img;
    if (!node || !img || annot.busy) return;
    const button = $('cvAnnotSave');
    annot.busy = true;
    button.disabled = true;
    try {
      const iw = img.naturalWidth || 1;
      const ih = img.naturalHeight || 1;
      const canvas = document.createElement('canvas');
      canvas.width = iw;
      canvas.height = ih;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      annot.items.forEach((item) => drawAnnotItem(ctx, item));
      const src = await savePngAsset(toDataUrlSafe(canvas), 'annotate');
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: '标注 · ' + (node.title || '图片'),
        src,
        x: Math.round(node.x + (Number(node.w) || 280) + 32),
        y: Math.round(node.y),
        w: Number(node.w) || 280,
      });
      if (!created) throw new Error('画布节点已达上限，标注结果未加入画布');
      closeAnnotate();
      toast('已生成标注结果');
    } catch (err) {
      toast(err && err.message ? err.message : String(err));
    } finally {
      annot.busy = false;
      button.disabled = false;
    }
  }

  function bindAnnotate() {
    const stage = $('cvAnnotStage');
    if (!stage) return;
    document.querySelectorAll('#cvAnnotTools [data-annot]').forEach((btn) => {
      btn.onclick = () => {
        annot.tool = btn.dataset.annot;
        syncAnnotToolState();
      };
    });
    document.querySelectorAll('#cvAnnotColors [data-color]').forEach((btn) => {
      btn.onclick = () => {
        annot.color = btn.dataset.color;
        syncAnnotToolState();
      };
    });
    document.querySelectorAll('#cvAnnotWidths [data-width]').forEach((btn) => {
      btn.onclick = () => {
        annot.widthLevel = Number(btn.dataset.width) || 2;
        syncAnnotToolState();
      };
    });
    $('cvAnnotUndo').onclick = annotUndo;
    $('cvAnnotClear').onclick = annotClear;
    document.querySelectorAll('#cvAnnotMaskTools [data-mask]').forEach((btn) => {
      btn.onclick = () => {
        annot.maskTool = btn.dataset.mask === 'eraser' ? 'eraser' : 'brush';
        syncAnnotToolState();
      };
    });
    $('cvAnnotMaskInvert').onclick = annotMaskInvert;
    $('cvAnnotMaskClear').onclick = () => {
      if (!annotateOpen() || annot.mode !== 'mask' || !annot.maskCtx) return;
      annotMaskFill('#000000');
    };
    $('cvAnnotCancel').onclick = () => closeAnnotate();
    $('cvAnnotSave').onclick = () => (annot.mode === 'mask' ? saveAnnotMask() : saveAnnotate());
    $('cvAnnotTextOk').onclick = commitAnnotText;
    $('cvAnnotTextCancel').onclick = closeAnnotText;
    const input = $('cvAnnotTextInput');
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        commitAnnotText();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAnnotText();
      }
    });
    stage.addEventListener('pointerdown', annotPointerDown);
    stage.addEventListener('pointermove', annotPointerMove);
    stage.addEventListener('pointerup', annotPointerUp);
    stage.addEventListener('pointercancel', annotPointerUp);
    stage.addEventListener('wheel', annotWheel, { passive: false });
    stage.addEventListener('contextmenu', (e) => e.preventDefault());
    // 工具箱里的 CLI 条目可拖到画布：落点用空闲位，避免缩放/平移下坐标换算偏差把节点放飞
    stage.addEventListener('dragover', (e) => {
      const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
      if (types.includes('application/x-cv-cli')) e.preventDefault();
    });
    stage.addEventListener('drop', (e) => {
      const preset = e.dataTransfer && e.dataTransfer.getData('application/x-cv-cli');
      if (!preset) return;
      e.preventDefault();
      createCliNode(preset);
    });
    window.addEventListener('resize', () => {
      if (annotateOpen()) annotResize();
    });
    document.addEventListener('keydown', (e) => {
      if (!annotateOpen()) return;
      if (e.code !== 'Space') return;
      if (/^(INPUT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName)) return;
      e.preventDefault();
      annot.spaceDown = true;
    }, true);
    document.addEventListener('keyup', (e) => {
      if (e.code === 'Space') annot.spaceDown = false;
    }, true);
    syncAnnotToolState();
  }

  /* ── 全景拼接 + 全景浏览：本地 OpenCV 智能拼接 / 顺序横拼 / 等距圆柱球面浏览 ── */
  function openPano() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    // 拼接要两张以上，浏览只要一张：面板两种能力共用，按选中数量分别置灰
    if (!pics.length) return toast('先选中图片节点（拼接需两张以上，浏览需一张）');
    $('panoTarget').textContent = `· 已选 ${pics.length} 张`;
    $('panoStatus').textContent = pics.length < 2 ? '拼接需要至少两张图片；全景浏览需要只选中一张全景图' : '';
    $('panoApply').disabled = pics.length < 2;
    $('panoView').disabled = pics.length !== 1;
    closeOtherPanels('cvPanoPanel');
    $('cvPanoPanel').classList.add('show');
  }

  async function applyPano() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    if (pics.length < 2) return toast('先选中至少两张图片节点');
    $('panoApply').disabled = true;
    $('panoStatus').textContent = '正在本地拼接…';
    try {
      const res = await api.imageOps({
        id: projectId(),
        action: 'panorama',
        files: pics.map((node) => nodeFilePath(node)),
        mode: $('panoMode').value,
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '全景拼接失败');
      addResultNode(res, '全景');
      $('panoStatus').textContent = `已完成，已把 ${pics.length} 张图片拼接为新节点`;
    } catch (err) {
      $('panoStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      $('panoApply').disabled = false;
    }
  }

  /* ── 720° 全景：本地投影生成（等距圆柱 / 小行星），纯重采样不生成新内容 ── */
  /** 平面图 → 2:1 等距圆柱：横向铺满 360°，纵向按球面纬度（y = sin(lat)）取样 */
  function equirectFromImage(img) {
    const src = scaledCanvas(img, 4096);
    const outW = 2048;
    const outH = 1024;
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    for (let y = 0; y < outH; y += 1) {
      const lat = (0.5 - (y + 0.5) / outH) * Math.PI;
      const v = (1 - Math.sin(lat)) / 2;
      const sy = Math.min(src.height - 1, Math.max(0, v * (src.height - 1)));
      ctx.drawImage(src, 0, sy, src.width, 1, 0, y, outW, 1);
    }
    return canvas;
  }

  /** 等距圆柱 → 小行星：立体投影从球面正上方俯视，球外透明 */
  function tinyPlanetFromEquirect(eq) {
    const size = 1536;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const src = eq.getContext('2d').getImageData(0, 0, eq.width, eq.height);
    const out = ctx.createImageData(size, size);
    const cx = size / 2;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const dx = (x - cx) / cx;
        const dy = (y - cx) / cx;
        const r = Math.hypot(dx, dy);
        const i = (y * size + x) * 4;
        if (r >= 1) {
          out.data[i + 3] = 0;
          continue;
        }
        const lon = Math.atan2(dy, dx);
        const lat = Math.PI / 2 - 2 * Math.atan(r);
        const u = Math.min(eq.width - 1, Math.max(0, Math.round(((lon / (2 * Math.PI)) + 0.5) * (eq.width - 1))));
        const v = Math.min(eq.height - 1, Math.max(0, Math.round((0.5 - lat / Math.PI) * (eq.height - 1))));
        const j = (v * eq.width + u) * 4;
        out.data[i] = src.data[j];
        out.data[i + 1] = src.data[j + 1];
        out.data[i + 2] = src.data[j + 2];
        out.data[i + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
    return canvas;
  }

  /** 生成全景并落成新图片节点：等距圆柱可直接用「全景浏览」环绕查看 */
  async function runPanoGenerate() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    if (pics.length !== 1) return toast('先只选一张图片再生成全景');
    if (!projectId()) return toast('先打开或新建一个项目');
    const node = pics[0];
    const kind = $('panoProject') && $('panoProject').value === 'tiny' ? 'tiny' : 'equirect';
    $('panoStatus').textContent = '本地投影生成中…';
    try {
      const img = await loadSourceImage(node);
      const eq = equirectFromImage(img);
      const canvas = kind === 'tiny' ? tinyPlanetFromEquirect(eq) : eq;
      const dataUrl = toDataUrlSafe(canvas);
      if (dataUrl.length * 0.75 > 30 * 1024 * 1024) throw new Error('结果超过 30MB 限制');
      const res = await api.canvasSaveDataUrl(projectId(), kind === 'tiny' ? 'pano-tiny' : 'pano-equirect', dataUrl);
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: (kind === 'tiny' ? '小行星全景 · ' : '720 全景 · ') + (node.title || '图片'),
        src: assetBase() ? assetBase() + res.name : res.path,
        x: Math.round(base.x + 40),
        y: Math.round(base.y + 40),
        w: 320,
      });
      if (!created) throw new Error('结果已生成，但画布节点已达上限，未加入画布');
      $('panoStatus').textContent = kind === 'tiny'
        ? `已生成小行星投影（${canvas.width}×${canvas.height}），球外为透明区域`
        : `已生成 2:1 等距圆柱全景（${canvas.width}×${canvas.height}），可点「全景浏览」环绕查看`;
    } catch (err) {
      $('panoStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    }
  }

  /* ── 元素编辑：框选对象后提取 / 移动 / 复制 / 删除；删除与移动用周围像素模糊填充 ── */
  let elTarget = null;
  let elImage = null;
  let elRect = { x: 0, y: 0, w: 0, h: 0 };
  let elDrag = null;

  function elStageRect() {
    const canvas = $('elCanvas');
    if (!canvas || !elImage) return { scale: 1, w: 480, h: 270 };
    const iw = elImage.naturalWidth || 1;
    const ih = elImage.naturalHeight || 1;
    const maxW = 520;
    const scale = Math.min(1, maxW / iw);
    const w = Math.max(1, Math.round(iw * scale));
    const h = Math.max(1, Math.round(ih * scale));
    canvas.width = w;
    canvas.height = h;
    return { scale, w, h };
  }

  function elSyncInputs() {
    ['elX', 'elY', 'elW', 'elH'].forEach((id, index) => {
      const key = ['x', 'y', 'w', 'h'][index];
      if ($(id)) $(id).value = String(Math.round(elRect[key]));
    });
  }

  function drawElementStage() {
    const canvas = $('elCanvas');
    if (!canvas || !elImage) return;
    const { scale, w, h } = elStageRect();
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(elImage, 0, 0, w, h);
    // 选区外压暗，框内留亮，方便看框选范围
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.45)';
    ctx.fillRect(0, 0, w, h);
    const rx = elRect.x * scale;
    const ry = elRect.y * scale;
    const rw = elRect.w * scale;
    const rh = elRect.h * scale;
    ctx.clearRect(rx, ry, rw, rh);
    ctx.drawImage(elImage, elRect.x, elRect.y, elRect.w, elRect.h, rx, ry, rw, rh);
    ctx.restore();
    ctx.strokeStyle = '#7ea6ff';
    ctx.lineWidth = 2;
    ctx.strokeRect(rx + 1, ry + 1, Math.max(1, rw - 2), Math.max(1, rh - 2));
    elSyncInputs();
  }

  function elPoint(event) {
    const canvas = $('elCanvas');
    const { scale } = elStageRect();
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / Math.max(0.0001, rect.width) * canvas.width / scale,
      y: (event.clientY - rect.top) / Math.max(0.0001, rect.height) * canvas.height / scale,
    };
  }

  function elClamp() {
    if (!elImage) return;
    const iw = elImage.naturalWidth;
    const ih = elImage.naturalHeight;
    elRect.w = Math.max(4, Math.min(iw, Math.round(elRect.w)));
    elRect.h = Math.max(4, Math.min(ih, Math.round(elRect.h)));
    elRect.x = Math.max(0, Math.min(iw - elRect.w, Math.round(elRect.x)));
    elRect.y = Math.max(0, Math.min(ih - elRect.h, Math.round(elRect.y)));
  }

  function openElementEditor() {
    const node = allfSingleImage();
    if (!node) return toast('先选中一张有图的图片节点');
    elTarget = node;
    elImage = null;
    $('elTarget').textContent = '· ' + (node.title || '图片');
    $('elStatus').textContent = '';
    closeOtherPanels('cvElementPanel');
    $('cvElementPanel').classList.add('show');
    void (async () => {
      try {
        elImage = await loadSourceImage(node);
        const iw = elImage.naturalWidth;
        const ih = elImage.naturalHeight;
        elRect = { x: Math.round(iw * 0.3), y: Math.round(ih * 0.3), w: Math.round(iw * 0.4), h: Math.round(ih * 0.4) };
        elClamp();
        drawElementStage();
        $('elStatus').textContent = `已载入 ${iw}×${ih}，框选区域可拖动，点「提取」或「移动」生成新节点`;
      } catch (err) {
        $('elStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
      }
    })();
  }

  /** 用选区四周的像素做平均色渐变填充：本地近似，不生成新内容，也不调用模型 */
  function fillRegionFromSurround(ctx, source, rect) {
    const pad = Math.max(8, Math.round(Math.min(rect.w, rect.h) * 0.3));
    const sx = Math.max(0, rect.x - pad);
    const sy = Math.max(0, rect.y - pad);
    const ex = Math.min(source.width, rect.x + rect.w + pad);
    const ey = Math.min(source.height, rect.y + rect.h + pad);
    const w = Math.max(1, ex - sx);
    const h = Math.max(1, ey - sy);
    const probe = document.createElement('canvas');
    probe.width = w;
    probe.height = h;
    const pctx = probe.getContext('2d');
    pctx.drawImage(source, sx, sy, w, h, 0, 0, w, h);
    const data = pctx.getImageData(0, 0, w, h).data;
    const top = [0, 0, 0, 0];
    const bottom = [0, 0, 0, 0];
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const gx = sx + x;
        const gy = sy + y;
        if (gx >= rect.x && gx < rect.x + rect.w && gy >= rect.y && gy < rect.y + rect.h) continue;
        const i = (y * w + x) * 4;
        const bucket = gy < rect.y + rect.h / 2 ? top : bottom;
        bucket[0] += data[i];
        bucket[1] += data[i + 1];
        bucket[2] += data[i + 2];
        bucket[3] += 1;
      }
    }
    const color = (bucket) => {
      const count = bucket[3] || 1;
      return `rgba(${Math.round(bucket[0] / count)},${Math.round(bucket[1] / count)},${Math.round(bucket[2] / count)},1)`;
    };
    const grad = ctx.createLinearGradient(0, rect.y, 0, rect.y + rect.h);
    grad.addColorStop(0, color(top));
    grad.addColorStop(1, color(bottom));
    ctx.save();
    ctx.fillStyle = grad;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
  }

  /** 元素编辑统一出口：op = extract | move | copy | delete */
  async function runElementOp(op) {
    if (!elTarget || !elImage || cv.nodes.indexOf(elTarget) < 0) return toast('先选中一张图片并等待载入完成');
    if (!projectId()) return toast('先打开或新建一个项目');
    elClamp();
    const rect = { x: elRect.x, y: elRect.y, w: elRect.w, h: elRect.h };
    const dx = Math.round(Number($('elDx').value) || 0);
    const dy = Math.round(Number($('elDy').value) || 0);
    $('elStatus').textContent = '处理中…';
    try {
      const canvas = document.createElement('canvas');
      canvas.width = elImage.naturalWidth;
      canvas.height = elImage.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(elImage, 0, 0);
      let output = canvas;
      if (op === 'extract') {
        output = document.createElement('canvas');
        output.width = rect.w;
        output.height = rect.h;
        output.getContext('2d').drawImage(elImage, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
      } else {
        if (op === 'move' || op === 'copy') {
          const cut = document.createElement('canvas');
          cut.width = rect.w;
          cut.height = rect.h;
          cut.getContext('2d').drawImage(elImage, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
          if (op === 'move') fillRegionFromSurround(ctx, elImage, rect);
          ctx.drawImage(cut, rect.x + dx, rect.y + dy);
        } else {
          fillRegionFromSurround(ctx, elImage, rect);
        }
      }
      const dataUrl = toDataUrlSafe(output);
      if (dataUrl.length * 0.75 > 30 * 1024 * 1024) throw new Error('结果超过 30MB 限制，请缩小框选范围');
      const label = { extract: '元素提取', move: '元素移动', copy: '元素复制', delete: '元素删除' }[op];
      const res = await api.canvasSaveDataUrl(projectId(), 'element', dataUrl);
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      const base = viewCenter();
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: `${label} · ${elTarget.title || '图片'}`,
        src: assetBase() ? assetBase() + res.name : res.path,
        x: Math.round(base.x + 40),
        y: Math.round(base.y + 40),
        w: op === 'extract' ? 240 : 320,
      });
      if (!created) throw new Error('结果已生成，但画布节点已达上限，未加入画布');
      const detail = op === 'move' || op === 'copy' ? `（偏移 ${dx}, ${dy}）` : '';
      $('elStatus').textContent = `${label}完成${detail}，已生成新节点`;
    } catch (err) {
      $('elStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    }
  }

  /** 本地重绘兜底：按图片面板的 x/y/w/h 区域做周围像素模糊填充（不走提示词） */
  async function runLocalRedraw() {
    if (!imgTarget || imgTarget.type !== 'image' || !imgTarget.src || cv.nodes.indexOf(imgTarget) < 0) {
      return toast('先选中一张有图的图片节点');
    }
    if (!projectId()) return toast('先打开或新建一个项目');
    const rect = {
      x: Math.max(0, Math.round(Number($('imgX').value) || 0)),
      y: Math.max(0, Math.round(Number($('imgY').value) || 0)),
      w: Math.max(2, Math.round(Number($('imgW').value) || 2)),
      h: Math.max(2, Math.round(Number($('imgH').value) || 2)),
    };
    $('imgStatus').textContent = '本地兜底填充中…';
    try {
      const img = await loadSourceImage(imgTarget);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      fillRegionFromSurround(ctx, img, rect);
      const dataUrl = toDataUrlSafe(canvas);
      if (dataUrl.length * 0.75 > 30 * 1024 * 1024) throw new Error('结果超过 30MB 限制，请缩小区域');
      const res = await api.canvasSaveDataUrl(projectId(), 'redraw-local', dataUrl);
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
      addResultNode({ path: assetBase() ? assetBase() + res.name : res.path }, '本地重绘');
      $('imgStatus').textContent = '已完成，已生成新节点（本地像素填充，未按提示词生成内容）';
    } catch (err) {
      $('imgStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    }
  }

  /* ── 人像质感 / 打光：本地像素处理 ──
       预览用长边 720 缩略图，应用按原图全尺寸；长边 > 4096 的人像处理交主进程 ffmpeg。
       源图先由主进程转 dataURL：file:// 直接画入 canvas 会被判跨域，读不出像素。 ── */
  const RT_PREVIEW_MAX = 720;
  const RT_CANVAS_MAX = 4096;
  const RT_SLIDERS = [
    ['rtSmooth', 'rtSmoothV'],
    ['rtWarm', 'rtWarmV'],
    ['rtBright', 'rtBrightV'],
    ['rtContrast', 'rtContrastV'],
    ['rtHl', 'rtHlV'],
    ['rtPower', 'rtPowerV'],
  ];
  const RT_DIRS = {
    lt: [-0.72, -0.7], t: [0, -1], rt: [0.72, -0.7],
    l: [-1, 0], r: [1, 0],
    lb: [-0.72, 0.7], b: [0, 1], rb: [0.72, 0.7],
  };
  const RT_TEMPS = { cool: [150, 190, 255], neutral: [255, 246, 236], warm: [255, 196, 132] };
  const RT_DEFAULTS = { rtSmooth: 40, rtWarm: 50, rtBright: 50, rtContrast: 50, rtHl: 30, rtPower: 55 };

  let rtTarget = null;
  let rtMode = 'portrait';
  let rtDir = 'l';
  let rtTimer = null;
  let rtPreviewToken = 0;
  let rtSource = null; // { id, img } 同一节点拖动滑块时复用已解码的源图

  /** 项目内图片 → 同源 Image（主进程读盘转 dataURL） */
  async function loadSourceImage(node) {
    if (typeof api.imageDataUrl !== 'function') throw new Error('当前版本不支持画布内像素处理');
    const res = await api.imageDataUrl({ id: projectId(), file: nodeFilePath(node) });
    if (!res || !res.ok) throw new Error((res && res.error) || '源图片读取失败');
    return loadLocalImage(res.dataUrl);
  }

  async function retouchSource(node) {
    if (rtSource && rtSource.id === node.id) return rtSource.img;
    const img = await loadSourceImage(node);
    rtSource = { id: node.id, img };
    return img;
  }

  /** 按长边上限等比缩放绘制（不会放大） */
  function scaledCanvas(img, maxLong) {
    const iw = img.naturalWidth || 1;
    const ih = img.naturalHeight || 1;
    const k = Math.min(1, maxLong / Math.max(iw, ih));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(iw * k));
    canvas.height = Math.max(1, Math.round(ih * k));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  /** 低通副本像素：先缩小再放大做模糊（不依赖 ctx.filter，行为在各版本都一致） */
  function blurredPixels(canvas, radius) {
    const k = Math.max(2, Math.round(radius));
    const sw = Math.max(1, Math.round(canvas.width / k));
    const sh = Math.max(1, Math.round(canvas.height / k));
    const small = document.createElement('canvas');
    small.width = sw;
    small.height = sh;
    const sctx = small.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, sw, sh);
    const layer = document.createElement('canvas');
    layer.width = canvas.width;
    layer.height = canvas.height;
    const ctx = layer.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  }

  /** 人像质感：边缘保护磨皮 + 肤色冷暖 + 亮度 + 对比度 + 高光柔化，一遍遍历完成 */
  function retouchPortrait(canvas, p) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const smooth = Math.max(0, Math.min(100, p.smooth)) / 100;
    const warm = Math.max(0, Math.min(100, p.warm));
    const bright = Math.max(0, Math.min(100, p.bright));
    const contrast = Math.max(0, Math.min(100, p.contrast));
    const highlight = Math.max(0, Math.min(100, p.highlight)) / 100;
    const frame = ctx.getImageData(0, 0, w, h);
    const data = frame.data;
    const radius = Math.max(1.2, Math.min(w, h) * 0.004 + smooth * Math.min(w, h) * 0.012);
    const blurred = smooth > 0.01 ? blurredPixels(canvas, radius) : null;
    const gain = 1 + ((bright - 50) / 50) * 0.4;
    const contrastK = 0.55 + (contrast / 100) * 0.9; // 50 → 1.0（中性），不改动原图反差
    const tint = ((warm - 50) / 50) * 0.22;
    const knee = 0.72;
    for (let i = 0; i < data.length; i += 4) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];
      if (blurred) {
        const br = blurred[i];
        const bg = blurred[i + 1];
        const bb = blurred[i + 2];
        const diff = (Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb)) / 3;
        // 细节越大越少磨：皮肤纹理被压平，五官边缘保留
        let weight = smooth * (1 - Math.min(1, diff / 34));
        if (highlight > 0) {
          const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
          if (luma > knee) weight = Math.min(1, weight + highlight * ((luma - knee) / (1 - knee)) * 0.8);
        }
        if (weight > 0) {
          r += (br - r) * weight;
          g += (bg - g) * weight;
          b += (bb - b) * weight;
        }
      }
      if (tint !== 0) {
        // 肤色（r>g>b 且不太暗）全量偏移，其余像素按 30% 权重，避免整幅偏色
        const skin = r > 70 && r >= g && g >= b - 6 ? 1 : 0.3;
        r *= 1 + tint * skin;
        g *= 1 + tint * skin * 0.18;
        b *= 1 - tint * skin * 0.75;
      }
      r = (r * gain - 128) * contrastK + 128;
      g = (g * gain - 128) * contrastK + 128;
      b = (b * gain - 128) * contrastK + 128;
      data[i] = r < 0 ? 0 : r > 255 ? 255 : r;
      data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
    ctx.putImageData(frame, 0, 0);
    return canvas;
  }

  /** 局部画布：径向渐变层，alpha 随半径衰减 */
  function lightLayer(w, h, cx, cy, radius, rgb, alpha) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.min(1, alpha).toFixed(3)})`);
    grad.addColorStop(0.45, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.min(1, alpha * 0.55).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return canvas;
  }

  /** 打光：径向渐变 screen / overlay 叠加 + 对侧 multiply 压暗 + 可选边缘光（纯合成，不读像素） */
  function relightCanvas(canvas, p) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const dir = RT_DIRS[p.dir] || RT_DIRS.l;
    const power = Math.max(0, Math.min(100, p.power)) / 100;
    if (power <= 0.01) return canvas;
    const rgb = RT_TEMPS[p.temp] || RT_TEMPS.neutral;
    const diag = Math.hypot(w, h);
    const cx = w / 2 + dir[0] * w * 0.62;
    const cy = h / 2 + dir[1] * h * 0.62;
    const radius = diag * (0.62 + power * 0.18);
    const light = lightLayer(w, h, cx, cy, radius, rgb, 0.22 + power * 0.55);
    ctx.save();
    // 主光：screen 提亮
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(light, 0, 0);
    // 层次：overlay 让亮部更有质感，暗部不过曝
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = 0.35 * power;
    ctx.drawImage(light, 0, 0);
    ctx.globalAlpha = 1;
    // 对侧压暗：制造方向感与体积
    const darkLayer = lightLayer(w, h, w - cx, h - cy, radius * 0.95, [10, 12, 16], 0.35 * power);
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(darkLayer, 0, 0);
    if (p.rim) {
      // 边缘光：沿画面外圈勾一圈，靠光源一侧更亮
      const ring = document.createElement('canvas');
      ring.width = w;
      ring.height = h;
      const rctx = ring.getContext('2d');
      const outer = diag / 2;
      const grad = rctx.createRadialGradient(w / 2, h / 2, outer * 0.55, w / 2, h / 2, outer);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.72, 'rgba(0,0,0,0)');
      grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(0.55 * power).toFixed(3)})`);
      rctx.fillStyle = grad;
      rctx.fillRect(0, 0, w, h);
      rctx.globalCompositeOperation = 'destination-in';
      const mask = rctx.createLinearGradient(
        w / 2 - dir[0] * w * 0.5, h / 2 - dir[1] * h * 0.5,
        w / 2 + dir[0] * w * 0.5, h / 2 + dir[1] * h * 0.5,
      );
      mask.addColorStop(0, 'rgba(0,0,0,0)');
      mask.addColorStop(1, '#ffffff');
      rctx.fillStyle = mask;
      rctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'screen';
      ctx.drawImage(ring, 0, 0);
    }
    ctx.restore();
    return canvas;
  }

  function applyRetouchOp(canvas, mode, params) {
    return mode === 'light' ? relightCanvas(canvas, params) : retouchPortrait(canvas, params);
  }

  function rtNum(id, fallback) {
    const el = $(id);
    const value = el ? Number(el.value) : fallback;
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : fallback;
  }

  function rtParams() {
    return {
      smooth: rtNum('rtSmooth', 40),
      warm: rtNum('rtWarm', 50),
      bright: rtNum('rtBright', 50),
      contrast: rtNum('rtContrast', 50),
      highlight: rtNum('rtHl', 30),
      dir: rtDir,
      power: rtNum('rtPower', 55),
      temp: $('rtTemp') ? $('rtTemp').value : 'neutral',
      rim: Boolean($('rtRim') && $('rtRim').checked),
    };
  }

  function syncRtLabels() {
    RT_SLIDERS.forEach(([inputId, labelId]) => {
      const input = $(inputId);
      const label = $(labelId);
      if (input && label) label.textContent = input.value;
    });
  }

  function syncRtDirs() {
    document.querySelectorAll('#rtDirs .cv-dir-btn').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.dir === rtDir);
    });
  }

  function setRetouchMode(mode) {
    rtMode = mode === 'light' ? 'light' : 'portrait';
    document.querySelectorAll('#rtTabs .cv-seg-btn').forEach((btn) => {
      const on = btn.dataset.rt === rtMode;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if ($('rtPortrait')) $('rtPortrait').style.display = rtMode === 'portrait' ? 'block' : 'none';
    if ($('rtLight')) $('rtLight').style.display = rtMode === 'portrait' ? 'none' : 'block';
    scheduleRetouchPreview();
  }

  function openRetouch(mode) {
    const node = allfSingleImage();
    if (!node) return toast('先选中一张有图的图片节点');
    rtTarget = node;
    rtSource = null;
    $('rtTarget').textContent = '· ' + (node.title || '图片');
    $('rtStatus').textContent = '';
    $('rtSize').textContent = '';
    $('rtPreview').removeAttribute('src');
    syncRtLabels();
    syncRtDirs();
    closeOtherPanels('cvRetouchPanel');
    $('cvRetouchPanel').classList.add('show');
    setRetouchMode(mode || rtMode);
  }

  async function refreshRetouchPreview() {
    const node = rtTarget;
    if (!node || cv.nodes.indexOf(node) < 0) return;
    const token = ++rtPreviewToken;
    try {
      const img = await retouchSource(node);
      if (token !== rtPreviewToken) return;
      const canvas = scaledCanvas(img, RT_PREVIEW_MAX);
      applyRetouchOp(canvas, rtMode, rtParams());
      if (token !== rtPreviewToken) return;
      $('rtPreview').src = canvas.toDataURL('image/png');
      $('rtSize').textContent = `原图 ${img.naturalWidth}×${img.naturalHeight} · 预览 ${canvas.width}×${canvas.height}`;
    } catch (err) {
      if (token !== rtPreviewToken) return;
      $('rtStatus').textContent = '✗ 预览失败：' + (err && err.message ? err.message : String(err));
    }
  }

  function scheduleRetouchPreview() {
    if (rtTimer) clearTimeout(rtTimer);
    rtTimer = setTimeout(() => {
      rtTimer = null;
      void refreshRetouchPreview();
    }, 110);
  }

  /** 结果落成新节点：排在原节点右侧，原节点保持不动 */
  function addRetouchNode(node, src, title) {
    return addNode({
      id: uuid(),
      type: 'image',
      title: `${title} · ${node.title || '图片'}`,
      src,
      x: Math.round(node.x + (Number(node.w) || 280) + 32),
      y: Math.round(node.y),
      w: Number(node.w) || 280,
    });
  }

  function resetRetouch() {
    Object.keys(RT_DEFAULTS).forEach((id) => {
      if ($(id)) $(id).value = String(RT_DEFAULTS[id]);
    });
    rtDir = 'l';
    if ($('rtTemp')) $('rtTemp').value = 'neutral';
    if ($('rtRim')) $('rtRim').checked = false;
    syncRtLabels();
    syncRtDirs();
    $('rtStatus').textContent = '';
    scheduleRetouchPreview();
  }

  async function applyRetouch() {
    const node = rtTarget;
    if (!node || cv.nodes.indexOf(node) < 0 || !node.src) return toast('先选中一张有图的图片节点');
    const params = rtParams();
    const title = rtMode === 'light' ? '打光' : '人像质感';
    $('rtApply').disabled = true;
    $('rtStatus').textContent = '正在按原图全尺寸处理…';
    try {
      const img = await retouchSource(node);
      const longSide = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
      if (rtMode === 'portrait' && longSide > RT_CANVAS_MAX) {
        // 超大图：像素级操作超出 canvas 安全范围，交主进程 ffmpeg 同语义滤镜链
        $('rtStatus').textContent = `原图长边 ${longSide}，超过 ${RT_CANVAS_MAX}，改用 ffmpeg 处理…`;
        const res = await api.imageRetouch({ id: projectId(), file: nodeFilePath(node), params });
        if (!res || !res.ok) throw new Error((res && res.error) || '人像质感处理失败');
        const created = addRetouchNode(node, res.path, title);
        if (!created) throw new Error('画布节点已达上限，结果未加入画布');
        $('rtStatus').textContent = `✓ 已用 ffmpeg 按原图尺寸处理并生成新节点，原节点保留`;
        toast('已生成' + title + '结果');
        return;
      }
      const canvas = scaledCanvas(img, longSide);
      if (canvas.width * canvas.height > 40000000) throw new Error('原图超过 4000 万像素，请先缩图再处理');
      applyRetouchOp(canvas, rtMode, params);
      const src = await savePngAsset(toDataUrlSafe(canvas), rtMode === 'light' ? 'relight' : 'portrait');
      const created = addRetouchNode(node, src, title);
      if (!created) throw new Error('画布节点已达上限，结果未加入画布');
      $('rtStatus').textContent = `✓ 已生成 ${canvas.width}×${canvas.height} 新节点，原节点保留`;
      toast('已生成' + title + '结果');
    } catch (err) {
      $('rtStatus').textContent = '✗ ' + (err && err.message ? err.message : String(err));
    } finally {
      $('rtApply').disabled = false;
    }
  }

  /* ── 全景浏览：等距圆柱投影片元取样（WebGL 自研，不引三方库） ── */
  const PNO_FOV_MIN = 30;
  const PNO_FOV_MAX = 100;
  const PNO_PITCH_LIMIT = 85;
  const PNO_VS = 'attribute vec2 aPos;void main(){gl_Position=vec4(aPos,0.0,1.0);}';
  const PNO_FS = [
    'precision mediump float;',
    'uniform sampler2D uTex;',
    'uniform vec2 uRes;',
    'uniform float uYaw;',
    'uniform float uPitch;',
    'uniform float uFov;',
    'uniform float uAspect;',
    'const float PI = 3.14159265;',
    'void main(){',
    '  vec2 p = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;',
    '  p.x *= uAspect;',
    '  float t = tan(radians(uFov) * 0.5);',
    '  vec3 dir = normalize(vec3(p.x * t, p.y * t, -1.0));',
    '  float cp = cos(uPitch), sp = sin(uPitch);',
    '  dir = vec3(dir.x, dir.y * cp - dir.z * sp, dir.y * sp + dir.z * cp);',
    '  float cy = cos(uYaw), sy = sin(uYaw);',
    '  dir = vec3(dir.x * cy + dir.z * sy, dir.y, dir.z * cy - dir.x * sy);',
    '  float lon = atan(dir.x, -dir.z);',
    '  float lat = asin(clamp(dir.y, -1.0, 1.0));',
    '  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);',
    '  uv.y = clamp(uv.y, 0.0015, 0.9985);',
    '  gl_FragColor = texture2D(uTex, uv);',
    '}',
  ].join('\n');

  let pno = null;
  let pnoBound = false;
  let pnoSource = null; // { id, img }

  function pnoShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error('全景着色器编译失败：' + gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  /** 贴图取 2 的幂并水平 REPEAT：全景左右环绕没有接缝 */
  function pnoTexture(gl, img) {
    const max = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
    const pot = (value) => {
      let size = 2;
      const want = Math.max(2, value);
      while (size < want && size < max) size *= 2;
      return Math.min(max, size);
    };
    const w = pot(img.naturalWidth || 2);
    const h = pot(img.naturalHeight || 2);
    const stage = document.createElement('canvas');
    stage.width = w;
    stage.height = h;
    const ctx = stage.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  function pnoInit(canvas, img) {
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) return null;
    const program = gl.createProgram();
    gl.attachShader(program, pnoShader(gl, gl.VERTEX_SHADER, PNO_VS));
    gl.attachShader(program, pnoShader(gl, gl.FRAGMENT_SHADER, PNO_FS));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('全景着色器链接失败：' + gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const tex = pnoTexture(gl, img);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const state = {
      canvas,
      gl,
      program,
      tex,
      uTex: gl.getUniformLocation(program, 'uTex'),
      uRes: gl.getUniformLocation(program, 'uRes'),
      uAspect: gl.getUniformLocation(program, 'uAspect'),
      uYaw: gl.getUniformLocation(program, 'uYaw'),
      uPitch: gl.getUniformLocation(program, 'uPitch'),
      uFov: gl.getUniformLocation(program, 'uFov'),
      yaw: 0,
      pitch: 0,
      fov: 75,
      dirty: true,
      frames: 0,
      drag: null,
      raf: 0,
    };
    gl.uniform1i(state.uTex, 0);
    return state;
  }

  /** 只在视角变化后重绘（rAF 驱动），避免空转与撕裂 */
  function pnoRender() {
    const st = pno;
    if (!st) return;
    const { gl, canvas } = st;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round((rect.width || 1) * dpr));
    const h = Math.max(1, Math.round((rect.height || 1) * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.uniform2f(st.uRes, w, h);
    gl.uniform1f(st.uAspect, w / h);
    gl.uniform1f(st.uYaw, (st.yaw * Math.PI) / 180);
    gl.uniform1f(st.uPitch, (st.pitch * Math.PI) / 180);
    gl.uniform1f(st.uFov, st.fov);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    st.frames += 1;
    st.dirty = false;
    // 自检可读：当前视角与累计渲染帧数
    canvas.dataset.yaw = st.yaw.toFixed(2);
    canvas.dataset.pitch = st.pitch.toFixed(2);
    canvas.dataset.fov = st.fov.toFixed(0);
    canvas.dataset.frames = String(st.frames);
  }

  function pnoLoop() {
    if (!pno) return;
    if (pno.dirty) pnoRender();
    pno.raf = requestAnimationFrame(pnoLoop);
  }

  /** 交互即重绘：窗口被遮挡时 rAF 会被节流，直接补一帧保证拖拽不断帧 */
  function pnoKick() {
    if (!pno) return;
    pno.dirty = true;
    pnoRender();
  }

  function bindPanoEvents(canvas) {
    canvas.addEventListener('pointerdown', (e) => {
      if (!pno) return;
      pno.drag = { x: e.clientX, y: e.clientY };
      canvas.style.cursor = 'grabbing';
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* 合成事件没有真实 pointerId，忽略 */
      }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!pno || !pno.drag) return;
      const rect = canvas.getBoundingClientRect();
      const k = (pno.fov / Math.max(1, rect.height)) * 0.9;
      pno.yaw -= (e.clientX - pno.drag.x) * k;
      pno.pitch = Math.max(-PNO_PITCH_LIMIT, Math.min(PNO_PITCH_LIMIT, pno.pitch + (e.clientY - pno.drag.y) * k));
      pno.drag = { x: e.clientX, y: e.clientY };
      pnoKick();
    });
    const end = () => {
      if (pno) pno.drag = null;
      canvas.style.cursor = 'grab';
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', end);
    canvas.addEventListener('wheel', (e) => {
      if (!pno) return;
      e.preventDefault();
      pno.fov = Math.max(PNO_FOV_MIN, Math.min(PNO_FOV_MAX, pno.fov + (e.deltaY > 0 ? 4 : -4)));
      pnoKick();
    }, { passive: false });
    window.addEventListener('resize', () => {
      if (pno) pnoKick();
    });
  }

  async function openPanoView() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    if (pics.length !== 1) return toast('先只选一张全景图再浏览');
    const node = pics[0];
    const stage = $('cvPanoView');
    if (!stage) return;
    $('cvPanoName').textContent = '· ' + (node.title || '全景图');
    $('cvPanoStatus').textContent = '正在载入全景图…';
    stage.classList.add('show');
    try {
      if (!pnoSource || pnoSource.id !== node.id) {
        pnoSource = { id: node.id, img: await loadSourceImage(node) };
      }
      const canvas = $('cvPanoCanvas');
      const state = pnoInit(canvas, pnoSource.img);
      if (!state) throw new Error('当前环境不支持 WebGL，无法进行全景浏览');
      pno = state;
      if (!pnoBound) {
        bindPanoEvents(canvas);
        pnoBound = true;
      }
      pnoRender();
      pno.raf = requestAnimationFrame(pnoLoop);
      $('cvPanoStatus').textContent = `拖拽旋转 · 滚轮缩放 FOV ${PNO_FOV_MIN}–${PNO_FOV_MAX} · Esc 退出`;
    } catch (err) {
      pno = null;
      stage.classList.remove('show');
      const message = err && err.message ? err.message : String(err);
      $('panoStatus').textContent = '失败：' + message;
      toast('全景浏览失败：' + message);
    }
  }

  function closePanoView() {
    const stage = $('cvPanoView');
    if (!stage || !stage.classList.contains('show')) return false;
    if (pno) {
      cancelAnimationFrame(pno.raf);
      try {
        if (pno.tex) pno.gl.deleteTexture(pno.tex);
        pno.gl.deleteProgram(pno.program);
      } catch {
        /* 上下文可能已丢失 */
      }
    }
    pno = null;
    stage.classList.remove('show');
    $('cvPanoStatus').textContent = '拖拽旋转 · 滚轮缩放 FOV 30–100 · Esc 退出';
    return true;
  }

  /* ── 分镜组：逐格顺序生成，可按原宫格自动拼接 ── */
  let storyRunning = false;

  function storySpec() {
    const cols = Number(String($('storyGrid').value || '2x2').split('x')[0]) || 2;
    return { cols, total: cols * cols };
  }

  function updateStoryPromptHint() {
    const spec = storySpec();
    $('storyPrompts').placeholder = `每行一个镜头提示词，共 ${spec.total} 行`;
  }

  function updateStoryRunState() {
    const hasKey = !!(typeof state !== 'undefined' && state.info && state.info.hasImageKey);
    $('storyRun').disabled = storyRunning || !hasKey;
    if (!storyRunning && !hasKey) $('storyStatus').textContent = '请先在设置 → 模型接入配置图片 Key';
  }

  function openStory() {
    const wasOpen = $('cvStoryPanel').classList.contains('show');
    closeOtherPanels('cvStoryPanel');
    $('cvStoryPanel').classList.add('show');
    if (!wasOpen && !storyRunning) {
      $('storyStatus').textContent = '';
    }
    updateStoryPromptHint();
    updateStoryRunState();
  }

  async function runStory() {
    if (!projectId()) return toast('先打开或新建一个项目');
    if (storyRunning) return;
    const hasKey = !!(typeof state !== 'undefined' && state.info && state.info.hasImageKey);
    if (!hasKey) {
      updateStoryRunState();
      return toast('请先在设置 → 模型接入配置图片 Key');
    }
    const spec = storySpec();
    const lines = $('storyPrompts').value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length !== spec.total) {
      const message = `提示词行数不匹配：当前 ${lines.length} 行，${spec.cols}x${spec.cols} 需要 ${spec.total} 行，请${lines.length < spec.total ? '补足' : '删减'}后再生成`;
      $('storyStatus').textContent = message;
      return toast(message);
    }

    const size = ratioSize('16:9');
    const model = $('storyModel').value.trim() || undefined;
    const [pixelW, pixelH] = size.split('x').map(Number);
    const cellW = 280;
    const cellH = Math.max(1, Math.round(cellW * pixelH / pixelW));
    const stepX = cellW + 24;
    const stepY = cellH + 24;
    const base = viewCenter();
    const startX = Math.round(base.x - (spec.cols * stepX - 24) / 2);
    const startY = Math.round(base.y - (spec.cols * stepY - 24) / 2);
    const created = [];
    const failures = [];
    const storyboardId = 'g' + uuid();
    storyRunning = true;
    updateStoryRunState();
    try {
      for (let i = 0; i < lines.length; i++) {
        $('storyStatus').textContent = `正在生成 ${i + 1}/${spec.total}…`;
        try {
          const res = await api.generate({
            id: projectId(),
            prompt: lines[i],
            size,
            model,
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '图片生成失败');
          const node = addNode({
            id: uuid(),
            type: 'image',
            src: res.path,
            title: `分镜 ${i + 1}`,
            prompt: lines[i],
            group: storyboardId,
            x: startX + (i % spec.cols) * stepX,
            y: startY + Math.floor(i / spec.cols) * stepY,
            w: cellW,
          });
          if (!node) throw new Error('图片已生成，但画布节点已达上限，未能加入画布');
          created.push(node);
        } catch (err) {
          failures.push({ line: i + 1, error: err && err.message ? err.message : String(err) });
        }
      }

      if (created.length) {
        cv.groups.push({
          id: storyboardId,
          kind: 'storyboard',
          name: `分镜组 ${cv.groups.filter((group) => group.kind === 'storyboard').length + 1}`,
        });
        cv.sel = new Set(created.map((node) => node.id));
        renderAll();
        pushHistory();
        scheduleSave();
      }

      let summary = `已生成 ${created.length}/${spec.total} 格`;
      if (failures.length) {
        summary += '；失败：' + failures.map((item) => `第 ${item.line} 行（${item.error}）`).join('；');
      }
      if ($('storyStitch').checked) {
        if (!failures.length && created.length === spec.total) {
          $('storyStatus').textContent = '正在自动拼接…';
          cv.sel = new Set(created.map((node) => node.id));
          applySelection();
          const previousTargets = stTargets;
          const previousCols = $('stCols').value;
          stTargets = created;
          $('stCols').value = String(spec.cols);
          let stitched = false;
          try {
            stitched = await applyStitch();
          } finally {
            stTargets = previousTargets;
            $('stCols').value = previousCols;
          }
          if (stitched) {
            summary += '；已自动拼接';
          } else {
            const stitchError = $('stStatus').textContent.replace(/^✗\s*/, '') || '未知错误';
            summary += '；自动拼接失败：' + stitchError;
          }
        } else {
          summary += '；存在失败格，未自动拼接';
        }
      }
      $('storyStatus').textContent = summary;
    } catch (err) {
      $('storyStatus').textContent = '失败：' + (err && err.message ? err.message : String(err));
    } finally {
      storyRunning = false;
      updateStoryRunState();
    }
  }

  /* ── ComfyUI 本地工作流 ── */
  let comfyWorkflowText = '';
  let comfyImgPath = '';

  function openComfy() {
    $('cvExportPanel').classList.remove('show');
    $('cvBatchPanel').classList.remove('show');
    $('cvImagePanel').classList.remove('show');
    closeOtherPanels('cvComfyPanel');
    $('cvComfyPanel').classList.add('show');
    restoreComfyFrames();
  }

  /* ── 首尾帧：仅 ComfyUI 链路，工作流须声明占位符才执行 ── */
  const comfyFrames = { first: null, last: null };

  function frameSelectId(key) {
    return key === 'first' ? 'cvFirstFrame' : 'cvLastFrame';
  }

  function frameNameId(key) {
    return key === 'first' ? 'cvFirstFrameName' : 'cvLastFrameName';
  }

  function renderComfyFrames() {
    ['first', 'last'].forEach((key) => {
      const sel = $(frameSelectId(key));
      if (!sel) return;
      const previous = sel.value;
      sel.innerHTML = '';
      sel.appendChild(new Option('无', 'none'));
      cv.nodes
        .filter((node) => node.type === 'image' && node.src)
        .slice(0, 60)
        .forEach((node) => sel.appendChild(new Option((node.title || '图片节点').slice(0, 16), 'node:' + node.id)));
      sel.appendChild(new Option('本地文件…', 'local'));
      const chosen = comfyFrames[key];
      let value = 'none';
      if (chosen && chosen.nodeId && cv.nodes.some((node) => node.id === chosen.nodeId)) value = 'node:' + chosen.nodeId;
      else if (chosen && chosen.path) value = 'local';
      else if (previous && Array.from(sel.options).some((opt) => opt.value === previous)) value = previous;
      sel.value = value;
      const nameInput = $(frameNameId(key));
      if (nameInput) nameInput.value = chosen && chosen.name ? chosen.name : '';
    });
  }

  /** 首尾帧写入单选节点的 meta，换节点后仍能恢复 */
  function persistComfyFrames() {
    if (cv.sel.size !== 1) return;
    const node = cv.nodes.find((n) => cv.sel.has(n.id));
    if (!node) return;
    node.meta = Object.assign({}, node.meta || {}, {
      comfyFrames: {
        first: comfyFrames.first ? { path: comfyFrames.first.path, name: comfyFrames.first.name } : null,
        last: comfyFrames.last ? { path: comfyFrames.last.path, name: comfyFrames.last.name } : null,
      },
    });
    scheduleSave();
  }

  function restoreComfyFrames() {
    comfyFrames.first = null;
    comfyFrames.last = null;
    if (cv.sel.size === 1) {
      const node = cv.nodes.find((n) => cv.sel.has(n.id));
      const saved = node && node.meta && node.meta.comfyFrames;
      if (saved && saved.first && saved.first.path) {
        comfyFrames.first = { path: saved.first.path, name: saved.first.name || '' };
      }
      if (saved && saved.last && saved.last.path) {
        comfyFrames.last = { path: saved.last.path, name: saved.last.name || '' };
      }
    }
    renderComfyFrames();
  }

  async function onFrameChange(key) {
    const sel = $(frameSelectId(key));
    if (!sel) return;
    const value = sel.value;
    if (value === 'none') {
      comfyFrames[key] = null;
      renderComfyFrames();
      persistComfyFrames();
      return;
    }
    if (value === 'local') {
      const picked = await api.pickMedia('image');
      if (!picked) {
        comfyFrames[key] = null;
        renderComfyFrames();
        return;
      }
      comfyFrames[key] = { path: picked.path, name: picked.name };
      renderComfyFrames();
      persistComfyFrames();
      return;
    }
    const nodeId = value.replace(/^node:/, '');
    const node = cv.nodes.find((n) => n.id === nodeId);
    if (!node || !node.src) {
      comfyFrames[key] = null;
      renderComfyFrames();
      return toast('这张图片节点还没有素材');
    }
    comfyFrames[key] = {
      path: nodeFilePath(node),
      name: (node.title || refFileName({ path: node.src })).slice(0, 40),
      nodeId,
    };
    renderComfyFrames();
    persistComfyFrames();
  }

  /** 占位符替换进 JSON 正文前，先按 JSON 字符串转义 */
  function jsonPathEscape(file) {
    return String(file || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  async function pickComfyWorkflow() {
    const wf = await api.pickComfyWorkflow();
    if (!wf) return;
    comfyWorkflowText = wf.text;
    $('comfyWfName').value = wf.name;
    $('comfyWfInfo').textContent = '· ' + Math.round(wf.text.length / 1024) + ' KB';
    toast('工作流已载入');
  }

  async function runComfy() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    if (!comfyWorkflowText) return toast('先选择工作流 JSON');
    const prompt = $('comfyPrompt').value.trim();
    if (!prompt) return toast('先写提示词');
    // 首尾帧：工作流必须声明占位符，否则明确中止而不是假执行
    const hasFirstSlot = /\{\{\s*first_frame\s*\}\}/.test(comfyWorkflowText);
    const hasLastSlot = /\{\{\s*last_frame\s*\}\}/.test(comfyWorkflowText);
    if ((comfyFrames.first && !hasFirstSlot) || (comfyFrames.last && !hasLastSlot)) {
      $('comfyStatus').textContent = '已中止：当前工作流未配置首尾帧输入（需 {{first_frame}} / {{last_frame}} 占位符）';
      return toast('当前工作流未配置首尾帧输入（需 {{first_frame}} / {{last_frame}} 占位符）');
    }
    let workflowText = comfyWorkflowText;
    if (comfyFrames.first) {
      workflowText = workflowText.replace(/\{\{\s*first_frame\s*\}\}/g, jsonPathEscape(comfyFrames.first.path));
    }
    if (comfyFrames.last) {
      workflowText = workflowText.replace(/\{\{\s*last_frame\s*\}\}/g, jsonPathEscape(comfyFrames.last.path));
    }
    const log = $('comfyLog');
    log.classList.add('show');
    log.textContent = '';
    $('comfyStatus').textContent = '提交中…';
    $('comfyRun').disabled = true;
    try {
      const res = await api.comfyRun({
        projectId: id,
        workflow: workflowText,
        prompt,
        negative: $('comfyNeg').value.trim(),
        seed: Number($('comfySeed').value) || 0,
        imageFile: comfyImgPath || undefined,
      });
      if (res.ok) {
        $('comfyStatus').textContent = `完成，生成 ${res.items.length} 个产出（种子 ${res.seed}）`;
        const base = viewCenter();
        res.items.forEach((item, i) => {
          const ext = (item.name.split('.').pop() || '').toLowerCase();
          const isVideo = ['mp4', 'webm', 'mov', 'gif'].includes(ext);
          addNode({
            id: uuid(),
            type: isVideo ? 'video' : 'image',
            title: 'ComfyUI 产出',
            src: item.path,
            x: base.x - 160 + (i % 3) * 360,
            y: base.y - 100 + Math.floor(i / 3) * 340,
            w: isVideo ? 320 : 280,
          });
        });
      } else {
        $('comfyStatus').textContent = '失败：' + res.error;
      }
    } catch (err) {
      $('comfyStatus').textContent = '出错：' + (err && err.message ? err.message : String(err));
    } finally {
      $('comfyRun').disabled = false;
    }
  }

  /* ── 载入 ── */
  async function enter() {
    const id = projectId();
    if (!id) {
      cv.nodes = [];
      cv.edges = [];
      cv.groups = [];
      cv.sel.clear();
      renderAll();
      return;
    }
    if (cv.loadedFor === id) return;
    const data = await api.canvasLoad(id);
    cv.loadedFor = id;
    let migratedNodeType = false;
    cv.nodes = (data && data.nodes) || [];
    cv.nodes.forEach((node) => {
      ensureNodeVisible(node);
      if (node.type === 'imageGen') {
        node.type = 'image';
        if (!node.w) node.w = 280;
        migratedNodeType = true;
        return;
      }
      // 旧版视频生成节点统一迁移为视频节点（预览框 + 悬浮卡片），保留原有生成参数
      if (node.type === 'videoGen') {
        node.type = 'video';
        if (!node.w || node.w < 320) node.w = 520;
        if (!node.resolution) node.resolution = '1080P';
        if (!node.count) node.count = 1;
        if (!node.mode) node.mode = 'text';
        if (!node.engine) node.engine = node.workflow ? 'comfy' : 'direct';
        if (!Array.isArray(node.frameRefIds)) node.frameRefIds = [];
        migratedNodeType = true;
      }
      // 视频节点运行时字段补齐（srcKind / fps / playback / videoMeta / poster）
      if (node.type === 'video') normalizeVideoNode(node);
    });
    cv.edges = (data && data.edges) || [];
    cv.groups = (data && data.groups) || [];
    cv.mode = (data && data.mode) || 'free';
    cv.view = (data && data.view) || { x: 40, y: 40, k: 1 };
    cv.settings = (data && data.settings) || Object.assign({}, DEFAULT_SETTINGS);
    cv.share = Object.assign({ access: 'private' }, (data && data.share) || {});
    cv.sel.clear();
    historyStack.reset(cv.history, snapshot());
    setMode(cv.mode, true);
    renderAll();
    applySettings();
    const title = $('cvProjName');
    if (title && typeof state !== 'undefined' && state.current) title.textContent = state.current.name || '未命名项目';
    $('cvSaved').textContent = '已保存';
    if (migratedNodeType) scheduleSave();
  }

  function setMode(mode, quiet) {
    cv.mode = mode;
    vp().classList.toggle('mode-node', mode === 'node');
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    if (!quiet) scheduleSave();
  }

  /* ── 快捷键 ── */
  /** 渲染快捷键面板（数据来自 CANVAS_SHORTCUTS） */
  function renderShortcuts() {
    const list = document.querySelector('#cvShortcutsPanel .cv-kbd-list');
    if (!list) return;
    list.textContent = '';
    CANVAS_SHORTCUTS.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'cv-kbd-row';
      const keys = document.createElement('b');
      keys.textContent = item.keys;
      const desc = document.createElement('span');
      desc.textContent = item.desc;
      row.append(keys, desc);
      list.appendChild(row);
    });
  }

  /* ── 角色造型室：换装条目 + 四视角生成 + 三视图合成（落在角色节点 outfits / views） ── */
  let chrTarget = null;
  let chrDraft = { id: '', name: '', prompt: '', ref: '' };

  function characterName(node) {
    return node.name || node.title || '角色';
  }

  /** 角色外貌锚点：主体节点用 anchor，角色卡（图片节点）退回提示词 */
  function characterAnchor(node) {
    return String(node.anchor || node.prompt || '').trim();
  }

  function characterOutfits(node) {
    return Array.isArray(node.outfits) ? node.outfits : [];
  }

  function characterCurrentOutfit(node) {
    return characterOutfits(node).find((item) => item && item.current) || null;
  }

  /** 当前造型的提示词：供生成时拼装，未设置返回空串 */
  function characterOutfitPrompt(node) {
    const current = characterCurrentOutfit(node);
    return current && current.prompt ? String(current.prompt) : '';
  }

  function characterViews(node) {
    return Array.isArray(node.views) ? node.views : [];
  }

  /** 造型室可用的节点：单个选中的主体（角色卡）或有图图片节点 */
  function charPanelTarget() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id) && (n.type === 'subject' || (n.type === 'image' && n.src)));
    return cv.sel.size === 1 && picked.length === 1 ? picked[0] : null;
  }

  function openCharPanel(node) {
    const target = node || charPanelTarget();
    if (!target) return toast('先选中一个角色节点（主体节点或角色参考图）');
    chrTarget = target;
    chrDraft = { id: '', name: '', prompt: '', ref: '' };
    $('chrStatus').textContent = '';
    $('chrViewStatus').textContent = '';
    renderCharPanel();
    closeOtherPanels('cvCharPanel');
    $('cvCharPanel').classList.add('show');
  }

  function renderCharPanel() {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    if (!node) return;
    $('chrTarget').textContent = '· ' + characterName(node);
    $('chrOutfitName').value = chrDraft.name;
    $('chrOutfitPrompt').value = chrDraft.prompt;
    $('chrOutfitRefName').textContent = chrDraft.ref ? '已选择' : '未选择';
    $('chrOutfitAdd').textContent = chrDraft.id ? '保存修改' : '添加服饰';

    const list = $('chrOutfitList');
    list.textContent = '';
    const outfits = characterOutfits(node);
    if (!outfits.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-sq-hint';
      empty.textContent = '还没有服装条目：填名称与提示词后点「添加服饰」';
      list.appendChild(empty);
    }
    outfits.forEach((outfit, index) => {
      const row = document.createElement('div');
      row.className = 'cv-outfit-row' + (outfit.current ? ' on' : '');
      row.dataset.outfit = outfit.id || String(index);
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = (outfit.current ? '当前 · ' : '') + (outfit.name || `服饰 ${index + 1}`);
      nm.title = [outfit.prompt, outfit.ref].filter(Boolean).join(' · ');
      const tag = document.createElement('span');
      tag.className = 'tg';
      tag.textContent = outfit.current ? '参与生成' : '';
      const small = (text, fn, disabled) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.style.cssText = 'padding:2px 8px;font-size:11px';
        btn.textContent = text;
        btn.disabled = Boolean(disabled);
        btn.onclick = (event) => {
          event.stopPropagation();
          fn();
        };
        return btn;
      };
      row.append(
        nm,
        tag,
        small(outfit.current ? '当前造型' : '设为当前', () => setCharOutfitCurrent(index), outfit.current),
        small('编辑', () => editCharOutfit(index)),
        small('删除', () => deleteCharOutfit(index)),
      );
      list.appendChild(row);
    });

    const grid = $('chrViewList');
    grid.textContent = '';
    const views = characterViews(node);
    CV_CHAR_VIEWS.forEach((view) => {
      const record = views.find((item) => item && item.key === view.key);
      const cell = document.createElement('div');
      cell.className = 'cv-view-cell';
      cell.dataset.view = view.key;
      if (record && record.src) {
        const img = document.createElement('img');
        img.src = record.src;
        img.alt = `${characterName(node)} ${view.label}`;
        img.draggable = false;
        cell.appendChild(img);
      } else {
        const empty = document.createElement('div');
        empty.className = 'em';
        empty.textContent = '未生成';
        cell.appendChild(empty);
      }
      const label = document.createElement('span');
      label.textContent = view.label + (record ? ' · 已完成' : '');
      cell.appendChild(label);
      grid.appendChild(cell);
    });
  }

  async function pickCharOutfitRef() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    const file = (files || []).find((item) => item.kind === 'image');
    if (!file) return toast('没有选中图片');
    chrDraft.ref = file.path;
    $('chrOutfitRefName').textContent = '已选择';
    toast('服饰参考图已选');
  }

  function clearCharOutfitDraft() {
    chrDraft = { id: '', name: '', prompt: '', ref: '' };
    renderCharPanel();
  }

  function saveCharOutfit() {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    if (!node) return toast('先选中一个角色节点');
    const name = String($('chrOutfitName').value || '').trim();
    const prompt = String($('chrOutfitPrompt').value || '').trim();
    if (!name) return toast('先填服饰名称，例如「常服」「战袍」');
    if (!prompt) return toast('先填服饰提示词，例如「深蓝工装夹克、黑色针织靴」');
    if (!Array.isArray(node.outfits)) node.outfits = [];
    if (chrDraft.id) {
      const target = node.outfits.find((item) => item.id === chrDraft.id);
      if (target) Object.assign(target, { name, prompt, ref: chrDraft.ref || '' });
    } else {
      node.outfits.push({
        id: uuid(),
        name,
        prompt,
        ref: chrDraft.ref || '',
        current: node.outfits.length === 0,
      });
    }
    chrDraft = { id: '', name: '', prompt: '', ref: '' };
    $('chrStatus').textContent = `已保存服饰「${name}」，共 ${node.outfits.length} 套`;
    toast(`已保存服饰「${name}」`);
    renderCharPanel();
    pushHistory();
    scheduleSave();
  }

  function editCharOutfit(index) {
    const outfit = characterOutfits(chrTarget)[index];
    if (!outfit) return;
    chrDraft = { id: outfit.id || '', name: outfit.name || '', prompt: outfit.prompt || '', ref: outfit.ref || '' };
    renderCharPanel();
  }

  function setCharOutfitCurrent(index) {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    const outfit = node ? characterOutfits(node)[index] : null;
    if (!node || !outfit) return;
    node.outfits.forEach((item) => { item.current = item === outfit; });
    $('chrStatus').textContent = `当前造型：${outfit.name}（后续生成会带上这套外观）`;
    renderCharPanel();
    pushHistory();
    scheduleSave();
  }

  function deleteCharOutfit(index) {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    const outfit = node ? characterOutfits(node)[index] : null;
    if (!node || !outfit) return;
    openConfirm({
      title: '删除服饰',
      message: `将删除服饰「${outfit.name || '未命名'}」（名称、提示词与参考图），不可恢复。确定删除吗？`,
      okText: '确认删除',
      onOk: () => {
        node.outfits = characterOutfits(node).filter((item) => item !== outfit);
        if (!node.outfits.some((item) => item.current) && node.outfits.length) node.outfits[0].current = true;
        pushHistory();
        scheduleSave();
        renderCharPanel();
        $('chrStatus').textContent = `已删除服饰「${outfit.name || '未命名'}」，剩余 ${node.outfits.length} 套`;
        $('cvCharPanel').classList.add('show');
      },
    });
  }

  /** 结果节点按视角横排，避免四次请求都落在同一坐标 */
  function placeViewNode(node, x, y) {
    if (!node) return;
    node.x = Math.round(x);
    node.y = Math.round(y);
    const el = wd().querySelector(`.cv-node[data-id="${node.id}"]`);
    if (!el) return;
    el.style.left = node.x + 'px';
    el.style.top = node.y + 'px';
  }

  async function runCharViews() {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    const status = $('chrViewStatus');
    if (!node) return;
    if (!node.src) {
      status.textContent = '这个角色节点还没有参考图：先在节点上「选参考图」，四视角不伪造结果';
      return toast('先给角色节点选参考图');
    }
    if (!hasImageKey()) {
      status.textContent = '请先在 设置 → 模型接入 配置图片接口，四视角不会生成假图';
      return toast('请先在设置 → 模型接入配置图片接口');
    }
    const button = $('chrViewsAll');
    button.disabled = true;
    const name = characterName(node);
    const anchor = characterAnchor(node);
    const outfit = characterOutfitPrompt(node);
    const originX = Math.round(node.x);
    const originY = Math.round(node.y + (nodeSize(node).h || 200) + 40);
    const stepX = (Number(node.w) || 280) + 20;
    node.views = [];
    let created = 0;
    try {
      for (let i = 0; i < CV_CHAR_VIEWS.length; i += 1) {
        const view = CV_CHAR_VIEWS[i];
        const look = [anchor, outfit].filter(Boolean).join('，');
        const prompt = `角色定妆照：${name}${look ? '，' + look : ''}，${view.prompt}；同一角色的五官、发型、服装与比例在各视角保持一致，纯浅灰背景，柔和均匀布光，全身入画，无文字标注`;
        status.textContent = `正在生成 ${view.label}（${i + 1}/${CV_CHAR_VIEWS.length}）…`;
        const res = await runCloudImageOp('charview', node, {
          prompt,
          allowSubject: true,
          statusHook: (text) => { status.textContent = `${view.label}：${text}`; },
        });
        if (!res || !res.ok) {
          status.textContent = `${view.label} 生成失败：${(res && res.error) || '未知原因'}`;
          break;
        }
        const made = res.results && res.results[0] ? res.results[0].node : null;
        if (!made) break;
        placeViewNode(made, originX + i * stepX, originY);
        node.views.push({ key: view.key, label: view.label, nodeId: made.id, src: made.src, at: Date.now() });
        created += 1;
      }
    } finally {
      button.disabled = false;
      drawEdges();
      pushHistory();
      scheduleSave();
      renderCharPanel();
    }
    if (created === CV_CHAR_VIEWS.length) status.textContent = '四个视角已生成，可以直接合成三视图';
    else if (created) status.textContent = `已生成 ${created}/${CV_CHAR_VIEWS.length} 个视角（失败原因见上）`;
  }

  /** 三视图取 正面 / 侧面 / 背面，缺失时按生成顺序补足三张 */
  function triViewPicks(node) {
    const views = characterViews(node).filter((item) => item && item.src);
    const picked = [];
    CV_CHAR_TRIVIEW.forEach((key) => {
      const found = views.find((item) => item.key === key);
      if (found) picked.push(found);
    });
    views.forEach((item) => {
      if (picked.length < 3 && !picked.includes(item)) picked.push(item);
    });
    return picked.slice(0, 3);
  }

  async function composeTriView() {
    const node = chrTarget && cv.nodes.indexOf(chrTarget) >= 0 ? chrTarget : null;
    const status = $('chrViewStatus');
    if (!node) return;
    const picks = triViewPicks(node);
    if (picks.length < 3) {
      status.textContent = '先按四个视角生成图片，至少三个视角才能合成三视图';
      return toast('至少需要三个视角图');
    }
    const button = $('chrTriView');
    button.disabled = true;
    status.textContent = '正在本地拼接三视图…';
    try {
      const imgs = [];
      for (const item of picks) imgs.push(await loadLocalImage(item.src));
      const tileW = 420;
      const gap = 14;
      const pad = 18;
      const labelH = 32;
      const tileH = Math.max(...imgs.map((img) => Math.round(tileW * (img.naturalHeight || 1) / (img.naturalWidth || 1))));
      const canvas = document.createElement('canvas');
      canvas.width = pad * 2 + tileW * 3 + gap * 2;
      canvas.height = pad * 2 + tileH + labelH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#121212';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textBaseline = 'middle';
      ctx.font = '16px sans-serif';
      imgs.forEach((img, index) => {
        const x = pad + index * (tileW + gap);
        const h = Math.round(tileW * (img.naturalHeight || 1) / (img.naturalWidth || 1));
        ctx.drawImage(img, x, pad + Math.round((tileH - h) / 2), tileW, h);
        ctx.fillStyle = '#c9a94e';
        ctx.fillRect(x, pad + tileH + 9, 3, 14);
        ctx.fillStyle = '#e6e6e6';
        ctx.fillText(`${picks[index].label} · ${characterName(node)}`, x + 10, pad + tileH + labelH / 2 + 2);
      });
      const src = await savePngAsset(toDataUrlSafe(canvas), 'char-triview');
      const created = addNode({
        id: uuid(),
        type: 'image',
        title: `三视图 · ${characterName(node)}`,
        src,
        x: Math.round(node.x),
        y: Math.round(node.y + (nodeSize(node).h || 200) + 40 + 480),
        w: 520,
      });
      if (!created) throw new Error('三视图已拼好，但画布节点已达上限');
      node.triView = { src, nodeId: created.id, views: picks.map((item) => item.key), at: Date.now() };
      pushHistory();
      scheduleSave();
      status.textContent = `三视图已合成（${picks.map((item) => item.label).join(' / ')}），落成新图片节点`;
      toast('三视图已合成');
    } catch (err) {
      status.textContent = '合成失败：' + (err && err.message ? err.message : String(err));
    } finally {
      button.disabled = false;
      renderCharPanel();
    }
  }

  /* ── 剧本设定器：结构化设定 → 节点 setting，可固定规则拼成提示词 ── */
  let ssTarget = null;

  function scriptSetTarget() {
    const picked = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'script');
    return cv.sel.size === 1 && picked.length === 1 ? picked[0] : null;
  }

  /** 每行 名称|定位|动机 */
  function parseScriptCast(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split('|').map((part) => part.trim());
        return { name: parts[0] || '', role: parts[1] || '', motive: parts[2] || '' };
      });
  }

  function castToText(cast) {
    return (Array.isArray(cast) ? cast : [])
      .map((item) => [item.name, item.role, item.motive].filter(Boolean).join('|'))
      .filter(Boolean)
      .join('\n');
  }

  function readScriptSettingForm() {
    const val = (id) => String(($(id) && $(id).value) || '').trim();
    const text = val('ssDuration');
    return {
      genre: val('ssGenre'),
      tone: val('ssTone'),
      durationText: text,
      duration: /^\d+$/.test(text) ? Number(text) : 0,
      audience: val('ssAudience'),
      cast: parseScriptCast(($('ssCast') && $('ssCast').value) || ''),
      world: val('ssWorld'),
      bans: String(($('ssBans') && $('ssBans').value) || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      style: val('ssStyle'),
    };
  }

  /** 目标时长校验：必须是正整数秒 */
  function scriptSettingIssue(setting) {
    const text = String(setting.durationText || '').trim();
    if (!text) return '目标时长必填，且必须是正整数秒（如 90）';
    if (!/^\d+$/.test(text) || Number(text) <= 0) return `目标时长必须是正整数秒，当前是「${text}」`;
    return '';
  }

  /** 固定拼装规则：字段顺序与标签固定，空字段跳过 */
  function scriptSettingPrompt(setting) {
    const lines = [];
    CV_SCRIPT_SETTING_FIELDS.forEach(([key, label]) => {
      if (key === 'cast') {
        const cast = (setting.cast || []).filter((item) => item.name || item.role || item.motive);
        if (!cast.length) return;
        lines.push(`【${label}】`);
        cast.forEach((item) => lines.push('- ' + [item.name, item.role, item.motive].filter(Boolean).join('|')));
        return;
      }
      if (key === 'bans') {
        const bans = (setting.bans || []).filter(Boolean);
        if (!bans.length) return;
        lines.push(`【${label}】`);
        bans.forEach((item) => lines.push('- ' + item));
        return;
      }
      if (key === 'duration') {
        if (Number(setting.duration) > 0) lines.push(`【${label}】${Number(setting.duration)} 秒`);
        return;
      }
      const value = String(setting[key] || '').trim();
      if (value) lines.push(`【${label}】${value}`);
    });
    return lines.join('\n');
  }

  function fillScriptSetForm(node) {
    const setting = node && node.setting && typeof node.setting === 'object' ? node.setting : {};
    $('ssGenre').value = setting.genre || '';
    $('ssTone').value = setting.tone || '';
    $('ssDuration').value = Number(setting.duration) > 0 ? String(setting.duration) : '';
    $('ssAudience').value = setting.audience || '';
    $('ssCast').value = castToText(setting.cast);
    $('ssWorld').value = setting.world || '';
    $('ssBans').value = (Array.isArray(setting.bans) ? setting.bans : []).join('\n');
    $('ssStyle').value = setting.style || '';
  }

  function renderScriptSetPrompt() {
    const text = scriptSettingPrompt(readScriptSettingForm());
    $('ssPromptPreview').textContent = text || '（尚未填写设定字段）';
    return text;
  }

  function openScriptSet(node) {
    const target = node || scriptSetTarget();
    if (!target) return toast('先选中一个脚本节点，再打开剧本设定器');
    ssTarget = target;
    $('ssTarget').textContent = '· ' + (target.title || '脚本');
    $('ssStatus').textContent = '';
    $('ssDurErr').textContent = '';
    fillScriptSetForm(target);
    renderScriptSetPrompt();
    closeOtherPanels('cvScriptSetPanel');
    $('cvScriptSetPanel').classList.add('show');
  }

  /** 收集表单并校验；不通过时把原因写到时长字段下方并返回 null */
  function collectScriptSetting() {
    const node = ssTarget && cv.nodes.indexOf(ssTarget) >= 0 ? ssTarget : null;
    if (!node) {
      toast('先选中一个脚本节点');
      return null;
    }
    const setting = readScriptSettingForm();
    const issue = scriptSettingIssue(setting);
    $('ssDurErr').textContent = issue;
    if (issue) {
      $('ssStatus').textContent = '未写入：' + issue;
      toast(issue);
      return null;
    }
    return { node, setting };
  }

  function settingPayload(setting) {
    return {
      genre: setting.genre,
      tone: setting.tone,
      duration: setting.duration,
      audience: setting.audience,
      cast: setting.cast,
      world: setting.world,
      bans: setting.bans,
      style: setting.style,
    };
  }

  function saveScriptSetting() {
    const collected = collectScriptSetting();
    if (!collected) return;
    const { node, setting } = collected;
    node.setting = settingPayload(setting);
    node.settingAt = new Date().toISOString();
    $('ssStatus').textContent = `设定已写入节点（${node.setting.cast.length} 个角色 / ${node.setting.bans.length} 条禁忌）`;
    toast('剧本设定已保存到脚本节点');
    pushHistory();
    scheduleSave();
  }

  function applyScriptSetting() {
    const collected = collectScriptSetting();
    if (!collected) return;
    const { node, setting } = collected;
    node.setting = settingPayload(setting);
    node.settingAt = new Date().toISOString();
    node.prompt = scriptSettingPrompt(setting);
    $('ssStatus').textContent = `已套用到节点提示词（${node.prompt.split('\n').length} 行），内容见下方预览`;
    toast('设定已套用到该脚本节点提示词');
    pushHistory();
    scheduleSave();
  }

  function clearScriptSetting() {
    const node = ssTarget && cv.nodes.indexOf(ssTarget) >= 0 ? ssTarget : null;
    if (!node) return toast('先选中一个脚本节点');
    openConfirm({
      title: '清空设定',
      message: `将清空脚本节点「${node.title || '脚本'}」的结构化设定（题材 / 基调 / 时长 / 角色 / 禁忌等），节点提示词保持不变。确定清空吗？`,
      okText: '确认清空',
      onOk: () => {
        delete node.setting;
        delete node.settingAt;
        fillScriptSetForm(node);
        renderScriptSetPrompt();
        pushHistory();
        scheduleSave();
        $('ssStatus').textContent = '设定已清空，节点提示词保持不变';
        $('cvScriptSetPanel').classList.add('show');
      },
    });
  }

  /* ── 工具箱：按 视频 / 音频 / 图片 聚合本地媒体处理入口，点击直接开对应面板 ── */
  const CV_TOOLBOX_NEED_LABEL = { video: '视频', audio: '音频', image: '图片' };

  function openToolbox() {
    renderToolbox();
    closeOtherPanels('cvToolboxPanel');
    $('cvToolboxPanel').classList.add('show');
  }

  function renderToolbox() {
    const box = $('cvToolboxBody');
    if (!box) return;
    box.textContent = '';
    CV_TOOLBOX.forEach((group) => {
      const wrap = document.createElement('div');
      wrap.className = 'cv-tb-group';
      const title = document.createElement('div');
      title.className = 'cv-allf-title';
      title.textContent = group.group;
      const grid = document.createElement('div');
      grid.className = 'cv-allf-grid';
      group.items.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cv-allf-item';
        btn.dataset.tool = item.name;
        btn.textContent = item.name;
        btn.title = item.kind === 'cli'
          ? `拖到画布，或点击后添加「${item.name}」节点`
          : `选中${CV_TOOLBOX_NEED_LABEL[item.need]}节点后直接打开${item.name}面板`;
        // CLI 条目支持拖拽添加：把预设名塞进 dataTransfer，画布 drop 时据此建节点
        if (item.kind === 'cli') {
          btn.draggable = true;
          btn.addEventListener('dragstart', (event) => {
            event.dataTransfer.setData('application/x-cv-cli', item.preset);
            event.dataTransfer.effectAllowed = 'copy';
          });
        }
        btn.onclick = () => toolboxRun(item);
        grid.appendChild(btn);
      });
      wrap.append(title, grid);
      box.appendChild(wrap);
    });
  }

  function toolboxRun(item) {
    if (item && item.kind === 'cli') {
      createCliNode(item.preset);
      return;
    }
    const label = CV_TOOLBOX_NEED_LABEL[item.need] || '媒体';
    const node = cv.sel.size === 1 ? cv.nodes.find((n) => cv.sel.has(n.id) && n.type === item.need && n.src) : null;
    if (!node) return toast(`先选中一个${label}节点，再打开${item.name}`);
    $('cvToolboxPanel').classList.remove('show');
    if (item.act === 'shots') return openShots();
    if (item.act === 'grid') return openGridSplit();
    if (item.act === 'annotate') return openAnnotate();
    if (item.act === 'portrait') return openRetouch('portrait');
    if (item.act === 'light') return openRetouch('light');
    if (item.act === 'outpaint') return openImageTools(node);
    if (item.act === 'pano') return openPanoView();
    // 视频 / 音频入口共用视频工具面板，按锚点滚到对应分区
    return openVideoTools(item.anchor);
  }

  /* ── 全部功能面板：按分组聚合已有能力入口 ── */
  function closeAllFeatures() {
    const panel = $('cvAllFeaturesPanel');
    if (panel) panel.classList.remove('show');
  }

  function allfSingleImage() {
    const pics = cv.nodes.filter((n) => cv.sel.has(n.id) && n.type === 'image' && n.src);
    return cv.sel.size === 1 && pics.length === 1 ? pics[0] : null;
  }

  /** 提示词模板入口：当前无条目使用（保留给纯模板类能力），跳到预设库取用 */
  async function allfOpenPresets(name) {
    if (typeof openSettings !== 'function' || typeof switchSettingsPage !== 'function') return toast('设置中心未加载');
    await openSettings();
    switchSettingsPage('presets');
    toast(name + '目前以提示词模板提供，可在「预设与模板」中取用');
  }

  function allfRun(item) {
    const act = item.act;
    if (act === 'video') return openVideoTools();
    if (act === 'audio') {
      const node = cv.nodes.find((n) => cv.sel.has(n.id) && n.type === 'audio' && n.src);
      if (!node) return toast('先选中一个音频节点，再执行' + item.name);
      return openVideoTools();
    }
    if (act === 'image') {
      const node = allfSingleImage();
      if (!node) return toast('先选中一张有图的图片节点，再执行' + item.name);
      return openImageTools(node);
    }
    if (act.startsWith('cloud:')) {
      const node = allfSingleImage();
      if (!node) return toast('先选中一张有图的图片节点，再执行' + item.name);
      return openCloudImageOp(act.slice(6), node);
    }
    if (act.startsWith('videoai:')) {
      const op = act.slice(8);
      const spec = CV_CLOUD_VIDEO_OPS[op];
      // 未选中节点也照开面板：面板负责说明缺什么，能力提示不藏在 toast 里
      const node = spec && spec.needNode === 'video' ? cloudVideoSelectedVideo() : null;
      return openCloudVideoOp(op, node);
    }
    if (act === 'transform') return openTransform();
    if (act === 'element') return openElementEditor();
    if (act === 'pano') return openPano();
    if (act === 'portrait') return openRetouch('portrait');
    if (act === 'light') return openRetouch('light');
    if (act === 'gridsplit') return openGridSplit();
    if (act === 'annotate') return openAnnotate();
    if (act === 'story') return openStory();
    if (act === 'storyboard') return openGroupPanel();
    if (act === 'timeline') return openCvTimeline();
    if (act === '3d') return open3D();
    if (act === 'framestep') return openShots();
    if (act === 'presets') return allfOpenPresets(item.name);
    if (act === 'charroom') return openCharPanel();
    if (act === 'scriptset') return openScriptSet();
    if (act === 'toolbox') return openToolbox();
    if (act.startsWith('page:')) return go(act.slice(5));
  }

  /** 渲染面板：缺失项置灰不可点，需后端项只提示原因 */
  function renderAllFeatures() {
    const box = $('cvAllfBody');
    if (!box) return;
    box.textContent = '';
    CV_ALL_FEATURES.forEach((group) => {
      const wrap = document.createElement('div');
      wrap.className = 'cv-allf-group';
      const title = document.createElement('div');
      title.className = 'cv-allf-title';
      title.textContent = group.group;
      const grid = document.createElement('div');
      grid.className = 'cv-allf-grid';
      group.items.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cv-allf-item';
        btn.textContent = item.name;
        if (item.status === '缺失') {
          btn.setAttribute('aria-disabled', 'true');
          btn.title = '暂未实现';
        } else if (item.status === '需云端或模型') {
          btn.title = '需要配置生成后端';
          btn.onclick = () => {
            closeAllFeatures();
            toast(CV_ALLF_CLOUD_REASON[item.name] || item.name + '需要配置生成后端');
          };
        } else if (item.act) {
          btn.title = item.act.startsWith('cloud:')
            ? `打开云端图片面板执行${item.name}（走设置 → 模型接入的图片接口）`
            : item.act.startsWith('videoai:')
              ? `打开云端视频面板执行${item.name}（视频 / 语音 / 语言模型接口，未配置时面板会说明）`
              : (CV_ALLF_ACT_TITLE[item.act] || item.name);
          btn.onclick = () => {
            closeAllFeatures();
            allfRun(item);
          };
        }
        grid.appendChild(btn);
      });
      wrap.append(title, grid);
      box.appendChild(wrap);
    });
  }

  function openAllFeatures() {
    const panel = $('cvAllFeaturesPanel');
    if (!panel) return;
    const willShow = !panel.classList.contains('show');
    closeOtherPanels('cvAllFeaturesPanel');
    if (!willShow) return;
    renderAllFeatures();
    panel.classList.add('show');
  }

  /* ── 切换视图：节点画布 / 故事板（卡片流，非对话式分镜板） ── */
  const ASSET_SQUARE_TABS = [
    { id: 'role', label: '角色', kind: 'template', templateGroup: '角色与场景', hint: '提示词模板 · 角色与场景' },
    { id: 'style', label: '风格', kind: 'preset', category: 'style', hint: '图片节点 · 风格预设' },
    { id: 'color', label: '配色', kind: 'preset', category: 'color', hint: '图片节点 · 配色预设' },
    { id: 'comp', label: '构图', kind: 'preset', category: 'comp', hint: '图片节点 · 构图预设' },
    { id: 'rhythm', label: '节奏', kind: 'preset', category: 'rhythm', hint: '视频节点 · 节奏预设' },
    { id: 'fx', label: '特效', kind: 'preset', category: 'camera', hint: '视频节点 · 镜头预设' },
    { id: 'prompt', label: '提示词', kind: 'template', hint: '提示词模板（全部）' },
    { id: 'mine', label: '我的', kind: 'custom', hint: '设置中心 · 我的风格' },
  ];
  const assetSquareState = { tab: 'role', search: '', assets: [] };
  const ASSET_FAV_KEY = 'mcodex:canvas:asset-favorites';
  const publishState = { tab: 'share' };

  function cvViewNow() {
    const view = $('cvStoryboardView');
    return view && view.classList.contains('show') ? 'storyboard' : 'canvas';
  }

  function renderViewMenuState() {
    const now = cvViewNow();
    document.querySelectorAll('#cvViewMenu [data-view]').forEach((btn) => {
      const on = btn.dataset.view === now;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  function closeViewMenu() {
    const menu = $('cvViewMenu');
    if (!menu || !menu.classList.contains('show')) return;
    menu.classList.remove('show');
    const btn = $('cvViewBtn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleViewMenu() {
    const menu = $('cvViewMenu');
    const btn = $('cvViewBtn');
    if (!menu) return;
    const willShow = !menu.classList.contains('show');
    closeOtherPanels('');
    if (!willShow) return closeViewMenu();
    closeStoryboard();
    menu.classList.add('show');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    renderViewMenuState();
  }

  /** 故事板数据：分镜组优先，其余图片 / 视频节点归入「未分组镜头」 */
  function storyboardSections() {
    const byPos = (a, b) => a.x - b.x || a.y - b.y;
    const sections = cv.groups
      .filter((group) => group.kind === 'storyboard')
      .map((group) => ({
        name: group.name || '分镜组',
        nodes: cv.nodes.filter((node) => node.group === group.id).sort(byPos),
      }))
      .filter((section) => section.nodes.length);
    const loose = cv.nodes
      .filter((node) => !node.group && (node.type === 'image' || node.type === 'video'))
      .sort(byPos);
    if (loose.length) sections.push({ name: '未分组镜头', nodes: loose });
    return sections;
  }

  function storyboardThumb(node, index) {
    const box = document.createElement('div');
    box.className = 'cv-sb-thumb';
    const src = String(node.src || '');
    if (src && /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(src)) {
      const video = document.createElement('video');
      video.src = src;
      video.muted = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.addEventListener('loadedmetadata', () => {
        try {
          video.currentTime = Math.min(0.1, Number(video.duration) || 0.1);
        } catch (err) {
          /* 取首帧失败时保留黑底，不影响卡片 */
        }
      }, { once: true });
      box.appendChild(video);
    } else if (src) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = (node.title || '分镜') + '缩略图';
      img.draggable = false;
      box.appendChild(img);
    } else {
      const ph = document.createElement('span');
      ph.textContent = '未生成画面';
      box.appendChild(ph);
    }
    const badge = document.createElement('span');
    badge.className = 'idx';
    badge.textContent = String(index + 1);
    box.appendChild(badge);
    return box;
  }

  function storyboardCard(node, index) {
    const card = document.createElement('div');
    card.className = 'cv-sb-card';
    card.dataset.nodeId = node.id;
    const body = document.createElement('div');
    body.className = 'cv-sb-card-body';
    const title = document.createElement('div');
    title.className = 'cv-sb-card-title';
    title.textContent = node.title || node.name || typeLabel(node.type);
    const text = document.createElement('div');
    text.className = 'cv-sb-card-text';
    text.textContent = String(node.prompt || node.text || '').trim() || '暂无文案';
    const locate = document.createElement('button');
    locate.type = 'button';
    locate.className = 'btn';
    locate.textContent = '定位到节点';
    locate.onclick = () => locateStoryboardNode(node);
    body.append(title, text, locate);
    card.append(storyboardThumb(node, index), body);
    return card;
  }

  function renderStoryboard() {
    const body = $('cvSbBody');
    if (!body) return;
    body.textContent = '';
    const sections = storyboardSections();
    if (!sections.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-sb-empty';
      empty.textContent = '还没有分镜，先在节点画布生成或添加';
      body.appendChild(empty);
      return;
    }
    sections.forEach((section) => {
      const wrap = document.createElement('div');
      wrap.className = 'cv-sb-group';
      const name = document.createElement('div');
      name.className = 'cv-sb-group-title';
      name.textContent = `${section.name} · ${section.nodes.length} 格`;
      const grid = document.createElement('div');
      grid.className = 'cv-sb-grid';
      section.nodes.forEach((node, index) => grid.appendChild(storyboardCard(node, index)));
      wrap.append(name, grid);
      body.appendChild(wrap);
    });
  }

  /** 打开故事板：先载入本项目的对话记录，再渲染分镜卡片 */
  function openStoryboard() {
    closeCvPanels();
    closeViewMenu();
    dlgLoad();
    renderDlg();
    renderStoryboard();
    const view = $('cvStoryboardView');
    view.classList.add('show');
    view.setAttribute('aria-hidden', 'false');
    renderViewMenuState();
  }

  /** 关闭故事板；返回是否真的关过（Esc 需先短路到这里） */
  function closeStoryboard() {
    const view = $('cvStoryboardView');
    if (!view || !view.classList.contains('show')) return false;
    view.classList.remove('show');
    view.setAttribute('aria-hidden', 'true');
    renderViewMenuState();
    return true;
  }

  function locateStoryboardNode(node) {
    if (!node) return;
    closeStoryboard();
    selectOnly(node.id);
    centerOnNode(node);
  }

  /* ── 对话式分镜板：新对话 / 本地 / 历史对话；对话记录按项目存在本机 ── */
  let dlgConvos = [];
  let dlgActiveId = '';
  let dlgBusy = false;

  const dlgStorageKey = () => `mcodex:canvas:dialogs:${projectId() || ''}`;

  function dlgLoad() {
    dlgConvos = [];
    dlgActiveId = '';
    if (!projectId()) return;
    try {
      const raw = window.qfPrefs.get(dlgStorageKey());
      const data = raw ? JSON.parse(raw) : null;
      if (data && Array.isArray(data.convos)) {
        dlgConvos = data.convos.filter((item) => item && typeof item.id === 'string' && Array.isArray(item.messages));
        dlgActiveId = typeof data.activeId === 'string' ? data.activeId : '';
      }
    } catch {
      // 本地存储损坏时按空对话处理，不影响画布其它功能
    }
    if (!dlgConvos.some((item) => item.id === dlgActiveId)) {
      dlgActiveId = dlgConvos.length ? dlgConvos[dlgConvos.length - 1].id : '';
    }
  }

  function dlgPersist() {
    if (!projectId()) return;
    try {
      window.qfPrefs.set(dlgStorageKey(), JSON.stringify({ convos: dlgConvos, activeId: dlgActiveId }));
    } catch {
      // 配额满时对话仍可继续使用，只是不落盘
    }
  }

  function dlgActive() {
    return dlgConvos.find((item) => item.id === dlgActiveId) || null;
  }

  function dlgNewConvo() {
    const convo = {
      id: 'd' + Date.now().toString(36),
      title: `新对话 ${dlgConvos.length + 1}`,
      mode: $('cvDlgMode') && $('cvDlgMode').value === 'model' ? 'model' : 'local',
      messages: [],
    };
    dlgConvos.push(convo);
    dlgActiveId = convo.id;
    dlgPersist();
    renderDlg();
  }

  /** 本轮对话拆出的镜头 → 填进分镜组批量生成，后续用图片接口出真实画面 */
  function dlgFillStory(shots) {
    closeStoryboard();
    openStory();
    const box = $('storyPrompts');
    if (box) box.value = shots.map((shot) => shot.prompt || shot.text || '').filter(Boolean).join('\n');
    $('storyStatus').textContent = `已填入 ${shots.length} 个镜头提示词，确认图片模型后点「生成分镜组」`;
  }

  function dlgMessageEl(message) {
    const wrap = document.createElement('div');
    wrap.className = 'cv-dlg-msg ' + (message.role === 'user' ? 'user' : 'assistant');
    const text = document.createElement('div');
    text.textContent = message.text;
    wrap.appendChild(text);
    if (message.shots && message.shots.length) {
      const act = document.createElement('div');
      act.className = 'cv-dlg-act';
      const fill = document.createElement('button');
      fill.type = 'button';
      fill.className = 'btn';
      fill.textContent = '填进分镜组批量生成';
      fill.onclick = () => dlgFillStory(message.shots);
      act.appendChild(fill);
      wrap.appendChild(act);
    }
    return wrap;
  }

  function renderDlg() {
    const body = $('cvDlgBody');
    const history = $('cvDlgHistory');
    if (!body || !history) return;
    history.textContent = '';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = dlgConvos.length ? `历史对话（${dlgConvos.length}）` : '暂无历史对话';
    history.appendChild(blank);
    dlgConvos.forEach((convo) => {
      const option = document.createElement('option');
      option.value = convo.id;
      option.textContent = convo.title;
      option.selected = convo.id === dlgActiveId;
      history.appendChild(option);
    });
    const convo = dlgActive();
    if ($('cvDlgMode')) $('cvDlgMode').value = convo ? convo.mode : 'local';
    body.textContent = '';
    if (!convo || !convo.messages.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-dlg-empty';
      empty.textContent = '描述你要的分镜：本地模式按句读拆镜，模型接入模式交给设置 → 模型接入里的语言模型拆镜并给出画面提示词。拆好后可一键填进分镜组批量生成。';
      body.appendChild(empty);
      return;
    }
    convo.messages.forEach((message) => body.appendChild(dlgMessageEl(message)));
    body.scrollTop = body.scrollHeight;
  }

  /** 本地拆镜：按换行 / 句号 / 分号断句，每句一个镜头 */
  function dlgSplitLocal(text) {
    const parts = String(text || '')
      .split(/[\n。；;]+/)
      .map((part) => part.replace(/^[\s,，、]+|[\s,，、]+$/g, ''))
      .filter(Boolean);
    return parts.slice(0, 12).map((part, index) => ({ no: index + 1, text: part, prompt: part }));
  }

  /** 模型拆镜：走设置 → 模型接入的大语言模型，返回 JSON 镜头数组 */
  async function dlgSplitModel(text) {
    const res = await api.aiJson({
      projectId: projectId(),
      system: '你是影视分镜师。把用户描述拆成 1–12 个镜头，每个镜头给出中文画面提示词（含场景、人物、景别、光线），只返回 JSON 数组，元素形如 {"no":1,"prompt":"..."}。',
      prompt: text,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '语言模型返回不是合法 JSON');
    const list = Array.isArray(res.data) ? res.data : [];
    const shots = list
      .map((item, index) => {
        const prompt = String((item && (item.prompt || item.text)) || '').trim();
        return { no: index + 1, text: prompt, prompt };
      })
      .filter((shot) => shot.prompt);
    if (!shots.length) throw new Error('模型没有返回可用的镜头提示词');
    return shots;
  }

  async function dlgSend() {
    if (dlgBusy) return;
    const input = $('cvDlgText');
    const raw = (input && input.value ? input.value : '').trim();
    if (!raw) {
      toast('先输入要拆的分镜描述');
      return;
    }
    let convo = dlgActive();
    if (!convo) {
      dlgNewConvo();
      convo = dlgActive();
    }
    if (!convo) return;
    convo.mode = $('cvDlgMode') && $('cvDlgMode').value === 'model' ? 'model' : 'local';
    if (!convo.messages.length) convo.title = raw.slice(0, 12);
    convo.messages.push({ role: 'user', text: raw });
    if (input) input.value = '';
    dlgPersist();
    renderDlg();
    dlgBusy = true;
    const send = $('cvDlgSend');
    if (send) send.disabled = true;
    try {
      let shots = [];
      let note = '';
      if (convo.mode === 'local') {
        shots = dlgSplitLocal(raw);
        note = `本地按句读拆成 ${shots.length} 个镜头`;
      } else {
        try {
          shots = await dlgSplitModel(raw);
          note = `模型接入拆成 ${shots.length} 个镜头`;
        } catch (err) {
          note = '模型调用失败：' + (err && err.message ? err.message : String(err));
        }
      }
      const text = shots.length
        ? `${note}\n${shots.map((shot) => `${shot.no}. ${shot.text}`).join('\n')}`
        : note;
      convo.messages.push({ role: 'assistant', text, shots });
      dlgPersist();
      renderDlg();
    } finally {
      dlgBusy = false;
      if (send) send.disabled = false;
    }
  }

  /* ── 素材广场：全部取自本机预设库 / 提示词模板 / 用户自定义 ── */
  function presetCategoryByKey(key) {
    return VIDEO_PRESET_CATEGORIES.find((category) => category.key === key) || null;
  }

  function assetSquareTab(id) {
    return ASSET_SQUARE_TABS.find((tab) => tab.id === id) || ASSET_SQUARE_TABS[0];
  }

  /** 收藏：全局记录（跨项目），用 kind:category:id 作键 */
  function assetFavKey(entry) {
    return `${entry.kind}:${entry.category ? entry.category.key + ':' : ''}${entry.id}`;
  }

  function assetFavorites() {
    try {
      const raw = window.qfPrefs.get(ASSET_FAV_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((item) => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }

  function toggleAssetFavorite(entry) {
    const key = assetFavKey(entry);
    const list = assetFavorites();
    const index = list.indexOf(key);
    if (index >= 0) list.splice(index, 1);
    else list.push(key);
    try {
      window.qfPrefs.set(ASSET_FAV_KEY, JSON.stringify(list));
    } catch {
      // 配额满时收藏不落盘，但本次会话仍可用
    }
    return index < 0;
  }

  /** 读项目 assets 作为「我的」里的本机素材 */
  async function loadAssetSquareAssets() {
    const id = projectId();
    assetSquareState.assets = [];
    if (!id) return;
    const data = await api.getProject(id);
    const base = assetBase();
    assetSquareState.assets = ((data && data.assets) || [])
      .filter((asset) => /\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i.test(asset.name || ''))
      .map((asset) => ({
        name: asset.name,
        size: asset.size || 0,
        src: base + asset.name,
        type: /\.(mp4|mov|webm)$/i.test(asset.name) ? 'video' : 'image',
      }));
  }

  async function importAssetSquareFiles() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const files = await api.canvasImport(id);
    if (!Array.isArray(files) || !files.length) return;
    await loadAssetSquareAssets();
    assetSquareState.tab = 'mine';
    renderAssetSquare();
    toast(`已导入 ${files.length} 个本机素材，可在「我的」取用`);
  }

  function assetSquareEntries(tab) {
    if (tab.kind === 'template') {
      const templates = (presetCat.data && presetCat.data.promptTemplates) || [];
      const list = tab.templateGroup ? templates.filter((tpl) => tpl.group === tab.templateGroup) : templates;
      return list.map((tpl) => ({ kind: 'template', id: tpl.id, name: tpl.name || tpl.id, desc: tpl.desc || '', data: tpl }));
    }
    if (tab.kind === 'custom') {
      const own = customVisualPresetList().map((item) => ({
        kind: 'preset',
        id: item.id,
        name: item.name,
        desc: item.affix || '',
        category: presetCategoryByKey('style'),
        data: item,
      }));
      const assets = assetSquareState.assets.map((asset) => ({
        kind: 'asset',
        id: asset.name,
        name: asset.name,
        desc: `本机素材 · ${Math.max(1, Math.round((asset.size || 0) / 1024))}KB`,
        data: asset,
      }));
      return [...own, ...assets];
    }
    const category = presetCategoryByKey(tab.category);
    if (!category) return [];
    return visualPresetOptions(category)
      .filter((item) => item.id)
      .map((item) => ({ kind: 'preset', id: item.id, name: item.name, desc: item.affix || '', category, data: item }));
  }

  /** 全部 tab 的条目索引：收藏按 kind:id 找回原条目，避免只存名字丢数据 */
  function allAssetEntries() {
    const seen = new Set();
    const list = [];
    ASSET_SQUARE_TABS.forEach((tab) => {
      assetSquareEntries(tab).forEach((entry) => {
        const key = assetFavKey(entry);
        if (seen.has(key)) return;
        seen.add(key);
        list.push(entry);
      });
    });
    return list;
  }

  function assetSquareCard(entry) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'cv-sq-card';
    card.title = entry.desc || entry.name;
    const thumb = document.createElement('div');
    thumb.className = 'cv-sq-thumb';
    if (entry.kind === 'asset') {
      if (entry.data.type === 'video') {
        thumb.textContent = '视频';
      } else {
        const img = document.createElement('img');
        img.src = entry.data.src;
        img.alt = entry.name;
        img.draggable = false;
        thumb.appendChild(img);
      }
    } else if (entry.kind === 'preset' && Array.isArray(entry.data.colors) && entry.data.colors.length) {
      const swatch = document.createElement('div');
      swatch.className = 'cv-sq-swatch';
      entry.data.colors.forEach((color) => {
        const cell = document.createElement('i');
        cell.style.background = color;
        swatch.appendChild(cell);
      });
      thumb.appendChild(swatch);
    } else if (entry.kind === 'preset') {
      attachPresetThumbImage(thumb, entry.data);
      if (!thumb.childElementCount) thumb.textContent = '预设';
    } else {
      thumb.textContent = '模板';
    }
    const name = document.createElement('span');
    name.className = 'cv-sq-card-name';
    name.textContent = entry.name;
    const fav = assetFavorites().includes(assetFavKey(entry));
    const star = document.createElement('span');
    star.className = 'cv-sq-fav' + (fav ? ' on' : '');
    star.textContent = fav ? '★' : '☆';
    star.title = fav ? '取消收藏' : '收藏';
    star.setAttribute('role', 'button');
    star.setAttribute('aria-label', `${fav ? '取消收藏' : '收藏'} ${entry.name}`);
    star.onclick = (event) => {
      event.stopPropagation();
      const added = toggleAssetFavorite(entry);
      renderAssetSquare();
      toast(`${added ? '已收藏' : '已取消收藏'}：${entry.name}`);
    };
    card.append(thumb, name, star);
    card.onclick = () => applyAssetSquareEntry(entry);
    return card;
  }

  /** 把素材应用到当前选中的节点（多选时取第一个可用节点，复用节点已有的预设写回逻辑） */
  function applyAssetSquareEntry(entry) {
    // 本机素材不依赖选中节点：直接落成新的图片 / 视频节点
    if (entry.kind === 'asset') {
      const base = viewCenter();
      const isVideo = entry.data.type === 'video';
      const created = addNode({
        id: uuid(),
        type: isVideo ? 'video' : 'image',
        title: entry.name,
        src: entry.data.src,
        x: Math.round(base.x + 40),
        y: Math.round(base.y + 40),
        w: isVideo ? 320 : 280,
      });
      if (!created) return toast('画布节点已达上限，素材未加入画布');
      pushHistory();
      scheduleSave();
      return toast(`已把「${entry.name}」加入画布`);
    }
    if (!cv.sel.size) return toast('先选中一个节点');
    const selected = cv.nodes.filter((node) => cv.sel.has(node.id));
    const supportsPrompt = ['image', 'video', 'text', 'script', 'table'];
    const node = selected.find((item) => (entry.kind === 'template' ? supportsPrompt.includes(item.type) : (item.type === 'image' || item.type === 'video')))
      || selected[0];
    if (!node) return toast('先选中一个节点');
    if (entry.kind === 'template') {
      const text = String(entry.data.prompt || '').trim();
      if (!text) return toast('这个模板没有正文');
      if (node.type === 'text' || node.type === 'script' || node.type === 'table') {
        const current = String(node.text || '').trim();
        node.text = current ? current + '\n\n' + text : text;
        updateTextNodePreview(node);
      } else {
        const current = String(node.prompt || '').trim();
        node.prompt = current ? current + '\n\n' + text : text;
      }
      if (entry.data.suggestRatio && (node.type === 'image' || node.type === 'video')) node.ratio = entry.data.suggestRatio;
    } else {
      if (node.type !== 'image' && node.type !== 'video') return toast('选中的节点不支持视觉预设，请选图片或视频节点');
      const category = entry.category;
      const item = entry.data;
      const previous = visualPresetById(category, node[category.key] || '');
      let next = removeVisualPresetAffix(String(node.prompt || ''), previous && previous.affix).replace(/\s+$/, '');
      if (item.affix) next = next ? next + '\n' + item.affix : item.affix;
      node[category.key] = item.id;
      node.prompt = next;
    }
    // 让已打开的节点编辑器重建，提示词立即同步
    ['cvImgEditorCard', 'cvTextEditorCard', 'cvVideoEditorCard'].forEach((id) => {
      const card = $(id);
      if (card) card._editorNode = null;
    });
    updateSelbar();
    pushHistory();
    scheduleSave();
    toast(`已应用到「${node.title || node.name || typeLabel(node.type)}」：${entry.name}`);
  }

  function renderAssetSquareTabs() {
    const box = $('cvAssetSquareTabs');
    if (!box) return;
    box.textContent = '';
    ASSET_SQUARE_TABS.forEach((tab) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cv-sq-tab' + (assetSquareState.tab === tab.id ? ' on' : '');
      btn.dataset.tab = tab.id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', assetSquareState.tab === tab.id ? 'true' : 'false');
      btn.textContent = tab.label;
      btn.onclick = () => {
        assetSquareState.tab = tab.id;
        renderAssetSquare();
      };
      box.appendChild(btn);
    });
  }

  function renderAssetSquare() {
    if (!$('cvAssetSquarePanel')) return;
    renderAssetSquareTabs();
    const tab = assetSquareTab(assetSquareState.tab);
    $('cvAssetSquareHint').textContent = tab.hint;
    const grid = $('cvAssetSquareGrid');
    grid.textContent = '';
    let entries = assetSquareEntries(tab);
    // 「我的」把收藏过的素材排在最前，其余 tab 只做星标
    if (tab.kind === 'custom') {
      const favKeys = assetFavorites();
      const all = allAssetEntries();
      const favEntries = favKeys
        .map((key) => all.find((entry) => assetFavKey(entry) === key))
        .filter(Boolean);
      entries = [...favEntries, ...entries.filter((entry) => !favKeys.includes(assetFavKey(entry)))];
    }
    const keyword = String(assetSquareState.search || '').trim().toLowerCase();
    if (keyword) {
      entries = entries.filter((entry) => `${entry.name} ${entry.desc || ''}`.toLowerCase().includes(keyword));
    }
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-sq-empty';
      const reason = tab.kind === 'template' && presetCat.error ? `（${presetCat.error}）` : '';
      empty.textContent = keyword ? `没有匹配「${assetSquareState.search.trim()}」的素材` : '该分类暂无本地素材' + reason;
      grid.appendChild(empty);
      return;
    }
    entries.forEach((entry) => grid.appendChild(assetSquareCard(entry)));
  }

  async function openAssetSquare() {
    const panel = $('cvAssetSquarePanel');
    if (!panel) return;
    const willShow = !panel.classList.contains('show');
    closeStoryboard();
    closeViewMenu();
    closeOtherPanels('cvAssetSquarePanel');
    if (!willShow) return;
    panel.classList.add('show');
    renderAssetSquare();
    await initGenPresets();
    await loadAssetSquareAssets();
    if (panel.classList.contains('show')) renderAssetSquare();
  }

  /* ── 发布与分享：分享只做本地摘要与目录，发布明确离线不可用 ── */
  function cvShare() {
    return { access: cv.share && cv.share.access === 'collaborators' ? 'collaborators' : 'private' };
  }

  function shareSummaryText() {
    const meta = typeof state !== 'undefined' && state.current ? state.current : null;
    const name = (meta && meta.name) || '未命名项目';
    let updated = '未知';
    if (meta && meta.updatedAt) {
      const date = new Date(meta.updatedAt);
      updated = Number.isNaN(date.getTime()) ? String(meta.updatedAt) : date.toLocaleString('zh-CN');
    }
    return [`全帧引擎 画布 · ${name}`, `节点 ${cv.nodes.length} 个`, `更新时间 ${updated}`].join('\n');
  }

  function renderPublishPanel() {
    document.querySelectorAll('#cvPublishTabs [data-pane]').forEach((btn) => {
      const on = btn.dataset.pane === publishState.tab;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const sharePane = $('cvPublishSharePane');
    const publishPane = $('cvPublishPane');
    if (sharePane) sharePane.style.display = publishState.tab === 'share' ? '' : 'none';
    if (publishPane) publishPane.style.display = publishState.tab === 'publish' ? '' : 'none';
    const access = cvShare().access;
    document.querySelectorAll('input[name="cvShareAccess"]').forEach((radio) => {
      radio.checked = radio.value === access;
    });
    const status = $('cvShareStatus');
    if (status) status.textContent = '';
  }

  function openPublishPanel() {
    const panel = $('cvPublishPanel');
    if (!panel) return;
    const willShow = !panel.classList.contains('show');
    closeStoryboard();
    closeViewMenu();
    closeOtherPanels('cvPublishPanel');
    if (!willShow) return;
    panel.classList.add('show');
    renderPublishPanel();
  }

  /** 分享包：把项目目录打成 zip（canvas.json + 素材 + 项目元数据），可离线转交 */
  async function exportShareBundle() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const status = $('cvShareStatus');
    if (status) status.textContent = '正在打包分享包…';
    try {
      const res = await api.exportProject(id);
      if (!res || !res.ok) throw new Error((res && res.error) || '打包失败');
      if (status) status.textContent = `分享包已导出：${res.path}`;
      toast('分享包已导出（zip）');
    } catch (err) {
      if (status) status.textContent = '导出失败：' + (err && err.message ? err.message : String(err));
    }
  }

  /** Esc 优先关掉「素材广场 / 发布与分享」这两个弹层，别被节点编辑器的取消选择抢走 */
  function closeCvShellPanels() {
    let closed = false;
    ['cvAssetSquarePanel', 'cvPublishPanel'].forEach((id) => {
      const el = $(id);
      if (el && el.classList.contains('show')) {
        el.classList.remove('show');
        closed = true;
      }
    });
    return closed;
  }

  function onKey(e) {
    if (!document.getElementById('page-canvas').classList.contains('active')) return;
    const editing = document.activeElement && document.activeElement.isContentEditable;
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openSearch();
      return;
    }
    if (e.key === 'Escape') {
      if (close3D()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closePanoView()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closeAnnotate()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closeStoryboard()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closeCameraSetup()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closeImagePresetGallery()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (closeCvShellPanels()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const closedImagePopovers = closeImageNodePopovers();
      const editorCard = document.querySelector('#cvImgEditorCard.show,#cvTextEditorCard.show,#cvVideoEditorCard.show');
      if (editorCard) {
        e.preventDefault();
        cv.sel.clear();
        applySelection();
        closeMenu();
        return;
      }
      if (closedImagePopovers) return;
      closeCvDocks();
      const search = $('cvSearch');
      if (search && search.classList.contains('show')) {
        closeSearch();
        return;
      }
      const solo = $('cvSolo');
      if (solo && solo.classList.contains('show')) {
        closeSolo();
        return;
      }
      if (closeCvPanels()) return;
    }
    // 标注编辑器打开时不响应主画布快捷键（撤销 / 删除等）
    if (annotateOpen()) return;
    if (editing || typing) return;

    // Alt+Shift+F：整理画布，复用整理菜单的宫格布局实现（单独按 Shift 时也触发，便于连续操作）
    if (e.altKey && e.shiftKey && (e.key === 'F' || e.key === 'f' || e.key === 'Shift')) {
      e.preventDefault();
      arrange('grid');
      return;
    }
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      duplicateSelected();
      return;
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      cv.sel = new Set(cv.nodes.filter((n) => isNodeVisible(n)).map((n) => n.id));
      applySelection();
      return;
    }
    if (mod && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      e.shiftKey ? ungroupSelected() : groupSelected();
      return;
    }
    if (mod && e.key === '0') {
      e.preventDefault();
      cv.view.k = 1;
      applyView();
      scheduleSave();
      return;
    }
    if (!mod && (e.key === 'v' || e.key === 'h')) {
      setTool(e.key === 'v' ? 'select' : 'hand');
      return;
    }
    if (!mod && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      fit();
      return;
    }
    if (!mod && !e.shiftKey && !e.altKey && (e.key === '1' || e.code === 'Digit1' || e.code === 'Numpad1')) {
      e.preventDefault();
      focusSelected();
      return;
    }
    if (!mod && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      lockSelected();
      return;
    }
    if (!mod && e.key.toLowerCase() === 'm') {
      ensureSettings().mini = !ensureSettings().mini;
      applySettings();
      scheduleSave();
      return;
    }
    if (e.shiftKey && e.code === 'Digit1') {
      e.preventDefault();
      fit();
      return;
    }
    if (e.key === 'F2' && cv.sel.size === 1) {
      e.preventDefault();
      renameNode(cv.nodes.find((n) => cv.sel.has(n.id)));
      return;
    }
    if (mod && e.key.toLowerCase() === 'c' && cv.sel.size) {
      clip = JSON.stringify(cv.nodes.filter((n) => cv.sel.has(n.id)));
      toast(`已复制 ${cv.sel.size} 个节点`);
      return;
    }
    if (mod && e.key.toLowerCase() === 'v' && clip) {
      e.preventDefault();
      pasteClipboard();
      return;
    }
    if (e.key.startsWith('Arrow') && cv.sel.size) {
      e.preventDefault();
      const step = e.shiftKey ? 24 : 4;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      cv.nodes.forEach((node) => {
        if (cv.sel.has(node.id) && !node.locked) {
          node.x += dx;
          node.y += dy;
        }
      });
      renderAll();
      scheduleSave();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (cv.edgeSel.size) {
        e.preventDefault();
        detachEdges([...cv.edgeSel]);
        return;
      }
      if (!cv.sel.size) return;
      e.preventDefault();
      const removable = new Set(cv.nodes.filter((n) => cv.sel.has(n.id) && !n.locked).map((n) => n.id));
      if (!removable.size) return toast('节点已锁定，先解锁再删除');
      cv.nodes = cv.nodes.filter((n) => !removable.has(n.id));
      cv.edges = cv.edges.filter((x) => !removable.has(x.from) && !removable.has(x.to));
      cv.sel.clear();
      renderAll();
      pushHistory();
      scheduleSave();
      return;
    }
    if (e.key === 'Escape') {
      cv.sel.clear();
      cv.edgeSel.clear();
      applySelection();
      closeMenu();
    }
  }

  let tool = 'select';
  let clip = null;

  /* ── 内容选择器 ── */
  function refKindOf(path) {
    const file = String(path || '');
    if (/\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file)) return 'video';
    if (/\.(mp3|wav|m4a|aac|flac|ogg)$/i.test(file)) return 'audio';
    return 'image';
  }

  function refFileName(ref) {
    const fromPath = String(ref.path || '').split(/[\\/]/).pop() || '';
    return safeDecode(fromPath) || ref.label || '未命名';
  }

  function openRefPicker(title, items, onPick) {
    $('cvPickTitle').textContent = title;
    const body = $('cvPickBody');
    body.innerHTML = '';
    if (!items.length) {
      body.innerHTML = '<div style="grid-column:1/-1;color:var(--gray-400);font-size:11px;padding:10px">没有可用的内容</div>';
    }
    items.forEach((item) => {
      const btn = document.createElement('button');
      btn.className = 'cv-pick-item';
      const kind = item.kind || refKindOf(item.path);
      if (kind === 'image') {
        const thumb = document.createElement('img');
        thumb.src = item.path;
        btn.appendChild(thumb);
      } else {
        const ph = document.createElement('div');
        ph.className = 'ph2';
        ph.textContent = kind === 'video' ? '▶ 视频' : '♪ 音频';
        btn.appendChild(ph);
      }
      const label = document.createElement('span');
      label.textContent = item.label;
      btn.append(label);
      btn.onclick = () => {
        onPick(item);
        $('cvRefPicker').classList.remove('show');
      };
      body.appendChild(btn);
    });
    $('cvRefPicker').classList.add('show');
  }

  /* ── 列表选择器（保存到其他画布等） ── */
  function openListPicker(title, rows) {
    $('cvListTitle').textContent = title;
    const body = $('cvListBody');
    body.innerHTML = '';
    if (!rows.length) {
      body.innerHTML = '<div style="color:var(--gray-400);font-size:11px;padding:10px">没有可选项</div>';
    }
    rows.forEach((row) => {
      const btn = document.createElement('button');
      btn.className = 'cv-list-row';
      btn.innerHTML = '<span class="nm"></span><span class="hint"></span>';
      btn.querySelector('.nm').textContent = row.label;
      btn.querySelector('.hint').textContent = row.hint || '';
      btn.onclick = async () => {
        $('cvListPicker').classList.remove('show');
        await row.run();
      };
      body.appendChild(btn);
    });
    $('cvListPicker').classList.add('show');
  }

  /* ── 画布外壳：项目菜单 / 全部画布 / 新建画布 / 教程 ── */
  let confirmRun = null;

  function closeConfirmPanel() {
    const panel = $('cvConfirmPanel');
    if (!panel || !panel.classList.contains('show')) return false;
    panel.classList.remove('show');
    confirmRun = null;
    return true;
  }

  /** 通用二次确认：删除等破坏性操作统一走这里，不用浏览器 confirm */
  function openConfirm(options) {
    const opts = options || {};
    const panel = $('cvConfirmPanel');
    if (!panel) return;
    confirmRun = typeof opts.onOk === 'function' ? opts.onOk : null;
    $('cvConfirmTitle').textContent = opts.title || '请确认';
    $('cvConfirmMsg').textContent = opts.message || '';
    $('cvConfirmOk').textContent = opts.okText || '确认';
    closeCvPanels();
    closeOtherPanels('');
    panel.classList.add('show');
  }

  /** 当前项目名：优先取项目数据，退回顶栏文本 */
  function projectName() {
    if (typeof state !== 'undefined' && state.current && state.current.name) return state.current.name;
    const el = $('cvProjName');
    return (el && el.textContent) || '未命名项目';
  }

  /** 项目菜单开关，同时维护顶栏按钮的展开状态 */
  function setProjMenuOpen(open) {
    const menu = $('cvProjMenu');
    const btn = $('cvTbProject');
    if (!menu) return;
    menu.classList.toggle('show', Boolean(open));
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /** 同步顶栏、项目数据与项目页标题 */
  function applyProjectName(name) {
    const el = $('cvProjName');
    if (el) el.textContent = name;
    if (typeof state !== 'undefined' && state.current) {
      state.current.name = name;
      const title = $('edTitle');
      if (title) title.textContent = `${name} · ${state.current.mode || '未定模式'}`;
    }
  }

  /** 空间名称就地改名：双击进入输入，回车保存、Esc 取消 */
  function beginRenameProject() {
    const el = $('cvProjName');
    const id = projectId();
    if (!el || el.dataset.editing === '1') return;
    if (!id) return toast('先打开或新建一个项目');
    const before = projectName();
    const input = document.createElement('input');
    input.className = 'cv-proj-input';
    input.value = before;
    input.maxLength = 60;
    input.setAttribute('aria-label', '空间名称');
    el.dataset.editing = '1';
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (keep) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      el.dataset.editing = '';
      if (!keep || !next || next === before) {
        el.textContent = before;
        return;
      }
      const meta = await api.updateProject(id, { name: next });
      const saved = (meta && meta.name) || next;
      applyProjectName(saved);
      if (typeof loadProjects === 'function') await loadProjects();
      toast(`已重命名为「${saved}」`);
    };
    input.onkeydown = (event) => {
      // 输入期间不把键位交给画布快捷键
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        void finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        void finish(false);
      }
    };
    input.onblur = () => void finish(true);
  }

  /** 复制项目：复制目录并生成新 id，之后可在「全部画布」里打开 */
  async function duplicateProjectHere() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const meta = await api.duplicateProject(id);
    if (!meta) return toast('复制失败：项目不存在');
    if (typeof loadProjects === 'function') await loadProjects();
    toast(`已复制项目「${meta.name}」，可在「全部画布」中打开`);
  }

  /** 删除项目：二次确认后删除整个项目目录 */
  function deleteProjectHere() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const name = projectName();
    openConfirm({
      title: '删除项目',
      message: `将删除项目「${name}」的整个本地目录（画布、素材、导出），不可恢复。确定删除吗？`,
      okText: '确认删除',
      onOk: async () => {
        clearTimeout(cv.saveTimer);
        await api.deleteProject(id);
        cv.loadedFor = null;
        if (typeof state !== 'undefined') state.current = null;
        if (typeof loadProjects === 'function') await loadProjects();
        toast('项目已删除');
        go('projects');
      },
    });
  }

  /** 导出项目：后端把项目目录打成 zip，落在项目上级目录 */
  async function exportProjectHere() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    if (typeof api.exportProject !== 'function') return toast('当前版本不支持导出项目');
    const res = await api.exportProject(id);
    if (!res || !res.ok) return toast('导出失败：' + ((res && res.error) || '未知原因'));
    toast(`已导出 ${res.files} 个文件：${res.path}`);
  }

  /* ── 全部画布：列出本机所有项目，点击即切换 ── */
  async function openAllCanvas() {
    const panel = $('cvAllCanvasPanel');
    if (!panel) return;
    closeCvPanels();
    closeOtherPanels('');
    const list = (await api.projects()) || [];
    const current = projectId();
    const box = $('cvAllCanvasList');
    box.textContent = '';
    $('cvAllCanvasHint').textContent = `${list.length} 个画布`;
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-status';
      empty.textContent = '本机还没有画布，点「新建画布」开始。';
      box.appendChild(empty);
    }
    list.forEach((meta) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'cv-canvas-row' + (meta.id === current ? ' on' : '');
      row.innerHTML = '<span class="nm"></span><span class="hint"></span>';
      row.querySelector('.nm').textContent = meta.name || meta.id;
      row.querySelector('.hint').textContent = meta.id === current ? '当前画布' : meta.id;
      row.onclick = () => void switchCanvas(meta.id);
      box.appendChild(row);
    });
    $('cvAllCanvasStatus').textContent = current ? '' : '当前没有打开的画布';
    panel.classList.add('show');
  }

  /** 切换画布：先存盘当前画布，再换项目，最后重载画布 */
  async function switchCanvas(id) {
    const panel = $('cvAllCanvasPanel');
    if (!id || id === projectId()) {
      if (panel) panel.classList.remove('show');
      return;
    }
    if (typeof openProject !== 'function') return toast('项目页未加载，无法切换');
    clearTimeout(cv.saveTimer);
    await save();
    await openProject(id);
    go('canvas');
    await window.mcodexCanvas.reload();
    if (panel) panel.classList.remove('show');
    toast(`已切换到「${projectName()}」`);
  }

  function nextCanvasName(list) {
    const used = new Set((list || []).map((item) => item.name));
    let index = 1;
    while (used.has('画布 ' + index)) index += 1;
    return '画布 ' + index;
  }

  /** 新建画布：建项目后直接进入画布 */
  async function newCanvasHere() {
    if (typeof api.createProject !== 'function' || typeof openProject !== 'function') return toast('项目页未加载，无法新建画布');
    const list = (await api.projects()) || [];
    const meta = await api.createProject(nextCanvasName(list));
    if (!meta || !meta.id) return toast('新建画布失败');
    clearTimeout(cv.saveTimer);
    await save();
    await openProject(meta.id);
    go('canvas');
    await window.mcodexCanvas.reload();
    if (typeof loadProjects === 'function') await loadProjects();
    toast(`已新建画布「${meta.name}」`);
  }

  /** 教程：复用设置中心的「新手跟练」页 */
  async function openTutorial() {
    if (typeof openSettings !== 'function' || typeof switchSettingsPage !== 'function') return toast('设置中心未加载');
    await openSettings();
    switchSettingsPage('guide');
    toast('教程已打开：设置 → 新手跟练');
  }

  /** 快捷键面板：顶栏 ? 与「更多 → 快捷键」共用 */
  function openShortcutsPanel() {
    closeOtherPanels('cvShortcutsPanel');
    const panel = $('cvShortcutsPanel');
    if (!panel.classList.contains('show')) renderShortcuts();
    panel.classList.add('show');
  }

  /** 画布设置面板：顶栏 ⚙ 与「更多 → 设置」共用 */
  function openCanvasSettingsPanel() {
    closeOtherPanels('cvSettingsPanel');
    $('cvSettingsPanel').classList.add('show');
    applyCanvasPrefs();
  }

  /* ── 聚焦编辑视图 ── */
  function openSolo(node) {
    if (!node) return;
    const body = $('cvSoloBody');
    body.innerHTML = '';
    if (node.src && node.type === 'video') {
      const video = document.createElement('video');
      video.src = node.src;
      video.controls = true;
      video.autoplay = true;
      body.appendChild(video);
    } else if (node.src) {
      const img = document.createElement('img');
      img.src = node.src;
      body.appendChild(img);
    } else {
      const txt = document.createElement('div');
      txt.className = 'cv-solo-text';
      txt.textContent = node.text || node.prompt || node.anchor || '这个节点还没有内容';
      body.appendChild(txt);
    }
    $('cvSoloTitle').textContent = node.title || node.name || typeLabel(node.type);
    $('cvSolo').classList.add('show');
  }

  function closeSolo() {
    const solo = $('cvSolo');
    if (!solo) return;
    solo.classList.remove('show');
    $('cvSoloBody').innerHTML = '';
  }

  /* ── 保存到其他画布：把选中节点追加到目标项目画布 ── */
  async function saveToOtherCanvas() {
    const ids = [...cv.sel];
    if (!ids.length) return toast('先选中要保存的节点');
    const current = projectId();
    const list = (await api.projects()) || [];
    const others = list.filter((meta) => meta.id !== current);
    if (!others.length) return toast('还没有其他画布，先新建一个项目');
    openListPicker(
      '保存到其他画布',
      others.map((meta) => ({
        label: meta.name || meta.id,
        hint: meta.id,
        run: async () => {
          const target = (await api.canvasLoad(meta.id)) || {
            mode: 'free',
            view: { x: 40, y: 40, k: 1 },
            nodes: [],
            edges: [],
            settings: Object.assign({}, DEFAULT_SETTINGS),
          };
          const picked = cv.nodes.filter((node) => ids.includes(node.id));
          const idMap = new Map();
          picked.forEach((node) => idMap.set(node.id, uuid()));
          const exist = target.nodes || [];
          const minX = Math.min(...picked.map((node) => node.x));
          const minY = Math.min(...picked.map((node) => node.y));
          const offsetX = exist.length
            ? Math.max(...exist.map((node) => node.x + (node.w || 260))) + 80 - minX
            : 0;
          const offsetY = exist.length ? Math.min(...exist.map((node) => node.y)) - minY : 0;
          const moved = picked.map((node) => {
            const copy = Object.assign({}, node, {
              id: idMap.get(node.id),
              x: Math.round(node.x + offsetX),
              y: Math.round(node.y + offsetY),
            });
            delete copy.group;
            return copy;
          });
          const edges = cv.edges
            .filter((edge) => idMap.has(edge.from) && idMap.has(edge.to))
            .map((edge) => ({ id: 'e' + uuid(), from: idMap.get(edge.from), to: idMap.get(edge.to) }));
          await api.canvasSave(meta.id, Object.assign({}, target, {
            nodes: exist.concat(moved),
            edges: (target.edges || []).concat(edges),
          }));
          toast(`已保存 ${moved.length} 个节点到「${meta.name || meta.id}」`);
        },
      })),
    );
  }

  /* ── 生成历史：本项目的生成产物 ── */
  async function openGenHistory() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const data = await api.getProject(id);
    const base = assetBase();
    const items = base
      ? ((data && data.assets) || [])
        .filter((asset) => /^(gen|edit|upscale|delogo)-.*\.(png|jpe?g|webp)$/i.test(asset.name || ''))
        .map((asset) => {
          const d = new Date(asset.mtime);
          const pad = (n) => String(n).padStart(2, '0');
          return {
            path: base + asset.name,
            label: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} · ${asset.name.split('-')[0]}`,
            name: asset.name,
          };
        })
      : [];
    openRefPicker('生成历史（点缩略图插入画布）', items, (item) => {
      const spot = freeSpot(340, 360);
      addNode({ id: uuid(), type: 'image', title: item.name, src: item.path, x: spot.x, y: spot.y, w: 280 });
      toast('已插入画布');
    });
  }

  /* ── 顶栏搜索：画布节点 + 项目素材 ── */
  let searchAssets = [];

  function nodeText(node) {
    return [node.title, node.name, node.text, node.prompt, node.anchor, (node.tags || []).join(' ')]
      .filter(Boolean)
      .join(' ');
  }

  function renderSearch(keyword) {
    const box = $('cvSearchList');
    box.innerHTML = '';
    const key = keyword.trim().toLowerCase();
    const rows = [];
    cv.nodes.forEach((node) => {
      const hay = nodeText(node);
      if (key && !hay.toLowerCase().includes(key)) return;
      rows.push({
        ty: typeLabel(node.type),
        nm: node.title || node.name || hay.slice(0, 24) || '未命名节点',
        sub: hay.replace(/\s+/g, ' ').slice(0, 60),
        run: () => {
          cv.sel = new Set([node.id]);
          applySelection();
          focusSelected();
        },
      });
    });
    searchAssets.forEach((asset) => {
      if (key && !asset.name.toLowerCase().includes(key)) return;
      rows.push({
        ty: '素材',
        nm: asset.name,
        sub: '插入画布',
        run: () => {
          const spot = freeSpot(340, 360);
          addNode({ id: uuid(), type: 'image', title: asset.name, src: asset.path, x: spot.x, y: spot.y, w: 280 });
          toast('已插入画布');
        },
      });
    });
    if (!rows.length) {
      box.innerHTML = '<div class="cv-search-empty">没有匹配的节点或素材</div>';
      return;
    }
    rows.slice(0, 40).forEach((row, index) => {
      const btn = document.createElement('button');
      btn.className = 'cv-search-row' + (index === 0 ? ' on' : '');
      btn.innerHTML = '<span class="ty"></span><span class="nm"></span><span class="sub"></span>';
      btn.querySelector('.ty').textContent = row.ty;
      btn.querySelector('.nm').textContent = row.nm;
      btn.querySelector('.sub').textContent = row.sub || '';
      btn.onclick = () => {
        closeSearch();
        row.run();
      };
      box.appendChild(btn);
    });
  }

  async function openSearch() {
    const id = projectId();
    const base = assetBase();
    if (id && base) {
      const data = await api.getProject(id);
      searchAssets = ((data && data.assets) || [])
        .filter((asset) => /\.(png|jpe?g|webp)$/i.test(asset.name || ''))
        .map((asset) => ({ path: base + asset.name, name: asset.name }));
    } else {
      searchAssets = [];
    }
    $('cvSearchInput').value = '';
    renderSearch('');
    $('cvSearch').classList.add('show');
    $('cvSearchInput').focus();
  }

  function closeSearch() {
    $('cvSearch').classList.remove('show');
  }

  /* ── 分享：复制摘要 / 导出画布预览图 ── */
  function shareSummary() {
    const name = typeof state !== 'undefined' && state.current ? state.current.name : '未命名项目';
    const stat = {};
    cv.nodes.forEach((node) => {
      stat[node.type] = (stat[node.type] || 0) + 1;
    });
    const parts = Object.keys(stat).map((key) => `${typeLabel(key)} ${stat[key]}`);
    const shots = cv.nodes
      .filter((node) => node.type === 'image' || node.type === 'video')
      .sort((a, b) => a.x - b.x || a.y - b.y)
      .map((node, index) => `${index + 1}. ${node.title || node.name || '未命名镜头'}`);
    const accountName = typeof state !== 'undefined' && state.info ? String(state.info.accountName || '').trim() : '';
    return [
      `全帧引擎 画布 · ${name}`,
      accountName ? `创作者：${accountName}` : '',
      `节点 ${cv.nodes.length} 个（${parts.join('，') || '空'}）`,
      shots.length ? '镜头：' : '',
      ...shots,
    ]
      .filter(Boolean)
      .join('\n');
  }

  async function shareSnapshot() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const box = vp().getBoundingClientRect();
    const res = await api.canvasSnapshot(id, { x: box.x, y: box.y, width: box.width, height: box.height });
    if (!res || !res.ok) return toast('导出预览失败：' + ((res && res.error) || '未知错误'));
    toast('已导出画布预览：' + res.name);
  }

  function openShare() {
    const id = projectId();
    const dir =
      typeof state !== 'undefined' && state.info && state.info.projectRoot && id
        ? `${state.info.projectRoot}\\${id}\\exports`
        : '';
    openListPicker('分享', [
      {
        label: '复制分享摘要',
        hint: `节点 ${cv.nodes.length} 个`,
        run: async () => {
          await api.clipboardWrite(shareSummary());
          toast('分享摘要已复制到剪贴板');
        },
      },
      {
        label: '导出画布预览图（PNG）',
        hint: '当前视口截图',
        run: async () => {
          await shareSnapshot();
        },
      },
      {
        label: '打开导出文件夹',
        hint: 'exports',
        run: async () => {
          if (!dir) return toast('先打开一个项目');
          await api.open('path', dir);
        },
      },
    ]);
  }

  /* ── 左轨内嵌面板 ── */
  function closeCvDocks(except) {
    ['cvDockAssets', 'cvDockTimeline'].forEach((id) => {
      if (id !== except) $(id).classList.remove('show');
    });
    // 剪辑坞收起时同步底部按钮状态并停掉预览
    if (except !== 'cvDockTimeline' && $('cvDockTimeline') && !$('cvDockTimeline').classList.contains('show')) {
      if ($('cvCutDock')) $('cvCutDock').setAttribute('aria-expanded', 'false');
      cvTlStop();
    }
  }

  function applyNodeCamera(el, node) {
    if (!el) return;
    const camera = node.camera;
    el.style.transform = camera
      ? `perspective(1000px) rotateY(${camera.pan || 0}deg) rotateX(${camera.tilt || 0}deg) scale(${(camera.zoom || 100) / 100})`
      : '';
    el.style.transformOrigin = 'center center';
  }

  /* ── 导播台（多机位）：机位增删改 / 切换 / 按机位出图 ── */
  let drTarget = null;

  function drNode() {
    return drTarget && cv.nodes.indexOf(drTarget) >= 0 ? drTarget : null;
  }

  function cameraPitchText(pitch) {
    if (pitch > 0) return `仰拍 ${pitch}°`;
    if (pitch < 0) return `俯拍 ${Math.abs(pitch)}°`;
    return '平视 0°';
  }

  /** 按机位的图生图提示词：只描述取景与透视，不改主体与场景 */
  function cameraShotPrompt(cam) {
    return `机位取景：${camKindLabel(cam.kind)}（${cam.name}），等效焦段 ${cam.focal}mm，光圈 f/${cam.aperture}，${cameraPitchText(cam.pitch)}；保持主体身份、场景结构、光线与风格不变，只改变取景范围、透视与景深`;
  }

  /** 场景参考图：优先导演台的入线图片，其次唯一选中的图片 / 角色节点 */
  function directorSceneNode(director) {
    const linked = cv.edges
      .filter((edge) => edge.to === director.id)
      .map((edge) => cv.nodes.find((node) => node.id === edge.from))
      .filter(Boolean);
    const fromEdge = linked.find((node) => (node.type === 'image' || node.type === 'subject') && node.src);
    if (fromEdge) return fromEdge;
    const selected = cv.nodes.filter((node) => cv.sel.has(node.id) && (node.type === 'image' || node.type === 'subject') && node.src);
    return selected.length === 1 ? selected[0] : null;
  }

  function paintDirectorNode(node) {
    // 直接改画布上的角标与摘要：节点对象不挂函数，避免 IPC 结构化克隆失败
    if (!node) return;
    const el = document.querySelector(`.cv-node[data-id="${node.id}"]`);
    if (!el) return;
    const badge = el.querySelector('.cv-cam-badge');
    const cam = activeCameraOf(node);
    const total = (node.cameras || []).length;
    if (badge) {
      badge.textContent = cam ? `● 机位 ${camIndex(node, cam)}/${total} · ${cam.name}${cam.primary ? ' · 主用' : ''}` : '○ 未设机位';
    }
    const summary = el.querySelector('.txt');
    if (summary) summary.textContent = directorCameraText(node);
  }

  function drSetStatus(text) {
    const el = $('drStatus');
    if (el) el.textContent = text || '';
  }

  function openDirector3D(node) {
    const target = node && node.type === 'director'
      ? node
      : (cv.sel.size === 1 ? cv.nodes.find((item) => cv.sel.has(item.id) && item.type === 'director') : null);
    if (!target) return toast('先选中一个导演台节点，再打开导播台');
    selectOnly(target.id);
    drTarget = target;
    ensureDirectorCameras(target);
    paintDirectorNode(target);
    $('drTarget').textContent = '· ' + (target.title || '导演台');
    drSetStatus('');
    renderDirectorCamList();
    closeOtherPanels('cvDirectorPanel');
    $('cvDirectorPanel').classList.add('show');
  }

  function drSceneHint() {
    const node = drNode();
    if (!node) return;
    const scene = directorSceneNode(node);
    $('drScene').textContent = scene
      ? `场景参考图：${scene.title || scene.name || '图片节点'}（「按机位出图」以它为图生图输入）`
      : '场景参考图：未找到。给导演台连一张图片节点，或只选中一张图片节点后再打开导播台';
  }

  function renderDirectorCamList() {
    const node = drNode();
    const box = $('drCamList');
    if (!box || !node) return;
    const cameras = ensureDirectorCameras(node);
    box.textContent = '';
    cameras.forEach((cam, index) => {
      const row = document.createElement('div');
      row.className = 'cv-cam-row' + (cam.id === node.activeCamera ? ' on' : '');
      row.dataset.camId = cam.id;

      const no = document.createElement('span');
      no.className = 'cv-sq-hint';
      no.textContent = String(index + 1);

      const name = document.createElement('input');
      name.className = 'cv-cam-name';
      name.value = cam.name;
      name.maxLength = 20;
      name.setAttribute('aria-label', `机位 ${index + 1} 名称`);
      name.addEventListener('change', () => {
        cam.name = String(name.value || '').trim().slice(0, 20) || `机位 ${index + 1}`;
        name.value = cam.name;
        paintDirectorNode(node);
        pushHistory();
        scheduleSave();
      });

      const kind = document.createElement('select');
      kind.setAttribute('aria-label', `机位 ${index + 1} 类型`);
      CV_CAM_KINDS.forEach(([key, label]) => {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = label;
        kind.appendChild(opt);
      });
      kind.value = cam.kind;
      kind.addEventListener('change', () => {
        cam.kind = kind.value;
        // 换类型时给一套常用焦段 / 光圈，边界仍由 camNormalize 兜住
        const preset = { pano: [24, 8], medium: [50, 4], close: [85, 2.8] }[cam.kind];
        if (preset) {
          cam.focal = preset[0];
          cam.aperture = preset[1];
        }
        Object.assign(cam, camNormalize(cam, index));
        renderDirectorCamList();
        pushHistory();
        scheduleSave();
      });

      const numInput = (value, min, max, step, label, onApply) => {
        const input = document.createElement('input');
        input.type = 'number';
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        input.title = label;
        input.setAttribute('aria-label', `机位 ${index + 1} ${label}`);
        input.addEventListener('change', () => {
          onApply(input.value);
          Object.assign(cam, camNormalize(cam, index));
          renderDirectorCamList();
          pushHistory();
          scheduleSave();
        });
        return input;
      };
      const focal = numInput(cam.focal, 8, 400, 1, '焦段 mm', (value) => { cam.focal = Number(value); });
      const aperture = numInput(cam.aperture, 0.95, 22, 0.1, '光圈 f', (value) => { cam.aperture = Number(value); });
      const pitch = numInput(cam.pitch, -90, 90, 1, '仰俯角 °', (value) => { cam.pitch = Number(value); });

      const ops = document.createElement('div');
      ops.className = 'cv-cam-ops';
      const use = document.createElement('button');
      use.type = 'button';
      use.textContent = '切到';
      use.title = '把该机位设为当前机位';
      use.addEventListener('click', () => {
        node.activeCamera = cam.id;
        paintDirectorNode(node);
        renderDirectorCamList();
        drSceneHint();
        pushHistory();
        scheduleSave();
        drSetStatus(`已切到机位 ${index + 1}：${cam.name}`);
      });
      const primary = document.createElement('button');
      primary.type = 'button';
      primary.className = cam.primary ? 'on' : '';
      primary.textContent = '主用';
      primary.title = '标记为主用机位';
      primary.addEventListener('click', () => {
        node.cameras.forEach((item) => { item.primary = item.id === cam.id; });
        renderDirectorCamList();
        paintDirectorNode(node);
        pushHistory();
        scheduleSave();
        drSetStatus(`主用机位：${cam.name}`);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '删除';
      del.addEventListener('click', () => deleteCamera(cam));
      ops.append(use, primary, del);

      row.append(no, name, kind, focal, aperture, pitch, ops);
      box.appendChild(row);
    });
    drSceneHint();
  }

  function addCamera() {
    const node = drNode();
    if (!node) return toast('先打开导播台');
    const cameras = ensureDirectorCameras(node);
    if (cameras.length >= CV_CAM_LIMIT) return toast(`机位上限 ${CV_CAM_LIMIT} 个`);
    const cam = camNormalize({
      id: `${node.id}-cam${Date.now().toString(36)}`,
      name: `机位 ${cameras.length + 1}`,
      kind: 'custom',
      focal: 35,
      aperture: 4,
      pitch: 0,
      primary: false,
    }, cameras.length);
    node.cameras.push(cam);
    if (!node.activeCamera) node.activeCamera = cam.id;
    renderDirectorCamList();
    paintDirectorNode(node);
    pushHistory();
    scheduleSave();
    drSetStatus(`已添加机位：${cam.name}，可直接改名并调焦段 / 光圈 / 仰俯角`);
  }

  function deleteCamera(cam) {
    const node = drNode();
    if (!node) return;
    const cameras = ensureDirectorCameras(node);
    if (cameras.length <= 1) return toast('至少保留 1 个机位');
    openConfirm({
      title: '删除机位',
      message: `将从导演台「${node.title || '导演台'}」删除机位「${cam.name}」，已生成的图片节点不受影响。确定删除吗？`,
      okText: '确认删除',
      onOk: () => {
        node.cameras = cameras.filter((item) => item.id !== cam.id);
        if (node.activeCamera === cam.id) node.activeCamera = node.cameras[0].id;
        ensureDirectorCameras(node);
        renderDirectorCamList();
        paintDirectorNode(node);
        pushHistory();
        scheduleSave();
        drSetStatus(`已删除机位：${cam.name}`);
        $('cvDirectorPanel').classList.add('show');
      },
    });
  }

  function resetCameras() {
    const node = drNode();
    if (!node) return toast('先打开导播台');
    openConfirm({
      title: '清空机位',
      message: `将清空导演台「${node.title || '导演台'}」的全部机位并恢复默认三条（全景 / 中景 / 特写）。确定清空吗？`,
      okText: '确认清空',
      onOk: () => {
        node.cameras = [];
        delete node.activeCamera;
        ensureDirectorCameras(node);
        renderDirectorCamList();
        paintDirectorNode(node);
        pushHistory();
        scheduleSave();
        drSetStatus('机位已清空并恢复默认三条');
        $('cvDirectorPanel').classList.add('show');
      },
    });
  }

  /**
   * 真 3D 多机位：用 3D-BOX 的同一场景按各机位焦段 / 仰俯角离屏渲染出图。
   * 不可用时返回原因，由调用方回退图生图近似，不产出假图。
   */
  async function tryDirector3DShots(cameras, scene) {
    if (!window.QFrame3D) return { ok: false, reason: '3D 模块未构建（先运行 npm run build:app）' };
    if (!Array.isArray(cameras) || !cameras.length) return { ok: false, reason: '没有机位' };
    const visible = cv.nodes.filter(isNodeVisible);
    if (visible.length < 2) return { ok: false, reason: '画布可见节点不足 2 个，3D 场景没有内容' };
    const autoOpened = !box3d;
    if (autoOpened) open3D();
    if (!box3d || !window.QFrame3D) return { ok: false, reason: '3D-BOX 打开失败' };
    const button = $('drRender');
    if (button) button.disabled = true;
    const made = [];
    try {
      // 卡片贴图是异步上传的，首帧出来前出图会得到空场景
      await new Promise((resolve) => setTimeout(resolve, 350));
      for (let i = 0; i < cameras.length; i += 1) {
        const cam = cameras[i];
        drSetStatus(`正在按机位 ${i + 1}/${cameras.length} 离屏出图：${cam.name}（${cam.focal}mm / 仰俯 ${cam.pitch}°）…`);
        const shot = window.QFrame3D.shot({ focal: cam.focal, pitch: cam.pitch, width: 1280, height: 720 });
        if (!shot || !shot.ok) {
          drSetStatus(`3D 机位出图中断：${(shot && shot.error) || '未取到像素'}`);
          return { ok: made.length > 0, reason: '' };
        }
        const src = await savePngAsset(shot.dataUrl, `cam-${cam.id}`);
        const base = scene || visible[0];
        const created = addNode({
          id: uuid(),
          type: 'image',
          title: `${cam.name} · ${cam.focal}mm · f/${cam.aperture}`,
          src,
          x: Math.round(base.x + (Number(base.w) || 280) + 32),
          y: Math.round(base.y + made.length * 236),
          w: Number(base.w) || 280,
        });
        if (!created) break;
        created.cameraShot = {
          id: cam.id,
          name: cam.name,
          kind: cam.kind,
          focal: cam.focal,
          aperture: cam.aperture,
          pitch: cam.pitch,
          source: 'box3d',
        };
        made.push(created);
      }
      drawEdges();
      positionEditorCards();
      pushHistory();
      scheduleSave();
      drSetStatus(`已用 3D 场景按 ${cameras.length} 个机位离屏出图，生成 ${made.length} 个新图片节点（焦段与仰俯角与机位一一对应）`);
      toast(`3D 多机位出图完成（${made.length} 张）`);
      return { ok: true, reason: '' };
    } catch (err) {
      drSetStatus('3D 机位出图失败：' + (err && err.message ? err.message : String(err)));
      return { ok: made.length > 0, reason: '' };
    } finally {
      if (button) button.disabled = false;
      if (autoOpened) close3D();
    }
  }

  /** 按机位出图：每个机位各走一次图生图，结果落成新节点并排在参考图右侧 */
  async function renderCameraShots() {
    const node = drNode();
    if (!node) return toast('先打开导播台');
    const cameras = ensureDirectorCameras(node);
    const scene = directorSceneNode(node);
    drSceneHint();
    // 真 3D 多机位优先：同一场景按机位焦段与仰俯角离屏渲染；不满足条件再回退图生图近似
    const threeD = await tryDirector3DShots(cameras, scene);
    if (threeD.ok) return;
    if (threeD.reason) drSetStatus(`3D 机位出图未执行（${threeD.reason}），改用图生图近似视角`);
    if (!scene) {
      drSetStatus('未找到场景参考图：先给导演台连一张图片节点，或只选中一张图片节点');
      return toast('先给导演台连一张场景参考图');
    }
    if (!hasImageKey()) {
      drSetStatus('请先在 设置 → 模型接入 配置图片接口，机位图不会生成假图');
      return toast('请先在设置 → 模型接入配置图片接口');
    }
    const button = $('drRender');
    if (button) button.disabled = true;
    const created = [];
    let failed = '';
    try {
      for (let i = 0; i < cameras.length; i += 1) {
        const cam = cameras[i];
        drSetStatus(`正在生成机位 ${i + 1}/${cameras.length}：${cam.name}（${cam.focal}mm）…`);
        const res = await runCloudImageOp('angle', scene, {
          prompt: cameraShotPrompt(cam),
          angle: `${camKindLabel(cam.kind)} ${cam.name}`,
          statusHook: (text) => drSetStatus(`机位 ${i + 1}/${cameras.length}：${text}`),
        });
        if (!res || !res.ok) {
          failed = (res && res.error) || '图片接口没有返回结果';
          break;
        }
        (res.results || []).forEach((item) => {
          const made = item && item.node;
          if (!made) return;
          made.title = `${cam.name} · ${cam.focal}mm · f/${cam.aperture}`;
          made.cameraShot = { id: cam.id, name: cam.name, kind: cam.kind, focal: cam.focal, aperture: cam.aperture, pitch: cam.pitch };
          made.x = Math.round(scene.x + (Number(scene.w) || 280) + 32);
          made.y = Math.round(scene.y + created.length * 236);
          const el = document.querySelector(`.cv-node[data-id="${made.id}"]`);
          if (el) {
            el.style.left = made.x + 'px';
            el.style.top = made.y + 'px';
          }
          created.push(made);
        });
      }
      drawEdges();
      positionEditorCards();
      if (failed) {
        drSetStatus(`按机位出图中断：${failed}`);
        toast('机位图未全部生成：' + failed);
      } else {
        drSetStatus(`已按 ${cameras.length} 个机位出图，生成 ${created.length} 个新图片节点（排在参考图右侧，带机位标题）`);
        toast(`已按 ${cameras.length} 个机位出图`);
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  /* ── 3D-BOX：three.js 三维预览 ──
     渲染层在 src/renderer/box3d（three.js + esbuild 打包成 box3d.bundle.js），
     这里只保留界面门面：显隐、机位下拉、截图落库。 */
  let box3d = null;
  let box3dSpace = false;

  /** 把当前画布状态交给渲染层；AI 侧通过 QFrame3D.setProvider 复用同一份来源 */
  function box3dProvider() {
    box3dCamList();
    const sel = $('cv3DCam');
    const activeCamera = sel && !sel.disabled ? sel.value : '';
    const director = activeCamera
      ? cv.nodes.find((node) => node.type === 'director' && (node.cameras || []).some((cam) => cam.id === activeCamera))
      : null;
    if (director) ensureDirectorCameras(director);
    return {
      nodes: cv.nodes.filter(isNodeVisible),
      sizeOf: nodeSize,
      cameras: director ? director.cameras : [],
      camNode: director,
      activeCamera,
      canvas: $('cv3DCanvas'),
      isSpace: () => box3dSpace,
    };
  }

  function box3dCamList() {
    const sel = $('cv3DCam');
    if (!sel) return;
    const director = (cv.sel.size === 1 ? cv.nodes.find((node) => cv.sel.has(node.id) && node.type === 'director') : null)
      || cv.nodes.find((node) => node.type === 'director' && Array.isArray(node.cameras) && node.cameras.length)
      || cv.nodes.find((node) => node.type === 'director')
      || null;
    sel.innerHTML = '';
    if (!director) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '无导演台机位';
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }
    ensureDirectorCameras(director);
    sel.disabled = false;
    director.cameras.forEach((cam, index) => {
      const opt = document.createElement('option');
      opt.value = cam.id;
      opt.textContent = `${index + 1}. ${cam.name} · ${cam.focal}mm`;
      sel.appendChild(opt);
    });
    sel.value = director.activeCamera || director.cameras[0].id;
  }

  function open3D() {
    const stage = $('cv3DView');
    if (!stage) return;
    const canvas = $('cv3DCanvas');
    if (!canvas) return;
    box3dCamList();
    // 集合在主进程：先按缓存画出下拉与全部盒子列表，再回补一次，不阻塞浮层打开
    box3dPaintBoxChrome();
    void box3dSyncBoxes().then((data) => { if (data) box3dPaintBoxChrome(); });
    stage.classList.add('show');
    try {
      if (!window.QFrame3D) throw new Error('3D 模块未构建，请先运行 npm run build:app');
      const src = box3dProvider();
      window.QFrame3D.setProvider(box3dProvider);
      const info = window.QFrame3D.open(src);
      box3d = { canvas, cameras: src.cameras, camNode: src.camNode };
      $('cv3DInfo').textContent = box3dInfoText(info);
      $('cv3DStatus').textContent = '拖拽环绕 · 滚轮缩放 · 右键 / 空格平移 · 单击卡片选中 · Esc 退出';
    } catch (err) {
      box3d = null;
      if (window.QFrame3D) window.QFrame3D.close();
      stage.classList.remove('show');
      const message = err && err.message ? err.message : String(err);
      toast('3D-BOX 打开失败：' + message);
    }
  }

  function close3D() {
    const stage = $('cv3DView');
    if (!stage || !stage.classList.contains('show')) return false;
    if (window.QFrame3D) window.QFrame3D.close();
    box3d = null;
    box3dSource = { id: '', name: '' };
    if ($('cv3DBoxList')) $('cv3DBoxList').hidden = true;
    stage.classList.remove('show');
    return true;
  }

  function reset3DView() {
    if (!box3d || !window.QFrame3D) return;
    window.QFrame3D.reset();
  }

  /* ── 3D-BOX 多盒管理 ──
     集合（id / 名称 / 当前用哪个）落在主进程 boxes.json，画布只做界面与场景重建。 */
  const BOX3D_MISSING_TIP = '资源交接信息缺失或已过期，请返回 3D-BOX 重新导出';
  let box3dBoxes = [];
  let box3dActiveId = '';
  /** 本次打开的来源节点：有值时在信息栏前缀显示「打开来源 3D-BOX：{name}」 */
  let box3dSource = { id: '', name: '' };

  function box3dBoxApi() {
    const ns = window.studio && window.studio.box3d;
    return ns && ns.box ? ns.box : null;
  }

  /** 读集合；通道不存在（旧 preload）或读失败都返回 null，由调用方决定怎么退 */
  async function box3dSyncBoxes() {
    const api3d = box3dBoxApi();
    if (!api3d || typeof api3d.list !== 'function') return null;
    try {
      const data = await api3d.list();
      if (!data || !data.ok) return null;
      box3dBoxes = Array.isArray(data.boxes) ? data.boxes : [];
      box3dActiveId = typeof data.activeId === 'string' ? data.activeId : '';
      return data;
    } catch {
      return null;
    }
  }

  function box3dBoxById(id) {
    return box3dBoxes.find((box) => box.id === id) || null;
  }

  function box3dBoxName(id) {
    const box = box3dBoxById(id);
    return box ? box.name : '';
  }

  /** 当前盒子：activeId 有效时用它，否则退回第一个 */
  function box3dCurrentId() {
    if (box3dActiveId && box3dBoxById(box3dActiveId)) return box3dActiveId;
    return box3dBoxes[0] ? box3dBoxes[0].id : '';
  }

  /** 画布上有多少个 box3d 节点指向这个盒子 */
  function box3dRefCount(id) {
    return cv.nodes.filter((node) => node && node.type === 'box3d' && node.boxId === id).length;
  }

  function box3dTimeText(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '时间未知';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function box3dInfoText(info) {
    const cards = info && Number.isFinite(info.cardCount) ? info.cardCount : 0;
    const cameras = info && Number.isFinite(info.cameraCount) ? info.cameraCount : 0;
    const base = `节点 ${cards} 个 · 机位 ${cameras} 个 · 为画布空间的三维预览，不是第三方 3D 建模`;
    return box3dSource.id ? `打开来源 3D-BOX：${box3dSource.name || '3D-BOX'} · ${base}` : base;
  }

  function box3dPaintBoxSelect() {
    const sel = $('cv3DBoxSel');
    if (!sel) return;
    sel.textContent = '';
    if (!box3dBoxes.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无 3D-BOX';
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    box3dBoxes.forEach((box) => {
      const opt = document.createElement('option');
      opt.value = box.id;
      opt.textContent = box.name;
      sel.appendChild(opt);
    });
    sel.value = box3dCurrentId();
  }

  function box3dPaintBoxList() {
    const panel = $('cv3DBoxList');
    if (!panel) return;
    panel.textContent = '';
    const head = document.createElement('div');
    head.className = 'cv-3d-box-head';
    const title = document.createElement('b');
    title.textContent = '全部 3D-BOX';
    const note = document.createElement('span');
    note.className = 'cv-3d-box-note';
    note.textContent = `${box3dBoxes.length} 个 · 当前 ${box3dBoxName(box3dCurrentId()) || '无'}`;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cv-3d-box-close';
    close.textContent = '✕';
    close.title = '收起';
    close.onclick = () => { panel.hidden = true; };
    head.append(title, note, close);
    panel.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cv-3d-box-body';
    if (!box3dBoxes.length) {
      const empty = document.createElement('div');
      empty.className = 'cv-3d-box-empty';
      empty.textContent = '还没有 3D-BOX，点「创建新 3D-BOX」新建一个';
      body.appendChild(empty);
    }
    box3dBoxes.forEach((box) => {
      const row = document.createElement('div');
      row.className = 'cv-3d-box-row' + (box.id === box3dCurrentId() ? ' on' : '');
      row.dataset.boxId = box.id;
      const name = document.createElement('span');
      name.className = 'cv-3d-box-name';
      name.textContent = box.name;
      const time = document.createElement('span');
      time.className = 'cv-3d-box-time';
      time.textContent = box3dTimeText(box.updatedAt || box.createdAt);
      const refs = document.createElement('span');
      refs.className = 'cv-3d-box-ref';
      refs.textContent = `${box3dRefCount(box.id)} 个节点`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cv-3d-box-del';
      del.textContent = '✕';
      del.title = '删除该 3D-BOX';
      del.onclick = (event) => {
        event.stopPropagation();
        box3dRemoveBox(box.id, box.name);
      };
      row.append(name, time, refs, del);
      row.onclick = () => { void box3dUseBox(box.id); };
      body.appendChild(row);
    });
    panel.appendChild(body);
  }

  function box3dPaintBoxChrome() {
    box3dPaintBoxSelect();
    box3dPaintBoxList();
  }

  /** 切盒后重建场景：开着的走 rebuild（保留视角），关着的直接按新盒打开 */
  function box3dRebuild() {
    const opened = Boolean($('cv3DView') && $('cv3DView').classList.contains('show')
      && window.QFrame3D && window.QFrame3D.state && window.QFrame3D.state.open && box3d);
    if (!opened) return open3D();
    const res = window.QFrame3D.dispatch('rebuild');
    if (!res || !res.ok) return open3D();
    $('cv3DInfo').textContent = box3dInfoText(res);
    return undefined;
  }

  /** 切换当前 3D-BOX：主进程记当前盒子，画布这侧立刻重建 */
  async function box3dUseBox(id) {
    if (!id) return;
    const api3d = box3dBoxApi();
    if (api3d && typeof api3d.setActive === 'function') {
      const res = await api3d.setActive(id);
      if (!res || !res.ok) toast((res && res.error) || '切换 3D-BOX 失败');
    }
    box3dActiveId = id;
    if (box3dSource.id) box3dSource = { id: box3dSource.id, name: box3dBoxName(id) || box3dSource.name };
    box3dPaintBoxChrome();
    box3dRebuild();
  }

  /**
   * 打开 3D-BOX：来自 box3d 节点时先认领它的盒子，没有就新建一个并写回节点 boxId。
   * 读不到集合（旧 preload）时退回原来的单盒打开方式，不拦用户。
   */
  async function open3DForNode(node) {
    const target = node && node.type === 'box3d' ? node : null;
    const data = await box3dSyncBoxes();
    if (!data) {
      box3dSource = { id: '', name: '' };
      return open3D();
    }
    const api3d = box3dBoxApi();
    let boxId = target ? String(target.boxId || '') : '';
    // 节点指向已被删除的盒子：如实提示，不静默新建一个把引用糊过去
    if (boxId && !box3dBoxById(boxId)) return toast(BOX3D_MISSING_TIP);
    if (!boxId) {
      boxId = box3dCurrentId();
      if (!boxId && api3d && typeof api3d.create === 'function') {
        const made = await api3d.create();
        if (made && made.ok && made.box) {
          boxId = made.box.id;
          await box3dSyncBoxes();
        }
      }
      if (boxId && target) {
        target.boxId = boxId;
        scheduleSave();
      }
    }
    if (!boxId) return toast('没有可用的 3D-BOX，请先创建');
    if (api3d && typeof api3d.setActive === 'function') {
      const res = await api3d.setActive(boxId);
      if (!res || !res.ok) toast((res && res.error) || '切换 3D-BOX 失败');
    }
    box3dActiveId = boxId;
    box3dSource = target
      ? { id: target.id, name: box3dBoxName(boxId) || target.title || '3D-BOX' }
      : { id: '', name: '' };
    // threeDBoxScene：LibTV 里是不透明场景引用，这里存本地盒子的绑定快照
    if (target) {
      target.threeDBoxScene = {
        boxId,
        name: box3dBoxName(boxId) || target.title || '3D-BOX',
        updatedAt: Date.now(),
      };
      scheduleSave();
    }
    box3dPaintBoxChrome();
    open3D();
    return undefined;
  }

  async function box3dCreateBox() {
    const api3d = box3dBoxApi();
    if (!api3d || typeof api3d.create !== 'function') return toast('3D-BOX 集合通道不可用');
    const res = await api3d.create();
    if (!res || !res.ok || !res.box) return toast((res && res.error) || '创建 3D-BOX 失败');
    await box3dSyncBoxes();
    await box3dUseBox(res.box.id);
    const label = String(res.box.name || '').replace(/^3D-BOX\s*/i, '') || String(box3dBoxes.length);
    toast(`已创建 3D-BOX ${label}`);
    return undefined;
  }

  /** 删除一个 3D-BOX：画布上引用它的节点会失去入口，必须二次确认 */
  function box3dRemoveBox(id, nameIn) {
    const name = nameIn || box3dBoxName(id) || '3D-BOX';
    const used = box3dRefCount(id);
    openConfirm({
      title: '删除 3D-BOX',
      message: `将删除 3D-BOX「${name}」${used ? `，画布上有 ${used} 个节点引用它` : ''}。删除后画布上引用它的节点将无法打开。确定删除吗？`,
      okText: '确认删除',
      onOk: async () => {
        const api3d = box3dBoxApi();
        if (!api3d || typeof api3d.remove !== 'function') return toast('3D-BOX 集合通道不可用');
        const res = await api3d.remove(id);
        if (!res || !res.ok) return toast((res && res.error) || '删除 3D-BOX 失败');
        await box3dSyncBoxes();
        const next = box3dCurrentId();
        if (next) await box3dUseBox(next);
        else {
          box3dActiveId = '';
          box3dPaintBoxChrome();
        }
        toast(used ? BOX3D_MISSING_TIP : `已删除 ${/^3D-BOX/i.test(name) ? name : `3D-BOX ${name}`}`);
        return undefined;
      },
    });
  }

  async function box3dDeleteCurrentBox() {
    const data = await box3dSyncBoxes();
    if (!data) return toast('3D-BOX 集合通道不可用');
    box3dPaintBoxChrome();
    const id = box3dCurrentId();
    if (!id) return toast('当前没有可删除的 3D-BOX');
    box3dRemoveBox(id);
    return undefined;
  }

  function box3dToggleList() {
    const panel = $('cv3DBoxList');
    if (!panel) return;
    const willShow = panel.hidden;
    panel.hidden = !willShow;
    if (!willShow) return;
    box3dPaintBoxList();
    void box3dSyncBoxes().then(() => box3dPaintBoxChrome());
  }

  /**
   * 按画幅把视口截图中心裁到目标尺寸（cover 裁切，不拉伸）。
   * 画幅不是装饰字段：16:9 / 9:16 / 1:1 直接决定落盘图片的像素尺寸。
   */
  async function box3dCropShot(dataUrl, ratioKey) {
    const preset = BOX3D_RATIOS.find((item) => item.key === ratioKey);
    if (!preset) return dataUrl;
    const [targetW, targetH] = preset.size;
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const scale = Math.max(targetW / img.width, targetH / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, (targetW - w) / 2, (targetH - h) / 2, w, h);
    return canvas.toDataURL('image/png');
  }

  /**
   * 云端 3D 生成：create → 轮询 status → place，全部走主进程 Gen3dService。
   * 未配置的服务商由主进程如实报错，这里原文透传，不伪造产物。
   */
  async function box3dCloudPreview(node, provider, text) {
    const call = box3dGen3d();
    const status = $('cv3DStatus');
    const label = (box3dCloudProviders.find((item) => item.provider === provider) || {}).label || provider;
    if (!call) return toast('云端 3D 接口不可用：preload 没有暴露 studio.box3d.gen3d');
    if (status) status.textContent = `云端 3D 提交中：${label} …`;
    const created = await call('create', { provider, mode: 'text', prompt: text });
    if (!created || !created.ok) {
      const message = (created && created.error) || '云端 3D 生成被拒绝';
      if (status) status.textContent = `云端生成失败：${message}`;
      return toast(`云端生成失败：${message}`);
    }
    // 任务真的建起来了才打开视口：失败时不去动画布上的三维视图
    await open3DForNode(node);
    const jobId = String(created.jobId || '');
    const scene = node.threeDBoxScene || {};
    node.threeDBoxScene = {
      ...scene,
      model: `cloud:${provider}`,
      cloud: { provider, jobId, file: '', state: 'running' },
      prompt: text,
      updatedAt: Date.now(),
    };
    scheduleSave();
    // 轮询任务：主进程按服务商节奏推进，这里只负责把进度如实显示出来
    for (let i = 0; i < 150; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const job = await call('status', { jobId });
      if (!job || !job.ok) {
        if (status) status.textContent = `云端生成状态读取失败：${(job && job.error) || '未知错误'}`;
        return toast(`云端生成状态读取失败：${(job && job.error) || '未知错误'}`);
      }
      if (status) status.textContent = `云端生成中：${label} ${job.progress || 0}%`;
      if (job.state === 'failed') {
        if (status) status.textContent = `云端生成失败：${job.error || '服务商未返回原因'}`;
        node.threeDBoxScene = { ...node.threeDBoxScene, cloud: { provider, jobId, file: '', state: 'failed' }, updatedAt: Date.now() };
        scheduleSave();
        return toast(`云端生成失败：${job.error || '服务商未返回原因'}`);
      }
      if (job.state !== 'done') continue;
      const placed = await call('place', { jobId });
      if (!placed || !placed.ok) {
        if (status) status.textContent = `云端模型已生成但未能加入场景：${(placed && placed.error) || '未知错误'}`;
        return toast(`云端模型未能加入场景：${(placed && placed.error) || '未知错误'}`);
      }
      node.threeDBoxScene = {
        ...node.threeDBoxScene,
        cloud: { provider, jobId, file: job.file || '', state: 'done' },
        updatedAt: Date.now(),
      };
      scheduleSave();
      if (status) status.textContent = `云端模型已加入场景：${job.file || jobId}`;
      return toast(`云端 3D 已加入场景（${label}）`);
    }
    const message = '云端生成超时：轮询 5 分钟仍未完成，请到服务商后台确认任务状态';
    if (status) status.textContent = message;
    return toast(message);
  }

  /**
   * 生成 3D-BOX：本地模型跑环绕运镜预演；云端模型走 gen3d 出模型并加进场景。
   */
  async function box3dPreview(node) {
    const text = String(node.prompt || '').trim();
    if (!text) {
      toast('先描述要预演的场景或影片内容');
      const ta = document.querySelector(`.cv-node[data-id="${node.id}"] .cv-box3d-prompt`);
      if (ta) ta.focus();
      return;
    }
    const modelValue = String(node.model || 'local');
    if (modelValue.startsWith('cloud:')) {
      await box3dCloudPreview(node, modelValue.slice('cloud:'.length), text);
      return;
    }
    await open3DForNode(node);
    if (!box3d || !window.QFrame3D) return;
    if (!$('cv3DView').classList.contains('show')) return;
    const duration = box3dDurationOf(node);
    const half = Math.round(duration.ms / 2);
    const view = window.QFrame3D.debug();
    const base = { yaw: view.yaw, pitch: view.pitch, dist: view.dist };
    const keyframes = [
      { ...base, duration: 0 },
      { ...base, yaw: base.yaw + 180, duration: half },
      { ...base, yaw: base.yaw + 360, duration: half },
    ];
    const scene = node.threeDBoxScene || {};
    node.threeDBoxScene = {
      ...scene,
      ratio: box3dRatioOf(node).key,
      duration: duration.value,
      model: node.model || 'local',
      prompt: text,
      updatedAt: Date.now(),
    };
    scheduleSave();
    const status = $('cv3DStatus');
    if (status) status.textContent = `预演中：${text.slice(0, 24)}${text.length > 24 ? '…' : ''}`;
    const res = await window.QFrame3D.dispatch('sequence.play', { keyframes });
    const ok = Boolean(res && res.ok);
    if (status) {
      status.textContent = ok
        ? `预演完成：${box3dRatioOf(node).key} · ${duration.label}`
        : `预演未完成：${(res && res.error) || '渲染层未返回结果'}`;
    }
    if (!ok) toast(`预演未完成：${(res && res.error) || '渲染层未返回结果'}`);
  }

  /** 3D 视口截图：渲染层出 PNG，可落成图片节点或存进项目素材 */
  async function box3dCapture(mode) {
    if (!box3d || !window.QFrame3D) return toast('先打开 3D-BOX 再导出视口');
    const shot = window.QFrame3D.capture();
    if (!shot || !shot.ok) return toast('视口截图失败：' + ((shot && shot.error) || '未取到像素'));
    let dataUrl = shot.dataUrl;
    if (!dataUrl || dataUrl.length < 64) return toast('视口截图失败：没有取到像素');
    // 导出即更新来源节点封面（LibTV 的 coverUrl 语义：节点卡片用最近一次导出的画面）
    const coverNode = box3dSource.id
      ? cv.nodes.find((node) => node.id === box3dSource.id && node.type === 'box3d')
      : null;
    $('cv3DStatus').textContent = '正在保存视口截图…';
    try {
      if (coverNode) dataUrl = await box3dCropShot(dataUrl, box3dRatioOf(coverNode).key);
      const src = await savePngAsset(dataUrl, 'box3d');
      if (coverNode) {
        coverNode.coverUrl = src;
        scheduleSave();
      }
      if (mode === 'node') {
        const base = viewCenter();
        const created = addNode({
          id: uuid(),
          type: 'image',
          title: '3D-BOX 视口',
          src,
          x: Math.round(base.x + 40),
          y: Math.round(base.y + 40),
          w: 320,
        });
        if (!created) throw new Error('画布节点已达上限，截图未加入画布');
        $('cv3DStatus').textContent = '已截取视口并落成图片节点';
        toast('3D-BOX 视口已落成图片节点');
        return;
      }
      $('cv3DStatus').textContent = '视口截图已保存到项目素材（assets/）';
      toast('3D-BOX 视口已保存到项目素材');
    } catch (err) {
      $('cv3DStatus').textContent = '导出失败：' + (err && err.message ? err.message : String(err));
    }
  }

  let cvAssets = [];

  async function renderCvAssets() {
    const id = projectId();
    const box = $('cvAssetList');
    box.innerHTML = '<div class="cv-dock-empty">正在读取素材…</div>';
    const base = assetBase();
    const data = id ? await api.getProject(id) : null;
    cvAssets = ((data && data.assets) || [])
      .filter((asset) => /\.(png|jpe?g|webp|gif|mp4|mov|webm|mp3|wav|m4a)$/i.test(asset.name || ''))
      .map((asset) => ({ name: asset.name, path: base + asset.name, size: asset.size || 0 }));
    paintCvAssets();
  }

  function paintCvAssets() {
    const key = $('cvAssetFilter').value.trim().toLowerCase();
    const box = $('cvAssetList');
    box.innerHTML = '';
    const items = cvAssets.filter((asset) => !key || asset.name.toLowerCase().includes(key));
    if (!items.length) {
      box.innerHTML = '<div class="cv-dock-empty">没有匹配素材，点「导入」添加</div>';
      return;
    }
    items.forEach((asset) => {
      const item = document.createElement('button');
      item.className = 'cv-asset-item';
      const isImage = /\.(png|jpe?g|webp|gif)$/i.test(asset.name);
      const isVideo = /\.(mp4|mov|webm)$/i.test(asset.name);
      const isAudio = /\.(mp3|wav|m4a)$/i.test(asset.name);
      if (isImage) {
        const img = document.createElement('img');
        img.src = asset.path;
        item.appendChild(img);
      } else if (isVideo) {
        const video = document.createElement('video');
        video.src = asset.path;
        video.muted = true;
        video.preload = 'metadata';
        item.appendChild(video);
      } else {
        const icon = document.createElement('div');
        icon.className = 'file-icon';
        icon.textContent = isAudio ? '♪' : '▧';
        item.appendChild(icon);
      }
      const name = document.createElement('span');
      name.textContent = asset.name;
      name.title = asset.name;
      item.appendChild(name);
      item.onclick = () => {
        const type = isVideo ? 'video' : isAudio ? 'audio' : 'image';
        const spot = freeSpot(type === 'video' ? 320 : 280, 200);
        addNode({
          id: uuid(),
          type,
          title: asset.name,
          src: asset.path,
          x: spot.x,
          y: spot.y,
          w: type === 'video' ? 320 : 280,
        });
        selectOnly(cv.nodes[cv.nodes.length - 1].id);
        toast('素材已插入画布');
      };
      box.appendChild(item);
    });
  }

  function openCvAssets() {
    closeCvDocks('cvDockAssets');
    $('cvDockAssets').classList.toggle('show');
    if ($('cvDockAssets').classList.contains('show')) renderCvAssets();
  }

  /* ── 剪辑坞：画布内常驻时间线（视频/音频节点 → 片段块） ── */
  const CV_TL_PPS = 30; // 每秒像素，用于片段块宽度与入出点拖拽换算
  let cvTlSel = '';
  let cvTlPlaying = false;
  let cvTlTimer = 0;
  let cvTlIndex = 0;
  const cvTlProbing = new Set();

  /** 片段媒体时长：优先用节点自带的视频元数据，未探测过就异步补一次 */
  function cvTlMediaDur(node) {
    const known = Number(node.tlDur) || Number(node.videoMeta && node.videoMeta.duration) || 0;
    if (known > 0) return known;
    if (node.src && !cvTlProbing.has(node.id) && typeof tlProbe === 'function') {
      cvTlProbing.add(node.id);
      tlProbe(node.src, node.type === 'audio').then((seconds) => {
        cvTlProbing.delete(node.id);
        if (!seconds) return;
        node.tlDur = Math.round(seconds * 100) / 100;
        if ($('cvDockTimeline') && $('cvDockTimeline').classList.contains('show')) renderCvTimeline();
      }).catch(() => cvTlProbing.delete(node.id));
    }
    return 0;
  }

  /** 片段表：视频/音频节点按 tlSeq（拖拽后写入）排序，未排序时按画布位置 */
  function cvTlEntries() {
    const nodes = cv.nodes
      .filter((n) => (n.type === 'video' || n.type === 'audio') && n.src)
      .map((node, index) => ({ node, index }))
      .sort((a, b) => {
        const sa = Number.isFinite(Number(a.node.tlSeq)) ? Number(a.node.tlSeq) : a.index;
        const sb = Number.isFinite(Number(b.node.tlSeq)) ? Number(b.node.tlSeq) : b.index;
        return sa - sb;
      })
      .map(({ node }) => {
        const mediaDur = cvTlMediaDur(node);
        const inPoint = Math.max(0, Number(node.tlIn) || 0);
        const outRaw = Number(node.tlOut) > inPoint ? Number(node.tlOut) : mediaDur || inPoint;
        const outPoint = mediaDur ? Math.min(mediaDur, Math.max(inPoint, outRaw)) : outRaw;
        return { node, mediaDur, in: inPoint, out: outPoint, len: Math.max(0, Math.round((outPoint - inPoint) * 100) / 100) };
      });
    return nodes;
  }

  function cvTlTotal(entries) {
    return entries.reduce((sum, entry) => sum + entry.len, 0);
  }

  function cvTlStop() {
    cvTlPlaying = false;
    clearTimeout(cvTlTimer);
    const btn = $('cvTlPlay');
    if (btn) btn.textContent = '▶ 播放';
    document.querySelectorAll('#cvTlList .cv-tl-clip').forEach((el) => el.classList.remove('playing'));
  }

  function cvTlHighlight(index) {
    const blocks = [...document.querySelectorAll('#cvTlList .cv-tl-clip')];
    blocks.forEach((el, i) => el.classList.toggle('playing', i === index));
  }

  /** 逐片段预览：复用节点内联播放器，一段播完自动跳下一段 */
  function cvTlPlayFrom(index) {
    if (!cvTlPlaying) return;
    const entries = cvTlEntries();
    if (!entries.length) return cvTlStop();
    if (index >= entries.length) return cvTlStop();
    cvTlIndex = index;
    const entry = entries[index];
    cvTlHighlight(index);
    if (!entry.len) {
      cvTlTimer = setTimeout(() => cvTlPlayFrom(index + 1), 120);
      return;
    }
    const ok = playNodeMedia(entry.node, entry.in, entry.in + entry.len);
    if (!ok) {
      cvTlStop();
      return;
    }
    cvTlTimer = setTimeout(() => cvTlPlayFrom(index + 1), Math.max(120, entry.len * 1000));
  }

  function cvTlPlayToggle() {
    if (cvTlPlaying) return cvTlStop();
    const entries = cvTlEntries();
    if (!entries.length) return toast('剪辑坞里还没有视频或音频节点');
    if (!cvTlTotal(entries)) return toast('片段时长还没探测到，稍后再试');
    cvTlPlaying = true;
    $('cvTlPlay').textContent = '⏸ 暂停';
    cvTlPlayFrom(0);
    toast('从第一个片段开始预览');
  }

  function cvTlBlock(entry, index) {
    const block = document.createElement('button');
    block.className = 'cv-tl-clip' + (cvTlSel === entry.node.id ? ' selected' : '');
    block.dataset.node = entry.node.id;
    block.style.width = Math.max(64, Math.round(Math.max(0.4, entry.len) * CV_TL_PPS)) + 'px';
    const title = document.createElement('span');
    title.textContent = entry.node.title || (entry.node.type === 'audio' ? '音频' : '视频') + ' ' + (index + 1);
    const meta = document.createElement('span');
    meta.className = 'cv-tl-in';
    meta.textContent = entry.mediaDur
      ? `入 ${entry.in.toFixed(1)}s · 出 ${entry.out.toFixed(1)}s · 长 ${entry.len.toFixed(1)}s`
      : '时长探测中…';
    const left = document.createElement('div');
    left.className = 'cv-tl-h l';
    left.dataset.edge = 'in';
    left.title = '拖拽改入点';
    const right = document.createElement('div');
    right.className = 'cv-tl-h r';
    right.dataset.edge = 'out';
    right.title = '拖拽改出点';
    block.append(left, title, meta, right);
    block.addEventListener('mousedown', (event) => cvTlDrag(event, entry));
    block.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      selectOnly(entry.node.id);
      openSolo(entry.node);
    });
    return block;
  }

  /** 拖拽：拖块身改顺序，拖两端改入点/出点，原地单击选中节点 */
  function cvTlDrag(event, entry) {
    if (event.button !== 0) return;
    event.preventDefault();
    const edge = event.target.classList.contains('cv-tl-h') ? event.target.dataset.edge : '';
    cvTlSel = entry.node.id;
    renderCvTimeline();
    const node = entry.node;
    const x0 = event.clientX;
    const in0 = entry.in;
    const out0 = entry.out;
    const mediaDur = entry.mediaDur;
    let mode = edge;
    let moved = false;
    const move = (e) => {
      const delta = (e.clientX - x0) / CV_TL_PPS;
      if (mode === 'in') {
        node.tlIn = Math.max(0, Math.min(out0 - 0.1, Math.round((in0 + delta) * 10) / 10));
        renderCvTimeline();
        return;
      }
      if (mode === 'out') {
        const next = Math.round((out0 + delta) * 10) / 10;
        const cap = mediaDur || Number.MAX_SAFE_INTEGER;
        node.tlOut = Math.min(cap, Math.max(Math.round((in0 + 0.1) * 10) / 10, next));
        renderCvTimeline();
        return;
      }
      if (!moved && Math.abs(e.clientX - x0) < 8) return;
      moved = true;
      mode = 'move';
      const el = document.querySelector(`#cvTlList .cv-tl-clip[data-node="${node.id}"]`);
      if (el) el.style.opacity = '0.45';
    };
    const up = (e) => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (mode === 'move' && moved) {
        const rest = cvTlEntries().filter((item) => item.node.id !== node.id);
        const target = cvTlDropIndex(e.clientX, node.id);
        rest.splice(Math.max(0, Math.min(rest.length, target)), 0, entry);
        rest.forEach((item, i) => {
          item.node.tlSeq = i;
        });
        pushHistory();
        scheduleSave();
        toast('片段顺序已更新');
      } else if (!mode) {
        selectOnly(node.id);
      } else {
        pushHistory();
        scheduleSave();
      }
      renderCvTimeline();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  /** 落点序号：按其余片段块中线比较，返回插入位置 */
  function cvTlDropIndex(clientX, draggedId) {
    const blocks = [...document.querySelectorAll('#cvTlList .cv-tl-clip')].filter((el) => el.dataset.node !== draggedId);
    let index = blocks.length;
    for (let i = 0; i < blocks.length; i += 1) {
      const rect = blocks[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        index = i;
        break;
      }
    }
    return index;
  }

  function cvTlDeletePick() {
    const entry = cvTlEntries().find((item) => item.node.id === cvTlSel);
    if (!entry) return toast('先在剪辑坞里点选一个片段');
    openConfirm({
      title: '删除片段',
      message: `从画布删除「${entry.node.title || '该片段'}」节点？该操作会一并移除节点上的素材引用。`,
      okText: '删除',
      onOk: () => {
        removeNode(entry.node);
        cvTlSel = '';
        renderCvTimeline();
        toast('片段已删除');
      },
    });
  }

  /** 剪辑坞导出：按坞内顺序与入出点成片，画质 / GIF 与导出面板同一套参数 */
  async function cvTlExportFilm() {
    const id = projectId();
    if (!id) return toast('先打开或新建一个项目');
    const entries = cvTlEntries();
    const visuals = entries.filter((entry) => entry.node.type === 'video' && entry.len > 0);
    if (!visuals.length) return toast('剪辑坞里没有带时长的视频片段，先拖出出点或补一个视频节点');
    const items = [];
    const audios = [];
    let at = 0;
    entries.forEach((entry) => {
      if (entry.len <= 0) return;
      if (entry.node.type === 'audio') {
        audios.push({ path: toLocalPath(entry.node.src), volume: 1, start: Math.round(at * 10) / 10, duration: entry.len });
      } else {
        items.push({ path: toLocalPath(entry.node.src), kind: 'video', duration: entry.len, start: entry.in, at: Math.round(at * 10) / 10 });
      }
      at += entry.len;
    });
    if (!items.length) return toast('剪辑坞里没有可导出的画面片段');
    const format = $('exFormat') ? $('exFormat').value : 'mp4';
    const crf = Number($('exQuality') ? $('exQuality').value : 23) || 23;
    const log = $('expLog');
    log.classList.add('show');
    log.textContent = `剪辑坞导出：${items.length} 段画面 / ${audios.length} 条音频 · CRF ${crf}\n`;
    $('cvTlExport').disabled = true;
    exportTail = [];
    try {
      const res = await api.exportCanvas({
        id,
        items,
        audios,
        size: exportSize($('exRatio') ? $('exRatio').value : '16:9', $('expSize') ? $('expSize').value : '1280x720'),
        fps: Number($('exFps') ? $('exFps').value : 30) || 30,
        crf,
        preset: exportPreset(crf),
        format,
        gif: format === 'gif'
          ? { fps: Number($('exGifFps').value) || 12, width: Number($('exGifWidth').value) || 480, loop: $('exGifLoop').checked }
          : undefined,
        fade: $('expFade').checked,
      });
      if (res.ok) {
        log.textContent += `完成：${res.path}（画质 CRF ${crf}）\n`;
        toast('剪辑坞成片已导出：' + res.path);
        api.assetsReveal(res.path);
      } else {
        log.textContent += `失败：${res.error}\n`;
        toast('导出失败：' + res.error + exportTailText());
      }
    } catch (err) {
      toast('导出失败：' + (err && err.message ? err.message : String(err)) + exportTailText());
    } finally {
      $('cvTlExport').disabled = false;
      log.scrollTop = log.scrollHeight;
    }
  }

  function renderCvTimeline() {
    const box = $('cvTlList');
    if (!box) return;
    box.innerHTML = '';
    if (typeof state === 'undefined' || !state.current) {
      $('cvTlMeta').textContent = '';
      box.innerHTML = '<div class="cv-tl-empty">先打开一个项目</div>';
      return;
    }
    const entries = cvTlEntries();
    if (!entries.length) {
      $('cvTlMeta').textContent = '0 个片段';
      box.innerHTML = '<div class="cv-tl-empty">画布上还没有视频 / 音频节点，从左侧「视频」「音频」添加后再回来</div>';
      return;
    }
    const total = cvTlTotal(entries);
    const pending = entries.filter((entry) => !entry.mediaDur).length;
    $('cvTlMeta').textContent = `${entries.length} 个片段 · 总时长 ${total.toFixed(1)}s${pending ? `（${pending} 个探测中）` : ''}`;
    entries.forEach((entry, index) => box.appendChild(cvTlBlock(entry, index)));
  }

  async function openCvTimeline() {
    closeCvDocks('cvDockTimeline');
    $('cvDockTimeline').classList.toggle('show');
    const open = $('cvDockTimeline').classList.contains('show');
    const btn = $('cvCutDock');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) {
      cvTlStop();
      return;
    }
    renderCvTimeline();
  }

  function setTool(next) {
    tool = next;
    $('cvToolSelect').classList.toggle('active', next === 'select');
    $('cvToolHand').classList.toggle('active', next === 'hand');
    vp().style.cursor = next === 'hand' ? 'grab' : '';
  }

  /* ── 绑定 ── */
  function bind() {
    const editorCards = [$('cvImgEditorCard'), $('cvTextEditorCard')];
    ['mousedown', 'dblclick', 'wheel'].forEach((type) => {
      editorCards.forEach((card) => card.addEventListener(type, (e) => e.stopPropagation()));
    });
    bindImagePresetGallery();
    bindCameraSetup();
    window.addEventListener('resize', positionEditorCards);
    const pageObserver = new MutationObserver(updateSelbar);
    pageObserver.observe($('page-canvas'), { attributes: true, attributeFilter: ['class'] });
    bindViewport();
    bindMenu();
    bindCanvasMenu();
    bindAddMenu();
    syncTopbarMore();
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.cv-img-pop') && !e.target.closest('.cv-img-pop-btn')) closeImageNodePopovers();
    });
    document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
    $('cvAddImage').onclick = () => openGroupMenu('image', $('cvAddImage'));
    $('cvAddImageGen').onclick = () => addKind('imageGen');
    $('cvAddVideoGen').onclick = () => addKind('video');
    $('cvAddText').onclick = addText;
    $('cvAddScript').onclick = () => addKind('script');
    $('cvAddDirector').onclick = () => addKind('director');
    $('cvAddVideo').onclick = () => openGroupMenu('video', $('cvAddVideo'));
    $('cvUpload').onclick = addMedia;
    $('cvCapture').onclick = async () => {
      if (!window.mcodexCapture) return toast('录屏模块未加载');
      const id = projectId();
      if (!id) return toast('先打开或新建一个项目');
      const result = await window.mcodexCapture.open(id);
      if (!result || !result.path) return;
      const spot = freeSpot(520, 250);
      const node = addNode({
        id: uuid(),
        type: 'video',
        title: result.name,
        src: result.path,
        x: spot.x,
        y: spot.y,
        w: 520,
        duration: Math.max(1, Math.round((result.durationMs || 1000) / 1000)),
      });
      if (node) {
        selectOnly(node.id);
        toast('录屏已加入画布');
      }
    };
    $('cvAddSubject').onclick = () => addKind('subject');
    $('cvAddAudio').onclick = () => openGroupMenu('audio', $('cvAddAudio'));
    $('cvTts').onclick = openTtsPanel;
    $('cvTimeline').onclick = openCvTimeline;
    $('cvLibrary').onclick = openCvAssets;
    $('cv3D').onclick = open3D;
    $('cvHome').onclick = () => go('home');
    $('cvTbProject').onclick = (e) => {
      e.stopPropagation();
      $('cvMoreMenu').classList.remove('show');
      closeCvPanels();
      setProjMenuOpen(!$('cvProjMenu').classList.contains('show'));
    };
    $('cvProjMenu').querySelectorAll('button[data-proj]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        setProjMenuOpen(false);
        const act = btn.dataset.proj;
        if (act === 'rename') return beginRenameProject();
        if (act === 'duplicate') return void duplicateProjectHere();
        if (act === 'delete') return deleteProjectHere();
        if (act === 'export') return void exportProjectHere();
        if (act === 'list') return go('projects');
      };
    });
    $('cvProjName').ondblclick = () => beginRenameProject();
    $('cvAllCanvasBtn').onclick = (e) => {
      e.stopPropagation();
      void openAllCanvas();
    };
    $('cvAllCanvasClose').onclick = () => $('cvAllCanvasPanel').classList.remove('show');
    $('cvNewCanvasBtn').onclick = (e) => {
      e.stopPropagation();
      void newCanvasHere();
    };
    $('cvTutorial').onclick = (e) => {
      e.stopPropagation();
      void openTutorial();
    };
    $('cvConfirmOk').onclick = () => {
      const run = confirmRun;
      closeConfirmPanel();
      if (run) void run();
    };
    $('cvConfirmCancel').onclick = () => closeConfirmPanel();
    $('cvConfirmClose').onclick = () => closeConfirmPanel();
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#cvProjMenu') && !e.target.closest('#cvTbProject')) setProjMenuOpen(false);
    });
    $('cvTbAssets').onclick = () => go('assets');
    $('cvTbSearch').onclick = openSearch;
    $('cvTbHistory').onclick = openGenHistory;
    $('cvPublish').onclick = openPublishPanel;
    $('cvAssetSquare').onclick = (e) => {
      e.stopPropagation();
      void openAssetSquare();
    };
    $('cvAssetSquareClose').onclick = () => $('cvAssetSquarePanel').classList.remove('show');
    $('cvSqSearch').oninput = () => {
      assetSquareState.search = $('cvSqSearch').value || '';
      renderAssetSquare();
    };
    $('cvSqImport').onclick = () => void importAssetSquareFiles();
    $('cvAssetSquareCreateRole').onclick = () => {
      $('cvAssetSquarePanel').classList.remove('show');
      go('library');
    };
    $('cvPublishClose').onclick = () => $('cvPublishPanel').classList.remove('show');
    document.querySelectorAll('#cvPublishTabs [data-pane]').forEach((btn) => {
      btn.onclick = () => {
        publishState.tab = btn.dataset.pane === 'publish' ? 'publish' : 'share';
        renderPublishPanel();
      };
    });
    document.querySelectorAll('input[name="cvShareAccess"]').forEach((radio) => {
      radio.onchange = () => {
        if (!radio.checked) return;
        cv.share = { access: radio.value === 'collaborators' ? 'collaborators' : 'private' };
        scheduleSave();
        $('cvShareStatus').textContent = '访问范围已保存到画布';
        toast('访问范围已保存到画布');
      };
    });
    $('cvShareCopy').onclick = async () => {
      await api.clipboardWrite(shareSummaryText());
      $('cvShareStatus').textContent = '分享摘要已复制到剪贴板';
      toast('分享摘要已复制到剪贴板');
    };
    $('cvShareBundle').onclick = () => void exportShareBundle();
    $('cvShareOpenDir').onclick = async () => {
      const id = projectId();
      const root = typeof state !== 'undefined' && state.info && state.info.projectRoot ? state.info.projectRoot : '';
      if (!id || !root) {
        $('cvShareStatus').textContent = '先打开一个项目';
        return toast('先打开一个项目');
      }
      await api.open('path', `${root}\\${id}`);
    };
    $('cvViewBtn').onclick = (e) => {
      e.stopPropagation();
      toggleViewMenu();
    };
    $('cvViewMenu').querySelectorAll('button[data-view]').forEach((btn) => {
      btn.onclick = () => {
        closeViewMenu();
        if (btn.dataset.view === 'storyboard') openStoryboard();
        else closeStoryboard();
      };
    });
    $('cvSbBack').onclick = () => closeStoryboard();
    $('cvDlgNew').onclick = () => dlgNewConvo();
    $('cvDlgSend').onclick = () => void dlgSend();
    $('cvDlgHistory').onchange = (e) => {
      const id = e.target.value;
      if (!id) return;
      dlgActiveId = id;
      dlgPersist();
      renderDlg();
    };
    $('cvDlgMode').onchange = () => {
      const convo = dlgActive();
      if (!convo) return;
      convo.mode = $('cvDlgMode').value === 'model' ? 'model' : 'local';
      dlgPersist();
    };
    $('cvDlgText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void dlgSend();
      }
    });
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#cvViewMenu') && !e.target.closest('#cvViewBtn')) closeViewMenu();
    });
    $('cvTbMore').onclick = (e) => {
      e.stopPropagation();
      $('cvMoreMenu').classList.toggle('show');
    };
    // 左栏「更多」：与双击空白一致，打开同一个添加节点菜单（被精简的 8 项都在里面）
    $('cvMore').onclick = (e) => {
      e.stopPropagation();
      const rect = $('cvMore').getBoundingClientRect();
      openAddMenu(rect.right + 8, rect.top);
    };
    $('cvMoreMenu').querySelectorAll('button[data-more]').forEach((btn) => {
      btn.onclick = () => {
        $('cvMoreMenu').classList.remove('show');
        const act = btn.dataset.more;
        if (act === 'table') return addKind('table');
        if (act === 'connect') return connectSelected();
        if (act === 'batch') return batchGenerate();
        if (act === 'export') return openExport();
        if (act === 'undo') return undo();
        if (act === 'redo') return redo();
        if (act === 'exportset') return openExport();
        if (act === 'saveother') return void saveToOtherCanvas();
        if (act === 'allcanvas') return void openAllCanvas();
        if (act === 'fit') return fit();
        if (act === 'arrange') return arrange('grid');
        if (act === 'clearsel') {
          cv.sel.clear();
          applySelection();
          return;
        }
        if (act === 'newcanvas') return void newCanvasHere();
        if (act === 'tutorial') return void openTutorial();
        if (act === 'shortcuts') return openShortcutsPanel();
        if (act === 'settings') return openCanvasSettingsPanel();
      };
    });
    $('cvEdgeToggle').onclick = () => {
      const next = ensureSettings().edges === 'hidden' ? 'show' : 'hidden';
      ensureSettings().edges = next;
      applySettings();
      scheduleSave();
    };
    $('cvMiniToggle').onclick = () => {
      ensureSettings().mini = !ensureSettings().mini;
      applySettings();
      scheduleSave();
    };
    $('cvToolSelect').onclick = () => setTool('select');
    $('cvToolHand').onclick = () => setTool('hand');
    $('cvArrange').onclick = (e) => {
      e.stopPropagation();
      $('cvSetMenu').classList.remove('show');
      $('cvArrangeMenu').classList.toggle('show');
    };
    $('cvSet').onclick = (e) => {
      e.stopPropagation();
      $('cvArrangeMenu').classList.remove('show');
      $('cvSetMenu').classList.toggle('show');
    };
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#cvArrangeMenu') && !e.target.closest('#cvArrange')) $('cvArrangeMenu').classList.remove('show');
      if (!e.target.closest('#cvSetMenu') && !e.target.closest('#cvSet')) $('cvSetMenu').classList.remove('show');
    });
    $('cvArrangeMenu').querySelectorAll('button[data-arrange]').forEach((btn) => {
      btn.onclick = () => {
        $('cvArrangeMenu').classList.remove('show');
        arrange(btn.dataset.arrange);
      };
    });
    $('cvBg').onchange = () => {
      ensureSettings().bg = $('cvBg').value;
      applySettings();
      scheduleSave();
    };
    $('cvEdgeMode').onchange = () => {
      ensureSettings().edges = $('cvEdgeMode').value;
      applySettings();
      scheduleSave();
    };
    $('cvSnap').onchange = () => {
      toggleCanvasPref(null, { snap: $('cvSnap').checked });
    };
    $('cvMiniCk').onchange = () => {
      ensureSettings().mini = $('cvMiniCk').checked;
      applySettings();
      scheduleSave();
    };
    /* 画布设置面板（canvasPrefs，与设置中心「高级」页同源） */
    $('cvSettings').onclick = (e) => {
      e.stopPropagation();
      const willShow = !$('cvSettingsPanel').classList.contains('show');
      closeCvPanels();
      if (willShow) openCanvasSettingsPanel();
    };
    $('cvSettingsClose').onclick = () => $('cvSettingsPanel').classList.remove('show');
    $('cvShortcutBtn').onclick = (e) => {
      e.stopPropagation();
      const willShow = !$('cvShortcutsPanel').classList.contains('show');
      closeCvPanels();
      if (willShow) openShortcutsPanel();
    };
    $('cvShortcutClose').onclick = () => $('cvShortcutsPanel').classList.remove('show');
    $('cvAllFunc').onclick = (e) => {
      e.stopPropagation();
      openAllFeatures();
    };
    $('cvAllfClose').onclick = closeAllFeatures;
    /* 角色造型室 / 剧本设定器 / 工具箱 */
    $('cvCharClose').onclick = () => $('cvCharPanel').classList.remove('show');
    $('chrOutfitRef').onclick = () => void pickCharOutfitRef();
    $('chrOutfitAdd').onclick = saveCharOutfit;
    $('chrOutfitCancel').onclick = clearCharOutfitDraft;
    $('chrViewsAll').onclick = () => void runCharViews();
    $('chrTriView').onclick = () => void composeTriView();
    $('cvScriptSetClose').onclick = () => $('cvScriptSetPanel').classList.remove('show');
    $('ssSave').onclick = saveScriptSetting;
    $('ssApply').onclick = applyScriptSetting;
    $('ssClear').onclick = clearScriptSetting;
    $('ssDuration').addEventListener('input', () => {
      $('ssDurErr').textContent = scriptSettingIssue(readScriptSettingForm());
      renderScriptSetPrompt();
    });
    ['ssGenre', 'ssTone', 'ssAudience', 'ssCast', 'ssWorld', 'ssBans', 'ssStyle'].forEach((inputId) => {
      $(inputId).addEventListener('input', renderScriptSetPrompt);
    });
    $('cvToolboxClose').onclick = () => $('cvToolboxPanel').classList.remove('show');
    $('cvToolboxAgent').onclick = () => {
      $('cvToolboxPanel').classList.remove('show');
      go('tools');
      toast('已切到工具页：把当前任务交给 Agent 写成提示词卡');
    };
    $('cvTransform').onclick = openTransform;
    $('cvTransformClose').onclick = () => $('cvTransformPanel').classList.remove('show');
    $('cvStitch').onclick = openStitch;
    $('cvStitchClose').onclick = () => $('cvStitchPanel').classList.remove('show');
    $('cvPano').onclick = openPano;
    $('cvPanoClose').onclick = () => $('cvPanoPanel').classList.remove('show');
    $('cvStory').onclick = openStory;
    $('cvStoryClose').onclick = () => $('cvStoryPanel').classList.remove('show');
    $('cvGroup').onclick = openGroupPanel;
    $('cvGroupClose').onclick = () => $('cvGroupPanel').classList.remove('show');
    $('cvVersion').onclick = openVersionPanel;
    $('cvVersionClose').onclick = () => $('cvVersionPanel').classList.remove('show');
    $('cvVideoTools').onclick = openVideoTools;
    $('cvVideoClose').onclick = () => $('cvVideoPanel').classList.remove('show');
    /* 图层面板：与其他弹层互斥（侧边图层按钮与顶栏「节点列表」共用） */
    const toggleLayersPanel = (event) => {
      event.stopPropagation();
      const panel = $('cvLayersPanel');
      const willShow = !panel.classList.contains('show');
      closeCvPanels();
      closeOtherPanels('cvLayersPanel');
      $('cvSetMenu').classList.remove('show');
      $('cvArrangeMenu').classList.remove('show');
      $('cvMoreMenu').classList.remove('show');
      closeMenu();
      if (!willShow) return;
      panel.classList.add('show');
      renderLayers();
    };
    $('cvLayersBtn').onclick = toggleLayersPanel;
    $('cvNodesBtn').onclick = toggleLayersPanel;
    $('cvLayersClose').onclick = () => $('cvLayersPanel').classList.remove('show');
    $('vdRunTrim').onclick = runVideoTrim;
    $('vdRunSpeed').onclick = runVideoSpeed;
    $('vdRunGrade').onclick = runVideoGrade;
    $('vdRunRemoveSub').onclick = runVideoRemoveSub;
    $('vdRunAudio').onclick = runVideoAudio;
    $('vdRunTransition').onclick = runVideoTransition;
    $('vdRunCrop').onclick = runVideoCrop;
    $('vdRunShot').onclick = runVideoShot;
    $('vdRunUpscale').onclick = runVideoUpscale;
    if ($('vdRunObjectRemove')) $('vdRunObjectRemove').onclick = runVideoObjectRemove;
    if ($('vdRunElementReplace')) $('vdRunElementReplace').onclick = runVideoElementReplace;
    if ($('vdRunMotionBrush')) $('vdRunMotionBrush').onclick = runVideoMotionBrush;
    if ($('vdApplyCamera')) $('vdApplyCamera').onclick = applyVideoCamera;
    if ($('vdRunUpscaleAI')) $('vdRunUpscaleAI').onclick = runVideoUpscaleAI;
    if ($('vdRunPoseExtract')) $('vdRunPoseExtract').onclick = runVideoPoseExtract;
    if ($('vdRunMusicMake')) $('vdRunMusicMake').onclick = runCanvasMusicMake;
    if ($('vdRunContinue')) $('vdRunContinue').onclick = runVideoContinue;
    if ($('vdRunRetake')) $('vdRunRetake').onclick = runVideoRetake;
    if ($('vdRunMatteAI')) $('vdRunMatteAI').onclick = runVideoMatteAI;
    $('vdRunChroma').onclick = runVideoChroma;
    $('vdRunCard').onclick = runVideoCard;
    $('vdRunAudioSpeed').onclick = runAudioSpeed;
    $('vdRunSplit').onclick = runAudioTrim;
    $('vdCutDetect').onclick = runAudioSmart;
    $('vdCutSpeech').onclick = runAudioSpeech;
    $('vdCutReset').onclick = restoreAudioCuts;
    $('vdCutApply').onclick = applyAudioCuts;
    $('vdWaveLoad').onclick = () => loadWaveform(false);
    $('vdWavePlay').onclick = previewWaveSelection;
    $('vdWaveApply').onclick = runAudioTrim;
    bindWaveform();
    $('cvShotsClose').onclick = () => $('cvShotsPanel').classList.remove('show');
    $('shDetect').onclick = runShotsDetect;
    $('vdSecond').onchange = updateVideoRunButtons;
    $('grpName').onchange = renameCurrentStoryboard;
    $('grpRun').onclick = runCurrentStoryboard;
    $('grpDup').onclick = duplicateCurrentStoryboard;
    $('grpMerge').onclick = mergeSelectedGroups;
    $('grpSort').onclick = sortCurrentStoryboard;
    $('grpDelete').onclick = () => {
      if (!currentStoryboardGroup()) return toast('先选中一个分镜组');
      $('grpDeleteChoices').style.display = 'block';
      $('grpStatus').textContent = '请再次确认：仅解除分组会保留子节点，连同子节点删除会同时移除连线。';
    };
    $('grpUngroup').onclick = () => deleteCurrentStoryboard(false);
    $('grpDeleteNodes').onclick = () => deleteCurrentStoryboard(true);
    $('grpDeleteCancel').onclick = () => {
      $('grpDeleteChoices').style.display = 'none';
      $('grpStatus').textContent = '';
      updateGroupPanel();
    };
    $('verSave').onclick = saveVersion;
    $('panoApply').onclick = applyPano;
    $('panoView').onclick = openPanoView;
    $('panoGenerate').onclick = () => void runPanoGenerate();
    /* 元素编辑：画布上拖框选、框内拖动挪位置；输入框可直接改原图像素坐标 */
    $('cvElementClose').onclick = () => $('cvElementPanel').classList.remove('show');
    ['elX', 'elY', 'elW', 'elH'].forEach((id, index) => {
      $(id).onchange = () => {
        const key = ['x', 'y', 'w', 'h'][index];
        elRect[key] = Number($(id).value) || 0;
        elClamp();
        drawElementStage();
      };
    });
    $('elExtract').onclick = () => void runElementOp('extract');
    $('elMove').onclick = () => void runElementOp('move');
    $('elCopyBtn').onclick = () => void runElementOp('copy');
    $('elDelete').onclick = () => void runElementOp('delete');
    $('elCanvas').addEventListener('pointerdown', (event) => {
      if (!elImage) return;
      const point = elPoint(event);
      const inside = point.x >= elRect.x && point.x <= elRect.x + elRect.w
        && point.y >= elRect.y && point.y <= elRect.y + elRect.h;
      elDrag = inside
        ? { mode: 'move', startX: point.x, startY: point.y, rect: Object.assign({}, elRect) }
        : { mode: 'new', startX: point.x, startY: point.y };
      $('elCanvas').setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    $('elCanvas').addEventListener('pointermove', (event) => {
      if (!elDrag || !elImage) return;
      const point = elPoint(event);
      if (elDrag.mode === 'move') {
        elRect.x = elDrag.rect.x + (point.x - elDrag.startX);
        elRect.y = elDrag.rect.y + (point.y - elDrag.startY);
        elClamp();
      } else {
        const x = Math.min(elDrag.startX, point.x);
        const y = Math.min(elDrag.startY, point.y);
        elRect = {
          x,
          y,
          w: Math.abs(point.x - elDrag.startX),
          h: Math.abs(point.y - elDrag.startY),
        };
        elClamp();
      }
      drawElementStage();
    });
    $('elCanvas').addEventListener('pointerup', (event) => {
      if (!elDrag) return;
      elDrag = null;
      try { $('elCanvas').releasePointerCapture(event.pointerId); } catch { /* 指针已释放 */ }
      elClamp();
      drawElementStage();
    });
    /* 全景浏览浮层：回正 / 退出（Esc 由 onKey 统一处理） */
    $('cvPanoExit').onclick = closePanoView;
    $('cvPanoReset').onclick = () => {
      if (!pno) return;
      pno.yaw = 0;
      pno.pitch = 0;
      pno.fov = 75;
      pnoKick();
    };
    /* 人像质感 / 打光面板 */
    $('cvRetouchClose').onclick = () => $('cvRetouchPanel').classList.remove('show');
    $('rtApply').onclick = applyRetouch;
    $('rtReset').onclick = resetRetouch;
    document.querySelectorAll('#rtTabs .cv-seg-btn').forEach((btn) => {
      btn.onclick = () => setRetouchMode(btn.dataset.rt);
    });
    document.querySelectorAll('#rtDirs .cv-dir-btn').forEach((btn) => {
      btn.onclick = () => {
        rtDir = btn.dataset.dir;
        syncRtDirs();
        scheduleRetouchPreview();
      };
    });
    RT_SLIDERS.forEach(([inputId]) => {
      const input = $(inputId);
      if (!input) return;
      input.oninput = () => {
        syncRtLabels();
        scheduleRetouchPreview();
      };
    });
    if ($('rtTemp')) $('rtTemp').onchange = scheduleRetouchPreview;
    if ($('rtRim')) $('rtRim').onchange = scheduleRetouchPreview;
    /* 扩图分段：本地延展 / AI 扩图 */
    document.querySelectorAll('#opSegs .cv-seg-btn').forEach((btn) => {
      btn.onclick = () => setOutpaintMode(btn.dataset.op);
    });
    $('imgRunAiOutpaint').onclick = runAiOutpaint;
    $('storyRun').onclick = runStory;
    $('storyGrid').onchange = updateStoryPromptHint;
    $('tfApply').onclick = applyTransform;
    $('stApply').onclick = applyStitch;
    $('cvGridClose').onclick = () => $('cvGridPanel').classList.remove('show');
    $('gsApply').onclick = applyGridSplit;
    bindAnnotate();
    $('tfRotate').onchange = () => {
      $('tfAngle').disabled = $('tfRotate').value !== 'custom';
    };
    $('cvSetSnap').onchange = () => {
      const control = $('cvSetSnap');
      toggleCanvasPref(control, { snap: control.checked }, () => {
        control.checked = canvasPrefs().snap;
      });
    };
    $('cvSetGrid').onchange = () => {
      const control = $('cvSetGrid');
      toggleCanvasPref(control, { showGrid: control.checked }, () => {
        control.checked = canvasPrefs().showGrid;
      });
    };
    $('cvSetEdges').onchange = () => {
      const control = $('cvSetEdges');
      toggleCanvasPref(control, { showEdges: control.checked }, () => {
        control.checked = canvasPrefs().showEdges;
      });
    };
    $('cvSetAutosave').onchange = () => {
      const control = $('cvSetAutosave');
      const value = Math.min(10000, Math.max(500, Math.round(Number(control.value) || 1500)));
      control.value = value;
      toggleCanvasPref(control, { autosaveMs: value }, () => {
        control.value = canvasPrefs().autosaveMs;
      });
    };
    $('cvSetGenMode').onchange = () => {
      const control = $('cvSetGenMode');
      toggleCanvasPref(control, { defaultGenMode: control.value }, () => {
        control.value = canvasPrefs().defaultGenMode;
      });
    };
    /* 导出设置：画质（CRF）/ 格式 / GIF 参数与 size/fps 一样随项目落盘 */
    ['exRatio', 'exFps', 'exDuration'].forEach((id) => {
      $(id).addEventListener('change', () => {
        const patch = {};
        if (id === 'exRatio') patch.ratio = $('exRatio').value;
        if (id === 'exFps') patch.fps = Number($('exFps').value) || 30;
        if (id === 'exDuration') {
          const value = Math.min(600, Math.max(1, Math.round(Number($('exDuration').value) || 10)));
          $('exDuration').value = value;
          patch.duration = value;
          applyExportDuration(value);
        }
        saveExportDefaults(patch);
      });
    });
    $('exQuality').addEventListener('change', () => saveExportDefaults({ quality: String(exportCrf()) }));
    $('exFormat').addEventListener('change', () => {
      syncExportGifRow();
      exportHint();
      saveExportDefaults({ format: exportGifFormat() ? 'gif' : 'mp4' });
    });
    ['exGifFps', 'exGifWidth'].forEach((id) => {
      $(id).addEventListener('change', () => {
        exportHint();
        saveExportDefaults({
          gifFps: Number($('exGifFps').value) || 12,
          gifWidth: Number($('exGifWidth').value) || 480,
        });
      });
    });
    $('exGifLoop').addEventListener('change', () => {
      exportHint();
      saveExportDefaults({ gifLoop: $('exGifLoop').checked });
    });
    $('expSize').addEventListener('change', exportHint);
    ['cvFirstFrame', 'cvLastFrame'].forEach((id) => {
      $(id).addEventListener('change', () => {
        onFrameChange(id === 'cvFirstFrame' ? 'first' : 'last');
      });
    });
    vp().addEventListener(
      'mousedown',
      (e) => {
        if (tool !== 'hand' || e.button !== 0 || e.target.closest('#cvImgEditorCard,#cvTextEditorCard,#cvVideoEditorCard')) return;
        e.preventDefault();
        e.stopPropagation();
        const start = { x: e.clientX, y: e.clientY, vx: cv.view.x, vy: cv.view.y };
        vp().style.cursor = 'grabbing';
        const move = (ev) => {
          cv.view.x = start.vx + (ev.clientX - start.x);
          cv.view.y = start.vy + (ev.clientY - start.y);
          applyView();
        };
        const up = () => {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
          vp().style.cursor = 'grab';
          scheduleSave();
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      },
      true,
    );
    $('cvPickClose').onclick = () => $('cvRefPicker').classList.remove('show');
    document.querySelectorAll('[data-dock-close]').forEach((btn) => {
      btn.onclick = () => closeCvDocks();
    });
    if ($('cvDirectorClose')) $('cvDirectorClose').onclick = () => $('cvDirectorPanel').classList.remove('show');
    if ($('drAddCam')) $('drAddCam').onclick = addCamera;
    if ($('drRender')) $('drRender').onclick = renderCameraShots;
    if ($('drClearCams')) $('drClearCams').onclick = resetCameras;
    if ($('cv3DBox')) $('cv3DBox').onclick = open3D;
    if ($('cv3DExit')) $('cv3DExit').onclick = () => close3D();
    if ($('cv3DReset')) $('cv3DReset').onclick = reset3DView;
    if ($('cv3DShot')) $('cv3DShot').onclick = () => void box3dCapture('node');
    if ($('cv3DSave')) $('cv3DSave').onclick = () => void box3dCapture('asset');
    if ($('cv3DBoxSel')) $('cv3DBoxSel').onchange = () => void box3dUseBox($('cv3DBoxSel').value);
    if ($('cv3DBoxCreate')) $('cv3DBoxCreate').onclick = () => void box3dCreateBox();
    if ($('cv3DBoxAll')) $('cv3DBoxAll').onclick = box3dToggleList;
    if ($('cv3DBoxDelete')) $('cv3DBoxDelete').onclick = () => void box3dDeleteCurrentBox();
    if ($('cv3DCam')) {
      $('cv3DCam').onchange = () => {
        // 换机位：视锥随所选机位重画
        if (!box3d || !window.QFrame3D) return;
        const target = $('cv3DCam').value;
        const director = box3d.camNode || cv.nodes.find((node) => (node.cameras || []).some((cam) => cam.id === target));
        if (director) {
          director.activeCamera = target;
          box3d.cameras = director.cameras;
          box3d.camNode = director;
          paintDirectorNode(director);
          scheduleSave();
        }
        window.QFrame3D.dispatch('camera.set', { id: target });
      };
    }
    if ($('cvTtsClose')) $('cvTtsClose').onclick = () => $('cvTtsPanel').classList.remove('show');
    if ($('cvTtsRun')) $('cvTtsRun').onclick = runTtsGenerate;
    if ($('cvTtsRefresh')) $('cvTtsRefresh').onclick = () => loadTtsVoices(true);
    if ($('cvTtsVolume')) {
      $('cvTtsVolume').addEventListener('input', () => {
        $('cvTtsVolumeV').textContent = `${$('cvTtsVolume').value}%`;
      });
    }
    window.addEventListener('keydown', (event) => {
      if (event.code === 'Space' && box3d) box3dSpace = true;
    });
    window.addEventListener('keyup', (event) => {
      if (event.code === 'Space') box3dSpace = false;
    });
    $('cvAssetFilter').addEventListener('input', paintCvAssets);
    $('cvAssetUpload').onclick = async () => {
      const id = projectId();
      if (!id) return toast('先打开一个项目');
      const files = await api.canvasImport(id);
      if (files && files.length) {
        await renderCvAssets();
        toast(`已导入 ${files.length} 个素材`);
      }
    };
    $('cvCutDock').onclick = () => openCvTimeline();
    $('cvTlPlay').onclick = cvTlPlayToggle;
    $('cvTlDel').onclick = cvTlDeletePick;
    $('cvTlExport').onclick = cvTlExportFilm;
    $('cvTlEdit').onclick = () => {
      cvTlStop();
      $('cvDockTimeline').classList.remove('show');
      $('cvCutDock').setAttribute('aria-expanded', 'false');
      go('timeline');
      tlPaint();
    };
    $('cvSearchInput').addEventListener('input', (e) => renderSearch(e.target.value));
    $('cvSearchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeSearch();
      } else if (e.key === 'Enter') {
        const first = $('cvSearchList').querySelector('.cv-search-row');
        if (first) first.click();
      }
    });
    $('cvSearch').addEventListener('mousedown', (e) => {
      if (e.target === $('cvSearch')) closeSearch();
    });
    $('cvListClose').onclick = () => $('cvListPicker').classList.remove('show');
    $('cvSoloClose').onclick = closeSolo;
    updateStoryPromptHint();
    updateStoryRunState();
    $('cvZoomIn').onclick = () => {
      const box = vp().getBoundingClientRect();
      zoomAt(box.width / 2, box.height / 2, 1.15);
      scheduleSave();
    };
    $('cvZoomOut').onclick = () => {
      const box = vp().getBoundingClientRect();
      zoomAt(box.width / 2, box.height / 2, 1 / 1.15);
      scheduleSave();
    };
    $('cvFit').onclick = fit;
    $('cvSave').onclick = async () => {
      await save();
      toast('画布已保存');
    };
    $('cvSelbar').querySelectorAll('button[data-act]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const node = selTarget();
        if (!node) return;
        const act = btn.dataset.act;
        if (act === 'redraw') return openImageTools(node);
        if (act === 'upscale') {
          imgTarget = node;
          return runUpscale();
        }
        if (act === 'erase') {
          imgTarget = node;
          return runDelogo();
        }
        if (act === 'locate') {
          if (!node.src) return toast('这个节点还没有文件');
          const abs = decodeURIComponent(node.src.replace('file:///', '').replace(/\//g, '\\'));
          return api.open('path', abs.slice(0, abs.lastIndexOf('\\')));
        }
        if (act === 'dup') return duplicateSelected();
        if (act === 'del') return removeNode(node);
      };
    });
    $('cvExportClose').onclick = () => $('cvExportPanel').classList.remove('show');
    $('cvExportRun').onclick = doExport;
    /* 画布分享包（D4）：画布 + 引用素材 + manifest 打成 zip。
       当前项目 id 走 projectId()（= state.current.id），没有打开项目就不导。
       素材缺失不静默：toast 出缺失数量，明细打到控制台。 */
    if ($('cvShareBoard')) {
      $('cvShareBoard').onclick = async () => {
        const id = projectId();
        if (!id) {
          toast('先打开一个项目再导出分享包');
          return;
        }
        const btn = $('cvShareBoard');
        btn.disabled = true;
        try {
          const result = await api.shareExport(id);
          if (!result || !result.ok) {
            toast('导出失败：' + ((result && result.error) || '未知原因'));
            return;
          }
          const missing = Array.isArray(result.missing) ? result.missing : [];
          toast(missing.length ? `分享包已导出，但有 ${missing.length} 个素材没打进去` : '分享包已导出');
          if (missing.length) console.warn('[分享包] 缺失素材', missing);
        } catch (err) {
          toast('导出失败：' + (err && err.message ? err.message : String(err)));
        } finally {
          btn.disabled = false;
        }
      };
    }
    /* 导入分享包（D4）：解压 + 校验 + 建项目都在主进程，这里只负责提示与刷新列表。
       匹配不上的引用不会静默丢：数量 toast 出来，明细打控制台。 */
    if ($('cvShareImport')) {
      $('cvShareImport').onclick = async () => {
        const btn = $('cvShareImport');
        btn.disabled = true;
        try {
          const result = await api.shareImport();
          if (!result || !result.ok) {
            // 取消不是失败，别弹一个红色错误让用户以为坏了
            const message = String((result && result.error) || '未知原因');
            toast(message.includes('已取消') ? message : '导入失败：' + message);
            return;
          }
          toast(`已导入项目：${result.name}（${result.files} 个素材）`);
          const unresolved = Array.isArray(result.unresolved) ? result.unresolved : [];
          if (unresolved.length) {
            toast(`有 ${unresolved.length} 个素材引用没能对上，已保留原值`);
            console.warn('[分享包导入] 未解析引用', unresolved);
          }
          if (window.qfProjects && typeof window.qfProjects.reload === 'function') window.qfProjects.reload();
        } catch (err) {
          toast('导入失败：' + (err && err.message ? err.message : String(err)));
        } finally {
          btn.disabled = false;
        }
      };
    }
    $('expVoicePick').onclick = async () => {
      const picked = await api.pickMedia('audio');
      if (picked) {
        expVoicePath = picked.path;
        $('expVoice').value = picked.name;
      }
    };
    $('expBgmPick').onclick = async () => {
      const picked = await api.pickMedia('audio');
      if (picked) {
        expBgmPath = picked.path;
        $('expBgm').value = picked.name;
      }
    };
    $('expSubPick').onclick = async () => {
      const picked = await api.pickMedia('subtitle');
      if (picked) {
        expSubPath = picked.path;
        $('expSub').value = picked.name;
      }
    };
    $('cvImageClose').onclick = () => $('cvImagePanel').classList.remove('show');
    $('cvCloudClose').onclick = () => $('cvCloudPanel').classList.remove('show');
    $('cvCloudRun').onclick = () => {
      if (!cloudTarget || !CV_CLOUD_OPS[cloudOp]) return toast('先选中一张图片节点');
      return runCloudImageOp(cloudOp, cloudTarget, cloudCollectOptions());
    };
    $('cvCloudBatch').onclick = () => runAngleBatch();
    $('cvCloudLayers').onclick = () => exportLayerFiles();
    $('cvCloudMaskPaint').onclick = () => {
      if (!cloudTarget) return toast('先选中一张图片节点');
      openAnnotate({
        mask: true,
        node: cloudTarget,
        onMask: (file, src) => {
          cloudMaskFile = file;
          $('cvCloudMaskName').value = String(src).split('/').pop() || '掩膜';
          const skip = $('cvCloudMaskSkip');
          if (skip) skip.checked = false;
          setCloudStatus('掩膜已生成，可以执行' + (CV_CLOUD_OPS[cloudOp] ? CV_CLOUD_OPS[cloudOp].name : ''));
        },
      });
    };
    $('cvCloudMaskClear').onclick = () => {
      cloudMaskFile = '';
      $('cvCloudMaskName').value = '';
    };
    $('cvCloudVideoClose').onclick = () => $('cvCloudVideoPanel').classList.remove('show');
    $('cvCloudVideoRun').onclick = () => {
      const op = cloudVideoOp;
      if (!CV_CLOUD_VIDEO_OPS[op]) return toast('先选择一个云端视频能力');
      // 节点可能在面板打开后才选中，执行前按当前状态再取一次
      const node = CV_CLOUD_VIDEO_OPS[op].needNode === 'video'
        ? (cloudVideoTarget && cv.nodes.indexOf(cloudVideoTarget) >= 0 ? cloudVideoTarget : cloudVideoSelectedVideo())
        : null;
      return runCloudVideoOp(op, node, cloudVideoCollectOptions());
    };
    $('imgUpscale').onclick = runUpscale;
    $('imgDelogo').onclick = runDelogo;
    $('imgRunErase').onclick = runErase;
    $('imgRunCutout').onclick = runCutout;
    $('imgRunWhite').onclick = runWhite;
    $('imgRunOutpaint').onclick = runOutpaint;
    $('imgEdit').onclick = runEdit;
    $('imgLocalRedraw').onclick = () => void runLocalRedraw();
    $('imgMaskPick').onclick = async () => {
      const mask = await api.pickMask();
      if (mask) {
        imgMaskPath = mask.path;
        $('imgMaskName').value = mask.name;
      }
    };
    $('cvComfy').onclick = openComfy;
    $('cvComfyClose').onclick = () => $('cvComfyPanel').classList.remove('show');
    $('comfyWfPick').onclick = pickComfyWorkflow;
    $('comfyImgPick').onclick = async () => {
      const picked = await api.pickMedia('image');
      if (picked) {
        comfyImgPath = picked.path;
        $('comfyImgName').value = picked.name;
      }
    };
    $('comfyDice').onclick = () => {
      $('comfySeed').value = String(Math.floor(Math.random() * 1e9));
    };
    $('comfyRun').onclick = runComfy;
    api.onComfyLog((text) => {
      const log = $('comfyLog');
      log.classList.add('show');
      log.textContent += text;
      log.scrollTop = log.scrollHeight;
    });
    $('cvBatchClose').onclick = () => $('cvBatchPanel').classList.remove('show');
    $('cvBatchRun').onclick = batchGenerate;
    $('cvBatchStop').onclick = () => {
      batchStop = true;
    };
    api.onExportLog((line) => {
      exportTail.push(line);
      if (exportTail.length > 20) exportTail.shift();
      const log = $('expLog');
      log.classList.add('show');
      log.textContent += line + '\n';
      log.scrollTop = log.scrollHeight;
    });

    document.addEventListener('keydown', onKey);
    document.querySelectorAll('.nav-item[data-page="canvas"]').forEach((el) => {
      el.addEventListener('click', () => setTimeout(enter, 30));
    });

    $('cvMini').addEventListener('mousedown', (e) => {
      // 小地图只响应左键/中键，右键留给画布菜单；折叠态由 ▦ 按钮接管
      if (e.button !== 0 && e.button !== 1) return;
      if (cv.miniFolded) return;
      e.stopPropagation();
      const t = cv.miniT;
      if (!t) return;
      const rect = $('cvMiniCanvas').getBoundingClientRect();
      const px = ((e.clientX - rect.left) / rect.width) * t.W;
      const py = ((e.clientY - rect.top) / rect.height) * t.H;
      const worldX = (px - t.ox) / t.scale;
      const worldY = (py - t.oy) / t.scale;
      const box = vp().getBoundingClientRect();
      cv.view.x = box.width / 2 - worldX * cv.view.k;
      cv.view.y = box.height / 2 - worldY * cv.view.k;
      applyView();
      scheduleSave();
    });

    // 折叠态 ▦：手动展开（本次遮挡期间不再自动收起）
    const foldBtn = $('cvMiniFold');
    if (foldBtn) {
      foldBtn.addEventListener('mousedown', (e) => e.stopPropagation());
      foldBtn.onclick = (e) => {
        e.stopPropagation();
        cv.miniPinned = true;
        setMiniFolded(false);
        drawMini();
      };
    }
    // 展开态 ✕：手动收起
    const closeBtn = $('cvMiniClose');
    if (closeBtn) {
      closeBtn.addEventListener('mousedown', (e) => e.stopPropagation());
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        cv.miniPinned = false;
        setMiniFolded(true);
      };
    }

    applyView();
    renderAll();
    applyCanvasPrefs();
    renderComfyFrames();
    initGenPresets();
  }

  function fit() {
    if (!cv.nodes.length) {
      cv.view = { x: 40, y: 40, k: 1 };
      applyView();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    cv.nodes.forEach((node) => {
      const size = cv.sizes[node.id] || { w: node.w || 260, h: 180 };
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + size.w);
      maxY = Math.max(maxY, node.y + size.h);
    });
    const box = vp().getBoundingClientRect();
    const pad = 80;
    const k = Math.min(1.2, Math.min((box.width - pad) / (maxX - minX || 1), (box.height - pad) / (maxY - minY || 1)));
    cv.view.k = Math.max(0.15, k);
    cv.view.x = (box.width - (maxX - minX) * cv.view.k) / 2 - minX * cv.view.k;
    cv.view.y = (box.height - (maxY - minY) * cv.view.k) / 2 - minY * cv.view.k;
    applyView();
    scheduleSave();
  }

  /* ── 节点生成：模型预设 + 提示词模板 ── */
  const presetCat = { data: null, ready: false, error: '' };

  const DIRECT_IMAGE_MODELS = [
    { id: 'doubao-seedream-5-0-pro', name: 'Seedream 5.0 Pro · 火山方舟' },
    { id: 'doubao-seedream-5-5', name: 'Seedream 5.5 · 火山方舟' },
  ];
  const RECOMMEND_IMAGE_MODELS = [
    { id: 'Kwai-Kolors/Kolors', name: 'Kolors · 硅基流动' },
    { id: 'black-forest-labs/FLUX.1-schnell', name: 'FLUX.1-schnell · 硅基流动' },
    { id: 'gpt-image-1', name: 'gpt-image-1 · OpenAI' },
  ];

  async function initGenPresets() {
    if (presetCat.ready) return;
    presetCat.ready = true;
    try {
      if (typeof api.presets !== 'function') {
        presetCat.error = '预设接口不可用';
        return;
      }
      presetCat.data = await api.presets();
      presetCat.error = '';
    } catch (err) {
      presetCat.data = null;
      presetCat.error = err && err.message ? err.message : String(err);
      return;
    }
    refreshImageModelLists();
    refreshTextModelLists();
    refreshVideoModelLists();
  }

  async function listReferences() {
    const id = projectId();
    let nodes = cv.nodes;
    if (id && cv.loadedFor !== id) {
      const data = await api.canvasLoad(id);
      nodes = (data && data.nodes) || [];
    }
    return nodes.map((node) => ({
      id: node.id,
      nodeId: node.id,
      type: node.type,
      name: node.title || node.name || '未命名节点',
      title: node.title || node.name || '未命名节点',
      path: node.path || node.src || '',
      projectId: id || undefined,
    }));
  }

  async function createNode(kind) {
    if (kind !== 'director') throw new Error('助手公开接口仅支持创建 director 节点');
    if (!projectId()) {
      toast('先打开或新建一个项目');
      return null;
    }
    if (cv.loadedFor !== projectId()) await enter();
    const spot = freeSpot(300, 190);
    return addNode({ id: uuid(), type: 'director', title: '导演台', camera: { pan: 0, tilt: 0, zoom: 100 }, x: spot.x, y: spot.y, w: 300 });
  }

  window.mcodexCanvas = {
    enter,
    listReferences,
    createNode,
    openDirector3D,
    // 3D-BOX：助手走 box3dBridge 时也要经过同一个门面，浮层才会真正显示、视口才有布局尺寸
    open3D,
    close3D,
    is3DOpen: () => Boolean($('cv3DView') && $('cv3DView').classList.contains('show')),
    reload: () => {
      cv.loadedFor = null;
      return enter();
    },
    /** 设置中心改动 canvasPrefs 后，让画布立刻跟着刷新 */
    applyPrefs: () => {
      applyCanvasPrefs();
      renderComfyFrames();
    },
    setVoiceFile: (filePath, name) => {
      expVoicePath = filePath;
      $('expVoice').value = name || filePath.split(/[\\/]/).pop() || '';
    },
    setSubtitleFile: (filePath, name) => {
      expSubPath = filePath;
      $('expSub').value = name || filePath.split(/[\\/]/).pop() || '';
    },
  };
  bind();
})();

/* 素材断链占位：图片/视频加载失败时显示文件名与完整路径，而不是空白。
   error 事件不冒泡，用捕获阶段统一处理画布内所有媒体节点。 */
document.addEventListener('error', (event) => {
  const el = event.target;
  if (!(el instanceof HTMLImageElement) && !(el instanceof HTMLVideoElement)) return;
  const src = el.currentSrc || el.src || '';
  if (!src.startsWith('file:')) return;
  // 预设缩略图自带渐变/色板回退，缺图属于预期情况，交给它自己的回退链处理
  if (el.dataset.presetThumb === '1') return;
  if (el.dataset.missingApplied === '1') return;
  el.dataset.missingApplied = '1';
  const name = decodeURIComponent(src.split('/').pop() || src);
  const box = document.createElement('div');
  box.className = 'cv-media-missing';
  box.textContent = `素材缺失：${name}`;
  box.title = src;
  if (el.parentNode) {
    el.style.display = 'none';
    el.parentNode.insertBefore(box, el.nextSibling);
  }
}, true);
window.__qfPerf && window.__qfPerf.mark('end:canvas');
