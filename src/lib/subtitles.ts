/**
 * 字幕解析：SRT / VTT / ASS(SSA)，纯函数，可单测。
 *
 * 设计要点：
 * - 输出统一成 `MediaCue[]`（秒为单位，保留毫秒），界面层只认这一种。
 * - 双语字幕（同一时间片两行：英文 + 中文）自动拆成 `text` / `zh`；
 *   「两块独立字幕、时间相同、语言互补」的常见双语 SRT 也会合并。
 * - 用户在界面上可强制「只看英文 / 只看中文 / 双语」，这里按预设过滤。
 * - 音频/画面/样式标签（ASS 的 `{\an8}`、VTT 的 `<c>`）一律清掉，只留文本。
 */
import type { MediaCue } from '@/types';

export type SubtitlePreset = 'auto' | 'en' | 'zh' | 'bilingual';

/** 字幕里经常出现、但界面上不该显示的标记 */
function cleanCueText(raw: string): string {
  return raw
    .replace(/\r/g, '')
    // ASS 覆盖标签 {\an8} {\pos(...)} {\fs20} 等
    .replace(/\{[^}]*\}/g, '')
    // VTT / SRT 的 HTML 标签：<i> <b> <c.yellow> <font ...> <v Bob>
    .replace(/<[^>]+>/g, '')
    // 常见实体（VTT/SRT 都可能出现）
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    // ASS 硬换行 \N / \n 与不换行空格 \h
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** 把 "01:23:45,600" / "1:23:45.6" / "23:45.1" 转成秒 */
function parseClock(raw: string): number {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  return NaN;
}

/** 文本行是否含中文（CJK 统一表意文字 / 全角标点也算） */
function hasCjk(s: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(s);
}

/** 文本行是否含拉丁字母（排除纯数字/标点行） */
function hasLatin(s: string): boolean {
  return /[A-Za-z]/.test(s);
}

/** 区分一行的语种；都判不出的返回 'other' */
function lineLang(line: string): 'zh' | 'en' | 'mixed' | 'other' {
  const cjk = hasCjk(line);
  const latin = hasLatin(line);
  if (cjk && latin) return 'mixed';
  if (cjk) return 'zh';
  if (latin) return 'en';
  return 'other';
}

interface RawCue {
  start: number;
  end: number;
  lines: string[];
}

/** ── SRT / VTT ─────────────────────────────────────────────────────────── */
function parseTimedCues(content: string): RawCue[] {
  const lines = content.replace(/\r/g, '').split('\n');
  const out: RawCue[] = [];
  // 一条字幕以 `-->` 行开头：上一行（若有）是序号/ID
  let i = 0;
  if (/^WEBVTT/i.test(lines[0] ?? '')) i = 1;
  while (i < lines.length) {
    const line = lines[i];
    const arrow = line.indexOf('-->');
    if (arrow === -1) {
      i += 1;
      continue;
    }
    const startPart = line.slice(0, arrow).trim();
    // 结束时间后面可能跟 VTT 的 cue 设置（align:start position:10%）
    const endPart = line.slice(arrow + 3).trim().split(/\s+/)[0] ?? '';
    const start = parseClock(startPart);
    const end = parseClock(endPart);
    i += 1;
    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && lines[i].indexOf('-->') === -1) {
      textLines.push(lines[i]);
      i += 1;
    }
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      out.push({ start, end, lines: textLines.map(cleanCueText).filter(Boolean) });
    }
  }
  return out;
}

/** ── ASS / SSA ────────────────────────────────────────────────────────── */
function parseAssCues(content: string): RawCue[] {
  const out: RawCue[] = [];
  const lines = content.replace(/\r/g, '').split('\n');
  for (const line of lines) {
    if (!/^Dialogue:/i.test(line)) continue;
    // Dialogue: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    const body = line.slice(line.indexOf(':') + 1).trim();
    const fields = body.split(',');
    if (fields.length < 10) continue;
    const start = parseClock(fields[1]);
    const end = parseClock(fields[2]);
    // 文本是第 10 个字段之后的所有内容（可能含逗号）
    const text = body.slice(fields.slice(0, 9).join(',').length + 1);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      const clean = cleanCueText(text);
      if (clean) out.push({ start, end, lines: clean.split('\n').map((s) => s.trim()).filter(Boolean) });
    }
  }
  return out;
}

/**
 * 把一条字幕的多行文本按预设拆成 { text, zh }。
 * - auto/bilingual：尽量保留双语（英 + 中）
 * - en：只留英文行（若整条是中文则原样留下，总比空白好）
 * - zh：只留中文行（若整条是英文则原样留下）
 */
