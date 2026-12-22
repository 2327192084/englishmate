/**
 * AI 字幕生成（云端转写 / 本机 Whisper）的纯逻辑与配置存取。
 *
 * 设计取舍：
 * - 不引入任何后端：云端走用户自己填的 OpenAI 兼容 `/audio/transcriptions` 接口，
 *   请求由主进程发（绕开 CORS，且 API Key 不进入页面网络层）；
 * - 本机 Whisper 作为「没有 Key / 不想上传音频」的备选，由用户在弹窗里一键安装引擎与模型；
 * - 配置放在 localStorage（`englishmate.ai.config`），API Key 不写入导出的学习数据备份。
 *
 * 本文件禁止依赖 React/DOM 渲染（`localStorage` 已做存在性保护，可在 Node 测试环境下加载）。
 */
import type { MediaCue } from '@/types';
import { transcriptToCues } from '@/lib/transcript';

export type AiRoute = 'cloud' | 'local';
/** 偏好：auto = 云端已配置就用云端，否则已安装本机 Whisper 就用本机 */
export type AiRoutePreference = 'auto' | 'cloud' | 'local';
export type LocalWhisperModel = 'tiny.en' | 'base.en' | 'small.en';

export interface AiCloudConfig {
  /** 服务商预设 id（自定义时为 'custom'）；仅用于界面展示与预设回填 */
  provider: string;
  /** OpenAI 兼容接口根地址，如 https://api.openai.com/v1 */
  baseUrl: string;
  /** API Key（只保存在本机 localStorage） */
  apiKey: string;
  /** 转写模型名，如 whisper-1 / whisper-large-v3-turbo */
  transcribeModel: string;
  /** 转写语言：en 固定英文；空字符串 = 自动检测 */
  language: string;
}

export interface AiLocalConfig {
  model: LocalWhisperModel;
}

/**
 * 文本助手（聊天模型）：不能听音频，但可以读取抓到的网页文字，
 * 帮用户从网页里找文字稿 / 整理粘贴的文字稿（「在线获取字幕」的兜底）。
 * 与云端转写分开配置、分开保存 Key（同一家服务商也可复用，但各自填更清楚）。
 */
export interface AiAssistantConfig {
  /** 是否允许在线查找字幕时自动请文本助手帮忙 */
  enabled: boolean;
  /** 服务商预设 id（自定义时为 'custom'） */
  provider: string;
  /** OpenAI 兼容 Chat Completions 接口根地址，如 https://api.deepseek.com/v1 */
  baseUrl: string;
  /** API Key（只保存在本机 localStorage，不进备份） */
  apiKey: string;
  /** 聊天模型名，如 deepseek-chat / qwen-plus / glm-4-flash */
  model: string;
}

export interface AiConfig {
  route: AiRoutePreference;
  cloud: AiCloudConfig;
  local: AiLocalConfig;
  assistant: AiAssistantConfig;
}

export const AI_CONFIG_KEY = 'englishmate.ai.config';

export const DEFAULT_AI_CONFIG: AiConfig = {
  route: 'auto',
  cloud: {
    provider: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    transcribeModel: 'FunAudioLLM/SenseVoiceSmall',
    language: 'en',
  },
  local: { model: 'base.en' },
  assistant: {
    enabled: true,
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
  },
};

/** 本机 Whisper 模型清单（大小取自 HuggingFace ggerganov/whisper.cpp 的 ggml-*.en.bin） */
export const LOCAL_WHISPER_MODELS: Record<
  LocalWhisperModel,
  { label: string; fileName: string; sizeBytes: number; hint: string }
> = {
  'tiny.en': {
    label: 'tiny.en',
    fileName: 'ggml-tiny.en.bin',
    sizeBytes: 77_704_715,
    hint: '约 74MB · 最快，适合快速试听 / 低配电脑',
  },
  'base.en': {
    label: 'base.en',
    fileName: 'ggml-base.en.bin',
    sizeBytes: 147_951_465,
    hint: '约 141MB · 均衡（推荐）',
  },
  'small.en': {
    label: 'small.en',
    fileName: 'ggml-small.en.bin',
    sizeBytes: 487_601_967,
    hint: '约 465MB · 更准但更慢',
  },
};

