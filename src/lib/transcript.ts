/**
 * 在线文字稿 / 播客转录：
 * - 从播客单集页或文字稿页的 HTML 里找「文字稿」正文；
 * - 把没有时间戳的文字稿按句子切成字幕 cue（按词数比例铺满音频时长，标为估算）；
 * - 提供导出的 SRT 文本，便于用户自己再校对。
 *
 * 纯函数，不依赖 DOM / React，可在 Vitest 中直接测试。
 */
import type { MediaCue } from '@/types';

export type TranscriptSource = 'page-transcript' | 'jsonld' | 'article' | 'plain';

export interface TranscriptDoc {
  title?: string;
  paragraphs: string[];
  text: string;
  source: TranscriptSource;
}

export interface TranscriptCues {
  cues: MediaCue[];
  /** 文字稿本身没有逐句时间轴，切出来的 cue 时间都是按词数估算的 */
  estimated: boolean;
  /** 铺排 cue 用到的总时长（秒） */
  durationUsed: number;
}

/* ---------- 文本清洗 ---------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  szlig: 'ß',
  ntilde: 'ñ',
  iexcl: '¡',
  iquest: '¿',
};

/** 解码 HTML 实体（命名 + 十进制/十六进制数字实体），未识别原样保留 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function attrValue(attrs: string, name: string): string {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
  const m = attrs.match(re);
  return m ? m[1] ?? m[2] ?? m[3] ?? '' : '';
}

function resolveUrl(href: string, base: string): string | null {
  try {
    const u = new URL(href, base || undefined);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

function stripNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
}

function removeBoilerplateTags(html: string): string {
  return html.replace(
    /<(nav|header|footer|aside|form|iframe|select|button)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    '\n',
  );
}

/** 把一段 HTML 片段转成去重后的纯文本段落（按块级标签/换行分段） */
function htmlToParagraphs(html: string): string[] {
  let s = removeBoilerplateTags(html);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(
    /<\/(p|div|section|article|li|ul|ol|h[1-6]|blockquote|tr|td|figure|figcaption|main|pre)\s*>/gi,
    '\n',
  );
  s = s.replace(/<(p|div|section|li|h[1-6]|blockquote|tr|figure|figcaption|main|pre)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s).replace(/\u00a0/g, ' ');
  const lines = s
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  return dropBoilerplateLines(lines);
}

const DROP_LINE_RE =
  /^(sponsor message|advertisement|skip to content|share|tweet|email|copy link|transcript|toggle more options|menu|close|play|pause)$/i;

function dropBoilerplateLines(lines: string[]): string[] {
  return lines.filter((line) => {
    if (DROP_LINE_RE.test(line)) return false;
    return /[\p{L}\p{N}]/u.test(line);
  });
}

/** 词数（拉丁按空格词，CJK 按字） */
export function countTranscriptWords(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const latin = (
    text
      .replace(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
      .match(/[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g) ?? []
  ).length;
  return cjk + latin;
}

function extractTitle(html: string): string | undefined {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return undefined;
  const t = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return t || undefined;
}

/* ---------- 元素切片 ---------- */

interface ElementRange {
  inner: string;
  start: number;
  end: number;
}

/** 从 openTag 之后开始按同名标签配对，返回内部 HTML 与结束位置 */
function sliceElement(html: string, contentStart: number, tag: string): ElementRange | null {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = contentStart;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1] === '/') {
      depth -= 1;
      if (depth === 0) return { inner: html.slice(contentStart, m.index), start: contentStart, end: m.index };
    } else if (!/\/\s*>$/.test(m[0])) {
      depth += 1;
    }
  }
  return null;
}

interface TranscriptCandidate extends ElementRange {
  paragraphs: string[];
  words: number;
}

function findTranscriptCandidates(html: string): TranscriptCandidate[] {
  const out: TranscriptCandidate[] = [];
  const openRe = /<(div|section|article|main)\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(html))) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const hay = [
      attrValue(attrs, 'class'),
      attrValue(attrs, 'id'),
      attrValue(attrs, 'aria-label'),
      attrValue(attrs, 'data-testid'),
      attrValue(attrs, 'role'),
    ].join(' ');
    if (!/transcript/i.test(hay)) continue;
    const range = sliceElement(html, openRe.lastIndex, tag);
    if (!range) continue;
    const paragraphs = htmlToParagraphs(range.inner);
    if (!paragraphs.length) continue;
    const words = countTranscriptWords(paragraphs.join(' '));
    if (words < 12) continue;
    out.push({ ...range, paragraphs, words });
  }
  return out;
}