function splitCueLines(
  lines: string[],
  preset: SubtitlePreset,
): { text: string; zh?: string } | null {
  // 把多行按语种归类；'mixed' 行原样保留（不猜）
  const en: string[] = [];
  const zh: string[] = [];
  const other: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const kind = lineLang(line);
    if (kind === 'en') en.push(line);
    else if (kind === 'zh') zh.push(line);
    else if (kind === 'mixed') other.push(line);
    else other.push(line);
  }

  if (preset === 'en') {
    const picked = [...en, ...other];
    if (!picked.length) return zh.length ? { text: zh.join(' ') } : null;
    return { text: picked.join(' ') };
  }
  if (preset === 'zh') {
    const picked = [...zh, ...other];
    if (!picked.length) return en.length ? { text: en.join(' ') } : null;
    return { text: picked.join(' ') };
  }

  // auto / bilingual
  if (en.length && zh.length) {
    // 英文行优先作为 text；混合行并入英文（通常是英文里夹了中文标点）
    return { text: [...en, ...other].join(' '), zh: zh.join(' ') };
  }
  if (en.length) return { text: [...en, ...other].join(' ') || other.join(' ') };
  if (zh.length) return { text: [...zh, ...other].join(' ') };
  if (other.length) return { text: other.join(' ') };
  return null;
}

