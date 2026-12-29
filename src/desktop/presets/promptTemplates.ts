/**
 * 提示词模板：与 LibTV 图片生成器的 prompt_templates 一一对应。
 * 正文为中文提示词，{{占位}} 由用户替换；不做自动改写。
 */
export interface PromptTemplate {
  id: string;
  name: string;
  group: '角色与场景' | '分镜与排版' | '风格与打光' | '帧预测';
  desc: string;
  prompt: string;
  placeholders: string[];
  suggestRatio: string;
}

export const PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    id: 'character_turnaround_3view',
    name: '角色三视图',
    group: '角色与场景',
    desc: '同一角色的正面 / 侧面 / 背面，用于保持一致性与后续分镜',
    prompt:
      '角色设定三视图：{{角色描述}}。同一角色并排展示正面、四分之三侧面、背面三个角度，全身站姿，比例一致，服装与发型在各视角完全一致；纯浅灰背景，柔和均匀布光，无文字标注，写实影视质感，统一色彩倾向。',
    placeholders: ['角色描述'],
    suggestRatio: '16:9',
  },
  {
    id: 'character_face_turnaround_3view',
    name: '人物面部三视图',
    group: '角色与场景',
    desc: '面部正 / 侧 / 半侧特写，用于人脸一致性',
    prompt:
      '人物面部三视图：{{角色描述}}。同一张脸的正脸、正侧面、四分之三侧面特写，五官、肤色、痣与疤痕等细节保持一致，中性表情，纯色背景，柔和正面光，高清皮肤质感，无文字，影视定妆照风格。',
    placeholders: ['角色描述'],
    suggestRatio: '3:2',
  },
  {
    id: 'product_turnaround_3view',
    name: '产品三视图',
    group: '角色与场景',
    desc: '产品正 / 侧 / 俯视，用于电商与道具一致性',
    prompt:
      '产品三视图：{{产品描述}}。正面、侧面、四分之三俯视三个角度并排，产品比例、材质、logo 位置完全一致；纯白背景，柔光箱布光，高清商业产品摄影质感，无多余装饰与文字。',
    placeholders: ['产品描述'],
    suggestRatio: '16:9',
  },
  {
    id: 'scene_turnaround_3view',
    name: '场景三视图',
    group: '角色与场景',
    desc: '同一场景的多个机位，用于空间连贯',
    prompt:
      '场景设定三视图：{{场景描述}}。同一场景分别以广角全景、中景、反打机位呈现，建筑结构、道具位置、光线方向保持一致；自然光，电影级色彩，无人物，无文字。',
    placeholders: ['场景描述'],
    suggestRatio: '16:9',
  },
  {
    id: 'multi_camera_grid_9',
    name: '九宫格多机位',
    group: '分镜与排版',
    desc: '同一场景九个机位的连续覆盖',
    prompt:
      '九宫格多机位分镜：{{场景与人物描述}}。3×3 均匀网格，每格为同一时刻的不同机位（大全景、全景、中景、近景、特写、过肩、俯拍、仰拍、细节），人物位置与服装一致，光线统一，格与格之间无重复机位，无文字与边框文字。',
    placeholders: ['场景与人物描述'],
    suggestRatio: '1:1',
  },
  {
    id: 'story_beat_grid_4',
    name: '故事节拍四宫格',
    group: '分镜与排版',
    desc: '起承转合四个关键节拍',
    prompt:
      '四宫格故事节拍：{{故事与角色描述}}。2×2 网格，依次呈现「起、承、转、合」四个关键瞬间，同一角色与场景，动作与情绪递进清晰，镜头景别按大全景→中景→近景→特写推进，光线连续，无文字。',
    placeholders: ['故事与角色描述'],
    suggestRatio: '1:1',
  },
  {
    id: 'continuous_storyboard_grid_25',
    name: '25 格连续分镜',
    group: '分镜与排版',
    desc: '5×5 连续分镜板，适合整段戏',
    prompt:
      '25 格连续分镜板：{{剧情段落描述}}。5×5 网格，按时间顺序展示 25 个连续镜头，同一角色与场景贯穿始终，镜头运动与景别有变化但空间关系连贯，光线与色调统一，无文字与编号。',
    placeholders: ['剧情段落描述'],
    suggestRatio: '1:1',
  },
  {
    id: 'storyboard_panel',
    name: '单格分镜面板',
    group: '分镜与排版',
    desc: '一张图 = 一个电影镜头，含构图与景别说明位',
    prompt:
      '电影分镜单格：{{镜头描述}}。明确景别（{{景别}}）、机位高度、镜头焦段与人物朝向，构图遵循三分法，主体清晰，背景有层次，故事感强，无字幕与文字标注，黑白或低饱和可选。',
    placeholders: ['镜头描述', '景别'],
    suggestRatio: '16:9',
  },
  {
    id: 'style_display_board',
    name: '风格展示板',
    group: '风格与打光',
    desc: '同一主体在多种风格下的对比板',
    prompt:
      '风格展示板：主体为{{主体描述}}。同一位主体分别以{{风格A}}、{{风格B}}、{{风格C}}三种视觉风格呈现，横向并列排版，构图为同一机位，仅风格差异，色彩与质感对比明确，无文字。',
    placeholders: ['主体描述', '风格A', '风格B', '风格C'],
    suggestRatio: '16:9',
  },
  {
    id: 'cinematic_lighting_correction',
    name: '电影感打光修正',
    group: '风格与打光',
    desc: '在保持主体的前提下重做布光',
    prompt:
      '在保持主体身份、服装、姿态与构图不变的前提下，重做布光：{{光位描述}}。加入可辨识的主光方向与轮廓光，压暗环境，提升质感与层次，保留皮肤与材质细节，电影级调色，不改变人物特征。',
    placeholders: ['光位描述'],
    suggestRatio: '16:9',
  },
  {
    id: 'portrait_texture_adjustment',
    name: '人像质感调整',
    group: '风格与打光',
    desc: '皮肤与质感微调，不改变长相',
    prompt:
      '在保持人物五官、脸型与身份完全一致的前提下，优化人像质感：{{质感方向}}。自然皮肤纹理、真实毛孔与高光，避免过度磨皮与塑料感，柔和过渡，影棚级布光，保留发丝细节。',
    placeholders: ['质感方向'],
    suggestRatio: '3:4',
  },
  {
    id: 'frame_prediction_plus_3s',
    name: '首帧推演 +3 秒',
    group: '帧预测',
    desc: '基于首帧生成 3 秒后的画面',
    prompt:
      '参考首帧画面，推演 3 秒后的同一镜头：{{动作与变化描述}}。保持人物身份、服装、场景结构、光线方向与色调完全一致，仅推进动作与环境细节（{{变化细节}}），镜头机位与焦段不变。',
    placeholders: ['动作与变化描述', '变化细节'],
    suggestRatio: '16:9',
  },
  {
    id: 'frame_prediction_minus_5s',
    name: '尾帧倒推 -5 秒',
    group: '帧预测',
    desc: '基于尾帧反推 5 秒前的画面',
    prompt:
      '参考尾帧画面，反推 5 秒前的同一镜头起始状态：{{起始动作描述}}。保持人物身份、服装、场景结构、光线与色调一致，动作处于{{起始状态}}，镜头机位与焦段不变。',
    placeholders: ['起始动作描述', '起始状态'],
    suggestRatio: '16:9',
  },
];

export function findPromptTemplate(id: string): PromptTemplate | undefined {
  return PROMPT_TEMPLATES.find((item) => item.id === id);
}
