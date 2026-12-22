/**
 * AI 字幕生成：渲染层数据桥接（桌面端 `window.englishmate.ai`）。
 *
 * 负责：把当前条目的媒体来源整理成主进程要的 payload、订阅进度事件、
 * 把主进程返回的 raw 结果解析成 cue 并写入条目。
 * 真正的网络请求 / ffmpeg / whisper-cli 都在主进程（electron/ai-tools.cjs）。
 */
import type { MediaItem, MediaCue } from '@/types';
import {
  aiSubtitleName,
  describeHttpError,
  isAssistantConfigured,
  loadAiConfig,
  parseTranscriptionResult,
  type AiConfig,
  type AiRoute,
  type LocalWhisperModel,
} from '@/lib/ai';
import { patchMediaItem } from '@/data/media';

export interface AiLocalStatus {
  ok: boolean;
  installed: boolean;
  engine: boolean;
  model: string | null;
  modelFile: string | null;
  models: Record<string, { installed: boolean; sizeBytes: number }>;
  dir?: string;
  error?: string;
}

export interface AiProgressEvent {
  requestId: string;
  stage: string;
  percent?: number;
  loaded?: number;
  total?: number;
}

export interface AiTranscribeResult {
  ok: boolean;
  data?: unknown;
  model?: string;
  route?: AiRoute;
  error?: string;
  aborted?: boolean;
  status?: number;
  detail?: string;
  requestId?: string;
}

export interface AiTestCloudResult {
  ok: boolean;
  latencyMs?: number;
  text?: string;
  model?: string;
  error?: string;
  status?: number;
  detail?: string;
}

export interface AiChatResult {
  ok: boolean;
  content?: string;
  model?: string;
  error?: string;
  status?: number;
  detail?: string;
}

export interface AiTestChatResult {
  ok: boolean;
  latencyMs?: number;
  mode?: string;
  model?: string;
  error?: string;
  status?: number;
  detail?: string;
}

export interface DesktopAiBridge {
  localStatus: () => Promise<AiLocalStatus>;
  installLocal: (payload: {
    requestId: string;
    model: LocalWhisperModel;
  }) => Promise<{ ok: boolean; status?: AiLocalStatus; error?: string; aborted?: boolean }>;
  transcribe: (payload: {
    requestId: string;
    route: AiRoute;
    source: { filePath?: string; url?: string };
    language?: string;
    cloud?: { baseUrl: string; apiKey: string; model: string };
    duration?: number;
  }) => Promise<AiTranscribeResult>;
  testCloud: (payload: {
    baseUrl: string;
    apiKey: string;
    model: string;
    language?: string;
  }) => Promise<AiTestCloudResult>;
  /** 文本助手（聊天模型）请求：{ baseUrl, apiKey, model, messages, maxTokens? } */
  chat: (payload: {
    baseUrl: string;
    apiKey: string;
    model: string;
    messages: { role: string; content: string }[];
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  }) => Promise<AiChatResult>;
  /** 测试文本助手连接：{ baseUrl, apiKey, model } */
  testChat: (payload: { baseUrl: string; apiKey: string; model: string }) => Promise<AiTestChatResult>;
  cancel: (requestId: string) => Promise<{ ok: boolean }>;
  onProgress: (cb: (ev: AiProgressEvent) => void) => () => void;
}

export function desktopAi(): DesktopAiBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { englishmate?: { ai?: DesktopAiBridge } };
  return w.englishmate?.ai ?? null;
}

export function isDesktopAiAvailable(): boolean {
  return desktopAi() !== null;
}

