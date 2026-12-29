/** 由 scripts/gen-canvas-presets.mjs 从本机参照画布远程配置快照生成，请勿手改。 */
export type VideoGenerationMode = 'text' | 'omni' | 'image' | 'frames' | 'reference' | 'edit' | 'extend';

export interface VideoReferenceRule {
  image: number;
  video: number;
  audio: number;
  minVideo?: number;
}

export interface VideoModelCapabilities {
  ratios: string[];
  duration: { min: number; max: number; default: number };
  resolutions: { id: string; label: string }[];
  counts: number[];
  modes: VideoGenerationMode[];
  referenceLimits: Partial<Record<VideoGenerationMode, VideoReferenceRule>>;
  modeRules: Partial<Record<VideoGenerationMode, { ratio?: 'adaptive'; duration?: -1 }>>;
}

const VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const VIDEO_COUNTS = [1, 2, 4];
const ALL_VIDEO_MODES: VideoGenerationMode[] = ['text', 'omni', 'image', 'frames', 'reference', 'edit', 'extend'];
const RESOLUTIONS_480_720_1080_4K = [
  { id: '480P', label: '480P' },
  { id: '720P', label: '720P' },
  { id: '1080P', label: '1080P' },
  { id: '4K', label: '4K' },
];
const RESOLUTIONS_480_720_1080 = RESOLUTIONS_480_720_1080_4K.slice(0, 3);
const RESOLUTIONS_720_1080_4K = RESOLUTIONS_480_720_1080_4K.slice(1);

function referenceRules(image: number, video: number, audio: number, extendVideoOnly = false) {
  return {
    omni: { image, video, audio },
    reference: { image, video: 0, audio: 0 },
    edit: { image, video, audio, minVideo: 1 },
    extend: extendVideoOnly
      ? { image: 0, video, audio: 0, minVideo: 1 }
      : { image, video, audio, minVideo: 1 },
  };
}

function seedanceCapabilities(
  resolutions: { id: string; label: string }[],
  referenceLimits: VideoModelCapabilities['referenceLimits'],
): VideoModelCapabilities {
  return {
    ratios: VIDEO_RATIOS.slice(),
    duration: { min: 4, max: 30, default: 10 },
    resolutions,
    counts: VIDEO_COUNTS.slice(),
    modes: ALL_VIDEO_MODES.slice(),
    referenceLimits,
    modeRules: {
      image: { ratio: 'adaptive' },
      frames: { ratio: 'adaptive' },
      edit: { ratio: 'adaptive', duration: -1 },
      extend: { ratio: 'adaptive' },
    },
  };
}

const SEEDANCE_CAPABILITIES = seedanceCapabilities(RESOLUTIONS_480_720_1080_4K, referenceRules(30, 10, 10));
const SEEDANCE_FLASH_CAPABILITIES = seedanceCapabilities(RESOLUTIONS_480_720_1080, referenceRules(10, 5, 5));
const SEEDANCE_26_CAPABILITIES = seedanceCapabilities(RESOLUTIONS_720_1080_4K, referenceRules(30, 10, 10));
const HAPPYWAN_CAPABILITIES: VideoModelCapabilities = {
  ratios: VIDEO_RATIOS.slice(),
  duration: { min: 2, max: 45, default: 10 },
  resolutions: RESOLUTIONS_480_720_1080,
  counts: VIDEO_COUNTS.slice(),
  modes: ALL_VIDEO_MODES.slice(),
  referenceLimits: referenceRules(50, 10, 10, true),
  modeRules: { edit: { ratio: 'adaptive', duration: -1 }, extend: { ratio: 'adaptive' } },
};
const HAPPYWAN_PRIME_CAPABILITIES: VideoModelCapabilities = {
  ...HAPPYWAN_CAPABILITIES,
  resolutions: RESOLUTIONS_480_720_1080_4K,
};
const KLING_CAPABILITIES: VideoModelCapabilities = {
  ratios: VIDEO_RATIOS.slice(),
  duration: { min: 3, max: 45, default: 10 },
  resolutions: [{ id: '480P', label: '480P（样片）' }, { id: '1080P', label: '1080P' }],
  counts: VIDEO_COUNTS.slice(),
  modes: ['text', 'image'],
  referenceLimits: {},
  modeRules: {},
};

export function getVideoModelCapabilities(modelId: string): VideoModelCapabilities {
  const item = (CANVAS_CATALOG.video as readonly { id: string; capabilities?: VideoModelCapabilities }[])
    .find((entry) => entry.id === modelId);
  return item?.capabilities || SEEDANCE_CAPABILITIES;
}