export const LOCAL_WHISPER_MODEL_IDS: LocalWhisperModel[] = ['tiny.en', 'base.en', 'small.en'];

/**
 * 云端转写服务商预设（参考 OpenLeaner 的做法：常见服务商做成预设，选中即填好地址与模型；
 * 「自定义」保留完全自由填写，覆盖中转站、私有部署等任何 OpenAI 兼容端点）。
 *
 * 这些服务商都提供 OpenAI 兼容的 `POST {baseUrl}/audio/transcriptions`。
 * 排序按「国内可用性 + 常见度」，不是字母序。
 */
export type CloudProviderGroup = 'cn' | 'intl' | 'custom';

export const CLOUD_PROVIDER_GROUPS: { id: CloudProviderGroup; label: string; hint: string }[] = [
  { id: 'cn', label: '国内直连（推荐）', hint: '国内网络可直接访问，注册后拿到 Key 即可用' },
  { id: 'intl', label: '海外服务商', hint: '国内直连通常需要代理，适合已有 Key 的用户' },
  { id: 'custom', label: '其他', hint: '任何 OpenAI 兼容端点都填在这里' },
];

export interface CloudProviderPreset {
  /** 稳定 id（存进 AiCloudConfig.provider） */
  id: string;
  /** 界面显示名 */
  name: string;
  /** 分组：国内直连 / 海外 / 自定义 */
  group: CloudProviderGroup;
  /** 一句话说明，帮用户判断该选哪个 */
  note: string;
  /** 接口根地址（不含 /audio/transcriptions） */
  baseUrl: string;
  /** 默认转写模型 */
  defaultModel: string;
  /** 常用模型候选（界面做成可点的下拉建议） */
  models: string[];
  /** 怎么拿 Key 的指引 */
  keyHint?: string;
}

/** 「自定义 / 中转站」预设的 id：选它时不覆盖用户已填的地址与模型 */
export const CUSTOM_PROVIDER_ID = 'custom';

/**
 * 说明：AI 字幕需要的是「语音识别（ASR）模型」，不是聊天模型。
 * DeepSeek、Kimi、通义千问聊天版等国产大模型没有公开的 OpenAI 兼容
 * `/audio/transcriptions` 接口，所以不在这里；国产里可直接用于转写的
 * 主要是硅基流动的 SenseVoice，以及国内可访问的聚合平台（302.AI / AiHubMix）。
 */
export const CLOUD_PROVIDERS: CloudProviderPreset[] = [
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    group: 'cn',
    note: '国产语音识别 SenseVoice，国内直连、便宜，注册送额度。',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'FunAudioLLM/SenseVoiceSmall',
    models: ['FunAudioLLM/SenseVoiceSmall'],
    keyHint: '在 cloud.siliconflow.cn 的「API 密钥」页面创建。',
  },
  {
    id: '302ai',
    name: '302.AI',
    group: 'cn',
    note: '国内聚合平台，可调用 Whisper，国内可用。',
    baseUrl: 'https://api.302.ai/v1',
    defaultModel: 'whisper-1',
    models: ['whisper-1', 'whisper-large-v3', 'gpt-4o-transcribe'],
    keyHint: '在 302.ai 控制台创建 API Key。',
  },
  {
    id: 'aihubmix',
    name: 'AiHubMix',
    group: 'cn',
    note: '聚合平台，可调用 Whisper，国内无需自备代理。',
    baseUrl: 'https://aihubmix.com/v1',
    defaultModel: 'whisper-1',
    models: ['whisper-1', 'gpt-4o-transcribe'],
    keyHint: '在 aihubmix.com 的 API Key 页面创建。',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    group: 'intl',
    note: '官方 Whisper / GPT-4o 转写；国内直连通常不通，一般需自备代理。',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'whisper-1',
    models: ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'],
    keyHint: '在 platform.openai.com 的 API keys 页面创建，形如 sk- 开头。',
  },
  {
    id: 'groq',
    name: 'Groq',
    group: 'intl',
    note: '速度极快、有免费额度，Whisper 系列托管。',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'whisper-large-v3-turbo',
    models: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    keyHint: '在 console.groq.com 的 API Keys 页面创建。',
  },
  {
    id: 'together',
    name: 'Together AI',
    group: 'intl',
    note: 'Whisper 系列托管，按量计费。',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'whisper-large-v3-turbo',
    models: ['whisper-large-v3-turbo', 'whisper-large-v3', 'distil-whisper-large-v3-en'],
    keyHint: '在 api.together.ai 的 Settings → API Keys 页面创建。',
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    group: 'intl',
    note: 'Whisper v3 系列托管，速度较快。',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    defaultModel: 'whisper-v3-large-turbo',
    models: ['whisper-v3-large-turbo', 'whisper-v3-large', 'whisper-v3-turbo'],
    keyHint: '在 fireworks.ai 的 API Keys 页面创建。',
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    group: 'intl',
    note: 'Whisper 系列托管，价格便宜。',
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    defaultModel: 'openai/whisper-large-v3-turbo',
    models: ['openai/whisper-large-v3-turbo', 'openai/whisper-large-v3'],
    keyHint: '在 deepinfra.com 的 API Tokens 页面创建。',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    group: 'intl',
    note: 'Voxtral 语音模型，支持转写与语言识别。',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'voxtral-mini-latest',
    models: ['voxtral-mini-latest'],
    keyHint: '在 console.mistral.ai 的 API Keys 页面创建。',
  },
  {
    id: CUSTOM_PROVIDER_ID,
    name: '自定义 / 中转站',
    group: 'custom',
    note: '任何 OpenAI 兼容的 POST /audio/transcriptions 端点都能填，例如中转站、私有部署、或其它国产语音识别服务。',
    baseUrl: '',
    defaultModel: '',
    models: [],
    keyHint: '地址填到 /v1 为止即可，不要带 /audio/transcriptions。',
  },
];