/** 去掉包含其它候选（且其它候选文字量占优）的外层包装，再按文字量取最大者 */
function pickTranscriptCandidate(cands: TranscriptCandidate[]): TranscriptCandidate | null {
  if (!cands.length) return null;
  const leaves = cands.filter(
    (c) => !cands.some((o) => o !== c && o.start >= c.start && o.end <= c.end && o.words >= c.words * 0.4),
  );
  const pool = leaves.length ? leaves : cands;
  return pool.reduce((best, cur) => (cur.words > best.words ? cur : best), pool[0]);
}

function pickFirstElement(html: string, tag: string): string | null {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  const m = openRe.exec(html);
  if (!m) return null;
  const range = sliceElement(html, openRe.lastIndex, tag);
  if (!range) return null;
  // 同一页面多个 article 时取文字量最大的一个（例如推荐卡片也在 article 里）
  let best = range.inner;
  let bestWords = countTranscriptWords(htmlToParagraphs(best).join(' '));
  const nextRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  nextRe.lastIndex = openRe.lastIndex;
  while (nextRe.exec(html)) {
    const r = sliceElement(html, nextRe.lastIndex, tag);
    if (!r) continue;
    const words = countTranscriptWords(htmlToParagraphs(r.inner).join(' '));
    if (words > bestWords) {
      best = r.inner;
      bestWords = words;
    }
  }
  return best;
}

/* ---------- JSON-LD ---------- */

function walkForTranscript(node: unknown, depth: number): string | undefined {
  if (!node || depth > 6) return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const r = walkForTranscript(item, depth + 1);
      if (r) return r;
    }
    return undefined;
  }
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    const t = obj.transcript;
    if (typeof t === 'string' && countTranscriptWords(t) >= 12) return t;
    if (Array.isArray(t)) {
      const parts = t
        .map((x) => {
          if (typeof x === 'string') return x;
          if (x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string') {
            return (x as { text: string }).text;
          }
          return '';
        })
        .filter(Boolean);
      if (parts.length && countTranscriptWords(parts.join(' ')) >= 12) return parts.join('\n\n');
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        const r = walkForTranscript(v, depth + 1);
        if (r) return r;
      }
    }
  }
  return undefined;
}

function findJsonLdTranscript(html: string): string | undefined {
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const data = JSON.parse(m[1].trim()) as unknown;
      const found = walkForTranscript(data, 0);
      if (found) return found;
    } catch {
      /* 坏 JSON 忽略 */
    }
  }
  return undefined;
}

/* ---------- 主抽取入口 ---------- */

function splitPlainParagraphs(text: string): string[] {
  return decodeHtmlEntities(text.replace(/\u00a0/g, ' '))
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
}

