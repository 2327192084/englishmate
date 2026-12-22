/**
 * 在线文字稿 / 字幕：对一个看剧/播客条目自动「找文字稿」并导入为字幕。
 *
 * 数据来源（按优先级）：
 * 1. 用户给的网址（单集网页、文字稿网页、纯文本、.srt/.vtt/.ass 均可）；
 * 2. 订阅里声明的 `<podcast:transcript>` 地址；
 * 3. 单集网页（RSS `<link>`）：页面自身有文字稿容器 / JSON-LD → 直接抽取；
 *    否则在页面里找「Transcript / 文字稿」链接（如 NPR 的 audio-tool-transcript）再抓一次。
 *
 * 桌面端通过主进程 `media.fetchText` 抓网页（不受 CORS 限制）；
 * Web 端无法跨域抓取，直接返回 `web-unsupported`，由界面引导粘贴文字稿 / 上传字幕文件。
 */
import type { MediaCue, MediaItem, RssEpisode } from '@/types';
import { desktopMedia, patchMediaItem } from '@/data/media';
import { getFeed } from '@/data/rss';
import { askAssistant } from '@/data/aiSubtitle';
import {
  buildAssistantMessages,
  isAssistantConfigured,
  loadAiConfig,
  parseAssistantExtraction,
  resolveAssistantUrl,
  type AiConfig,
} from '@/lib/ai';
import { parseSubtitles } from '@/lib/subtitles';
import {
  countTranscriptWords,
  decodeHtmlEntities,
  extractTranscript,
  findTranscriptLinks,
  looksLikeSubtitleText,
  plainTextToTranscript,
  transcriptToCues,
  type TranscriptDoc,
  type TranscriptSource,
} from '@/lib/transcript';

export type OnlineSubtitleErrorCode = 'no-url' | 'web-unsupported' | 'fetch-failed' | 'no-transcript';

export interface OnlineSubtitleCandidate {
  /** 实际抓到内容的地址（可能经过重定向） */
  url: string;
  title?: string;
  /** 文字稿段落（字幕文件候选为空数组） */
  paragraphs: string[];
  /** 文字稿全文（字幕文件候选为空串） */
  text: string;
  cues: MediaCue[];
  /** 时间轴为估算值（文字稿没有逐句时间戳） */
  estimated: boolean;
  source: TranscriptSource | 'subtitle-file' | 'assistant';
  /** 该候选是直接的字幕文件（SRT/VTT/ASS）而不是网页文字稿 */
  isSubtitleFile?: boolean;
  /** 候选由配置的文本助手（DeepSeek 等聊天模型）分析网页后提取/找到 */
  assistantUsed?: boolean;
}

export type OnlineSubtitleResult =
  | { ok: true; candidates: OnlineSubtitleCandidate[]; pageUrl?: string }
  | { ok: false; code: OnlineSubtitleErrorCode; error: string; pageUrl?: string };

interface AttemptOk {
  ok: true;
  candidate: OnlineSubtitleCandidate;
}

interface AttemptFail {
  ok: false;
  /** 抓到了 HTML 但没抽出文字稿时保留，用于继续找「文字稿」链接 */
  html?: string;
  finalUrl?: string;
  fetchFailed?: boolean;
  error: string;
}

type Attempt = AttemptOk | AttemptFail;

function looksLikeHtml(text: string): boolean {
  const head = text.slice(0, 1200).trimStart();
  if (/^<!doctype html/i.test(head)) return true;
  if (/<html[\s>]/i.test(head)) return true;
  if (/<head[\s>]/i.test(head) || /<body[\s>]/i.test(head)) return true;
  return /<(article|main|div|p|h1)\b[^>]*>/i.test(head) && /<\/[a-z]+>/i.test(text.slice(0, 4000));
}

