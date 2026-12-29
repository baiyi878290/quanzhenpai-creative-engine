/**
 * 从本机参照画布远程配置快照生成 mCodex 预设目录（开发期一次性工具，不打包）。
 * 用法：node scripts/gen-canvas-presets.mjs [snapshotPath]
 *      快照路径也可用环境变量 CANVAS_REF_SNAPSHOT 指定（默认 ./reference-config/snapshot-prod-v1.json）
 * 输出：src/desktop/presets/canvasCatalog.ts
 */
import fs from 'node:fs';
import path from 'node:path';

const snapshot =
  process.argv[2] ||
  process.env.CANVAS_REF_SNAPSHOT ||
  path.join(process.cwd(), 'reference-config', 'snapshot-prod-v1.json');
const outFile = path.join(process.cwd(), 'src', 'desktop', 'presets', 'canvasCatalog.ts');

const IMAGE_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2'];
const VIDEO_RATIOS = ['16:9', '9:16', '1:1'];
const VIDEO_DURATIONS = [5, 10];

const VIDEO_NAMES = {
  'seedance2.0': 'Seedance 2.0',
  'seedance2.0-fast': 'Seedance 2.0 Fast',
  'star-video2-mini': 'Seedance 2.0 Mini',
  'star-video2.5': 'Seedance 2.5',
  'star-video2.5-draft': 'Seedance 2.5 Draft',
  'star-video2.5-flash': 'Seedance 2.5 Flash',
  'star-video2.6': 'Seedance 2.6',
  'star-video2.6-flash': 'Seedance 2.6 Flash',
  'kling-v3-omni': '可灵 3.0 Omni',
  'kling-video-o3': '可灵 3.0',
  'kling-v4': '可灵 4.0',
  'kling-v4-5': '可灵 4.5',
  'MiniMax-Hailuo-H3': '海螺 H3',
  'wanx3.0': '万相 3.0',
  'wanx3.0-prime': '万相 3.0 Prime',
  'magi-2': 'Magi 2',
  happywan: 'HappyWan',
  'happywan-prime': 'HappyWan Prime',
  'pixverse-v7': 'PixVerse V7',
  'lib-inspire-video2': 'Lib Video M2',
};

function modelName(id) {
  return id
    .replace(/^doubao-/, '')
    .replace(/^mj-/, 'Midjourney ')
    .replace(/^kling-/, 'Kling ')
    .replace(/^minimax-/, 'MiniMax ')
    .replace(/-/g, ' ');
}

function main() {
  const raw = fs.readFileSync(snapshot, 'utf8').replace(/^\uFEFF/, '');
  const snap = JSON.parse(raw);
  const gen = snap.namespaces?.agentGeneration?.values ?? {};
  const inf = snap.namespaces?.agentInference?.values ?? {};

  const imageValue = gen.image_models_v1?.value ?? {};
  const videoValue = gen.video_model_aliases_v1?.value ?? {};
  const audioValue = gen.audio_models_v1?.value ?? {};

  const providers = inf.providers_v2?.value?.providers ?? [];
  const catalog = inf.model_knowledge_v1?.value?.modelCatalog ?? [];

  const image = (imageValue.models ?? []).map((m) => ({
    id: m.model,
    displayName: m.display_name || modelName(m.model),
    provider: m.provider || '',
    aliases: m.aliases ?? [],
    allowPromptTemplates: Boolean(m.allow_prompt_templates),
    fixedCount: Number(m.fixed_count) || 0,
    ratios: IMAGE_RATIOS,
    sizes: ['1024', '1536', '2048'],
    paramsSource: 'generic',
  }));

  const video = (videoValue.models ?? []).map((m) => ({
    id: m.model,
    displayName: VIDEO_NAMES[m.model] || modelName(m.model),
    provider: m.model.split('-')[0] || '',
    aliases: m.aliases ?? [],
    durations: VIDEO_DURATIONS,
    ratios: VIDEO_RATIOS,
    paramsSource: 'generic',
  }));

  const audio = (audioValue.models ?? []).map((m) => {
    const kinds = [];
    if ((audioValue.types?.tts ?? []).includes(m.model)) kinds.push('tts');
    if ((audioValue.types?.music ?? []).includes(m.model)) kinds.push('music');
    if ((audioValue.types?.sound_effect ?? []).includes(m.model)) kinds.push('sfx');
    return {
      id: m.model,
      displayName: m.display_name || m.model,
      provider: m.provider || '',
      kinds: kinds.length ? kinds : ['tts'],
      durations: kinds.includes('music') ? [15, 30, 60, 120] : [],
    };
  });

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'canvas-reference-remote-config',
    defaultImageModel: imageValue.default_model ?? '',
    promptTemplateIds: imageValue.prompt_templates ?? [],
    llmProviders: providers.map((p) => ({
      id: p.id,
      name: p.name,
      modes: (p.modes ?? []).map((m, i) => ({
        id: m.id || `${p.id}-${i}`,
        title: m.title || '',
        baseUrl: m.baseUrl || '',
        protocol: m.protocol || 'openai_compatible',
      })),
    })),
    modelCatalog: catalog.map((m) => ({
      id: m.id,
      name: m.name || m.id,
      contextWindowSize: m.contextWindowSize ?? 0,
      maxOutputTokens: m.maxOutputTokens ?? 0,
      supportsVision: Boolean(m.supportsVision),
      supportsTemperature: m.supportsTemperature !== false,
      reasoning: m.reasoning
        ? { style: m.reasoning.style, presets: m.reasoning.presets ?? [], defaultPreset: m.reasoning.defaultPreset }
        : null,
    })),
    image,
    video,
    audio,
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(
    outFile,
    '/** 由 scripts/gen-canvas-presets.mjs 从本机参照画布远程配置快照生成，请勿手改。 */\n'
      + `export const CANVAS_CATALOG = ${JSON.stringify(payload, null, 2)} as const;\n`,
    'utf8',
  );
  console.log(
    JSON.stringify(
      {
        out: outFile,
        image: image.length,
        video: video.length,
        audio: audio.length,
        music: audio.filter((a) => a.kinds.includes('music')).length,
        llmProviders: payload.llmProviders.length,
        modes: payload.llmProviders.reduce((n, p) => n + p.modes.length, 0),
        modelCatalog: payload.modelCatalog.length,
        promptTemplateIds: payload.promptTemplateIds.length,
      },
      null,
      2,
    ),
  );
}

main();