export function newAiRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* ignore */
  }
  return `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function getLocalWhisperStatus(): Promise<AiLocalStatus> {
  const bridge = desktopAi();
  if (!bridge) {
    return { ok: false, installed: false, engine: false, model: null, modelFile: null, models: {}, error: '本机 Whisper 只能在桌面端使用' };
  }
  try {
    return await bridge.localStatus();
  } catch (err) {
    return {
      ok: false,
      installed: false,
      engine: false,
      model: null,
      modelFile: null,
      models: {},
      error: err instanceof Error ? err.message : '读取本机 Whisper 状态失败',
    };
  }
}

/** 安装/补齐本机 Whisper；onProgress 只接收本请求的进度事件 */
export async function installLocalWhisper(
  model: LocalWhisperModel,
  onProgress?: (ev: AiProgressEvent) => void,
): Promise<{ ok: boolean; status?: AiLocalStatus; error?: string; aborted?: boolean }> {
  const bridge = desktopAi();
  if (!bridge) return { ok: false, error: '本机 Whisper 只能在桌面端安装' };
  const requestId = newAiRequestId();
  let unsub: (() => void) | null = null;
  if (onProgress) {
    unsub = bridge.onProgress((ev) => {
      if (ev && ev.requestId === requestId) onProgress(ev);
    });
  }
  try {
    return await bridge.installLocal({ requestId, model });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '安装本机 Whisper 失败' };
  } finally {
    try {
      if (unsub) unsub();
    } catch {
      /* ignore */
    }
  }
}

/** 取消一个正在进行的安装/转写任务 */
export async function cancelAiRequest(requestId: string): Promise<void> {
  const bridge = desktopAi();
  if (!bridge) return;
  try {
    await bridge.cancel(requestId);
  } catch {
    /* 取消失败不影响界面复原 */
  }
}

/**
 * 测试云端转写连接：用一段静音样本发最小请求，验证 Base URL / Key / 模型是否可用。
 * 成功返回 { ok:true, latencyMs }；失败返回中文错误说明。
 */
export async function testCloudConnection(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  language?: string;
}): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const bridge = desktopAi();
  if (!bridge) return { ok: false, error: '连接测试只能在桌面端使用' };
  try {
    const res = await bridge.testCloud(opts);
    if (res?.ok) return { ok: true, latencyMs: res.latencyMs };
    if (typeof res?.status === 'number') {
      return { ok: false, error: describeHttpError(res.status, res.detail) };
    }
    return { ok: false, error: res?.error || '连接测试失败' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '连接测试失败' };
  }
}

/**
 * 测试文本助手（聊天模型）连接：GET /models，404/405 时退化为最小对话。
 * 成功返回 { ok:true, latencyMs, mode }；失败返回中文错误说明。
 */
export async function testAssistantConnection(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<{ ok: boolean; latencyMs?: number; mode?: string; error?: string }> {
  const bridge = desktopAi();
  if (!bridge) return { ok: false, error: '连接测试只能在桌面端使用' };
  try {
    const res = await bridge.testChat(opts);
    if (res?.ok) return { ok: true, latencyMs: res.latencyMs, mode: res.mode };
    if (typeof res?.status === 'number') {
      return { ok: false, error: describeHttpError(res.status, res.detail, 'chat') };
    }
    return { ok: false, error: res?.error || '连接测试失败' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '连接测试失败' };
  }
}

/**
 * 向文本助手（聊天模型）发一次对话请求；成功返回助手文本（未解析），失败返回中文错误。
 */
export async function askAssistant(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: { role: string; content: string }[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<{ ok: boolean; content?: string; error?: string }> {
  const bridge = desktopAi();
  if (!bridge) return { ok: false, error: '文本助手需要在桌面端使用' };
  try {
    const res = await bridge.chat(opts);
    if (res?.ok && typeof res.content === 'string') return { ok: true, content: res.content };
    if (typeof res?.status === 'number') {
      return { ok: false, error: describeHttpError(res.status, res.detail, 'chat') };
    }
    return { ok: false, error: res?.error || 'AI 助手请求失败' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'AI 助手请求失败' };
  }
}

export interface AiTranscribeOutcome {
  ok: boolean;
  cues?: MediaCue[];
  /** 写入条目的字幕名称，如「AI 转写 · 本机 Whisper（tiny.en）」 */
  name?: string;
  estimated?: boolean;
  language?: string;
  route?: AiRoute;
  model?: string;
  requestId?: string;
  aborted?: boolean;
  error?: string;
}

/**
 * 用 AI 转写当前条目的媒体，返回解析好的字幕 cue（不直接写库，由调用方决定合并方式）。
 * 来源：RSS 远程条目传 remoteUrl（主进程先下载到临时文件）；本地条目传 videoPath。
 */
export async function transcribeItemWithAi(opts: {
  route: AiRoute;
  item: MediaItem;
  config: AiConfig;
  durationSec?: number;
  onProgress?: (ev: AiProgressEvent) => void;
  /** 外部传入 requestId（弹窗需要用它做取消）；不传自动生成 */
  requestId?: string;
}): Promise<AiTranscribeOutcome> {
  const { route, item, config } = opts;
  const bridge = desktopAi();
  if (!bridge) return { ok: false, error: 'AI 字幕需要在桌面端使用（浏览器端没有 ffmpeg 与本地转写能力）' };
  let source: { filePath?: string; url?: string };
  if (item.videoPath) {
    source = { filePath: item.videoPath };
  } else if (item.remoteUrl) {
    source = { url: item.remoteUrl };
  } else {
    return { ok: false, error: '找不到这个条目的媒体文件（可能已被移动或删除）' };
  }
  const languageRaw = (route === 'cloud' ? config.cloud.language : 'en').trim().toLowerCase();
  const language = /^[a-z]{2}$/.test(languageRaw) ? languageRaw : 'en';
  const requestId = opts.requestId || newAiRequestId();
  let unsub: (() => void) | null = null;
  if (opts.onProgress) {
    unsub = bridge.onProgress((ev) => {
      if (ev && ev.requestId === requestId) opts.onProgress?.(ev);
    });
  }
  try {
    const res = await bridge.transcribe({
      requestId,
      route,
      source,
      language,
      duration: opts.durationSec ?? item.duration ?? 0,
      cloud:
        route === 'cloud'
          ? {
              baseUrl: config.cloud.baseUrl,
              apiKey: config.cloud.apiKey,
              model: config.cloud.transcribeModel,
            }
          : undefined,
    });
    if (!res || !res.ok) {
      if (res && res.aborted) return { ok: false, aborted: true, error: res.error || '已取消转写', requestId };
      if (res && typeof res.status === 'number') {
        return { ok: false, error: describeHttpError(res.status, res.detail), requestId };
      }
      return { ok: false, error: res?.error || '转写失败', requestId };
    }
    const parsed = parseTranscriptionResult(res.data, opts.durationSec ?? item.duration ?? 0);
    if (!parsed.ok) return { ok: false, error: parsed.error, requestId };
    const model = res.model || (route === 'cloud' ? config.cloud.transcribeModel : config.local.model);
    return {
      ok: true,
      cues: parsed.result.cues,
      name: aiSubtitleName(route, model),
      estimated: parsed.result.estimated,
      language: parsed.result.language,
      route,
      model,
      requestId,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '转写失败', requestId };
  } finally {
    try {
      if (unsub) unsub();
    } catch {
      /* ignore */
    }
  }
}

/** 生成写入 MediaItem 的 patch：替换字幕 cue 与名称、清掉旧字幕路径、更新估算标记 */
export function aiCuePatch(outcome: AiTranscribeOutcome): Partial<MediaItem> {
  if (!outcome.ok || !outcome.cues || !outcome.name) return {};
  return {
    cues: outcome.cues,
    subtitleName: outcome.name,
    subtitlePath: null,
    subtitleEstimated: Boolean(outcome.estimated),
  };
}

/** 把 AI 结果写入条目并返回合并后的条目（供界面立即更新 active） */
export async function applyAiOutcome(item: MediaItem, outcome: AiTranscribeOutcome): Promise<MediaItem> {
  const patch = aiCuePatch(outcome);
  if (!Object.keys(patch).length) return item;
  await patchMediaItem(item.id, patch);
  return { ...item, ...patch };
}


/**
 * 用文本助手（DeepSeek 等聊天模型）把一段英语翻译成中文。
 * 用于看剧划选整句且该句没有自带中文译文时。
 */
export async function translateWithAssistant(text: string): Promise<{
  ok: boolean;
  translation?: string;
  error?: string;
  needConfig?: boolean;
}> {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return { ok: false, error: '没有可翻译的文本' };
  const cfg = loadAiConfig();
  if (!isAssistantConfigured(cfg)) return { ok: false, needConfig: true };
  const res = await askAssistant({
    baseUrl: cfg.assistant.baseUrl,
    apiKey: cfg.assistant.apiKey,
    model: cfg.assistant.model,
    messages: [
      {
        role: 'system',
        content: '你是英语学习助手。把用户给出的英语句子翻译成自然、准确的中文。只输出中文译文，不要解释、不要引号。',
      },
      { role: 'user', content: clean },
    ],
    maxTokens: 512,
    temperature: 0.2,
    timeoutMs: 30000,
  });
  if (!res.ok) return { ok: false, error: res.error || 'AI 翻译失败' };
  const translation = (res.content || '').trim().replace(/^["“]|["”]$/g, '');
  if (!translation) return { ok: false, error: 'AI 翻译返回为空' };
  return { ok: true, translation };
}