function looksLikeDataDump(text: string): boolean {
  const head = text.trimStart().slice(0, 200);
  if (/^[[{]/.test(head)) return true;
  if (/^<\?xml|^<rss[\s>]|^<feed[\s>]/i.test(head)) return true;
  return false;
}

function candidateFromSubtitle(text: string, url: string): OnlineSubtitleCandidate | null {
  try {
    const cues = parseSubtitles(text, url);
    if (!cues.length) return null;
    return {
      url,
      title: '字幕文件',
      paragraphs: [],
      text: '',
      cues,
      estimated: false,
      source: 'subtitle-file',
      isSubtitleFile: true,
    };
  } catch {
    return null;
  }
}

function candidateFromDoc(doc: TranscriptDoc, url: string, duration?: number): OnlineSubtitleCandidate {
  const { cues, estimated } = transcriptToCues(doc.text, duration ?? 0);
  return {
    url,
    title: doc.title,
    paragraphs: doc.paragraphs,
    text: doc.text,
    cues,
    estimated,
    source: doc.source,
  };
}

async function fetchPageText(
  url: string,
): Promise<{ ok: true; text: string; finalUrl: string } | { ok: false; error: string }> {
  const bridge = desktopMedia();
  if (!bridge) {
    return {
      ok: false,
      error: '浏览器无法直接抓取网页（跨域限制）。请在桌面端使用，或把文字稿粘贴进来 / 上传字幕文件。',
    };
  }
  const res = await bridge.fetchText(url);
  if (!res.ok || typeof res.text !== 'string') {
    return { ok: false, error: res.error || '抓取网页失败' };
  }
  return { ok: true, text: res.text, finalUrl: res.finalUrl || url };
}

async function attemptUrl(url: string, duration?: number): Promise<Attempt> {
  const fetched = await fetchPageText(url);
  if (!fetched.ok) return { ok: false, error: fetched.error, fetchFailed: true };
  const { text, finalUrl } = fetched;
  if (!text.trim()) return { ok: false, error: '网页内容为空' };

  // 1) 直接就是字幕
  if (looksLikeSubtitleText(text)) {
    const sub = candidateFromSubtitle(text, finalUrl);
    return sub ? { ok: true, candidate: sub } : { ok: false, error: '字幕内容无法解析（支持 SRT / VTT / ASS）' };
  }

  // 2) HTML 网页：先看页面自身有没有文字稿
  const html = looksLikeHtml(text);
  if (html) {
    const doc = extractTranscript(text, { url: finalUrl });
    if (doc && doc.paragraphs.length) {
      return { ok: true, candidate: candidateFromDoc(doc, finalUrl, duration) };
    }
    return { ok: false, html: text, finalUrl, error: 'no-transcript' };
  }

  // 3) 纯文本 / 数据响应
  if (looksLikeDataDump(text)) return { ok: false, error: 'no-transcript' };
  const doc = plainTextToTranscript(text);
  if (countTranscriptWords(doc.text) >= 20) {
    return { ok: true, candidate: candidateFromDoc(doc, finalUrl, duration) };
  }
  return { ok: false, error: 'no-transcript' };
}

/** 抓到的页面本身没文字稿时，在页面里找「文字稿 / Transcript」链接再试（最多 3 个） */
async function discoverFromPage(attempt: AttemptFail, duration?: number): Promise<OnlineSubtitleCandidate | null> {
  if (!attempt.html || !attempt.finalUrl) return null;
  let pathname = '';
  try {
    pathname = new URL(attempt.finalUrl).pathname;
  } catch {
    return null;
  }
  // 文字稿页自身没内容，不再在它里面找链接
  if (/transcript/i.test(pathname)) return null;
  const links = findTranscriptLinks(attempt.html, attempt.finalUrl).slice(0, 3);
  for (const link of links) {
    if (link === attempt.finalUrl) continue;
    const next = await attemptUrl(link, duration);
    if (next.ok) return next.candidate;
  }
  return null;
}

/** 把网页 HTML 粗略转成可见正文（给文本助手看，也用于 JSON 响应等非 HTML 顶用） */
export function htmlToPageText(html: string): { title: string; text: string } {
  const title = decodeHtmlEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  body = body
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(body)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
  return { title, text };
}

interface AssistantAttempt {
  ok: boolean;
  skipped?: boolean;
  candidate?: OnlineSubtitleCandidate;
  error?: string;
}

/**
 * 用配置的文本助手（DeepSeek 等聊天模型）读网页正文，让它判断文字稿在哪：
 * - 返回 transcriptUrl → 抓取该地址（字幕文件 / 文字稿页均可）；
 * - 或直接返回 transcript 正文 → 按纯文字稿切句估时。
 */
async function assistantExtract(
  pageHtml: string,
  pageUrl: string,
  title: string | undefined,
  duration: number | undefined,
  cfg: AiConfig,
): Promise<AssistantAttempt> {
  if (!isAssistantConfigured(cfg)) {
    return {
      ok: false,
      skipped: true,
      error: '还可以在「设置 → AI 字幕 → 文本助手」配置 DeepSeek 等聊天模型，让 AI 帮忙从网页里找文字稿。',
    };
  }
  const { title: pageTitle, text: pageText } = htmlToPageText(pageHtml);
  const links = findTranscriptLinks(pageHtml, pageUrl).slice(0, 8);
  const messages = buildAssistantMessages({
    pageUrl,
    pageTitle: pageTitle || title,
    links,
    pageText,
  });
  const res = await askAssistant({
    baseUrl: cfg.assistant.baseUrl,
    apiKey: cfg.assistant.apiKey,
    model: cfg.assistant.model,
    messages,
    maxTokens: 4000,
  });
  if (!res.ok || !res.content) {
    return { ok: false, error: `AI 助手没能帮忙提取（${res.error || '没有返回内容'}）` };
  }
  const extraction = parseAssistantExtraction(res.content);
  const transcriptUrl = resolveAssistantUrl(extraction.transcriptUrl, pageUrl);
  if (transcriptUrl) {
    const fetched = await attemptUrl(transcriptUrl, duration);
    if (fetched.ok) return { ok: true, candidate: { ...fetched.candidate, assistantUsed: true } };
  }
  const text = extraction.transcript.trim();
  if (countTranscriptWords(text) >= 30) {
    const doc = plainTextToTranscript(text);
    const candidate = candidateFromDoc(doc, pageUrl, duration);
    return { ok: true, candidate: { ...candidate, source: 'assistant', assistantUsed: true } };
  }
  return { ok: false, error: 'AI 助手看过这个页面，没有找到完整的文字稿' };
}

async function episodeForItem(item: MediaItem): Promise<RssEpisode | undefined> {
  if (!item.feedId) return undefined;
  const feed = await getFeed(item.feedId);
  if (!feed) return undefined;
  return (
    feed.episodes.find((e) => e.guid === item.guid) ??
    (item.remoteUrl ? feed.episodes.find((e) => e.url === item.remoteUrl) : undefined)
  );
}

function webUnsupported(pageUrl?: string): OnlineSubtitleResult {
  return {
    ok: false,
    code: 'web-unsupported',
    error:
      '浏览器里无法直接抓取网页（跨域限制）。请在桌面端使用在线获取，或把文字稿粘贴进来 / 上传字幕文件。',
    pageUrl,
  };
}

function failFrom(
  attempt: AttemptFail,
  pageUrl: string | undefined,
  missingMessage: string,
  extra?: string,
): OnlineSubtitleResult {
  if (attempt.fetchFailed) {
    return { ok: false, code: 'fetch-failed', error: attempt.error || '抓取网页失败', pageUrl };
  }
  if (attempt.error && attempt.error !== 'no-transcript' && !attempt.html) {
    // 例如「字幕内容无法解析」「网页内容为空」这类具体错误
    const isParseError = attempt.error.startsWith('字幕内容');
    return {
      ok: false,
      code: isParseError ? 'no-transcript' : 'fetch-failed',
      error: attempt.error,
      pageUrl,
    };
  }
  return {
    ok: false,
    code: 'no-transcript',
    error: `${missingMessage}。可以打开原网页复制文字稿粘贴进来，或上传字幕文件 / 粘贴文字稿。${extra ? `（${extra}）` : ''}`,
    pageUrl,
  };
}

/**
 * 在线查找文字稿 / 字幕。
 * - `opts.url`：用户手动提供的地址（优先使用）；
 * - 返回的 `candidates` 至少 1 个成功候选，或 `{ ok:false, code, error, pageUrl }`。
 */
export async function findOnlineSubtitle(
  item: MediaItem,
  opts: { url?: string; config?: AiConfig } = {},
): Promise<OnlineSubtitleResult> {
  const cfg = opts.config ?? loadAiConfig();
  const episode = await episodeForItem(item);
  const pageUrl = item.pageUrl || episode?.link || undefined;
  const declared = item.transcriptUrl || episode?.transcriptUrl || undefined;
  const duration = item.duration ?? episode?.duration;
  const userUrl = (opts.url ?? '').trim();
  const isWeb = !desktopMedia();

  if (userUrl) {
    if (!/^https?:\/\//i.test(userUrl)) {
      return {
        ok: false,
        code: 'no-url',
        error: '请输入以 http:// 或 https:// 开头的网页地址或字幕文件地址',
        pageUrl,
      };
    }
    if (isWeb) return webUnsupported(pageUrl);
    const first = await attemptUrl(userUrl, duration);
    if (first.ok) return { ok: true, candidates: [first.candidate], pageUrl };
    const viaLinks = await discoverFromPage(first, duration);
    if (viaLinks) return { ok: true, candidates: [viaLinks], pageUrl };
    let assistantNote: string | undefined;
    if (first.html && first.finalUrl) {
      const ai = await assistantExtract(first.html, first.finalUrl, item.title, duration, cfg);
      if (ai.ok && ai.candidate) return { ok: true, candidates: [ai.candidate], pageUrl };
      assistantNote = ai.error;
    }
    return failFrom(first, pageUrl, '这个页面里没有找到文字稿正文', assistantNote);
  }

  if (isWeb) return webUnsupported(pageUrl);

  let lastFailure: AttemptFail | null = null;
  let assistantNote: string | undefined;

  // 1) 订阅声明的文字稿地址
  if (declared) {
    const attempt = await attemptUrl(declared, duration);
    if (attempt.ok) return { ok: true, candidates: [attempt.candidate], pageUrl };
    const viaLinks = await discoverFromPage(attempt, duration);
    if (viaLinks) return { ok: true, candidates: [viaLinks], pageUrl };
    if (attempt.html && attempt.finalUrl) {
      const ai = await assistantExtract(attempt.html, attempt.finalUrl, item.title, duration, cfg);
      if (ai.ok && ai.candidate) return { ok: true, candidates: [ai.candidate], pageUrl };
      assistantNote = ai.error;
    }
    lastFailure = attempt;
  }

  // 2) 单集网页（自身文字稿 / 页面内文字稿链接 / 文本助手）
  if (pageUrl) {
    const attempt = await attemptUrl(pageUrl, duration);
    if (attempt.ok) return { ok: true, candidates: [attempt.candidate], pageUrl };
    const viaLinks = await discoverFromPage(attempt, duration);
    if (viaLinks) return { ok: true, candidates: [viaLinks], pageUrl };
    if (attempt.html && attempt.finalUrl) {
      const ai = await assistantExtract(attempt.html, attempt.finalUrl, item.title, duration, cfg);
      if (ai.ok && ai.candidate) return { ok: true, candidates: [ai.candidate], pageUrl };
      // 优先展示网页侧的助手失败原因；没有再退回声明地址那次的
      assistantNote = ai.error || assistantNote;
    }
    return failFrom(attempt, pageUrl, '这个单集页面暂未找到文字稿（可能尚未发布）', assistantNote);
  }

  if (lastFailure) return failFrom(lastFailure, pageUrl, '没有找到文字稿正文', assistantNote);

  return {
    ok: false,
    code: 'no-url',
    error:
      '这一集没有单集网页或文字稿地址。可以粘贴文字稿网页地址、上传字幕文件，或直接粘贴文字稿文字。',
    pageUrl,
  };
}

/**
 * 用户粘贴的文字稿 / 字幕文本 → 候选（不走网络）。
 * 自动识别 SRT / VTT / ASS；否则按纯文字稿切句并按词数估算时间轴。
 */
export function buildPastedCandidate(
  text: string,
  duration?: number,
): { ok: true; candidate: OnlineSubtitleCandidate } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: '请先粘贴文字稿或字幕文本' };
  if (looksLikeSubtitleText(trimmed)) {
    try {
      const cues = parseSubtitles(trimmed, 'pasted');
      if (cues.length) {
        return {
          ok: true,
          candidate: {
            url: '',
            title: '粘贴的字幕',
            paragraphs: [],
            text: '',
            cues,
            estimated: false,
            source: 'subtitle-file',
            isSubtitleFile: true,
          },
        };
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '字幕内容无法解析（支持 SRT / VTT / ASS）' };
    }
  }
  const doc = plainTextToTranscript(trimmed);
  if (countTranscriptWords(doc.text) < 10) {
    return { ok: false, error: '文字太短了，至少需要一两句话才能切出字幕' };
  }
  const { cues, estimated } = transcriptToCues(doc.text, duration ?? 0);
  if (!cues.length) return { ok: false, error: '没有解析出字幕句子' };
  return {
    ok: true,
    candidate: {
      url: '',
      title: '粘贴的文字稿',
      paragraphs: doc.paragraphs,
      text: doc.text,
      cues,
      estimated,
      source: 'plain',
    },
  };
}

/**
 * 把在线查找结果写入条目（字幕 cues + 名称 + 估算标记），返回更新后的条目。
 * 桌面端 `subtitlePath` 置 null（字幕文本已随条目持久化）；不触碰进度与精练记录。
 */
export async function importOnlineSubtitle(item: MediaItem, candidate: OnlineSubtitleCandidate): Promise<MediaItem> {
  let host = '';
  try {
    host = new URL(candidate.url).hostname.replace(/^www\./i, '');
  } catch {
    host = '';
  }
  const prefix = candidate.isSubtitleFile
    ? '在线字幕'
    : candidate.source === 'assistant' || candidate.assistantUsed
      ? 'AI 助手提取'
      : '在线文字稿';
  const subtitleName = host ? `${prefix} · ${host}` : prefix;
  const patch: Partial<MediaItem> = {
    cues: candidate.cues,
    subtitleName,
    subtitlePath: item.origin === 'rss' ? null : item.subtitlePath ?? null,
    subtitleEstimated: candidate.estimated,
  };
  await patchMediaItem(item.id, patch);
  return { ...item, ...patch };
}