/**
 * 文本助手（聊天模型）服务商预设：用于「在线获取字幕」时帮用户分析网页、提取文字稿。
 * 这些都是 OpenAI 兼容的 `POST {baseUrl}/chat/completions` 端点，按国内可用性排序。
 * 聊天模型不能听音频，所以不会出现在上面的 ASR 列表里；两套配置互不影响。
 */
export const ASSISTANT_PROVIDERS: CloudProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    group: 'cn',
    note: '国产、便宜、中文理解好，推荐用于从网页里提取文字稿。',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: '在 platform.deepseek.com 的「API keys」页面创建。',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    group: 'cn',
    note: '国产聚合，和云端转写同一家 Key；有较多免费/低价聊天模型。',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    models: ['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3'],
    keyHint: '与云端转写的硅基流动 Key 相同。',
  },
  {
    id: 'qwen',
    name: '通义千问 DashScope',
    group: 'cn',
    note: '阿里云百炼，国产直连，模型稳定。',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
    keyHint: '在百炼控制台的 API-KEY 页面创建。',
  },
  {
    id: 'kimi',
    name: 'Kimi 月之暗面',
    group: 'cn',
    note: '长上下文，适合处理很长的网页文字。',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    keyHint: '在 platform.moonshot.cn 的 API Key 页面创建。',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    group: 'cn',
    note: '国产直连，GLM-4-Flash 价格很低。',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'],
    keyHint: '在 open.bigmodel.cn 的「API 密钥」页面创建。',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    group: 'intl',
    note: 'GPT-4o mini 等聊天模型；国内直连通常需要代理。',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
  },
  {
    id: 'groq',
    name: 'Groq',
    group: 'intl',
    note: '速度快、有免费额度。',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    group: 'intl',
    note: '一个 Key 调多家聊天模型。',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    models: ['openai/gpt-4o-mini', 'deepseek/deepseek-chat', 'qwen/qwen-2.5-72b-instruct'],
  },
  {
    id: CUSTOM_PROVIDER_ID,
    name: '自定义 / 中转站',
    group: 'custom',
    note: '任何 OpenAI 兼容的 POST /chat/completions 端点都能填。',
    baseUrl: '',
    defaultModel: '',
    models: [],
    keyHint: '地址填到 /v1 为止即可，不要带 /chat/completions。',
  },
];

export function findAssistantProvider(id: string | undefined | null): CloudProviderPreset | undefined {
  return ASSISTANT_PROVIDERS.find((p) => p.id === id);
}

