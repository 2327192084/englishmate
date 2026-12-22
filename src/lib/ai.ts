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

export interface AiConfig {
  route: AiRoutePreference;
  cloud: AiCloudConfig;
  local: AiLocalConfig;
}

export const AI_CONFIG_KEY = 'englishmate.ai.config';

export const DEFAULT_AI_CONFIG: AiConfig = {
  route: 'auto',
  cloud: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    transcribeModel: 'whisper-1',
    language: 'en',
  },
  local: { model: 'base.en' },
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

/** 云端配置示例（帮助文案用） */
export const CLOUD_PROVIDER_EXAMPLES: { name: string; baseUrl: string; model: string }[] = [
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1' },
  { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' },
  { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall' },
];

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
  };
  if (!raw || typeof raw !== 'object') return out;
  const obj = raw as Record<string, unknown>;
  if (obj.route === 'auto' || obj.route === 'cloud' || obj.route === 'local') out.route = obj.route;
  const cloud = obj.cloud;
  if (cloud && typeof cloud === 'object') {
    const c = cloud as Record<string, unknown>;
    if (typeof c.baseUrl === 'string' && c.baseUrl.trim()) out.cloud.baseUrl = normalizeBaseUrl(c.baseUrl);
    if (typeof c.apiKey === 'string') out.cloud.apiKey = c.apiKey.trim();
    if (typeof c.transcribeModel === 'string' && c.transcribeModel.trim()) {
      out.cloud.transcribeModel = c.transcribeModel.trim();
    }
    if (typeof c.language === 'string') out.cloud.language = c.language.trim();
  }
  const local = obj.local;
  if (local && typeof local === 'object') {
    const l = local as Record<string, unknown>;
    if (isLocalModel(l.model)) out.local.model = l.model;
  }
  if (!isLocalModel(out.local.model)) out.local.model = DEFAULT_AI_CONFIG.local.model;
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

/** 根据 HTTP 状态码给出可操作的中文错误说明 */
export function describeHttpError(status: number, detail?: string): string {
  const tail = detail ? `：${detail.slice(0, 180)}` : '';
  if (status === 400) return `请求被拒绝（400），可能是模型名或参数不被支持${tail}`;
  if (status === 401 || status === 403) return `API Key 无效或没有权限（${status}），请检查设置${tail}`;
  if (status === 404) return `接口地址或模型名不对（404），请检查 Base URL 是否包含 /v1${tail}`;
  if (status === 413) return `音频文件超过服务商大小上限（413），可改用本机 Whisper 转写${tail}`;
  if (status === 429) return `请求太频繁或额度不足（429），请稍后再试或改用本机 Whisper${tail}`;
  if (status >= 500) return `云端服务暂时不可用（${status}），请稍后再试或改用本机 Whisper${tail}`;
  return `云端请求失败（${status}）${tail}`;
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