/** 把「时间相同的相邻两条、语言互补」合并成双语（独立双语字幕块的常见形态） */
function mergeAdjacentPairs(cues: MediaCue[]): MediaCue[] {
  const out: MediaCue[] = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cur = cues[i];
    const next = cues[i + 1];
    if (next && !cur.zh) {
      const sameTime = Math.abs(cur.start - next.start) < 0.06 && Math.abs(cur.end - next.end) < 0.12;
      if (sameTime) {
        const curZh = hasCjk(cur.text);
        const nextZh = hasCjk(next.text);
        if (curZh && !nextZh && hasLatin(next.text)) {
          out.push({ ...cur, text: next.text, zh: cur.text });
          i += 1;
          continue;
        }
        if (!curZh && hasLatin(cur.text) && nextZh) {
          out.push({ ...cur, zh: next.text });
          i += 1;
          continue;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

/** 按扩展名/内容嗅探格式 → 得到原始 cue */
function parseRawContent(content: string): MediaCue[] {
  const cleaned = content.replace(/^\uFEFF/, '');
  const isAss = /^\s*\[Script Info\]/im.test(cleaned) || /^\s*Dialogue:\s/m.test(cleaned);
  const raw = isAss ? parseAssCues(cleaned) : parseTimedCues(cleaned);
  const cues: MediaCue[] = [];
  for (const r of raw) {
    const split = splitCueLines(r.lines, 'auto');
    if (!split) continue;
    cues.push({ start: r.start, end: r.end, text: split.text, zh: split.zh });
  }
  return cues;
}

/**
 * 解析字幕文件内容。
 *
 * @param content 文件文本
 * @param fileName 仅用于诊断/未来按扩展名分支（SRT/VTT/ASS 都能从内容里嗅出来）
 * @param preset 语言预设；默认 auto（双语优先，单语文件保持单语）
 * @param fileNameForMessage 可选：错误信息里显示的文件名
 */
export function parseSubtitles(
  content: string,
  _fileName = '',
  preset: SubtitlePreset = 'auto',
): MediaCue[] {
  const raw = parseRawContent(content);
  if (!raw.length) {
    throw new Error(
      '没有解析出字幕时间轴（支持 SRT / VTT / ASS 格式；纯文本或者带时间轴但格式异常的文件无法使用）',
    );
  }
  // 按预设重走一遍：raw 里的 lines 已经拆好 text/zh，这里按预设取
  const byPreset = raw.map((c) => {
    const hasZh = Boolean(c.zh);
    if (preset === 'en') return { start: c.start, end: c.end, text: c.text };
    if (preset === 'zh') return { start: c.start, end: c.end, text: hasZh ? (c.zh as string) : c.text };
    return c;
  });
  const merged = preset === 'en' || preset === 'zh' ? byPreset : mergeAdjacentPairs(byPreset);
  // 按开始时间排序并去掉完全重复的时间+文本
  merged.sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Set<string>();
  const out: MediaCue[] = [];
  for (const c of merged) {
    const key = `${c.start.toFixed(2)}|${c.end.toFixed(2)}|${c.text}|${c.zh ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/** 二进制文本解码：BOM 优先，其它按 UTF-8 解（GBK 由调用方先尝试严格解码） */
export function decodeSubtitleBytes(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * 在按时间排序的字幕里找当前时间对应的那条（二分）。
 * 没在区间里时返回「最近的前一条」（-1 表示还没到第一条）。
 */
export function findCueIndex(cues: MediaCue[], time: number): number {
  if (!cues.length) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time + 0.01) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** 格式化时间：超过 1 小时显示 h:mm:ss，否则 mm:ss */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** 字幕时间点（带百分秒）：mm:ss.SS / h:mm:ss.SS，用于时间校准输入框与字幕浮层小字 */
export function formatCueTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const total = Math.round(clamped * 100);
  const cs = total % 100;
  const s = Math.floor(total / 100) % 60;
  const m = Math.floor(total / 6000) % 60;
  const h = Math.floor(total / 360000);
  const base = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  return h > 0 ? `${h}:${base}` : base;
}

export type CueTimingResult = { ok: true; cues: MediaCue[] } | { ok: false; error: string };

/**
 * 校准单条字幕的起止时间（秒）。
 * 规则：
 * - 不重排、不改下标（片段精练的 fromCue/toCue 依赖原下标）；
 * - start >= 0，end - start >= 0.05；
 * - 不越过上一句的开始时间（start >= prev.start）；
 * - 不越过下一句的结束时间（end <= next.end）；
 * - 已知总时长时 end 不超过总时长（+0.05 容差）；
 * 时间按 0.01 秒四舍五入。
 */
export function applyCueTiming(
  cues: MediaCue[],
  index: number,
  start: number,
  end: number,
  duration?: number,
): CueTimingResult {
  if (index < 0 || index >= cues.length) {
    return { ok: false, error: '找不到要校准的字幕' };
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { ok: false, error: '时间必须是数字' };
  }
  const s = Math.round(start * 100) / 100;
  const e = Math.round(end * 100) / 100;
  if (s < 0) return { ok: false, error: '开始时间不能小于 0' };
  if (e - s < 0.05) return { ok: false, error: '结束时间至少要比开始时间晚 0.05 秒' };
  const prev = cues[index - 1];
  const next = cues[index + 1];
  if (prev && s < prev.start - 0.005) {
    return { ok: false, error: `开始时间不能早于上一句的开始时间（${formatCueTime(prev.start)}）` };
  }
  if (next && e > next.end + 0.005) {
    return { ok: false, error: `结束时间不能晚于下一句的结束时间（${formatCueTime(next.end)}）` };
  }
  if (duration && Number.isFinite(duration) && duration > 0 && e > duration + 0.05) {
    return { ok: false, error: `结束时间不能超过音频总时长（${formatCueTime(duration)}）` };
  }
  const updated = cues.map((cue, i) => (i === index ? { ...cue, start: s, end: e } : cue));
  return { ok: true, cues: updated };
}

/** 一条字幕是否双语（界面决定是否显示第二行） */
export function cueIsBilingual(cue: MediaCue): boolean {
  return Boolean(cue.zh && cue.zh.trim());
}

/** 两条字幕时间重叠时长（秒） */
function overlapSeconds(a: MediaCue, b: MediaCue): number {
  return Math.min(a.end, b.end) - Math.max(a.start, b.start);
}

/**
 * 合并两条语言的独立字幕轨为双语字幕：
 * 英文轨为主（`text`），中文轨按时间重叠配对写入 `zh`；
 * 未配上的英文句保留、未配上的中文句单独成为一条（text=中文）。
 * 结果按开始时间排序。
 */
export function mergeCueTracks(enCues: MediaCue[], zhCues: MediaCue[]): MediaCue[] {
  const en = [...enCues].sort((a, b) => a.start - b.start);
  const zh = [...zhCues].sort((a, b) => a.start - b.start);
  const usedZh = new Set<number>();
  const out: MediaCue[] = [];
  for (const e of en) {
    // 找与这句英文重叠最多的中文句
    let best = -1;
    let bestOverlap = 0;
    for (let j = 0; j < zh.length; j++) {
      if (usedZh.has(j)) continue;
      const ov = overlapSeconds(e, zh[j]);
      if (ov > bestOverlap) {
        bestOverlap = ov;
        best = j;
      }
      if (zh[j].start > e.end) break;
    }
    const eDuration = Math.max(0.01, e.end - e.start);
    if (best >= 0 && bestOverlap >= Math.min(0.3, eDuration * 0.3)) {
      usedZh.add(best);
      out.push({ ...e, zh: zh[best].text });
    } else {
      out.push({ ...e });
    }
  }
  zh.forEach((z, j) => {
    if (!usedZh.has(j)) out.push({ start: z.start, end: z.end, text: z.text });
  });
  return out.sort((a, b) => a.start - b.start);
}