export const CANVAS_CATALOG = {
  "generatedAt": "2026-12-26T17:15:31.132Z",
  "source": "canvas-reference-remote-config",
  "defaultImageModel": "lib-image-2.5-s",
  "promptTemplateIds": [
    "portrait_texture_adjustment",
    "multi_camera_grid_9",
    "story_beat_grid_4",
    "character_face_turnaround_3view",
    "character_turnaround_3view",
    "product_turnaround_3view",
    "scene_turnaround_3view",
    "continuous_storyboard_grid_25",
    "cinematic_lighting_correction",
    "style_display_board",
    "storyboard_panel",
    "frame_prediction_plus_3s",
    "frame_prediction_minus_5s"
  ],
  "llmProviders": [
    {
      "id": "aliyun_bailian",
      "name": "阿里云（百炼 / Token Plan / Coding Plan）",
      "modes": [
        {
          "id": "token_plan",
          "title": "Token Plan 套餐 Key",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
          "protocol": "openai_compatible"
        },
        {
          "id": "coding_plan",
          "title": "Coding Plan 套餐 Key",
          "baseUrl": "https://coding.dashscope.aliyuncs.com/v1",
          "protocol": "openai_compatible"
        },
        {
          "id": "apikey",
          "title": "百炼通用 API key",
          "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "volcengine",
      "name": "火山方舟（豆包 / Coding Plan）",
      "modes": [
        {
          "id": "coding_plan",
          "title": "方舟 Coding Plan 套餐 Key",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/coding/v3",
          "protocol": "openai_compatible"
        },
        {
          "id": "apikey",
          "title": "方舟通用 API key",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "zhipu",
      "name": "智谱（GLM / Coding Plan）",
      "modes": [
        {
          "id": "coding_plan",
          "title": "GLM Coding 套餐 Key",
          "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
          "protocol": "openai_compatible"
        },
        {
          "id": "apikey",
          "title": "开放平台通用 API key",
          "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "modes": [
        {
          "id": "apikey",
          "title": "API key",
          "baseUrl": "https://api.deepseek.com/v1",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "kimi",
      "name": "Kimi（Moonshot / Coding Plan）",
      "modes": [
        {
          "id": "coding_plan",
          "title": "Kimi Coding Plan 套餐 Key",
          "baseUrl": "https://api.kimi.com/coding/v1",
          "protocol": "openai_compatible"
        },
        {
          "id": "apikey",
          "title": "Moonshot 通用 API key",
          "baseUrl": "https://api.moonshot.cn/v1",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "minimax",
      "name": "MiniMax",
      "modes": [
        {
          "id": "apikey",
          "title": "API key",
          "baseUrl": "https://api.minimaxi.com/v1",
          "protocol": "openai_compatible"
        }
      ]
    },
    {
      "id": "siliconflow",
      "name": "硅基流动",
      "modes": [
        {
          "id": "apikey",
          "title": "API key",
          "baseUrl": "https://api.siliconflow.cn/v1",
          "protocol": "openai_compatible"
        }
      ]
    }
  ],
  "modelCatalog": [
    {
      "id": "gpt-6.2",
      "name": "GPT-6.2",
      "contextWindowSize": 1047576,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "jamba-large",
      "name": "Jamba Large",
      "contextWindowSize": 256000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "jamba-mini",
      "name": "Jamba Mini",
      "contextWindowSize": 256000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "aion-2.0",
      "name": "Aion-2.0",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "aion-3.0-mini",
      "name": "Aion-3.0-Mini",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "aion-3.0",
      "name": "Aion-3.0",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kolibri-1",
      "name": "Kolibri 1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 0,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen-flash",
      "name": "Qwen Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen-max",
      "name": "Qwen Max",
      "contextWindowSize": 32768,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen-omni-turbo",
      "name": "Qwen-Omni Turbo",
      "contextWindowSize": 32768,
      "maxOutputTokens": 2048,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen-plus",
      "name": "Qwen Plus",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen-turbo",
      "name": "Qwen Turbo",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen-vl-max",
      "name": "Qwen-VL Max",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen-vl-plus",
      "name": "Qwen-VL Plus",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen2-5-vl-72b-instruct",
      "name": "Qwen2.5-VL 72B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen2.5-72b-instruct",
      "name": "Qwen2.5 72B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen2.5-7b-instruct",
      "name": "Qwen2.5 7B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen2.5-coder-32b-instruct",
      "name": "Qwen2.5-Coder-32B-Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-14b",
      "name": "Qwen3 14B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-235b-a22b-instruct-2507",
      "name": "Qwen3 235B-A22B Instruct 2507",
      "contextWindowSize": 262144,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-235b-a22b-thinking-2507",
      "name": "Qwen3 235B-A22B Thinking 2507",
      "contextWindowSize": 262144,
      "maxOutputTokens": 81920,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-235b-a22b",
      "name": "Qwen3 235B-A22B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-30b-a3b-instruct-2507",
      "name": "Qwen3 30B-A3B Instruct 2507",
      "contextWindowSize": 262144,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-30b-a3b",
      "name": "Qwen3 30B A3B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-32b",
      "name": "Qwen3 32B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-8b",
      "name": "Qwen3 8B",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-coder-30b-a3b-instruct",
      "name": "Qwen3-Coder 30B-A3B Instruct",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-coder-480b-a35b-instruct",
      "name": "Qwen3-Coder 480B-A35B Instruct",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-coder-flash",
      "name": "Qwen3 Coder Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-coder-next",
      "name": "Qwen3 Coder Next",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-coder-plus",
      "name": "Qwen3 Coder Plus",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-max-preview",
      "name": "Qwen3 Max Preview",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-max",
      "name": "Qwen3 Max",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-next-80b-a3b-instruct",
      "name": "Qwen3-Next 80B-A3B Instruct",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-next-80b-a3b-thinking",
      "name": "Qwen3-Next 80B-A3B (Thinking)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-omni-30b-a3b-thinking",
      "name": "Qwen3 Omni 30B A3B Thinking",
      "contextWindowSize": 65536,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-vl-235b-a22b-instruct",
      "name": "Qwen3 VL 235B A22B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-vl-235b-a22b-thinking",
      "name": "Qwen3 VL 235B A22B Thinking",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-vl-30b-a3b-instruct",
      "name": "Qwen3 VL 30B A3B Instruct",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-vl-8b-instruct",
      "name": "Qwen3 VL 8B Instruct",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-vl-flash",
      "name": "Qwen3 VL Flash (Alibaba Cloud)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-vl-plus",
      "name": "Qwen3-VL Plus",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-0.8b",
      "name": "Qwen3.5 0.8B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 81920,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-122b-a10b",
      "name": "Qwen3.5 122B-A10B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-27b",
      "name": "Qwen3.5 27B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-2b",
      "name": "Qwen3.5 2B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 81920,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-35b-a3b",
      "name": "Qwen3.5 35B-A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-397b-a17b",
      "name": "Qwen3.5 397B-A17B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-4b",
      "name": "Qwen3.5 4B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 81920,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-9b",
      "name": "Qwen3.5 9B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-flash",
      "name": "Qwen3.5 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-omni-flash",
      "name": "Qwen3.5 Omni Flash",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-omni-plus",
      "name": "Qwen3.5 Omni Plus",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.5-plus",
      "name": "Qwen3.5 Plus",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.6-27b",
      "name": "Qwen3.6 27B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.6-35b-a3b",
      "name": "Qwen3.6 35B-A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.6-flash",
      "name": "Qwen3.6 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.6-max-preview",
      "name": "Qwen3.6 Max Preview",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.6-plus",
      "name": "Qwen3.6 Plus",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.7-flash",
      "name": "Qwen3.7 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.7-max",
      "name": "Qwen3.7 Max",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.7-plus",
      "name": "Qwen3.7 Plus",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.8-2.4t-a95b",
      "name": "Qwen3.8 2.4T A95B",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen3.8-27b",
      "name": "Qwen3.8 27B",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen3.8-flash-next",
      "name": "Qwen3.8 Flash Next",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.8-flash",
      "name": "Qwen3.8 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen3.8-max-0902",
      "name": "Qwen3.8 Max 0902",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen3.8-max-preview",
      "name": "Qwen3.8 Max Preview",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.8-max-prime",
      "name": "Qwen 3.8 Max Prime",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3.8-max",
      "name": "Qwen3.8 Max",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen3.8-omni-flash",
      "name": "Qwen3.8 Omni Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "qwen4-35b-a3b",
      "name": "Qwen4 35B-A3B",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen4-max-preview",
      "name": "Qwen4 Max Preview",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 393216,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen4-max",
      "name": "Qwen4 Max",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwq-32b",
      "name": "QwQ 32B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwq-plus",
      "name": "QwQ Plus",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ergo-1.0",
      "name": "Ergo 1.0",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nova-2-5-sonic",
      "name": "Nova 2.5 Sonic",
      "contextWindowSize": 256000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-2-lite-v1",
      "name": "Nova 2 Lite",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nova-2-lite",
      "name": "Nova 2 Lite",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nova-2-sonic",
      "name": "Nova 2 Sonic",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-lite-v1",
      "name": "Nova Lite 1.0",
      "contextWindowSize": 300000,
      "maxOutputTokens": 5120,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nova-lite",
      "name": "Nova Lite",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nova-micro-v1",
      "name": "Nova Micro 1.0",
      "contextWindowSize": 128000,
      "maxOutputTokens": 5120,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-micro",
      "name": "Nova Micro",
      "contextWindowSize": 128000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-premier",
      "name": "Nova Premier",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-pro-v1",
      "name": "Nova Pro 1.0",
      "contextWindowSize": 300000,
      "maxOutputTokens": 5120,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nova-pro",
      "name": "Nova Pro",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "claude-3-5-haiku-20241022",
      "name": "Claude Haiku 3.5",
      "contextWindowSize": 200000,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-3-5-sonnet-20241022",
      "name": "Claude Sonnet 3.5 v2",
      "contextWindowSize": 200000,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-3-7-sonnet-20250219",
      "name": "Claude Sonnet 3.7",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-3-haiku-20240307",
      "name": "Claude Haiku 3",
      "contextWindowSize": 200000,
      "maxOutputTokens": 4096,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-fable-5-1",
      "name": "Claude Fable 5.1",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-fable-5",
      "name": "Claude Fable 5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-haiku-4-5-20251001",
      "name": "Claude Haiku 4.5",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-haiku-4-5",
      "name": "Claude Haiku 4.5 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-haiku-5-5",
      "name": "Claude Haiku 5.5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-mythos-5-1",
      "name": "Claude Mythos 5.1",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-mythos-5",
      "name": "Claude Mythos 5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-0",
      "name": "Claude Opus 4 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-1-20250805",
      "name": "Claude Opus 4.1",
      "contextWindowSize": 200000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-1",
      "name": "Claude Opus 4.1 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-20250514",
      "name": "Claude Opus 4",
      "contextWindowSize": 200000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-5-20251101",
      "name": "Claude Opus 4.5",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-5",
      "name": "Claude Opus 4.5 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-6",
      "name": "Claude Opus 4.6",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-7",
      "name": "Claude Opus 4.7",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-4-8",
      "name": "Claude Opus 4.8",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-opus-5",
      "name": "Claude Opus 5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-4-0",
      "name": "Claude Sonnet 4 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-4-20250514",
      "name": "Claude Sonnet 4",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-4-5-20250929",
      "name": "Claude Sonnet 4.5",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-4-5",
      "name": "Claude Sonnet 4.5 (latest)",
      "contextWindowSize": 200000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-4-6",
      "name": "Claude Sonnet 4.6",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "apodex-1.1-mini",
      "name": "Apodex 1.1 Mini",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "trinity-large-preview",
      "name": "Trinity Large Preview",
      "contextWindowSize": 524288,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "trinity-large-thinking",
      "name": "Trinity Large Thinking",
      "contextWindowSize": 262144,
      "maxOutputTokens": 80000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "trinity-mini",
      "name": "Trinity Mini",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "trinity-nano-preview",
      "name": "Trinity Nano Preview",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "cobuddy",
      "name": "CoBuddy",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ernie-4.5-21b-a3b",
      "name": "ERNIE 4.5 21B A3B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ernie-4.5-300b-a47b",
      "name": "ERNIE 4.5 300B A47B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 12000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "seed-1-6-flash",
      "name": "Seed 1.6 Flash",
      "contextWindowSize": 256000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "seed-1-6-vision",
      "name": "Seed 1.6 Vision",
      "contextWindowSize": 256000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "seed-1-6",
      "name": "Seed 1.6",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-1-8",
      "name": "Seed 1.8",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.0-code",
      "name": "Seed 2.0 Code",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.0-lite",
      "name": "Seed 2.0 Lite",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.0-mini",
      "name": "Seed 2.0 Mini",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.0-pro",
      "name": "Seed 2.0 Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.1-lite",
      "name": "Seed 2.1 Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.1-pro",
      "name": "Seed 2.1 Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.1-turbo",
      "name": "Seed 2.1 Turbo",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2.2-turbo",
      "name": "Seed 2.2 Turbo",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-character",
      "name": "Seed Character",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-evolving",
      "name": "Seed Evolving",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-oss-36b-instruct",
      "name": "Seed-OSS-36B-Instruct",
      "contextWindowSize": 524288,
      "maxOutputTokens": 524288,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-a-03-2025",
      "name": "Command A",
      "contextWindowSize": 256000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-a-plus-05-2026",
      "name": "Command A Plus",
      "contextWindowSize": 128000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-a-reasoning-08-2025",
      "name": "Command A Reasoning",
      "contextWindowSize": 256000,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-a-translate-08-2025",
      "name": "Command A Translate",
      "contextWindowSize": 8000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-a",
      "name": "Command A",
      "contextWindowSize": 256000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "command-r-08-2024",
      "name": "Command R",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "command-r-plus-08-2024",
      "name": "Command R+",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "command-r7b-12-2024",
      "name": "Command R7B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "command-r7b-arabic-02-2025",
      "name": "Command R7B Arabic",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "north-mini-code-1-0",
      "name": "North Mini Code",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "tiny-aya-earth",
      "name": "Tiny Aya Earth",
      "contextWindowSize": 8000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "tiny-aya-fire",
      "name": "Tiny Aya Fire",
      "contextWindowSize": 8000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "tiny-aya-global",
      "name": "Tiny Aya Global",
      "contextWindowSize": 8000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "tiny-aya-water",
      "name": "Tiny Aya Water",
      "contextWindowSize": 8000,
      "maxOutputTokens": 8000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ornith-1.0-31b",
      "name": "Ornith 1.0 31B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ornith-1.0-35b",
      "name": "Ornith 1.0 35B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ornith-1.0-397b",
      "name": "Ornith 1.0 397B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ornith-1.0-9b",
      "name": "Ornith 1.0 9B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ornith-1.5-122b",
      "name": "Ornith 1.5 122B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ornith-1.5-35b-a3b",
      "name": "Ornith 1.5 35B A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-chat-v3-0324",
      "name": "DeepSeek V3 0324",
      "contextWindowSize": 163840,
      "maxOutputTokens": 147456,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "deepseek-chat-v3.1",
      "name": "DeepSeek V3.1",
      "contextWindowSize": 163840,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-chat",
      "name": "DeepSeek Chat",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-r1-0528",
      "name": "DeepSeek R1 0528",
      "contextWindowSize": 163840,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-r1",
      "name": "DeepSeek-R1",
      "contextWindowSize": 128000,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-reasoner",
      "name": "DeepSeek Reasoner",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v3-0324",
      "name": "DeepSeek V3 0324",
      "contextWindowSize": 163840,
      "maxOutputTokens": 163840,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "deepseek-v3.1-terminus",
      "name": "DeepSeek-V3.1-Terminus",
      "contextWindowSize": 163840,
      "maxOutputTokens": 163840,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v3.1",
      "name": "DeepSeek-V3.1",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v3.2-exp",
      "name": "DeepSeek-V3.2-Exp",
      "contextWindowSize": 163840,
      "maxOutputTokens": 163840,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v3.2",
      "name": "DeepSeek V3.2",
      "contextWindowSize": 128000,
      "maxOutputTokens": 64000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v3",
      "name": "DeepSeek-V3",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "deepseek-v4-flash-0423",
      "name": "DeepSeek V4 Flash 0423",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-flash-0731",
      "name": "DeepSeek V4 Flash 0731",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-flash-vision-exp",
      "name": "DeepSeek V4 Flash Vision Exp",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 393216,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-flash",
      "name": "DeepSeek V4 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 393216,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-pro-0423",
      "name": "DeepSeek V4 Pro 0423",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-pro-0813",
      "name": "DeepSeek V4 Pro 0813",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4-pro",
      "name": "DeepSeek V4 Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 393216,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4.1-flash-1017",
      "name": "DeepSeek V4.1 Flash 1017",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4.1-flash-1214",
      "name": "DeepSeek V4.1 Flash 1214",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 384000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glimpse-1.0",
      "name": "Glimpse 1.0",
      "contextWindowSize": 262144,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "rnj-1-instruct",
      "name": "Rnj-1 Instruct",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ember-1",
      "name": "Ember-1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "evon-v3.5",
      "name": "Evon v3.5",
      "contextWindowSize": 65536,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deep-research-max-preview-04-2026",
      "name": "Deep Research Max Preview (Apr-21-2026)",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deep-research-preview-04-2026",
      "name": "Deep Research Preview (Apr-21-2026)",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "diffusiongemma-26b-a4b-it",
      "name": "DiffusionGemma 26B A4B IT",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.0-flash-lite",
      "name": "Gemini 2.0 Flash-Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gemini-2.0-flash",
      "name": "Gemini 2.0 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gemini-2.5-computer-use-preview-10-2025",
      "name": "Gemini 2.5 Computer Use Preview",
      "contextWindowSize": 128000,
      "maxOutputTokens": 64000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash-lite-preview-06-17",
      "name": "Gemini 2.5 Flash-Lite Preview 06-17",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash-lite-preview-09-2025",
      "name": "Gemini 2.5 Flash-Lite Preview 09-2025",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash-lite",
      "name": "Gemini 2.5 Flash-Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash-native-audio-preview-12-2025",
      "name": "Gemini 2.5 Flash Native Audio Preview 12-2025",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash-preview-05-20",
      "name": "Gemini 2.5 Flash Preview 05-20",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-flash",
      "name": "Gemini 2.5 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-pro-preview",
      "name": "Gemini 2.5 Pro Preview 06-05",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-2.5-pro",
      "name": "Gemini 2.5 Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3-flash-preview",
      "name": "Gemini 3 Flash Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3-pro-preview",
      "name": "Gemini 3 Pro Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.1-flash-lite-preview",
      "name": "Gemini 3.1 Flash Lite Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.1-flash-lite",
      "name": "Gemini 3.1 Flash Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.1-flash-live-preview",
      "name": "Gemini 3.1 Flash Live Preview",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.1-pro-preview-customtools",
      "name": "Gemini 3.1 Pro Preview Custom Tools",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.1-pro-preview",
      "name": "Gemini 3.1 Pro Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.5-flash-lite",
      "name": "Gemini 3.5 Flash Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.5-flash",
      "name": "Gemini 3.5 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.6-flash",
      "name": "Gemini 3.6 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.7-flash",
      "name": "Gemini 3.7 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-3.8-live-extended-thinking",
      "name": "Gemini 3.8 Live Extended Thinking",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-4-argon",
      "name": "Gemini 4 Argon",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "gemini-4-hydrogen",
      "name": "Gemini 4 Hydrogen",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-4-neon",
      "name": "Gemini 4 Neon",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-flash-latest",
      "name": "Gemini Flash Latest",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "gemini-flash-lite-latest",
      "name": "Gemini Flash-Lite Latest",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "minimal"
      }
    },
    {
      "id": "gemini-robotics-er-1.6-preview",
      "name": "Gemini Robotics-ER 1.6 Preview",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-robotics-er-2-preview",
      "name": "Gemini Robotics-ER 2 Preview",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-robotics-er-2-streaming-preview",
      "name": "Gemini Robotics-ER 2 Streaming Preview",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-3-12b-it",
      "name": "Gemma 3 12B IT",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-3-27b-it",
      "name": "Gemma 3 27B IT",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-3-4b-it",
      "name": "Gemma 3 4B IT",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-4-12b-it",
      "name": "Gemma 4 12B IT",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-4-26b-a4b-it",
      "name": "Gemma 4 26B A4B IT",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-4-31b-it",
      "name": "Gemma 4 31B IT",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-4-E2B-it",
      "name": "Gemma 4 E2B IT",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemma-4-E4B-it",
      "name": "Gemma 4 E4B IT",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "openpangu-2.0-flash",
      "name": "openPangu 2.0 Flash",
      "contextWindowSize": 524288,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "openpangu-2.0-pro",
      "name": "openPangu 2.0 Pro",
      "contextWindowSize": 524288,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "granite-4-h-micro",
      "name": "Granite-4.0-H-Micro",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "granite-4-h-small",
      "name": "Granite-4.0-H-Small",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "granite-4.2-8b",
      "name": "Granite 4.2 8B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 117964,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mercury-2.5",
      "name": "Mercury 2.5",
      "contextWindowSize": 260000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mercury-2",
      "name": "Mercury 2",
      "contextWindowSize": 128000,
      "maxOutputTokens": 50000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mercury-3",
      "name": "Mercury 3",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-2.6-flash",
      "name": "Ling 2.6 Flash",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.0-flash-fin",
      "name": "Ling 3.0 Flash Fin",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.0-flash-sante",
      "name": "Ling 3.0 Flash Sante",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.0-flash-vl",
      "name": "Ling 3.0 Flash VL",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.0-flash",
      "name": "Ling 3.0 Flash",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.0-tiny",
      "name": "Ling 3.0 Tiny",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.1-flash-1019",
      "name": "Ling 3.1 Flash 1019",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.1-flash",
      "name": "Ling 3.1 Flash",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.2-air",
      "name": "Ling 3.2 Air",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ling-3.2-flash",
      "name": "Ling 3.2 Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "lingsante-3.1-air-vl",
      "name": "LingSante 3.1 Air VL",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ring-2.6-1t",
      "name": "Ring 2.6 1T",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "lfm2-24b-a2b",
      "name": "LFM2 24B A2B",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "lfm2.5-24b-a2b",
      "name": "LFM2.5-24B-A2B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "lfm3-1.7b",
      "name": "LFM3-1.7B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "longcat-2.0",
      "name": "LongCat-2.0",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "longcat-2.5-preview",
      "name": "LongCat-2.5-Preview",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "longcat-2.5",
      "name": "LongCat-2.5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "llama-3.1-70b-instruct",
      "name": "Llama-3.1-70B-Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.1-8b-instruct",
      "name": "Llama-3.1-8B-Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.2-11b-vision-instruct",
      "name": "Llama-3.2-11B-Vision-Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.2-1b-instruct",
      "name": "Llama 3.2 1B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.2-3b-instruct",
      "name": "Llama 3.2 3B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.2-90b-vision-instruct",
      "name": "Llama-3.2-90B-Vision-Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.3-70b-instruct",
      "name": "Llama-3.3-70B-Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-4-maverick-17b-instruct",
      "name": "Llama 4 Maverick 17B Instruct",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-4-scout-17b-instruct",
      "name": "Llama 4 Scout 17B Instruct",
      "contextWindowSize": 10000000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "muse-ember-1.0",
      "name": "Muse Ember",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 524288,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "muse-ember-1.1",
      "name": "Muse Ember 1.1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 524288,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "muse-glimmer-30b",
      "name": "Muse Glimmer 30B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-1.1",
      "name": "Muse Spark 1.1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-1.2",
      "name": "Muse Spark 1.2",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-1.3",
      "name": "Muse Spark 1.3",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-open",
      "name": "Muse Spark Open",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-wonder-1.0",
      "name": "Muse Wonder",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "muse-wonder-full",
      "name": "Muse Wonder Full",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mai-code-1-flash",
      "name": "MAI-Code-1-Flash",
      "contextWindowSize": 256000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mai-code-1.1-flash",
      "name": "MAI-Code-1.1-Flash",
      "contextWindowSize": 256000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mai-code-2-flash",
      "name": "MAI Code 2 Flash",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mai-code-2",
      "name": "MAI Code 2",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mai-thinking-1",
      "name": "MAI-Thinking-1",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "phi-4-mini",
      "name": "Phi-4-mini",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "phi-4-multimodal-instruct",
      "name": "Phi-4-multimodal-instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "macaron-v1-tall",
      "name": "Macaron V1 Tall",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "macaron-v1-venti",
      "name": "Macaron V1 Venti",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "macaron-v1.1-venti",
      "name": "Macaron V1.1 Venti",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2-Her",
      "name": "MiniMax-M2 Her",
      "contextWindowSize": 65536,
      "maxOutputTokens": 2048,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2.1",
      "name": "MiniMax-M2.1",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2.5-highspeed",
      "name": "MiniMax-M2.5-highspeed",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2.5",
      "name": "MiniMax-M2.5",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2.7-highspeed",
      "name": "MiniMax-M2.7-highspeed",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2.7",
      "name": "MiniMax-M2.7",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M2",
      "name": "MiniMax-M2",
      "contextWindowSize": 204800,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M3.1-Flash-Preview",
      "name": "MiniMax-M3.1-Flash-Preview",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 524288,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M3.1-Flash",
      "name": "MiniMax-M3.1-Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 524288,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M3",
      "name": "MiniMax-M3",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 524288,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "MiniMax-M4-Highspeed",
      "name": "MiniMax-M4-Highspeed",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "MiniMax-M4",
      "name": "MiniMax-M4",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "MiniMax-Text-01",
      "name": "MiniMax-Text-01",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "minimax-m1-80k",
      "name": "MiniMax M1 80K",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 80000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "codestral-2508",
      "name": "Codestral 25.08",
      "contextWindowSize": 256000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "codestral-latest",
      "name": "Codestral (latest)",
      "contextWindowSize": 256000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "devstral-2512",
      "name": "Devstral 2",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "devstral-medium-2507",
      "name": "Devstral Medium",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "devstral-medium-latest",
      "name": "Devstral 2 (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "devstral-small-2",
      "name": "Devstral Small 2",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "devstral-small-2507",
      "name": "Devstral Small",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "magistral-medium-latest",
      "name": "Magistral Medium (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "magistral-small-2506",
      "name": "Magistral Small",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "magistral-small-2509",
      "name": "Magistral Small 1.2",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ministral-14b-2512",
      "name": "Ministral 3 14B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-14b",
      "name": "Ministral 14B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3-14b-instruct-2512",
      "name": "Ministral 3 14B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3-3b-instruct-2512",
      "name": "Ministral 3 3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3-8b-instruct-2512",
      "name": "Ministral 3 8B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3b-2512",
      "name": "Ministral 3 3B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3b",
      "name": "Ministral 3B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-8b-2512",
      "name": "Ministral 3 8B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-8b-instruct-2410",
      "name": "Ministral 8B Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "mistral-7b-instruct-v0.3",
      "name": "Mistral 7B Instruct v0.3",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "mistral-large-2407",
      "name": "Mistral Large 2407",
      "contextWindowSize": 131072,
      "maxOutputTokens": 104857,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-large-2411",
      "name": "Mistral Large 2.1",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-large-2512",
      "name": "Mistral Large 3",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-large-4",
      "name": "Mistral Large 4",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-large-latest",
      "name": "Mistral Large (latest)",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-large",
      "name": "Mistral Large",
      "contextWindowSize": 128000,
      "maxOutputTokens": 102400,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-2505",
      "name": "Mistral Medium 3",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-2604",
      "name": "Mistral Medium 3.5",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-3-5",
      "name": "Mistral Medium 3.5",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-3.1",
      "name": "Mistral Medium 3.1",
      "contextWindowSize": 131072,
      "maxOutputTokens": 104857,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-3",
      "name": "Mistral Medium 3",
      "contextWindowSize": 131072,
      "maxOutputTokens": 104857,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-medium-latest",
      "name": "Mistral Medium (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-nemo",
      "name": "Mistral Nemo",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "mistral-saba",
      "name": "Saba",
      "contextWindowSize": 32768,
      "maxOutputTokens": 26214,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "mistral-small-2506",
      "name": "Mistral Small 3.2",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-small-2603",
      "name": "Mistral Small 4",
      "contextWindowSize": 262144,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-small-3-1-24b-instruct-2503",
      "name": "Mistral Small 3.1 24B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-small-3.2-24b-instruct",
      "name": "Mistral Small 3.2 24B",
      "contextWindowSize": 256000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-small-latest",
      "name": "Mistral Small (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mixtral-8x22b-instruct",
      "name": "Mixtral 8x22B Instruct",
      "contextWindowSize": 65536,
      "maxOutputTokens": 52428,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "pixtral-12b",
      "name": "Pixtral 12B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "pixtral-large-2502",
      "name": "Pixtral Large (25.02)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "pixtral-large-latest",
      "name": "Pixtral Large (latest)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "voxtral-mini-3b-2507",
      "name": "Voxtral Mini 3B 2507",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "voxtral-small-24b-2507",
      "name": "Voxtral Small 24B 2507",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "voxtral-small-latest",
      "name": "Voxtral Small (latest)",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "toast-1",
      "name": "Toast 1",
      "contextWindowSize": 131000,
      "maxOutputTokens": 4000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "kimi-k2-0905",
      "name": "Kimi K2 Instruct 0905",
      "contextWindowSize": 262144,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "kimi-k2-instruct",
      "name": "Kimi K2 Instruct",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "kimi-k2-thinking-turbo",
      "name": "Kimi K2 Thinking Turbo",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2-thinking",
      "name": "Kimi K2 Thinking",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2.5",
      "name": "Kimi K2.5",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2.6",
      "name": "Kimi K2.6",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2.7-code-highspeed",
      "name": "Kimi K2.7 Code HighSpeed",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2.7-code",
      "name": "Kimi K2.7 Code",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2.8-preview",
      "name": "Kimi K2.8 Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "kimi-k2",
      "name": "Kimi K2 0711",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "kimi-k3.1-pro-highspeed",
      "name": "Kimi K3.1 Pro Highspeed",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "kimi-k3.1-pro",
      "name": "Kimi K3.1 Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "motif-3",
      "name": "Motif 3",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nex-n2-pro",
      "name": "Nex-N2-Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hermes-2-pro-llama-3-8b",
      "name": "Hermes 2 Pro Llama 3 8B",
      "contextWindowSize": 8192,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hermes-4-405b",
      "name": "Hermes 4 405B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 117964,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "cosmos-reason2-8b",
      "name": "Cosmos Reason2 8B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "llama-3.1-nemotron-70b-instruct",
      "name": "Llama 3.1 Nemotron 70B Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "llama-3.1-nemotron-ultra-253b",
      "name": "Llama 3.1 Nemotron Ultra 253B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "llama-3.3-nemotron-super-49b-v1.5",
      "name": "Llama 3.3 Nemotron Super 49B v1.5",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "llama-3.3-nemotron-super-49b-v1",
      "name": "Llama 3.3 Nemotron Super 49B v1",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mistral-nemotron",
      "name": "Mistral Nemotron",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nemotron-3-nano-30b-a3b",
      "name": "Nemotron 3 Nano 30B A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3-nano-omni-30b-a3b-reasoning",
      "name": "Nemotron 3 Nano Omni 30B A3B Reasoning",
      "contextWindowSize": 256000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3-super-120b-a12b",
      "name": "Nemotron 3 Super 120B A12B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3-ultra-550b-a55b",
      "name": "Nemotron 3 Ultra 550B A55B",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3.5-bolt-e4b",
      "name": "Nemotron 3.5 Bolt E4B",
      "contextWindowSize": 65536,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3.5-lightning",
      "name": "Nemotron 3.5 Lightning 30B A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3.5-super-120b-a12b",
      "name": "Nemotron 3.5 Super 120B A12B",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-3.5-super-vl-120b-a12b",
      "name": "Nemotron 3.5 Super VL 120B A12B",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-cascade-2-30b-a3b",
      "name": "Nemotron Cascade 2 30B A3B",
      "contextWindowSize": 256000,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-mini-4b-instruct",
      "name": "Nemotron Mini 4B Instruct",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "nemotron-nano-12b-v2-vl",
      "name": "Nemotron Nano 12B v2 VL",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-nano-9b-v2",
      "name": "Nemotron Nano 9B v2",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "nemotron-voicechat",
      "name": "Nemotron VoiceChat",
      "contextWindowSize": 128000,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4-turbo",
      "name": "GPT-4 Turbo",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4.1-mini",
      "name": "GPT-4.1 mini",
      "contextWindowSize": 1047576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4.1-nano",
      "name": "GPT-4.1 nano",
      "contextWindowSize": 1047576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4.1",
      "name": "GPT-4.1",
      "contextWindowSize": 1047576,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4",
      "name": "GPT-4",
      "contextWindowSize": 8192,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4o-2024-05-13",
      "name": "GPT-4o (2024-05-13)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4o-2024-08-06",
      "name": "GPT-4o (2024-08-06)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4o-2024-11-20",
      "name": "GPT-4o (2024-11-20)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4o-mini",
      "name": "GPT-4o mini",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-4o",
      "name": "GPT-4o",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-5-codex",
      "name": "GPT-5-Codex",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5-mini",
      "name": "GPT-5 Mini",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5-nano",
      "name": "GPT-5 Nano",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5-pro",
      "name": "GPT-5 Pro",
      "contextWindowSize": 400000,
      "maxOutputTokens": 272000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.1-chat-latest",
      "name": "GPT-5.1 Chat",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.1-codex-max",
      "name": "GPT-5.1 Codex Max",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.1-codex-mini",
      "name": "GPT-5.1 Codex mini",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.1-codex",
      "name": "GPT-5.1 Codex",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.1",
      "name": "GPT-5.1",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.2-chat-latest",
      "name": "GPT-5.2 Chat",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.2-codex",
      "name": "GPT-5.2 Codex",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.2-pro",
      "name": "GPT-5.2 Pro",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.2",
      "name": "GPT-5.2",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.3-chat-latest",
      "name": "GPT-5.3 Chat (latest)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "gpt-5.3-codex-spark",
      "name": "GPT-5.3 Codex Spark",
      "contextWindowSize": 128000,
      "maxOutputTokens": 32000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.3-codex",
      "name": "GPT-5.3 Codex",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.4-mini",
      "name": "GPT-5.4 mini",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.4-nano",
      "name": "GPT-5.4 nano",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.4-pro",
      "name": "GPT-5.4 Pro",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.4",
      "name": "GPT-5.4",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.5-instant",
      "name": "GPT-5.5 Instant",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.5-pro",
      "name": "GPT-5.5 Pro",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.5",
      "name": "GPT-5.5",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.6-cyber",
      "name": "GPT-5.6 Cyber",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.6-luna",
      "name": "GPT-5.6 Luna",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.6-sol",
      "name": "GPT-5.6 Sol",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.6-terra",
      "name": "GPT-5.6 Terra",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5",
      "name": "GPT-5",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-astra-fast",
      "name": "GPT-6 Astra (Fast)",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-astra-healthcare",
      "name": "GPT-6 Astra Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-cyber",
      "name": "GPT-6 Cyber",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-luna-healthcare",
      "name": "GPT-6 Luna Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.1-sol-healthcare",
      "name": "GPT-6.1 Sol Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.1-sol",
      "name": "GPT-6.1 Sol",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.1-terra-healthcare",
      "name": "GPT-6.1 Terra Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.1-terra",
      "name": "GPT-6.1 Terra",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.2-astra-healthcare",
      "name": "GPT-6.2 Astra Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.2-sol-healthcare",
      "name": "GPT-6.2 Sol Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.3-astra-healthcare",
      "name": "GPT-6.3 Astra Healthcare",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-6.3-astra",
      "name": "GPT-6.3 Astra",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-oss-120b",
      "name": "GPT OSS 120B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-oss-20b",
      "name": "GPT OSS 20B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-oss-safeguard-120b",
      "name": "GPT OSS Safeguard 120B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-oss-safeguard-20b",
      "name": "GPT OSS Safeguard 20B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o1-pro",
      "name": "o1-pro",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o1",
      "name": "o1",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o3-deep-research",
      "name": "o3-deep-research",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o3-mini",
      "name": "o3-mini",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o3-pro",
      "name": "o3-pro",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o3",
      "name": "o3",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o4-mini-deep-research",
      "name": "o4-mini-deep-research",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "o4-mini",
      "name": "o4-mini",
      "contextWindowSize": 200000,
      "maxOutputTokens": 100000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "minicpm-v-4.7-1b",
      "name": "MiniCPM-V 4.7 1B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "minicpm-v-4.7-35b-a3b",
      "name": "MiniCPM-V 4.7 35B-A3B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "minicpm5-1b",
      "name": "MiniCPM5-1B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "minicpm5-2b",
      "name": "MiniCPM5-2B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "olala-mini-7a1b",
      "name": "Olala mini 7A1B",
      "contextWindowSize": 32000,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ultramarine-1-flash",
      "name": "Ultramarine 1 Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "particle-1",
      "name": "Particle-1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "perceptron-mk1.5",
      "name": "Perceptron Mk1.5",
      "contextWindowSize": 36864,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "phonellm-mini-alpha-2",
      "name": "PhoneLLM Mini Alpha 2",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "laguna-m.1",
      "name": "Laguna M.1",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "laguna-s-2.1",
      "name": "Laguna S 2.1",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "laguna-xs-2.1",
      "name": "Laguna XS 2.1",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "laguna-xs.2",
      "name": "Laguna XS.2",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ternary-bonsai-27b",
      "name": "Ternary Bonsai 27B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "arrow-2-telos",
      "name": "Arrow 2 Telos",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "arrow-2",
      "name": "Arrow 2",
      "contextWindowSize": 131072,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "daisyrose-27b",
      "name": "DaisyRose-27B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "flint-v1.1",
      "name": "Flint 1.1",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "flint",
      "name": "Flint",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "Beam-1.0-501B-A23B",
      "name": "Beam 1.0 501B A23B",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "reka-edge",
      "name": "Reka Edge",
      "contextWindowSize": 16384,
      "maxOutputTokens": 14745,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "relace-search",
      "name": "Relace Search",
      "contextWindowSize": 256000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ripple-65b-preview",
      "name": "Ripple 65B Preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-max-v2",
      "name": "Fugu Max v2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-max",
      "name": "Fugu Max v2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 1000000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-ultra-v2",
      "name": "Fugu Ultra v2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-ultra",
      "name": "Fugu Ultra",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 1000000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu",
      "name": "Fugu",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 1000000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "sakana-namazu",
      "name": "Sakana Namazu",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "l3.1-euryale-70b",
      "name": "Llama 3.1 Euryale 70B v2.2",
      "contextWindowSize": 131072,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "sarvam-105b",
      "name": "Sarvam-105B",
      "contextWindowSize": 128000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "low"
      }
    },
    {
      "id": "step-1o-turbo-vision",
      "name": "Step-1o Turbo Vision",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "step-3.5-flash-2603",
      "name": "Step 3.5 Flash 2603",
      "contextWindowSize": 256000,
      "maxOutputTokens": 256000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "step-3.5-flash",
      "name": "Step 3.5 Flash",
      "contextWindowSize": 256000,
      "maxOutputTokens": 256000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "step-3.7-flash",
      "name": "Step 3.7 Flash",
      "contextWindowSize": 256000,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "step-5-preview",
      "name": "Step 5 Preview",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "step-5",
      "name": "Step 5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "subq-savant-1.4",
      "name": "SubQ Savant 1.4",
      "contextWindowSize": 4194304,
      "maxOutputTokens": 4194304,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "orion-plus",
      "name": "Orion Plus",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "orion-pro",
      "name": "Orion Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "apertus-70b",
      "name": "Apertus 70B",
      "contextWindowSize": 65536,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "apertus-8b",
      "name": "Apertus 8B",
      "contextWindowSize": 65536,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "apertus-v1.5-70b",
      "name": "Apertus 1.5 70B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "apertus-v1.5-8b",
      "name": "Apertus v1.5 8B",
      "contextWindowSize": 262144,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hy3-preview",
      "name": "Hy3 preview",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hy3",
      "name": "Hy3",
      "contextWindowSize": 256000,
      "maxOutputTokens": 128000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hy4-flash",
      "name": "Hy4 flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hy4-preview",
      "name": "Hy4 preview",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "hy4",
      "name": "Hy4",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "inkling-2-mini",
      "name": "Inkling 2 Mini",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "inkling-2-small",
      "name": "Inkling 2 Small",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "inkling-small",
      "name": "Inkling Small",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "inkling",
      "name": "Inkling",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-tng-r1t2-chimera",
      "name": "DeepSeek R1T2 Chimera",
      "contextWindowSize": 163840,
      "maxOutputTokens": 163840,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "pareto-26.10",
      "name": "Pareto 26.10",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "pareto",
      "name": "Pareto 26.10",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "solar-mini-4-5",
      "name": "Solar Mini 4.5",
      "contextWindowSize": 524288,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "solar-mini4",
      "name": "Solar Mini 4",
      "contextWindowSize": 524288,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "solar-pro2",
      "name": "Solar Pro 2",
      "contextWindowSize": 65536,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "solar-pro3",
      "name": "Solar Pro 3",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "solar-pro4",
      "name": "Solar Pro 4",
      "contextWindowSize": 524288,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "vision-large",
      "name": "Vision Large",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "vision-medium",
      "name": "Vision Medium",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "vision-small",
      "name": "Vision Small",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "viv-fast",
      "name": "Viv Fast",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "palmyra-x4",
      "name": "Palmyra X4",
      "contextWindowSize": 128000,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "palmyra-x5",
      "name": "Palmyra X5",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4-fast-non-reasoning",
      "name": "Grok 4 Fast (Non-Reasoning)",
      "contextWindowSize": 2000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4-fast-reasoning",
      "name": "Grok 4 Fast",
      "contextWindowSize": 2000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.1-fast-reasoning",
      "name": "Grok 4.1 Fast (Reasoning)",
      "contextWindowSize": 2000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.1-fast",
      "name": "Grok 4.1 Fast",
      "contextWindowSize": 2000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.20-0309-non-reasoning",
      "name": "Grok 4.20 (Non-Reasoning)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.20-0309-reasoning",
      "name": "Grok 4.20 (Reasoning)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.3",
      "name": "Grok 4.3",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 30000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.5",
      "name": "Grok 4.5",
      "contextWindowSize": 500000,
      "maxOutputTokens": 500000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.6",
      "name": "Grok 4.6",
      "contextWindowSize": 500000,
      "maxOutputTokens": 500000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-4.7",
      "name": "Grok 4.7",
      "contextWindowSize": 500000,
      "maxOutputTokens": 500000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-build-0.1",
      "name": "Grok Build 0.1",
      "contextWindowSize": 256000,
      "maxOutputTokens": 256000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-code-fast-1",
      "name": "Grok Code Fast 1",
      "contextWindowSize": 256000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "grok-voice-3.0",
      "name": "Grok Voice 3.0",
      "contextWindowSize": 2000000,
      "maxOutputTokens": 30000,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2-flash",
      "name": "MiMo-V2-Flash",
      "contextWindowSize": 262144,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2-omni",
      "name": "MiMo-V2-Omni",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2-pro",
      "name": "MiMo-V2-Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.5-pro-ultraspeed",
      "name": "MiMo-V2.5-Pro-UltraSpeed",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.5-pro",
      "name": "MiMo-V2.5-Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.5",
      "name": "MiMo-V2.5",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.6-flash-mopd",
      "name": "MiMo-V2.6-Flash-MOPD",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.6-flash",
      "name": "MiMo-V2.6-Flash",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.6-pro-ultraspeed",
      "name": "MiMo-V2.6-Pro-UltraSpeed",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "mimo-v2.6-pro",
      "name": "MiMo-V2.6-Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4-32b-0414-128k",
      "name": "GLM-4-32B-0414-128K",
      "contextWindowSize": 128000,
      "maxOutputTokens": 16384,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "glm-4.5-air",
      "name": "GLM-4.5-Air",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.5-flash",
      "name": "GLM-4.5-Flash",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.5",
      "name": "GLM-4.5",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.5v",
      "name": "GLM-4.5V",
      "contextWindowSize": 64000,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.6",
      "name": "GLM-4.6",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.6v-flash",
      "name": "GLM-4.6V-Flash",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.6v",
      "name": "GLM-4.6V",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.7-flash",
      "name": "GLM-4.7-Flash",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.7-flashx",
      "name": "GLM-4.7-FlashX",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.7",
      "name": "GLM-4.7",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5-turbo",
      "name": "GLM-5-Turbo",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5.1",
      "name": "GLM-5.1",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5.2",
      "name": "GLM-5.2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3-Flash",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "glm-5.3-flashx-legal",
      "name": "GLM-5.3-FlashX-Legal",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "glm-5.3-flashx",
      "name": "GLM-5.3-FlashX",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "max"
      }
    },
    {
      "id": "glm-5.3",
      "name": "GLM-5.3",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5.4",
      "name": "GLM-5.4",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5",
      "name": "GLM-5",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-5v-turbo",
      "name": "GLM-5V-Turbo",
      "contextWindowSize": 202752,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen-deep-research",
      "name": "Qwen Deep Research",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 32768,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen-doc-turbo",
      "name": "Qwen Doc Turbo",
      "contextWindowSize": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "qwen3-omni-flash",
      "name": "Qwen3-Omni Flash",
      "contextWindowSize": 65536,
      "maxOutputTokens": 16384,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "amazon.nova-2-5-sonic",
      "name": "Nova 2.5 Sonic",
      "contextWindowSize": 256000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "amazon.nova-2-lite-v1:0",
      "name": "Nova 2 Lite",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "amazon.nova-2-sonic-v1:0",
      "name": "Nova 2 Sonic",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65536,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "amazon.nova-lite-v1:0",
      "name": "Nova Lite",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "amazon.nova-micro-v1:0",
      "name": "Nova Micro",
      "contextWindowSize": 128000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "amazon.nova-pro-v1:0",
      "name": "Nova Pro",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "apac.amazon.nova-lite-v1:0",
      "name": "Nova Lite (APAC)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "apac.amazon.nova-micro-v1:0",
      "name": "Nova Micro (APAC)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "apac.amazon.nova-pro-v1:0",
      "name": "Nova Pro (APAC)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ca.amazon.nova-lite-v1:0",
      "name": "Nova Lite (CA)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "eu.amazon.nova-2-lite-v1:0",
      "name": "Nova 2 Lite (EU)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "eu.amazon.nova-lite-v1:0",
      "name": "Nova Lite (EU)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "eu.amazon.nova-micro-v1:0",
      "name": "Nova Micro (EU)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "eu.amazon.nova-pro-v1:0",
      "name": "Nova Pro (EU)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "global.amazon.ergo-1.0",
      "name": "Ergo 1.0 (Global)",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "global.amazon.nova-2-lite-v1:0",
      "name": "Nova 2 Lite (Global)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "jp.amazon.nova-2-lite-v1:0",
      "name": "Nova 2 Lite (JP)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "us.amazon.ergo-1.0",
      "name": "Ergo 1.0 (US)",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": false,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "us.amazon.nova-2-lite-v1:0",
      "name": "Nova 2 Lite (US)",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 65535,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "us.amazon.nova-lite-v1:0",
      "name": "Nova Lite (US)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "us.amazon.nova-micro-v1:0",
      "name": "Nova Micro (US)",
      "contextWindowSize": 128000,
      "maxOutputTokens": 10000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "us.amazon.nova-pro-v1:0",
      "name": "Nova Pro (US)",
      "contextWindowSize": 300000,
      "maxOutputTokens": 10000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "dola-seed-2-1-turbo-260628",
      "name": "Seed 2.1 Turbo",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2-0-code-preview-260328",
      "name": "Seed 2.0 Code",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2-0-lite-260428",
      "name": "Seed 2.0 Lite",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2-0-mini-260428",
      "name": "Seed 2.0 Mini",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "seed-2-0-pro-260328",
      "name": "Seed 2.0 Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-0-lite-260428",
      "name": "Seed 2.0 Lite",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-0-mini-260428",
      "name": "Seed 2.0 Mini",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-0-pro-260215",
      "name": "Seed 2.0 Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-1-lite-260915",
      "name": "Seed 2.1 Lite",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-1-pro-260628",
      "name": "Seed 2.1 Pro",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-1-pro-260915",
      "name": "Seed 2.1 Pro",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-1-turbo-260628",
      "name": "Seed 2.1 Turbo",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-2-2-turbo-261215",
      "name": "Seed 2.2 Turbo",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "doubao-seed-character-260628",
      "name": "Seed Character",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "medium"
      }
    },
    {
      "id": "doubao-seed-evolving",
      "name": "Seed Evolving",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.5-airx",
      "name": "GLM-4.5-AirX",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.5-x",
      "name": "GLM-4.5-X",
      "contextWindowSize": 131072,
      "maxOutputTokens": 98304,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "glm-4.6v-flashx",
      "name": "GLM-4.6V-FlashX",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "qwen3-vl-30b-a3b",
      "name": "Qwen3-VL 30B-A3B",
      "contextWindowSize": 131072,
      "maxOutputTokens": 32768,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "north-mini-code-1.0",
      "name": "North Mini Code",
      "contextWindowSize": 256000,
      "maxOutputTokens": 64000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "deepseek-flash",
      "name": "DeepSeek V4.1 Flash 1214",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 393216,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gemini-pro-latest",
      "name": "Gemini Pro Latest",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 65536,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "architect.auto",
      "name": "Architect Auto",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 1048576,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-1.2-contributor",
      "name": "Muse Spark 1.2 Contributor",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "muse-spark-1.3-contributor",
      "name": "Muse Spark 1.3 Contributor",
      "contextWindowSize": 1048576,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "ministral-14b-latest",
      "name": "Ministral 3 14B (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-3b-latest",
      "name": "Ministral 3 3B (latest)",
      "contextWindowSize": 131072,
      "maxOutputTokens": 131072,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "ministral-8b-latest",
      "name": "Ministral 3 8B (latest)",
      "contextWindowSize": 262144,
      "maxOutputTokens": 262144,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "voxtral-small-2507",
      "name": "Voxtral Small",
      "contextWindowSize": 32768,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    },
    {
      "id": "chat-latest",
      "name": "Chat Latest",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-5.6",
      "name": "GPT-5.6",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-daybreak-blue-latest",
      "name": "Daybreak Blue",
      "contextWindowSize": 1050000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": true,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "gpt-daybreak-red-latest",
      "name": "Daybreak Red",
      "contextWindowSize": 400000,
      "maxOutputTokens": 128000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "minimal",
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-max-v2.0",
      "name": "Fugu Max v2",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 1000000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "fugu-ultra-20260615",
      "name": "Fugu Ultra",
      "contextWindowSize": 1000000,
      "maxOutputTokens": 1000000,
      "supportsVision": true,
      "supportsTemperature": false,
      "reasoning": {
        "style": "effort",
        "presets": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "defaultPreset": "high"
      }
    },
    {
      "id": "sarvam-105b-conversations",
      "name": "Sarvam-105B Conversations",
      "contextWindowSize": 32000,
      "maxOutputTokens": 32000,
      "supportsVision": false,
      "supportsTemperature": true,
      "reasoning": null
    }
  ],
  "image": [
    {
      "id": "lib-image-2",
      "displayName": "Lib Image",
      "provider": "lib-image",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-image-2.5-s",
      "displayName": "Lib Image 2.5 Pro",
      "provider": "nebula",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-image-2.5-f",
      "displayName": "Lib Image 2.5 Fast",
      "provider": "nebula",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-image-2.6-s",
      "displayName": "Lib Image 2.6 Pro",
      "provider": "nebula",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-image-2.6-a",
      "displayName": "Lib Image 2.6 Fast",
      "provider": "nebula",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "nebula-ultra",
      "displayName": "General image Pro",
      "provider": "nebula",
      "aliases": [
        "LibNano Pro"
      ],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "nebula-2-flash",
      "displayName": "General image V2",
      "provider": "nebula",
      "aliases": [
        "LibNano 2"
      ],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "mj-v8.2",
      "displayName": "Midjourney V8.2",
      "provider": "Midjourney",
      "aliases": [
        "Style Image V8.2"
      ],
      "allowPromptTemplates": false,
      "fixedCount": 4,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "mj-v8.1",
      "displayName": "Midjourney V8.1",
      "provider": "Midjourney",
      "aliases": [
        "Style Image V8.1"
      ],
      "allowPromptTemplates": false,
      "fixedCount": 4,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "mj-v7",
      "displayName": "Midjourney V7",
      "provider": "Midjourney",
      "aliases": [
        "Style Image V7"
      ],
      "allowPromptTemplates": false,
      "fixedCount": 4,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "mj-niji7",
      "displayName": "Midjourney Niji7",
      "provider": "Midjourney",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 4,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "doubao-seedream-5-0-pro",
      "displayName": "Seedream 5.0 Pro",
      "provider": "seedream",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "doubao-seedream-5-5",
      "displayName": "Seedream 5.5",
      "provider": "seedream",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "minimax-h3-image",
      "displayName": "MiniMax H3 Image",
      "provider": "minimax",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "minimax-h3-image-hs",
      "displayName": "MiniMax H3 Image Highspeed",
      "provider": "minimax",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "kling-image-4.0",
      "displayName": "Kling Image 4.0",
      "provider": "Kling",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "mj-niji8",
      "displayName": "Style Image Niji 8",
      "provider": "Midjourney",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "nebula-3",
      "displayName": "General Image V3",
      "provider": "nebula",
      "aliases": [],
      "allowPromptTemplates": true,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-inspire-image2",
      "displayName": "Lib Image M2",
      "provider": "Lib",
      "aliases": [],
      "allowPromptTemplates": false,
      "fixedCount": 0,
      "ratios": [
        "1:1",
        "3:4",
        "4:3",
        "16:9",
        "9:16",
        "2:3",
        "3:2"
      ],
      "sizes": [
        "1024",
        "1536",
        "2048"
      ],
      "paramsSource": "generic"
    }
  ],
  "video": [
    {
      "id": "seedance2.0",
      "displayName": "Seedance 2.0",
      "provider": "seedance2.0",
      "aliases": [
        "seedance2"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "seedance2.0-fast",
      "displayName": "Seedance 2.0 Fast",
      "provider": "seedance2.0",
      "aliases": [
        "seedance2fast"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "star-video2-mini",
      "displayName": "Seedance 2.0 Mini",
      "provider": "star",
      "aliases": [
        "seedance2.0mini",
        "seedance2mini",
        "starvideo2.0mini"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "star-video2.5",
      "displayName": "Seedance 2.5",
      "provider": "star",
      "aliases": ["seedance2.5", "seedance25"],
      "durations": [4, 10, 30],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": SEEDANCE_CAPABILITIES
    },
    {
      "id": "star-video2.5-draft",
      "displayName": "Seedance 2.5 Draft",
      "provider": "star",
      "aliases": ["seedance2.5draft", "seedance25draft"],
      "durations": [4, 10, 30],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": SEEDANCE_CAPABILITIES
    },
    {
      "id": "star-video2.5-flash",
      "displayName": "Seedance 2.5 Flash",
      "provider": "star",
      "aliases": ["seedance2.5flash", "seedance25flash"],
      "durations": [4, 10, 30],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": SEEDANCE_FLASH_CAPABILITIES
    },
    {
      "id": "star-video2.6",
      "displayName": "Seedance 2.6",
      "provider": "star",
      "aliases": ["seedance2.6", "seedance26"],
      "durations": [4, 10, 30],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": SEEDANCE_26_CAPABILITIES
    },
    {
      "id": "star-video2.6-flash",
      "displayName": "Seedance 2.6 Flash",
      "provider": "star",
      "aliases": ["seedance2.6flash", "seedance26flash"],
      "durations": [4, 10, 30],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": SEEDANCE_FLASH_CAPABILITIES
    },
    {
      "id": "kling-v3-omni",
      "displayName": "可灵 3.0 Omni",
      "provider": "kling",
      "aliases": [
        "klingo3"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "kling-video-o3",
      "displayName": "可灵 3.0",
      "provider": "kling",
      "aliases": [
        "kling3.0"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "kling-v4",
      "displayName": "可灵 4.0",
      "provider": "kling",
      "aliases": [
        "kling4.0",
        "kling4",
        "klingv4.0",
        "可灵4.0",
        "可灵4"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "kling-v4-5",
      "displayName": "可灵 4.5",
      "provider": "kling",
      "aliases": ["kling4.5preview", "kling4.5", "kling45", "klingv4.5", "klingv45preview", "kling45preview", "可灵4.5preview", "可灵4.5", "可灵45"],
      "durations": [3, 10, 45],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": KLING_CAPABILITIES
    },
    {
      "id": "MiniMax-Hailuo-H3",
      "displayName": "海螺 H3",
      "provider": "MiniMax",
      "aliases": [
        "minimaxh3"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "wanx3.0",
      "displayName": "万相 3.0",
      "provider": "wanx3.0",
      "aliases": [
        "wan3.0",
        "wan3",
        "wanx3"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "wanx3.0-prime",
      "displayName": "万相 3.0 Prime",
      "provider": "wanx3.0",
      "aliases": [
        "wan3.0prime",
        "wan3prime",
        "wanx3prime"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "magi-2",
      "displayName": "Magi 2",
      "provider": "magi",
      "aliases": [],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "happywan",
      "displayName": "HappyWan",
      "provider": "happywan",
      "aliases": [],
      "durations": [2, 10, 45],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": HAPPYWAN_CAPABILITIES
    },
    {
      "id": "happywan-prime",
      "displayName": "HappyWan Prime",
      "provider": "happywan",
      "aliases": [],
      "durations": [2, 10, 45],
      "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      "paramsSource": "official",
      "capabilities": HAPPYWAN_PRIME_CAPABILITIES
    },
    {
      "id": "pixverse-v7",
      "displayName": "PixVerse V7",
      "provider": "pixverse",
      "aliases": [
        "pixverse7"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    },
    {
      "id": "lib-inspire-video2",
      "displayName": "Lib Video M2",
      "provider": "lib",
      "aliases": [
        "libvideom2"
      ],
      "durations": [
        5,
        10
      ],
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "paramsSource": "generic"
    }
  ],
  "audio": [
    {
      "id": "seed-audio-1.0",
      "displayName": "Seed Audio",
      "provider": "seed-audio",
      "kinds": [
        "tts",
        "music",
        "sfx"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    },
    {
      "id": "seed-audio-1.5",
      "displayName": "Seed Audio 1.5",
      "provider": "seed-audio",
      "kinds": [
        "tts",
        "music",
        "sfx"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    },
    {
      "id": "mureka-8",
      "displayName": "Mureka V8",
      "provider": "mureka",
      "kinds": [
        "music"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    },
    {
      "id": "mureka-9.5",
      "displayName": "Mureka V9.5",
      "provider": "mureka",
      "kinds": [
        "music"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    },
    {
      "id": "ace-music",
      "displayName": "ACE Music v1",
      "provider": "acemusic",
      "kinds": [
        "music"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    },
    {
      "id": "ace-music-1.1-preview",
      "displayName": "ACE Music 1.1 Preview",
      "provider": "acemusic",
      "kinds": [
        "music"
      ],
      "durations": [
        15,
        30,
        60,
        120
      ]
    }
  ]
} as const;