/** 文本助手服务商显示名（自定义 / 未匹配时截取域名） */
export function assistantProviderLabel(assistant: { provider?: string; baseUrl?: string }): string {
  const preset = findAssistantProvider(assistant.provider);
  if (preset && preset.id !== CUSTOM_PROVIDER_ID) return preset.name;
  let host = '';
  try {
    host = new URL(assistant.baseUrl ?? '').hostname.replace(/^www\./i, '');
  } catch {
    host = '';
  }
  if (host) return `自定义 · ${host}`;
  return '自定义端点';
}

export function assistantEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/i, '');
  return `${base}/chat/completions`;
}

/** 文本助手是否可用（开了开关 + 地址 / Key / 模型都填了） */
export function isAssistantConfigured(cfg: Pick<AiConfig, 'assistant'>): boolean {
  const a = cfg.assistant;
  if (!a || !a.enabled) return false;
  return Boolean(a.baseUrl && a.apiKey && a.model && isValidBaseUrl(a.baseUrl));
}

export interface AssistantMessage {
  role: 'system' | 'user';
  content: string;
}

/**
 * 构造「让助手从网页文字里找文字稿」的提示词。
 * 输出要求严格 JSON：{"transcript": "...", "transcriptUrl": "..."}，
 * transcript 为空时表示没找到；transcriptUrl 是页面里可能藏着文字稿的链接。
 */
