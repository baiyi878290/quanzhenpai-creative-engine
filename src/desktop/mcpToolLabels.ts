/**
 * MCP 工具的中文标签。
 *
 * 为什么需要：MCP 工具注入 Agent 工具表时用的是原始名（xyq_generate_image），
 * 中文界面里直接暴露这个名字既难读也不好确认「到底会花积分还是只查询」。
 * 这里只做「展示用」的映射，工具名本身不动，调用链完全不变。
 *
 * 约定：
 *  - 未收录的工具返回空串，调用方回落到远端 description，绝不因为缺映射就显示空白；
 *  - hint 里明确写「只读」还是「会消耗积分」，这是用户最关心的信息。
 */
export interface McpToolLabel {
  title: string;
  hint?: string;
}

const LABELS: Record<string, McpToolLabel> = {
  xyq_status: { title: '小云雀 · 登录与空间状态', hint: '只读' },
  xyq_credit_balance: { title: '小云雀 · 查询积分余额', hint: '只读' },
  xyq_list_models: { title: '小云雀 · 列出可用模型', hint: '只读' },
  xyq_describe_model: { title: '小云雀 · 查看模型参数', hint: '只读' },
  xyq_list_spaces: { title: '小云雀 · 列出个人/团队空间', hint: '只读' },
  xyq_list_run_credits: { title: '小云雀 · 查询历史积分消耗', hint: '只读' },
  xyq_get_thread: { title: '小云雀 · 查询会话详情', hint: '只读' },
  xyq_list_thread_files: { title: '小云雀 · 列出会话文件', hint: '只读' },
  xyq_generate_image: { title: '小云雀 · 生成图片', hint: '会消耗积分' },
  xyq_generate_video: { title: '小云雀 · 生成视频', hint: '会消耗积分' },
  xyq_query_result: { title: '小云雀 · 查询生成结果', hint: '只读' },
  xyq_download_result: { title: '小云雀 · 下载生成结果', hint: '只读' },
  xyq_upload_file: { title: '小云雀 · 上传本地素材', hint: '会占用服务端空间' },
  xyq_erase_subtitle: { title: '小云雀 · 视频去字幕', hint: '会消耗积分' },
  xyq_video_super_resolution: { title: '小云雀 · 视频超分', hint: '会消耗积分' },
  xyq_watermark: { title: '小云雀 · 查询/设置水印', hint: '可能改动账号设置' },
  xyq_canvas_create: { title: '小云雀 · 新建画布', hint: '会写入远端画布' },
  xyq_canvas_list: { title: '小云雀 · 列出画布', hint: '只读' },
  xyq_canvas_get: { title: '小云雀 · 读取画布', hint: '只读' },
  xyq_canvas_run: { title: '小云雀 · 执行画布命令', hint: '可能消耗积分' },
  xyq_short_drama_submit: { title: '小云雀 · 提交短剧任务', hint: '会消耗积分' },
  xyq_short_drama_upload: { title: '小云雀 · 上传短剧素材', hint: '会占用服务端空间' },
  xyq_marketing_balance: { title: '小云雀 · 营销积分余额', hint: '只读' },
  xyq_marketing_generate: { title: '小云雀 · 营销视频生成', hint: '会消耗积分' },
  xyq_marketing_query: { title: '小云雀 · 查询营销任务', hint: '只读' },
  xyq_marketing_upload: { title: '小云雀 · 上传营销素材', hint: '会占用服务端空间' },
  xyq_output: { title: '小云雀 · 取回任务产物', hint: '只读' },
};

/** 取中文标签；未收录时返回空对象，由调用方回落到远端描述 */
export function mcpToolLabel(name: string): McpToolLabel {
  return LABELS[String(name || '')] || { title: '' };
}

/** 展示用标题：有中文映射用中文，否则用远端描述，再退到工具名 */
export function mcpToolTitle(name: string, remoteDescription: string): string {
  const label = mcpToolLabel(name);
  if (label.title) return label.hint ? `${label.title}（${label.hint}）` : label.title;
  return remoteDescription || name;
}