function isTranscriptPath(url?: string): boolean {
  if (!url) return false;
  try {
    return /transcript/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * 从网页 HTML 中提取文字稿。
 * 顺序：class/id/aria 含 transcript 的容器 → JSON-LD 的 transcript 字段 → article/main 正文兜底。
 * 非文字稿页面的正文通常很短，article/main 兜底会要求足够长（或 URL 本身像文字稿页），避免把简介当字幕。
 */
export function extractTranscript(html: string, opts: { url?: string } = {}): TranscriptDoc | null {
  // JSON-LD 也是 <script>，必须在去脚本前先抽出来
  const ld = findJsonLdTranscript(html);
  const cleaned = stripNonContent(html);
  const title = extractTitle(cleaned);
  const transcriptPage = isTranscriptPath(opts.url);

  // 1) 文字稿容器
  const best = pickTranscriptCandidate(findTranscriptCandidates(cleaned));
  if (best) {
    return {
      title,
      paragraphs: best.paragraphs,
      text: best.paragraphs.join('\n\n'),
      source: 'page-transcript',
    };
  }

  // 2) JSON-LD
  if (ld) {
    const paragraphs = dropBoilerplateLines(splitPlainParagraphs(ld));
    if (paragraphs.length && countTranscriptWords(paragraphs.join(' ')) >= 12) {
      return { title, paragraphs, text: paragraphs.join('\n\n'), source: 'jsonld' };
    }
  }

  // 3) article / main 兜底：只认足够长、或 URL 本身像文字稿页的内容，避免把单集简介当字幕
  for (const tag of ['article', 'main', 'body'] as const) {
    const inner = pickFirstElement(cleaned, tag);
    if (!inner) continue;
    const paragraphs = htmlToParagraphs(inner);
    if (!paragraphs.length) continue;
    const words = countTranscriptWords(paragraphs.join(' '));
    const minWords = transcriptPage ? 25 : tag === 'body' ? 800 : 600;
    if (words >= minWords) {
      return { title, paragraphs, text: paragraphs.join('\n\n'), source: 'article' };
    }
  }

  return null;
}

/** 用户直接粘贴的纯文字稿 */
export function plainTextToTranscript(text: string): TranscriptDoc {
  const paragraphs = splitPlainParagraphs(text);
  return { paragraphs, text: paragraphs.join('\n\n'), source: 'plain' };
}

/* ---------- 网页中的文字稿链接 ---------- */

/**
 * 在单集页 HTML 中寻找「文字稿 / Transcript / 字幕」链接，按可信度排序返回绝对 URL。
 * 仅作为抓不到 item.transcriptUrl 时的兜底（例如 NPR 的 audio-tool-transcript）。
 */
export function findTranscriptLinks(html: string, baseUrl = ''): string[] {
  const scored = new Map<string, number>();
  let host = '';
  try {
    host = baseUrl ? new URL(baseUrl).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html))) {
    const attrs = m[1];
    const hrefRaw = attrValue(attrs, 'href').trim();
    if (!hrefRaw || /^(javascript:|mailto:|tel:|#)/i.test(hrefRaw)) continue;
    const resolved = resolveUrl(hrefRaw, baseUrl);
    if (!resolved) continue;
    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    const attrsHay = [
      attrValue(attrs, 'class'),
      attrValue(attrs, 'id'),
      attrValue(attrs, 'aria-label'),
      attrValue(attrs, 'title'),
    ].join(' ');
    let score = 0;
    if (/transcript/i.test(attrsHay)) score += 100;
    try {
      const u = new URL(resolved);
      if (/transcript/i.test(u.pathname)) score += 80;
      if (/(transcript|文字稿|字幕|逐字稿|听写稿|文字版)/i.test(label)) score += 60;
      if (!score) continue;
      if (host && u.hostname.toLowerCase() === host) score += 5;
    } catch {
      continue;
    }
    scored.set(resolved, Math.max(scored.get(resolved) ?? 0, score));
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, 8)
    .map(([url]) => url);
}

/** 判断一段文本是否已经是 SRT / VTT / ASS 等字幕格式（而不是网页或纯文字稿） */
export function looksLikeSubtitleText(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  const head = trimmed.slice(0, 4000);
  if (/^WEBVTT\b/i.test(head)) return true;
  if (/\[Script Info\]|^Dialogue\s*:/im.test(head)) return true;
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(head)) return true;
  if (/\d{1,2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}[,.]\d{1,3}/.test(head)) return true;
  return false;
}

/* ---------- 文字稿 → 字幕 cue ---------- */

const ABBR_RE =
  /\b(Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|No|Inc|Ltd|Co|a\.m|p\.m|U\.S|U\.K|e\.g|i\.e)\./gi;
const SPEAKER_ONLY_RE = /^[A-Z][A-Za-z0-9 .,'’&-]{1,38}:$/;
const SPEAKER_PREFIX_RE = /^([A-Z][A-Za-z0-9 .,'’&-]{1,38}):\s+/;

function splitSentences(line: string): string[] {
  const normalized = line.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  // 保护常见缩写与姓名首字母里的句点
  let safe = normalized.replace(ABBR_RE, '$1\u0002');
  safe = safe.replace(/\b([A-Z])\.(?=\s+[A-Z])/g, '$1\u0002');
  // 中文句末直接在标点后切开
  let marked = safe.replace(/([。！？]+[”’」』）)]*)\s*/g, '$1\u0001');
  // 英文句末：标点（可带引号/右括号）后跟空白 + 句首大写/数字/引号
  marked = marked.replace(/([.!?…]+["'”’)\]]*)\s+(?=[A-Z0-9"“‘'(\[])/g, '$1\u0001');
  return marked
    .split('\u0001')
    .map((part) => part.replace(/\u0002/g, '.').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 超长句子（几十个词没句号）按逗号/空格切成小块，避免单条 cue 撑满屏幕 */
function splitLongSentence(sentence: string, maxWords: number): string[] {
  const words = sentence.split(/\s+/);
  if (words.length <= 1) {
    // 没有空格的长串（例如中文无标点）
    const chars = Array.from(sentence);
    if (chars.length <= maxWords * 2) return [sentence];
    const out: string[] = [];
    const step = 24;
    for (let i = 0; i < chars.length; i += step) out.push(chars.slice(i, i + step).join(''));
    return out.filter((p) => p.trim());
  }
  if (words.length <= maxWords) return [sentence];
  const out: string[] = [];
  let cur: string[] = [];
  const target = Math.max(6, Math.floor(maxWords * 0.75));
  for (const w of words) {
    cur.push(w);
    const joined = cur.join(' ');
    if (cur.length >= target && /[.,;:!?—–-]$/.test(w)) {
      out.push(joined);
      cur = [];
    } else if (cur.length >= maxWords) {
      out.push(joined);
      cur = [];
    }
  }
  if (cur.length) out.push(cur.join(' '));
  return out;
}

function speakerOf(sentence: string): string | null {
  const m = sentence.match(SPEAKER_PREFIX_RE);
  return m ? m[1].toLowerCase() : null;
}

const MAX_CUE_WORDS = 18;
const MAX_CUE_CHARS = 130;

/** 把整篇文字稿切成适合做字幕的短句块（不依赖时间戳） */
export function chunkTranscriptText(text: string): string[] {
  const rawSentences: string[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split(/\n+/)) {
    const normalized = line.replace(/[ \t]+/g, ' ').trim();
    if (!normalized) continue;
    rawSentences.push(...splitSentences(normalized));
  }
  // 单独的说话人标签行（如 "FELIX CONTRERAS, HOST:"）并到下一句
  const sentences: string[] = [];
  let pending = '';
  for (const s of rawSentences) {
    if (SPEAKER_ONLY_RE.test(s)) {
      pending = pending ? `${pending} ${s}` : s;
      continue;
    }
    sentences.push(pending ? `${pending} ${s}` : s);
    pending = '';
  }
  if (pending) sentences.push(pending);

  interface Unit {
    text: string;
    weight: number;
    speaker: string | null;
  }
  const units: Unit[] = [];
  for (const s of sentences) {
    const sp = speakerOf(s);
    const words = countTranscriptWords(s);
    const pieces = words > MAX_CUE_WORDS * 1.5 ? splitLongSentence(s, MAX_CUE_WORDS) : [s];
    pieces.forEach((piece, i) => {
      units.push({ text: piece, weight: Math.max(1, countTranscriptWords(piece)), speaker: i === 0 ? sp : null });
    });
  }

  const chunks: string[] = [];
  let cur = '';
  let curWeight = 0;
  let curSpeaker: string | null = null;
  const flush = () => {
    if (cur) chunks.push(cur);
    cur = '';
    curWeight = 0;
    curSpeaker = null;
  };
  for (const u of units) {
    if (cur && u.speaker && curSpeaker && u.speaker !== curSpeaker) flush();
    if (cur && (curWeight + u.weight > MAX_CUE_WORDS || cur.length + 1 + u.text.length > MAX_CUE_CHARS)) {
      flush();
    }
    if (!cur && u.speaker) curSpeaker = u.speaker;
    cur = cur ? `${cur} ${u.text}` : u.text;
    curWeight += u.weight;
  }
  flush();
  return chunks;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 文字稿 → 字幕 cue。
 * 文字稿没有逐句时间戳，这里按每句词数比例把总时长铺满；结果始终标记 estimated=true，
 * 界面会提示「时间轴为估算，可手动校准」。
 */
export function transcriptToCues(text: string, durationSec: number): TranscriptCues {
  const chunks = chunkTranscriptText(text);
  const hasDuration = Number.isFinite(durationSec) && durationSec > 0;
  if (!chunks.length) {
    return { cues: [], estimated: true, durationUsed: hasDuration ? durationSec : 0 };
  }
  const weights = chunks.map((c) => Math.max(1, countTranscriptWords(c)));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  // 时长未知时按 150 词/分钟估算
  const rateDuration = chunks.reduce((sum, c) => sum + Math.max(0.7, countTranscriptWords(c) / 2.5), 0);
  const total = hasDuration ? durationSec : round2(rateDuration);
  const cues: MediaCue[] = [];
  let acc = 0;
  let prevEnd = 0;
  for (let i = 0; i < chunks.length; i++) {
    const startRaw = (total * acc) / totalWeight;
    acc += weights[i];
    const endRaw = i === chunks.length - 1 ? total : (total * acc) / totalWeight;
    let start = round2(Math.max(startRaw, prevEnd));
    let end = round2(endRaw);
    if (end - start < 0.02) end = round2(start + 0.02);
    if (i === chunks.length - 1 && hasDuration) {
      start = Math.min(start, round2(total));
      end = Math.max(end, round2(total));
    }
    cues.push({ start, end, text: chunks[i] });
    prevEnd = end;
  }
  return { cues, estimated: true, durationUsed: hasDuration ? round2(durationSec) : total };
}

/* ---------- 导出 SRT ---------- */

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

function srtClock(sec: number): string {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const ms = msTotal % 1000;
  const s = Math.floor(msTotal / 1000) % 60;
  const m = Math.floor(msTotal / 60000) % 60;
  const h = Math.floor(msTotal / 3600000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/** cue 列表 → SRT 文本（有中文译文时双语两行），用于导出给用户继续校对 */
export function cuesToSrt(cues: MediaCue[]): string {
  return cues
    .map((c, i) => {
      const body = c.zh ? `${c.text}\n${c.zh}` : c.text;
      return `${i + 1}\n${srtClock(c.start)} --> ${srtClock(c.end)}\n${body}\n`;
    })
    .join('\n');
}