export function buildAssistantMessages(input: {
  pageUrl?: string;
  pageTitle?: string;
  links?: string[];
  pageText: string;
}): AssistantMessage[] {
  const MAX = 18000;
  const text = (input.pageText || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX);
  const links = (input.links || []).filter(Boolean).slice(0, 20);
  const sys = [
    'You are a transcript extractor for a language-learning app.',
    'The user gives you the readable text of a web page (a podcast / video episode page or a transcript page) and maybe candidate links.',
    'Your job: return the verbatim transcript (the spoken words of the episode) if it exists on the page or at a link.',
    'Rules:',
    '1. Never summarize, translate or rewrite. Copy the transcript text verbatim, keeping speaker labels like "HOST:" and paragraph breaks.',
    '2. If the page only contains an episode description / show notes / ads, and there is no full transcript, set transcript to "".',
    '3. If a candidate link clearly points to a transcript page (path/text contains transcript, 文字稿, 字幕), put that absolute URL into transcriptUrl.',
    '4. Respond with STRICT JSON only, no markdown fences: {"transcript": "...", "transcriptUrl": "..."}',
    '5. Use "" for missing fields.',
  ].join('\n');
  const parts: string[] = [];
  if (input.pageUrl) parts.push(`Page URL: ${input.pageUrl}`);
  if (input.pageTitle) parts.push(`Page title: ${input.pageTitle}`);
  if (links.length) parts.push(`Candidate links:\n${links.map((u) => `- ${u}`).join('\n')}`);
  parts.push(`Page text:\n${text || '(empty)'}`);
  return [
    { role: 'system', content: sys },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

export interface AssistantExtraction {
  transcript: string;
  transcriptUrl: string;
}

/** 解析助手返回的 JSON（容忍 markdown 代码块、前后废话、字段名大小写差异） */
export function parseAssistantExtraction(raw: string): AssistantExtraction {
  let s = String(raw || '').trim();
  if (!s) return { transcript: '', transcriptUrl: '' };
  // 去掉 ```json ... ``` 围栏
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) s = fence[1].trim();
  let obj: Record<string, unknown> | null = null;
  const tryParse = (candidate: string) => {
    try {
      const v = JSON.parse(candidate);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  obj = tryParse(s);
  if (!obj) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) obj = tryParse(s.slice(start, end + 1));
  }
  if (!obj) {
    // 没按 JSON 返回：把整段文本当文字稿，但太像解释/拒绝的短回复视为空
    const looksLikeRefusal = /^(sorry|i (cannot|can't|am unable)|抱歉|我无法|无法提取|没有找到|未找到|该页面没有)/i.test(s);
    const words = s.split(/\s+/).filter(Boolean).length;
    if (!looksLikeRefusal && words >= 30) return { transcript: s, transcriptUrl: '' };
    return { transcript: '', transcriptUrl: '' };
  }
  const pick = (keys: string[]): string => {
    for (const k of Object.keys(obj!)) {
      if (keys.some((want) => want.toLowerCase() === k.toLowerCase())) {
        const v = obj![k];
        if (typeof v === 'string') return v;
      }
    }
    return '';
  };
  let transcript = pick(['transcript', 'text', 'content', 'body']);
  // 个别模型会把 transcript 写成字符串数组（按段）
  const rawT = obj.transcript;
  if (Array.isArray(rawT)) {
    transcript = rawT.filter((x) => typeof x === 'string').join('\n\n');
  }
  transcript = transcript.replace(/^```[\s\S]*?\n/, '').replace(/```$/, '').trim();
  // 文字稿被模型包成 JSON 字符串时再解一层
  if (/^"\s*[\s\S]*"$/.test(transcript)) {
    try {
      const inner = JSON.parse(transcript);
      if (typeof inner === 'string') transcript = inner.trim();
    } catch {
      /* ignore */
    }
  }
  const turl = pick(['transcriptUrl', 'transcript_url', 'url', 'link']).trim();
  // 可能是相对地址（/transcripts/xxx），由调用方用 resolveAssistantUrl 补全
  return { transcript, transcriptUrl: turl };
}

/** 把模型可能返回的相对 transcriptUrl 补全成绝对地址 */
export function resolveAssistantUrl(url: string, basePageUrl?: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (basePageUrl && u.startsWith('/')) {
    try {
      return new URL(u, basePageUrl).toString();
    } catch {
      return '';
    }
  }
  return '';
}

export function findCloudProvider(id: string | undefined | null): CloudProviderPreset | undefined {
  if (!id) return undefined;
  return CLOUD_PROVIDERS.find((p) => p.id === id);
}

/** 根据 Base URL 推断对应预设（用于旧配置/手工粘贴地址后回显服务商名） */
export function detectCloudProvider(baseUrl: string): CloudProviderPreset | undefined {
  const raw = normalizeBaseUrl(baseUrl).toLowerCase();
  if (!raw) return undefined;
  for (const p of CLOUD_PROVIDERS) {
    if (p.baseUrl && raw === normalizeBaseUrl(p.baseUrl).toLowerCase()) return p;
  }
  // 没完全相等时按 host + 路径前缀再找一遍（例如地址多了 /openai 后缀）
  let host = '';
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  for (const p of CLOUD_PROVIDERS) {
    if (!p.baseUrl) continue;
    try {
      const ph = new URL(p.baseUrl).hostname.toLowerCase();
      if (ph === host && raw.startsWith(normalizeBaseUrl(p.baseUrl).toLowerCase())) return p;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/** 云端配置的展示名：优先预设名，其次按地址推断，最后「云端 API」 */
export function cloudProviderLabel(cloud: { provider?: string; baseUrl?: string }): string {
  const p = findCloudProvider(cloud?.provider);
  if (p) return p.name;
  const byUrl = detectCloudProvider(cloud?.baseUrl ?? '');
  if (byUrl) return byUrl.name;
  return '自定义端点';
}

/** 把 API Key 脱敏成 sk-…4821 形式（只留前缀与末 4 位，便于确认用的是哪把 Key） */
export function maskApiKey(key: string): string {
  const s = String(key ?? '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}…${s.slice(-2)}`;
  const hasPrefix = /^sk-/i.test(s);
  return `${hasPrefix ? s.slice(0, 3) : s.slice(0, 2)}…${s.slice(-4)}`;
}

/** 进度阶段 → 中文文案（主进程 ai-progress 事件的 stage 字段） */
export const AI_STAGE_LABELS: Record<string, string> = {
  download: '下载远程音频…',
  'download-engine': '下载 Whisper 引擎…',
  'download-model': '下载 Whisper 模型…',
  extract: '提取音频…',
  compress: '压缩音频…',
  upload: '上传并转写中…',
  transcribe: '本机转写中…',
  done: '完成',
};

export function describeAiStage(stage: string, percent?: number): string {
  const label = AI_STAGE_LABELS[stage] ?? stage;
  if (percent !== undefined && Number.isFinite(percent) && stage !== 'done') {
    return `${label} ${Math.round(Math.max(0, Math.min(100, percent)))}%`;
  }
  return label;
}

/** 把用户填的 Base URL 规范化：去空白、去尾部斜杠、去误粘贴的 `/audio/transcriptions` 后缀 */
export function normalizeBaseUrl(raw: string): string {
  let s = String(raw ?? '').trim();
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/audio\/transcriptions$/i, '');
  s = s.replace(/\/+$/, '');
  return s;
}

/** 判断一个地址是否是合法的 http/https 根地址 */
export function isValidBaseUrl(raw: string): boolean {
  const s = normalizeBaseUrl(raw);
  if (!/^https?:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** Base URL → 转写接口地址 */
export function transcriptionEndpoint(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/audio/transcriptions`;
}

export function isCloudConfigured(cfg: AiConfig): boolean {
  return (
    isValidBaseUrl(cfg.cloud.baseUrl) &&
    cfg.cloud.apiKey.trim().length > 0 &&
    cfg.cloud.transcribeModel.trim().length > 0
  );
}

export function isLocalModel(value: unknown): value is LocalWhisperModel {
  return value === 'tiny.en' || value === 'base.en' || value === 'small.en';
}

/**
 * 选择本次转写走哪条路。
 * auto：云端已配置 → 云端；否则本机已安装 → 本机；都没有返回 null（需要用户先配置/安装）。
 */
export function pickAiRoute(cfg: AiConfig, localInstalled: boolean): AiRoute | null {
  if (cfg.route === 'cloud') return isCloudConfigured(cfg) ? 'cloud' : null;
  if (cfg.route === 'local') return localInstalled ? 'local' : null;
  if (isCloudConfigured(cfg)) return 'cloud';
  if (localInstalled) return 'local';
  return null;
}

/** 云端/本机未就绪时的下一步提示 */
export function routeRequirementHint(cfg: AiConfig, localInstalled: boolean, route: AiRoute): string | null {
  if (route === 'cloud' && !isCloudConfigured(cfg)) {
    return '请先填写云端接口的 Base URL、API Key 和模型名（Key 只保存在本机）';
  }
  if (route === 'local' && !localInstalled) {
    return '本机 Whisper 还没安装：点下面的「一键安装 Whisper」会自动下载引擎和模型';
  }
  return null;
}

function coerceConfig(raw: unknown): AiConfig {
  const out: AiConfig = {
    route: DEFAULT_AI_CONFIG.route,
    cloud: { ...DEFAULT_AI_CONFIG.cloud },
    local: { ...DEFAULT_AI_CONFIG.local },
    assistant: { ...DEFAULT_AI_CONFIG.assistant },
  };
  if (!raw || typeof raw !== 'object') return out;
  const obj = raw as Record<string, unknown>;
  if (obj.route === 'auto' || obj.route === 'cloud' || obj.route === 'local') out.route = obj.route;
  const cloud = obj.cloud;
  if (cloud && typeof cloud === 'object') {
    const c = cloud as Record<string, unknown>;
    if (typeof c.provider === 'string' && c.provider.trim()) out.cloud.provider = c.provider.trim();
    if (typeof c.baseUrl === 'string' && c.baseUrl.trim()) out.cloud.baseUrl = normalizeBaseUrl(c.baseUrl);
    if (typeof c.apiKey === 'string') out.cloud.apiKey = c.apiKey.trim();
    if (typeof c.transcribeModel === 'string' && c.transcribeModel.trim()) {
      out.cloud.transcribeModel = c.transcribeModel.trim();
    }
    if (typeof c.language === 'string') out.cloud.language = c.language.trim();
  }
  // 旧配置没有 provider 字段：按地址推断一个，推断不出就保持默认/自定义
  if (!findCloudProvider(out.cloud.provider)) {
    const detected = detectCloudProvider(out.cloud.baseUrl);
    out.cloud.provider = detected ? detected.id : CUSTOM_PROVIDER_ID;
  }
  const local = obj.local;
  if (local && typeof local === 'object') {
    const l = local as Record<string, unknown>;
    if (isLocalModel(l.model)) out.local.model = l.model;
  }
  if (!isLocalModel(out.local.model)) out.local.model = DEFAULT_AI_CONFIG.local.model;
  const assistant = obj.assistant;
  if (assistant && typeof assistant === 'object') {
    const a = assistant as Record<string, unknown>;
    if (typeof a.enabled === 'boolean') out.assistant.enabled = a.enabled;
    if (typeof a.provider === 'string' && a.provider.trim()) out.assistant.provider = a.provider.trim();
    if (typeof a.baseUrl === 'string' && a.baseUrl.trim()) out.assistant.baseUrl = normalizeBaseUrl(a.baseUrl);
    if (typeof a.apiKey === 'string') out.assistant.apiKey = a.apiKey.trim();
    if (typeof a.model === 'string' && a.model.trim()) out.assistant.model = a.model.trim();
  }
  if (!findAssistantProvider(out.assistant.provider)) out.assistant.provider = CUSTOM_PROVIDER_ID;
  return out;
}

/** 读取配置（无 localStorage / 损坏时回退默认值） */
export function loadAiConfig(): AiConfig {
  try {
    if (typeof localStorage === 'undefined') return coerceConfig(null);
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (!raw) return coerceConfig(null);
    return coerceConfig(JSON.parse(raw));
  } catch {
    return coerceConfig(null);
  }
}

/** 保存配置（写失败静默，不影响转写本身） */
export function saveAiConfig(cfg: AiConfig): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const safe = coerceConfig(cfg);
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(safe));
  } catch {
    /* ignore quota / privacy mode */
  }
}

/** 根据 HTTP 状态码给出可操作的中文错误说明（kind='chat' 时文案针对文本助手，不提示改用 Whisper） */
export function describeHttpError(status: number, detail?: string, kind: 'asr' | 'chat' = 'asr'): string {
  const tail = detail ? `：${detail.slice(0, 180)}` : '';
  const fallback = kind === 'chat' ? '请稍后再试，或在设置里更换文本助手模型' : '可改用本机 Whisper 转写';
  if (status === 400) return `请求被拒绝（400），可能是模型名或参数不被支持${tail}`;
  if (status === 401 || status === 403) return `API Key 无效或没有权限（${status}），请检查设置${tail}`;
  if (status === 404) return `接口地址或模型名不对（404），请检查 Base URL 是否包含 /v1${tail}`;
  if (status === 413) return `请求内容超过服务商大小上限（413），${kind === 'chat' ? '网页内容太长，请换一个页面或改用粘贴文字稿' : '可改用本机 Whisper 转写'}${tail}`;
  if (status === 429) return `请求太频繁或额度不足（429），${fallback}${tail}`;
  if (status >= 500) return `云端服务暂时不可用（${status}），${fallback}${tail}`;
  return `${kind === 'chat' ? 'AI 助手请求' : '云端请求'}失败（${status}）${tail}`;
}

/* ---------- 转写结果解析 ---------- */

export interface ParsedTranscription {
  cues: MediaCue[];
  text: string;
  language?: string;
  /** 是否没有逐句时间戳（由纯文本按词数估算） */
  estimated: boolean;
}

interface RawSegment {
  start?: unknown;
  end?: unknown;
  text?: unknown;
  /** whisper.cpp JSON: { timestamps: { from, to } }（"HH:MM:SS,mmm"） */
  timestamps?: { from?: unknown; to?: unknown };
  /** whisper.cpp JSON: { offsets: { from, to } }（毫秒） */
  offsets?: { from?: unknown; to?: unknown };
}

/** 解析 whisper.cpp 的时间字符串（"HH:MM:SS,mmm" / "MM:SS.mmm" / 秒数）→ 秒；失败返回 null */
export function parseWhisperTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  let m = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s);
  if (m) {
    const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000;
  }
  m = /^(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s);
  if (m) {
    const ms = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
    return Number(m[1]) * 60 + Number(m[2]) + ms / 1000;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function cleanText(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

/**
 * 把带时间戳的段整理成 cue：去空段、保证递增不重叠、最短 0.2 秒。
 * 时间单位：秒。
 */
export function normalizeSegments(
  segments: { start: number; end: number; text: string }[],
): MediaCue[] {
  const sorted = segments
    .filter((s) => s.text.trim().length > 0 && Number.isFinite(s.start) && Number.isFinite(s.end))
    .map((s) => ({
      start: Math.max(0, Math.round(s.start * 100) / 100),
      end: Math.round(s.end * 100) / 100,
      text: s.text.replace(/\s+/g, ' ').trim(),
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out: MediaCue[] = [];
  let prevEnd = 0;
  for (const s of sorted) {
    let start = s.start;
    let end = Math.max(s.end, start + 0.2);
    if (start < prevEnd) start = prevEnd;
    if (end <= start) end = Math.round((start + 0.2) * 100) / 100;
    out.push({ start, end, text: s.text });
    prevEnd = end;
  }
  return out;
}

/**
 * 解析云端（OpenAI 兼容 verbose_json）或本机 whisper.cpp JSON / 纯文本结果。
 * raw 可以是解析后的 JSON 对象，也可以是纯文本字符串。
 */
export function parseTranscriptionResult(
  raw: unknown,
  durationSec?: number,
): { ok: true; result: ParsedTranscription } | { ok: false; error: string } {
  // 1) 纯文本字符串（个别服务只回文本）
  if (typeof raw === 'string') {
    return parsePlainText(raw, durationSec);
  }
  if (!raw || typeof raw !== 'object') return { ok: false, error: '转写服务返回了空结果' };
  const obj = raw as Record<string, unknown>;
  const language = typeof obj.language === 'string' && obj.language ? obj.language : undefined;

  // 2) OpenAI 兼容 verbose_json：{ text, segments: [{ start, end, text }] }
  const segments = Array.isArray(obj.segments) ? (obj.segments as RawSegment[]) : null;
  if (segments && segments.length > 0) {
    const mapped: { start: number; end: number; text: string }[] = [];
    for (const seg of segments) {
      const start = toNum(seg.start);
      const end = toNum(seg.end);
      const text = cleanText(seg.text);
      if (start === null || end === null || !text) continue;
      mapped.push({ start, end, text });
    }
    const cues = normalizeSegments(mapped);
    if (cues.length > 0) {
      return {
        ok: true,
        result: { cues, text: cues.map((c) => c.text).join(' '), language, estimated: false },
      };
    }
  }

  // 3) whisper.cpp JSON：{ transcription: [{ offsets: { from, to } (ms), text }], result: { language } }
  const transcription = Array.isArray(obj.transcription) ? (obj.transcription as RawSegment[]) : null;
  if (transcription && transcription.length > 0) {
    const mapped: { start: number; end: number; text: string }[] = [];
    for (const seg of transcription) {
      const text = cleanText(seg.text);
      let start: number | null = null;
      let end: number | null = null;
      const offFrom = toNum(seg.offsets?.from);
      const offTo = toNum(seg.offsets?.to);
      if (offFrom !== null && offTo !== null) {
        start = offFrom / 1000;
        end = offTo / 1000;
      } else {
        start = parseWhisperTimestamp(seg.timestamps?.from);
        end = parseWhisperTimestamp(seg.timestamps?.to);
      }
      if (start === null || end === null || !text) continue;
      mapped.push({ start, end, text });
    }
    const cues = normalizeSegments(mapped);
    if (cues.length > 0) {
      const res = obj.result as Record<string, unknown> | undefined;
      const lang = language ?? (typeof res?.language === 'string' ? res.language : undefined);
      return {
        ok: true,
        result: { cues, text: cues.map((c) => c.text).join(' '), language: lang, estimated: false },
      };
    }
  }

  // 4) 只有 text 字段：按词数估算时间轴
  if (typeof obj.text === 'string' && obj.text.trim()) {
    const r = parsePlainText(obj.text, durationSec);
    if (r.ok) r.result.language = language;
    return r;
  }

  return { ok: false, error: '转写结果里没有可用的文字（服务返回格式不兼容）' };
}

function parsePlainText(
  text: string,
  durationSec?: number,
): { ok: true; result: ParsedTranscription } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: '转写结果为空，没有识别到语音' };
  const { cues, estimated } = transcriptToCues(trimmed, durationSec ?? 0);
  if (!cues.length) return { ok: false, error: '没有从转写结果中切出字幕句子' };
  return { ok: true, result: { cues, text: trimmed, estimated } };
}

/** 生成写入条目的字幕名称 */
export function aiSubtitleName(route: AiRoute, model: string): string {
  const m = model.trim() || (route === 'cloud' ? 'whisper' : 'whisper');
  return route === 'cloud' ? `AI 转写 · 云端（${m}）` : `AI 转写 · 本机 Whisper（${m}）`;
}
