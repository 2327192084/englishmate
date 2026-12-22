/**
 * RSS 2.0 / Atom 1.0 订阅源解析（纯函数，不依赖 DOMParser，Node 测试与浏览器通用）。
 *
 * 面向播客 / 电台 / 节目订阅：提取频道信息与条目（enclosure 媒体地址、时长、日期）。
 * 不追求完整 XML 规范，只覆盖真实订阅源里常见的写法；解析失败返回空 episodes，
 * 由调用方提示「没有找到可播放的条目」。
 */
import type { RssEpisode } from '@/types';

export interface ParsedFeed {
  title: string;
  description?: string;
  imageUrl?: string;
  siteUrl?: string;
  episodes: RssEpisode[];
}

function fromCodePointSafe(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => fromCodePointSafe(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => fromCodePointSafe(parseInt(dec, 10)))
    .replace(/&(lt|gt|amp|quot|apos|nbsp);/g, (_m, name: string) => {
      switch (name) {
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'amp':
          return '&';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          return '';
      }
    });
}

/** 取出 <tag>…</tag> 的内部原始文本（第一个匹配） */
function extractTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = re.exec(block);
  return m ? m[1] : '';
}

/** 取出 <tag …> 开标签（第一个匹配） */
function openTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*>`, 'i');
  const m = re.exec(block);
  return m ? m[0] : '';
}

function getAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  if (!m) return undefined;
  return decodeEntities(m[1] ?? m[2] ?? '');
}

function stripCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

/** 清理文本：去 CDATA、可选去 HTML 标签、解实体、压缩空白 */
function cleanText(raw: string, html = false): string {
  let s = stripCdata(raw);
  if (html) s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s.replace(/\s+/g, ' ').trim();
}

function stripHtml(raw: string): string {
  return cleanText(raw, true);
}

/** "HH:MM:SS" / "MM:SS" / 纯秒数 → 秒 */
export function parseFeedDuration(value: string): number | undefined {
  const s = value.trim();
  if (!s) return undefined;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return undefined;
}

function resolveUrl(raw: string, base?: string): string | undefined {
  const u = raw.trim();
  if (!u) return undefined;
  try {
    return new URL(u, base || undefined).toString();
  } catch {
    return /^https?:\/\//i.test(u) ? u : undefined;
  }
}

function linkHref(block: string): string | undefined {
  // Atom：<link rel="alternate" href="…"/>；跳过 self / enclosure / next 等
  const tags = block.match(/<link\b[^>]*>/gi) ?? [];
  for (const t of tags) {
    if (!/\bhref\s*=/i.test(t)) continue;
    const rel = (getAttr(t, 'rel') ?? 'alternate').toLowerCase();
    if (rel === 'alternate' || rel === '') return getAttr(t, 'href');
  }
  // RSS：<link>https://…</link>
  const text = cleanText(extractTag(block, 'link'));
  return text || undefined;
}

/** podcast:transcript 的类型优先级：纯文本 > VTT > SRT > HTML；JSON/未知类型跳过 */
const TRANSCRIPT_TYPE_RANK: Record<string, number> = {
  'text/plain': 0,
  'text/vtt': 1,
  'text/srt': 2,
  'text/html': 3,
};

/** 从条目里挑一个最合适的 <podcast:transcript>（相对地址按 base 补全） */
function pickTranscript(block: string, base?: string): { url: string; type?: string } | undefined {
  const tags = block.match(/<podcast:transcript\b[^>]*>/gi) ?? [];
  let best: { url: string; type?: string; rank: number } | undefined;
  for (const t of tags) {
    const href = getAttr(t, 'url');
    if (!href) continue;
    const rawType = (getAttr(t, 'type') ?? '').toLowerCase().split(';')[0].trim();
    // 没写 type 的按纯文本试（常见），写了认不出的类型（application/json 等）跳过
    const rank = rawType ? (rawType in TRANSCRIPT_TYPE_RANK ? TRANSCRIPT_TYPE_RANK[rawType] : 9) : 0.5;
    if (rank === 9) continue;
    const resolved = resolveUrl(href, base);
    if (!resolved) continue;
    if (!best || rank < best.rank) best = { url: resolved, type: rawType || undefined, rank };
  }
  return best ? { url: best.url, type: best.type } : undefined;
}

function parseEpisode(item: string, base?: string): RssEpisode | null {
  let url: string | undefined;
  let type: string | undefined;
  let duration: number | undefined;

  // enclosure（RSS 播客标准）
  const enc = openTag(item, 'enclosure');
  if (enc) {
    url = getAttr(enc, 'url');
    type = getAttr(enc, 'type');
  }
  // media:content（视频播客 / 部分播客平台）
  if (!url) {
    const media = openTag(item, 'media:content');
    if (media) {
      url = getAttr(media, 'url');
      type = type ?? getAttr(media, 'type');
      const d = getAttr(media, 'duration');
      if (d) duration = parseFeedDuration(d);
    }
  }
  // Atom：<link rel="enclosure" href="…"/>
  if (!url) {
    const tags = item.match(/<link\b[^>]*>/gi) ?? [];
    for (const t of tags) {
      if ((getAttr(t, 'rel') ?? '').toLowerCase() === 'enclosure' && getAttr(t, 'href')) {
        url = getAttr(t, 'href');
        type = type ?? getAttr(t, 'type');
        break;
      }
    }
  }
  // 兜底：条目 link（同时保留为单集网页地址，用于在线查找文字稿）
  const pageLinkRaw = linkHref(item);
  if (!url) url = pageLinkRaw;
  const resolved = url ? resolveUrl(url, base) : undefined;
  if (!resolved) return null;
  const pageLink = pageLinkRaw ? resolveUrl(pageLinkRaw, base) : undefined;
  const transcript = pickTranscript(item, base);

  if (duration === undefined) {
    const d = cleanText(extractTag(item, 'itunes:duration'));
    if (d) duration = parseFeedDuration(d);
  }

  const title = cleanText(extractTag(item, 'title')) || '未命名条目';
  const guid =
    cleanText(extractTag(item, 'guid')) ||
    cleanText(extractTag(item, 'id')) ||
    resolved;

  const rawDate =
    cleanText(extractTag(item, 'pubDate')) ||
    cleanText(extractTag(item, 'published')) ||
    cleanText(extractTag(item, 'updated')) ||
    cleanText(extractTag(item, 'dc:date'));
  let publishedAt: string | undefined;
  if (rawDate) {
    const ts = Date.parse(rawDate);
    publishedAt = Number.isFinite(ts) ? new Date(ts).toISOString() : undefined;
  }

  const descRaw =
    extractTag(item, 'content:encoded') ||
    extractTag(item, 'description') ||
    extractTag(item, 'summary') ||
    extractTag(item, 'itunes:summary');
  const description = descRaw ? stripHtml(descRaw).slice(0, 600) : undefined;

  return {
    guid,
    title,
    url: resolved,
    type: type || undefined,
    duration,
    publishedAt,
    description: description || undefined,
    link: pageLink,
    transcriptUrl: transcript?.url,
    transcriptType: transcript?.type,
  };
}

/** 解析 RSS 2.0 / Atom 文本为订阅源结构 */
export function parseFeed(xml: string, baseUrl?: string): ParsedFeed {
  const text = String(xml ?? '');
  const isEmpty = !/<(rss|feed|rdf:RDF)\b/i.test(text);
  if (isEmpty) {
    throw new Error('这不是有效的 RSS / Atom 订阅源');
  }

  const isAtom = /<feed\b/i.test(text) && !/<channel\b/i.test(text);
  const itemRe = isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi;
  const itemBlocks = text.match(itemRe) ?? [];

  // 频道级元信息：把条目块删掉再从剩下的部分取，避免取到第一条目的标题
  let feedBlock = text.replace(itemRe, '');
  if (isAtom) {
    feedBlock = feedBlock.replace(/<\/?feed[^>]*>/gi, ' ');
  } else {
    const channel = /<channel\b[^>]*>([\s\S]*?)<\/channel>/i.exec(feedBlock);
    if (channel) feedBlock = channel[1];
  }

  const title = cleanText(extractTag(feedBlock, 'title')) || '未命名订阅';
  const descRaw = extractTag(feedBlock, 'description') || extractTag(feedBlock, 'subtitle');
  const description = descRaw ? stripHtml(descRaw).slice(0, 400) : undefined;

  let imageUrl: string | undefined;
  const itunesImg = openTag(feedBlock, 'itunes:image');
  if (itunesImg) imageUrl = getAttr(itunesImg, 'href');
  if (!imageUrl) {
    const imgBlock = extractTag(feedBlock, 'image');
    if (imgBlock) imageUrl = resolveUrl(cleanText(extractTag(imgBlock, 'url')), baseUrl);
  }
  if (imageUrl) imageUrl = resolveUrl(imageUrl, baseUrl);

  let siteUrl = linkHref(feedBlock);
  if (siteUrl) siteUrl = resolveUrl(siteUrl, baseUrl);

  const episodes: RssEpisode[] = [];
  for (const block of itemBlocks) {
    const ep = parseEpisode(block, baseUrl);
    if (ep) episodes.push(ep);
  }

  return { title, description, imageUrl, siteUrl, episodes };
}

/** 稳定的小哈希（djb2），用于生成订阅 / 条目的 id */
export function stableHash(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) {
    h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}
