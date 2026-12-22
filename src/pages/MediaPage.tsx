/**
 * 看剧学习页。
 *
 * 结构：
 *  - 剧集列表：导入过的每一集（标题、字幕条数、续播进度、转码缓存占用）
 *  - 播放器：<video> + 自制控制条 + 当前台词大字幕（点词查释义）
 *  - 字幕侧栏：整集台词列表，点时间跳播、点词查释义；自动跟随当前句
 *
 * 关键约束：
 *  - 视频不进入 IndexedDB。桌面端存绝对路径，经主进程 `__media__/<token>`
 *    流式回传（支持 Range）；Web 端用会话级 blob URL，刷新后需重选文件。
 *  - 续播进度：DB + localStorage 镜像双写，重新打开/重选文件后从上次位置继续。
 *  - 多格式支持：桌面端 ffprobe 探测 → 能直连就直连；h264 容器可直接封装
 *    （remux）；其它转码为 H.264/AAC MP4 放进 `<userData>/media-cache`
 *    （可丢弃、可清空的缓存，成片不进 IndexedDB）。
 *  - 内嵌字幕：ffmpeg 提取文字字幕轨（SRT 文本 → 走同一解析器），中英两轨
 *    自动合并成双语字幕。
 *  - 释义复用「文章点词释义表」（`lookupArticleWord`），不额外下载大词库。
 *  - 生词写入自定义词库「看剧生词」并生成一张待学卡片；收藏的台词追加到
 *    自定义文章「看剧收藏」，可在文章页跟打。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, DragEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type {
  MediaCue,
  MediaItem,
  MediaJobEvent,
  MediaProbe,
  MediaSubtitleStream,
  WordEntry,
} from '@/types';
import {
  addMediaFavoriteSentence,
  addMediaWord,
  deleteMediaItem,
  desktopMedia,
  desktopWindow,
  findMediaItemByPath,
  findMediaItemByWebFile,
  getMediaItem,
  getSessionVideo,
  isDesktopMediaAvailable,
  listMediaItems,
  patchMediaItem,
  pickStableMediaId,
  readMediaProgress,
  saveMediaItem,
  saveMediaProgress,
  setSessionVideo,
} from '@/data/media';
import {
  applyCueTiming,
  decodeSubtitleBytes,
  findCueIndex,
  formatClock,
  formatCueTime,
  mergeCueTracks,
  parseSubtitles,
} from '@/lib/subtitles';
import { clampMediaTime, makeDesktopSourceKey, makeWebSourceKey } from '@/lib/mediaIdentity';
import { player, SUBTITLE_SIZE_MAX, SUBTITLE_SIZE_MIN, SUBTITLE_SIZE_STEP } from '@/lib/playerState';
import type { PlayerState } from '@/lib/playerState';
import { loadArticleGlossary, lookupArticleWord } from '@/data/articleGlossary';
import { resolveRemoteUrl } from '@/data/rss';
import type { ShadowStep } from '@/lib/shadowing';
import { speak } from '@/lib/speech';
import {
  Chip,
  EmptyState,
  Notice,
  PageHeader,
  Progress,
  Segmented,
  Skeleton,
} from '@/components/ui';
import { IconTrash } from '@/components/Icons';
import RssPanel from '@/components/RssPanel';
import ShadowingPanel from '@/components/ShadowingPanel';
import ClipRecorder from '@/components/ClipRecorder';
import OnlineSubtitleDialog from '@/components/OnlineSubtitleDialog';
import AiSubtitleDialog from '@/components/AiSubtitleDialog';
import type { OnlineSubtitleCandidate } from '@/data/onlineSubtitle';
import { translateWithAssistant } from '@/data/aiSubtitle';
import { isAssistantConfigured, loadAiConfig } from '@/lib/ai';
import { cuesToSrt } from '@/lib/transcript';

/* ── 小工具 ─────────────────────────────────────────────────────────────── */

/** 拖入导入时识别的文件后缀（与主进程白名单保持一致） */
const VIDEO_FILE_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ts', 'flv', 'mpg', 'mpeg', 'wmv', 'ogv']);
const AUDIO_FILE_EXTS = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg']);
const MEDIA_FILE_EXTS = new Set([...VIDEO_FILE_EXTS, ...AUDIO_FILE_EXTS]);
const SUBTITLE_FILE_EXTS = new Set(['srt', 'vtt', 'ass', 'ssa']);

/** 根据文件名 / 探测结果判断是否纯音频 */
function mediaKindOf(name: string, probe?: MediaProbe): 'video' | 'audio' {
  if (AUDIO_FILE_EXTS.has(extsLower(name))) return 'audio';
  if (probe && !String(probe.videoCodec || '').trim()) return 'audio';
  return 'video';
}

function extsLower(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** 媒体库分类：播客（RSS 订阅）/ 音频（本机音频）/ 视频（本机视频） */
type MediaCategory = 'video' | 'audio' | 'podcast';
const MEDIA_CATEGORY_LABELS: Record<MediaCategory, string> = {
  video: '视频',
  audio: '音频',
  podcast: '播客',
};
function mediaCategoryOf(it: MediaItem): MediaCategory {
  if (it.origin === 'rss') return 'podcast';
  if (it.kind === 'audio') return 'audio';
  return 'video';
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function makeMediaId(): string {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  const mb = n / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

/** 解析字幕时间输入：`mm:ss.SS` / `h:mm:ss.SS` / `mm:ss` / 纯秒数 */
function parseTimeInput(input: string): number | null {
  const t = input.trim();
  if (!t) return null;
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const mi = Number(m[2]);
  const s = Number(m[3]);
  if (mi >= 60 || s >= 60) return null;
  const frac = m[4] ? Number(`0.${m[4]}`) : 0;
  return h * 3600 + mi * 60 + s + frac;
}

function langName(code: string): string {
  const c = code.toLowerCase();
  if (c === 'en' || c === 'eng') return '英语';
  if (c === 'zh' || c === 'zho' || c === 'chi' || c.startsWith('zh-')) return '中文';
  if (c === 'ja' || c === 'jpn') return '日语';
  if (c === 'ko' || c === 'kor') return '韩语';
  if (c === 'fr' || c === 'fra' || c === 'fre') return '法语';
  if (c === 'de' || c === 'deu' || c === 'ger') return '德语';
  if (c === 'es' || c === 'spa') return '西班牙语';
  return code;
}

function streamLabel(s: MediaSubtitleStream): string {
  const parts = [s.lang ? langName(s.lang) : '未知语言', s.codec || '字幕'];
  if (s.title) parts.push(s.title);
  parts.push(`#${s.index}`);
  return parts.join(' · ');
}

/** 一条字幕轨是否以中文为主（用来区分中文字幕轨 / 英文字幕轨） */
function isChineseCues(cues: MediaCue[]): boolean {
  let cjk = 0;
  let latin = 0;
  for (const c of cues) {
    for (const ch of c.text) {
      const code = ch.codePointAt(0) ?? 0;
      if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
      else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) latin += 1;
    }
  }
  return cjk > 0 && cjk >= latin * 0.5;
}

/** 多条抽取出来的字幕轨 → 一条双语字幕：英文轨为主、中文轨按时间重叠配对成 zh */
function combineTracks(tracks: MediaCue[][]): MediaCue[] {
  const en = tracks.find((t) => !isChineseCues(t));
  const zh = tracks.find((t) => isChineseCues(t));
  if (en && zh) return mergeCueTracks(en, zh);
  if (en) return en;
  if (zh) return zh.map((c) => ({ ...c, zh: undefined }));
  return [];
}

/** 内嵌字幕轨默认勾选：不超过两轨全选；更多时优先默认轨与中/英轨，最多两轨 */
function defaultSelectedStreams(streams: MediaSubtitleStream[]): number[] {
  if (streams.length <= 2) return streams.map((s) => s.index);
  const preferred = streams.filter(
    (s) => s.isDefault || /^(en|eng|zh|zho|chi)/i.test(s.lang ?? ''),
  );
  return (preferred.length ? preferred : streams).slice(0, 2).map((s) => s.index);
}

interface TokenPart {
  text: string;
  word?: string;
  raw?: string;
}

/** 把一句台词切成「单词 / 非单词」片段；单词保留原大小写用于显示 */
function tokenize(text: string): TokenPart[] {
  const out: TokenPart[] = [];
  const re = /[A-Za-z][A-Za-z'’-]*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    const raw = m[0];
    const word = raw.replace(/['’-]+$/, '');
    out.push({ text: raw, word: word || raw, raw });
    last = m.index + raw.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** 一行可点词的文本；selectable 时用 span 渲染以便浏览器原生划选整句 */
function Tokenized({
  text,
  onWord,
  className = '',
  selectable = false,
}: {
  text: string;
  onWord: (word: string, raw: string) => void;
  className?: string;
  selectable?: boolean;
}) {
  const parts = useMemo(() => tokenize(text), [text]);
  const shared =
    '-mx-0.5 rounded px-0.5 text-inherit underline-offset-2 hover:bg-accent/15 hover:underline hover:decoration-dotted';
  if (!selectable) {
    return (
      <span className={className}>
        {parts.map((p, i) =>
          p.word ? (
            <button
              key={i}
              type="button"
              onClick={() => onWord(p.word as string, p.raw ?? p.text)}
              className={shared}
            >
              {p.text}
            </button>
          ) : (
            <span key={i}>{p.text}</span>
          ),
        )}
      </span>
    );
  }
  return (
    <span className={className}>
      {parts.map((p, i) =>
        p.word ? (
          <span
            key={i}
            role="button"
            tabIndex={0}
            onClick={() => {
              // 正在划选时不把 mouseup 后的 click 当点词
              const sel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
              if (sel) return;
              onWord(p.word as string, p.raw ?? p.text);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onWord(p.word as string, p.raw ?? p.text);
              }
            }}
            className={`${shared} cursor-pointer select-text`}
          >
            {p.text}
          </span>
        ) : (
          <span key={i} className="select-text">
            {p.text}
          </span>
        ),
      )}
    </span>
  );
}

/** 订阅模块级播放状态 */
function usePlayerState(): PlayerState {
  const [s, setS] = useState<PlayerState>(player.state);
  useEffect(() => player.subscribe(setS), []);
  return s;
}

/* ── 页面 ──────────────────────────────────────────────────────────────── */

interface SelectedWord {
  word: string;
  entry: WordEntry | null;
  cue: MediaCue;
}

/** 在字幕上划选一段文本（整句或短语）后显示的翻译 / 释义卡 */
interface SelectionLookup {
  text: string;
  cue: MediaCue;
  entries: { word: string; entry: WordEntry | null }[];
  translation?: string;
  translationState?: 'loading' | 'done' | 'error' | 'need-config';
  translationError?: string;
}

/** 导入时「发现内嵌字幕」选择框的状态 */
interface SubtitlePickState {
  filePath: string;
  fileName: string;
  probe?: MediaProbe;
  streams: MediaSubtitleStream[];
  graphicCount: number;
  selected: number[];
}

/** 播放中「提取内嵌字幕」选择框的状态 */
interface ExtractState {
  streams: MediaSubtitleStream[];
  graphicCount: number;
  selected: number[];
}

/** 播放准备状态（转码/封装/失败） */
interface PrepState {
  phase: 'preparing' | 'transcoding' | 'error';
  jobId?: string;
  mode?: string;
  progress: number;
  speed?: string;
  error?: string;
}

export default function MediaPage() {
  const navigate = useNavigate();
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [active, setActive] = useState<MediaItem | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoMissing, setVideoMissing] = useState(false);
  const [prep, setPrep] = useState<PrepState | null>(null);
  const [prepNonce, setPrepNonce] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedWord | null>(null);
  const [selection, setSelection] = useState<SelectionLookup | null>(null);
  const selectionSeqRef = useRef(0);
  const [glossaryReady, setGlossaryReady] = useState(false);

  const [subPick, setSubPick] = useState<SubtitlePickState | null>(null);
  const [extract, setExtract] = useState<ExtractState | null>(null);
  const [importing, setImporting] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [ffmpegMissing, setFfmpegMissing] = useState(false);
  const [cache, setCache] = useState<{ bytes: number; files: number } | null>(null);

  const [loopCue, setLoopCue] = useState(false);
  const cuesRef = useRef<MediaCue[]>([]);
  const loopCueRef = useRef(false);
  const currentCueRef = useRef<MediaCue | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const timeRef = useRef<{ t: number; d: number }>({ t: 0, d: 0 });
  const videoRef = useRef<HTMLVideoElement>(null);

  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);

  const [showAllCues, setShowAllCues] = useState(false);
  const [follow, setFollow] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);

  const [tab, setTab] = useState<'library' | 'rss'>('library');
  /** 我的媒体分类筛选：全部 / 视频 / 音频 / 播客 */
  const [kindFilter, setKindFilter] = useState<'all' | MediaCategory>('all');
  const [shadowStep, setShadowStep] = useState<ShadowStep | null>(null);
  const [shadowActive, setShadowActive] = useState(false);

  /* 在线获取字幕弹窗 / 字幕时间校准 / 全屏播放 */
  const [onlineDialog, setOnlineDialog] = useState<{ url?: string } | null>(null);
  const [aiDialog, setAiDialog] = useState(false);
  const [calib, setCalib] = useState<{ index: number; start: string; end: string; error?: string } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const isFullscreenRef = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);

  /* 留白跟读：到当前句末尾暂停 gapSec 秒 → 自动跳到下一句起点继续播 */
  const gapTimerRef = useRef<number | null>(null);
  const gapNextStartRef = useRef<number | null>(null);
  const gapPauseRef = useRef(false);

  const videoInputRef = useRef<HTMLInputElement>(null);
  const subtitleInputRef = useRef<HTMLInputElement>(null);
  const reselectInputRef = useRef<HTMLInputElement>(null);

  const desktop = isDesktopMediaAvailable();
  const ps = usePlayerState();

  /** 关闭释义卡/划选卡并清掉浏览器选区 */
  const clearSelection = useCallback(() => {
    selectionSeqRef.current += 1;
    setSelection(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      /* ignore */
    }
  }, []);

  const stageStyle = useMemo(
    () =>
      ({
        '--sub-scale': ps.subtitleSize,
        '--sub-scale-meta': 1 + (ps.subtitleSize - 1) * 0.5,
      }) as CSSProperties,
    [ps.subtitleSize],
  );

  /** 划选且字幕无中文译文时，请文本助手（DeepSeek 等）翻译选中文本 */
  const requestSelectionTranslation = useCallback((text: string) => {
    const seq = ++selectionSeqRef.current;
    setSelection((prev) => (prev ? { ...prev, translationState: 'loading', translationError: undefined } : prev));
    void translateWithAssistant(text).then((res) => {
      if (selectionSeqRef.current !== seq) return;
      setSelection((prev) => {
        if (!prev) return prev;
        if (res.ok && res.translation) {
          return { ...prev, translation: res.translation, translationState: 'done', translationError: undefined };
        }
        return { ...prev, translationState: 'error', translationError: res.error || 'AI 翻译失败' };
      });
    });
  }, []);

  const cues = active?.cues ?? [];
  const curIdx = useMemo(() => findCueIndex(cues, ps.time), [cues, ps.time]);
  const currentCue = useMemo(
    () => (curIdx >= 0 && ps.time <= cues[curIdx].end + 0.25 ? cues[curIdx] : null),
    [cues, curIdx, ps.time],
  );

  const clearGap = useCallback(() => {
    if (gapTimerRef.current !== null) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    gapNextStartRef.current = null;
  }, []);
  useEffect(() => () => clearGap(), [clearGap]);
  /* 切集 / 关闭留白跟读 / 进入片段精练时取消挂起的留白计时 */
  useEffect(() => {
    if (!ps.shadowGap || shadowActive) clearGap();
  }, [ps.shadowGap, shadowActive, clearGap]);
  useEffect(() => {
    clearGap();
  }, [active?.id, clearGap]);

  /* 全屏播放：桌面端走主进程窗口全屏（Electron 的 requestFullscreen 会挂起），Web 端走网页全屏 API */
  useEffect(() => {
    const onFs = () => {
      setIsFullscreen(Boolean(document.fullscreenElement && stageRef.current && document.fullscreenElement === stageRef.current));
    };
    document.addEventListener('fullscreenchange', onFs);
    const dw = desktopWindow();
    let off: (() => void) | undefined;
    if (dw) {
      void dw.isFullscreen().then((r) => { if (r?.ok) setIsFullscreen(Boolean(r.fullscreen)); }).catch(() => undefined);
      off = dw.onFullscreenChange((flag) => setIsFullscreen(flag));
    }
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      off?.();
    };
  }, []);

  useEffect(() => {
    isFullscreenRef.current = isFullscreen;
  }, [isFullscreen]);

  const toggleFullscreen = useCallback(async () => {
    const dw = desktopWindow();
    if (dw) {
      const next = !(isFullscreenRef.current);
      try {
        const r = await dw.setFullscreen(next);
        if (r?.ok) {
          isFullscreenRef.current = Boolean(r.fullscreen);
          setIsFullscreen(Boolean(r.fullscreen));
        } else {
          setToast(r?.error || '全屏切换失败');
        }
      } catch {
        setToast('全屏切换失败');
      }
      return;
    }
    const el = stageRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      setToast('当前环境不支持全屏播放');
    }
  }, []);

  /* 切集 / 返回列表时退出全屏，避免残留 */
  useEffect(() => {
    if (active) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    const dw = desktopWindow();
    if (dw && isFullscreenRef.current) void dw.setFullscreen(false).catch(() => undefined);
    isFullscreenRef.current = false;
    setIsFullscreen(false);
    setOnlineDialog(null);
    setCalib(null);
    setSelected(null);
    clearSelection();
  }, [active, clearSelection]);

  cuesRef.current = cues;
  loopCueRef.current = loopCue && !shadowActive;
  currentCueRef.current = currentCue;
  activeIdRef.current = active?.id ?? null;

  /* toast 自动消失 */
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(t);
  }, [toast]);

  /* 载入列表 + 释义表 */
  useEffect(() => {
    let alive = true;
    void listMediaItems().then((rows) => {
      if (alive) setItems(rows);
    });
    void loadArticleGlossary().then((g) => {
      if (alive) setGlossaryReady(!!g);
    });
    return () => {
      alive = false;
    };
  }, []);

  const refreshList = useCallback(async () => {
    setItems(await listMediaItems());
  }, []);

  const refreshCache = useCallback(async () => {
    const d = desktopMedia();
    if (!d) {
      setCache(null);
      return;
    }
    try {
      setCache(await d.cacheInfo());
    } catch {
      setCache(null);
    }
  }, []);

  useEffect(() => {
    if (desktop) void refreshCache();
  }, [desktop, refreshCache, items]);

  /* 当前剧集变化 → 重置播放状态与时间快照（续播位置由 openItem 预先写入 pendingSeek） */
  useEffect(() => {
    if (!active) return;
    player.resetTime();
    setSelected(null);
    clearSelection();
    setLoopCue(false);
    timeRef.current = { t: 0, d: active.probe?.duration ?? active.duration ?? 0 };
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /* 准备播放地址：桌面端 探测/直连/缓存/转码；Web 端取会话 blob */
  useEffect(() => {
    if (!active) {
      setVideoUrl(null);
      setVideoMissing(false);
      setPrep(null);
      return;
    }
    let cancelled = false;
    let offJob: (() => void) | null = null;
    setVideoUrl(null);
    setVideoMissing(false);
    setPrep({ phase: 'preparing', progress: 0 });
    const d = desktopMedia();
    if (d && active.videoPath) {
      const filePath = active.videoPath;
      const fileName = active.fileName;
      const fail = (msg: string) => {
        if (!cancelled) setPrep({ phase: 'error', error: msg, progress: 0 });
      };
      const startJob = (jobId: string, mode?: string) => {
        const onEv = (ev: MediaJobEvent) => {
          if (cancelled || ev.jobId !== jobId) return;
          if (ev.state === 'running') {
            setPrep({ phase: 'transcoding', jobId, mode, progress: ev.progress, speed: ev.speed });
          } else if (ev.state === 'done') {
            if (ev.url) {
              setPrep(null);
              setVideoUrl(ev.url);
            } else {
              setPrep({ phase: 'error', jobId, progress: 1, error: '转码完成但没有返回播放地址' });
            }
          } else if (ev.state === 'error') {
            setPrep({ phase: 'error', jobId, progress: ev.progress, error: ev.error ?? '转码失败' });
          } else if (ev.state === 'cancelled') {
            setPrep({ phase: 'error', jobId, progress: ev.progress, error: '已取消转码' });
          }
        };
        offJob = d.onJob(onEv);
        void d
          .jobStatus(jobId)
          .then((st) => {
            if (cancelled || !st) return;
            if (st.state === 'done' && st.url) {
              setPrep(null);
              setVideoUrl(st.url);
            } else if (st.state === 'error') {
              setPrep({ phase: 'error', jobId, progress: st.progress, error: st.error ?? '转码失败' });
            } else if (st.state === 'cancelled') {
              setPrep({ phase: 'error', jobId, progress: st.progress, error: '已取消转码' });
            } else if (st.state === 'running' || st.state === 'queued') {
              setPrep({ phase: 'transcoding', jobId, mode: st.mode, progress: st.progress, speed: st.speed });
            }
          })
          .catch(() => {
            /* 状态查询失败不影响后续事件推送 */
          });
      };
      void d
        .ensurePlayable(filePath, fileName)
        .then((r) => {
          if (cancelled) return;
          if (r.ok) {
            if (r.url) {
              setPrep(null);
              setVideoUrl(r.url);
            } else if (r.jobId) {
              setPrep({ phase: 'transcoding', jobId: r.jobId, mode: r.mode, progress: 0 });
              startJob(r.jobId, r.mode);
            } else {
              fail('准备播放失败');
            }
            return;
          }
          if (r.error?.includes('缺少 ffmpeg')) {
            setFfmpegMissing(true);
            // 没有 ffmpeg：退回直接用原文件播放（能播的容器照样能播）
            void d.register(filePath).then((reg) => {
              if (cancelled) return;
              if (reg.ok && reg.url) {
                setPrep(null);
                setVideoUrl(reg.url);
              } else {
                fail(reg.error ?? '找不到视频文件（可能被移动或删除）');
              }
            });
            return;
          }
          fail(r.error ?? '准备播放失败');
        })
        .catch((err) => fail(err instanceof Error ? err.message : '准备播放失败'));
    } else if (active.origin === 'rss' && active.remoteUrl) {
      /* RSS / 远程媒体：经主进程 __remote__ 代理（支持 Range），Web 端直接使用远端地址 */
      void resolveRemoteUrl(active)
        .then((r) => {
          if (cancelled) return;
          if (r.url) {
            setPrep(null);
            setVideoUrl(r.url);
          } else {
            setPrep({ phase: 'error', error: r.error ?? '无法连接该订阅源', progress: 0 });
          }
        })
        .catch((err) => {
          if (!cancelled) setPrep({ phase: 'error', error: err instanceof Error ? err.message : '无法连接该订阅源', progress: 0 });
        });
    } else {
      const u = getSessionVideo(active.id);
      if (u) {
        setPrep(null);
        setVideoUrl(u);
      } else {
        setPrep(null);
        setVideoMissing(true);
      }
    }
    return () => {
      cancelled = true;
      offJob?.();
    };
  }, [active?.id, active?.videoPath, active?.remoteUrl, prepNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  /* 把 <video> 绑定到播放器状态仓库 */
  useEffect(() => {
    if (!active || !videoUrl) return;
    const v = videoRef.current;
    if (!v) return;
    player.attach(v);
    return () => {
      player.attach(null);
    };
  }, [active?.id, videoUrl]);

  /* 进度上报：每秒（播放中）+ 暂停/切走/隐藏/关窗时补一次 */
  useEffect(() => {
    const id = active?.id;
    if (!id) return;
    const itemCues = active.cues;
    const itemDur = active.probe?.duration ?? active.duration ?? 0;
    const save = () => {
      const { t, d } = timeRef.current;
      if (!Number.isFinite(t) || t <= 0.5) return;
      const at = clampMediaTime(t, d > 0 ? d : itemDur);
      const idx = findCueIndex(itemCues, at);
      void saveMediaProgress(id, { currentTime: at, cueIndex: idx >= 0 ? idx : undefined });
    };
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (v && !v.paused && v.readyState >= 1) save();
    }, 1000);
    const onVis = () => {
      if (document.visibilityState === 'hidden') save();
    };
    const onPageHide = () => save();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      save();
    };
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveNow = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    const { t, d } = timeRef.current;
    if (!Number.isFinite(t) || t <= 0.5) return;
    const at = clampMediaTime(t, d);
    const idx = findCueIndex(cuesRef.current, at);
    await saveMediaProgress(id, { currentTime: at, cueIndex: idx >= 0 ? idx : undefined });
  }, []);

  /* 键盘快捷键：空格 / ←→ / L / M（弹窗打开时不响应） */
  useEffect(() => {
    if (!active || subPick || extract || aiDialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (onlineDialog) return; // 弹窗自己处理 Esc
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (calib) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setCalib(null);
        } else if (e.key === ' ') {
          if (tag === 'BUTTON') return;
          e.preventDefault();
          player.toggle();
        }
        return;
      }
      if (e.key === 'Escape' && !isFullscreenRef.current && (selected || selection)) {
        e.preventDefault();
        setSelected(null);
        clearSelection();
        return;
      }
      if (e.key === 'Escape' && isFullscreenRef.current) {
        e.preventDefault();
        void toggleFullscreen();
        return;
      }
      if (e.key === ' ') {
        if (tag === 'BUTTON') return;
        e.preventDefault();
        player.toggle();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        player.nudge(e.shiftKey ? -1 : -5);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        player.nudge(e.shiftKey ? 1 : 5);
      } else if (e.key === 'l' || e.key === 'L') {
        player.setLoop(!player.state.loop);
      } else if (e.key === 'm' || e.key === 'M') {
        player.setMuted(!player.state.muted);
      } else if ((e.key === '-' || e.key === '_') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        player.nudgeSubtitleSize(-SUBTITLE_SIZE_STEP);
      } else if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        player.nudgeSubtitleSize(SUBTITLE_SIZE_STEP);
      } else if (e.key === 'f' || e.key === 'F') {
        if (active?.kind !== 'audio' && videoRef.current) {
          e.preventDefault();
          void toggleFullscreen();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, subPick, extract, onlineDialog, aiDialog, calib, toggleFullscreen, selected, selection, clearSelection]);

  /* 字幕侧栏跟随当前句 */
  useEffect(() => {
    if (!follow) return;
    if (curIdx < 0) return;
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector<HTMLElement>(`[data-cue="${curIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [curIdx, follow, showAllCues]);

  /* ── 外部字幕读取（选文件 / 拖入 / 同名字幕） ─────────────────────────── */

  const readSubtitlePath = useCallback(
    async (sub: { path: string; name: string }): Promise<{ cues: MediaCue[]; name: string; path: string } | null> => {
      const d = desktopMedia();
      if (!d) return null;
      const read = await d.readSubtitle(sub.path);
      if (!read.ok || !read.content) {
        setToast(read.error ?? `读取字幕「${sub.name}」失败`);
        return null;
      }
      try {
        const parsed = parseSubtitles(read.content, sub.name);
        if (parsed.length === 0) {
          setToast(`字幕「${sub.name}」里没有可用台词`);
          return null;
        }
        return { cues: parsed, name: sub.name, path: sub.path };
      } catch (err) {
        setToast(err instanceof Error ? err.message : `字幕「${sub.name}」解析失败`);
        return null;
      }
    },
    [],
  );

  /** 读取视频同目录下的同名字幕文件（movie.srt / movie.en.srt + movie.zh.srt），合并成一条字幕 */
  const readSiblingSubtitles = useCallback(
    async (videoPath: string): Promise<{ cues: MediaCue[]; label: string; path: string | null } | null> => {
      const d = desktopMedia();
      if (!d) return null;
      try {
        const r = await d.findSubtitle(videoPath);
        if (!r.ok || !r.items?.length) return null;
        const tracks: MediaCue[][] = [];
        const names: string[] = [];
        for (const it of r.items.slice(0, 2)) {
          const read = await d.readSubtitle(it.path);
          if (!read.ok || !read.content) continue;
          try {
            const parsed = parseSubtitles(read.content, it.name);
            if (parsed.length > 0) {
              tracks.push(parsed);
              names.push(it.name);
            }
          } catch {
            /* 单个字幕文件解析失败不影响另一个 */
          }
        }
        if (tracks.length === 0) return null;
        const merged = combineTracks(tracks);
        if (merged.length === 0) return null;
        return {
          cues: merged,
          label: names.join(' + '),
          path: names.length === 1 ? r.items[0].path : null,
        };
      } catch {
        return null;
      }
    },
    [],
  );

  /* ── 打开 / 返回 / 删除 ──────────────────────────────────────────────── */

  const openItem = useCallback(async (item: MediaItem) => {
    let fresh = (await getMediaItem(item.id)) ?? item;
    const d = desktopMedia();
    if (d && fresh.videoPath && !fresh.probe) {
      try {
        const pr = await d.probe(fresh.videoPath);
        if (pr.ok && pr.probe) {
          await patchMediaItem(fresh.id, { probe: pr.probe, duration: pr.probe.duration });
          fresh = { ...fresh, probe: pr.probe, duration: pr.probe.duration };
        } else if (pr.error?.includes('缺少 ffmpeg')) {
          setFfmpegMissing(true);
        }
      } catch {
        /* 探测失败不阻塞打开 */
      }
    }
    // 还没字幕的剧集：看看同目录有没有后来放进去的同名字幕文件，有就自动加载
    if (d && fresh.videoPath && fresh.cues.length === 0) {
      const sib = await readSiblingSubtitles(fresh.videoPath);
      if (sib) {
        const patch: Partial<MediaItem> = { cues: sib.cues, subtitleName: sib.label, subtitlePath: sib.path };
        await patchMediaItem(fresh.id, patch);
        fresh = { ...fresh, ...patch };
        setToast(`已自动加载同目录字幕「${sib.label}」，共 ${sib.cues.length} 条`);
      }
    }
    const dur = fresh.probe?.duration ?? fresh.duration;
    // 续播：取 DB 与本地镜像中较新的一份，并按当前时长夹取
    const prog = await readMediaProgress(fresh.id, dur);
    pendingSeek.current = prog?.currentTime ?? 0;
    timeRef.current = { t: 0, d: dur ?? 0 };
    setActive(fresh);
    setSelected(null);
    clearSelection();
    setSubPick(null);
    setExtract(null);
    setToast(null);
    void refreshList();
  }, [readSiblingSubtitles, refreshList]);

  const goBack = useCallback(async () => {
    await saveNow();
    player.pause();
    setActive(null);
    setSelected(null);
    clearSelection();
    setSubPick(null);
    setExtract(null);
    setShadowStep(null);
    setShadowActive(false);
    void refreshList();
  }, [refreshList, saveNow]);

  const removeItem = useCallback(
    async (item: MediaItem) => {
      if (
        !window.confirm(
          `删除剧集「${item.title}」？\n字幕文本与续播进度会一并删除，视频文件本身不受影响。`,
        )
      ) {
        return;
      }
      await deleteMediaItem(item.id);
      if (activeIdRef.current === item.id) setActive(null);
      await refreshList();
      setToast('已删除');
    },
    [refreshList],
  );

  /* ── 内嵌字幕提取（导入 / 播放中共用） ───────────────────────────────── */

  const runExtract = useCallback(async (filePath: string, selected: number[]): Promise<{ cues: MediaCue[]; label: string }> => {
    const d = desktopMedia();
    if (!d) throw new Error('仅桌面版支持内嵌字幕提取');
    const tracks: MediaCue[][] = [];
    for (const idx of selected) {
      const r = await d.extractSubtitle(filePath, idx);
      if (!r.ok || !r.content) throw new Error(r.error ?? '提取内嵌字幕失败');
      tracks.push(parseSubtitles(r.content, ''));
    }
    const combined = combineTracks(tracks);
    if (combined.length === 0) throw new Error('没有提取到字幕内容');
    return { cues: combined, label: `内嵌字幕（${selected.length} 轨）` };
  }, []);

  /* ── 导入 ────────────────────────────────────────────────────────────── */

  const pickExternalSubtitle = useCallback(async (): Promise<{ name: string; path: string; cues: MediaCue[] } | null> => {
    const d = desktopMedia();
    if (!d) return null;
    const sub = await d.pickSubtitle();
    if (!sub) return null;
    return readSubtitlePath(sub);
  }, [readSubtitlePath]);

  const finishDesktopImport = useCallback(
    async (
      picked: { path: string; name: string },
      probe: MediaProbe | undefined,
      parsed: MediaCue[],
      /** undefined = 本次不带字幕（已有条目保留原字幕，新条目为无字幕） */
      subtitleName: string | undefined,
      subtitlePath: string | null,
    ) => {
      const sourceKey = makeDesktopSourceKey(picked.path);
      const kind = mediaKindOf(picked.name, probe);
      const existing = await findMediaItemByPath(picked.path);
      if (existing) {
        // 同一视频/音频重新导入：复用原条目（续播进度保留），只在本次带了字幕时更新字幕/路径
        const patch: Partial<MediaItem> = {
          sourceKey,
          videoPath: picked.path,
          fileName: picked.name,
          kind,
          duration: probe?.duration ?? existing.duration,
        };
        if (subtitleName !== undefined) {
          patch.subtitleName = subtitleName;
          patch.subtitlePath = subtitlePath;
          patch.cues = parsed;
        }
        if (probe) patch.probe = probe;
        await patchMediaItem(existing.id, patch);
        await refreshList();
        const fresh = await getMediaItem(existing.id);
        if (fresh) await openItem(fresh);
        setToast(
          subtitleName !== undefined
            ? `已更新「${existing.title}」的字幕（续播进度保留）`
            : `已更新「${existing.title}」（续播进度保留）`,
        );
        return;
      }
      let id = await pickStableMediaId(sourceKey);
      if (!id) id = makeMediaId();
      const item: MediaItem = {
        id,
        sourceKey,
        title: stripExt(picked.name),
        fileName: picked.name,
        videoPath: picked.path,
        subtitlePath: null,
        probe,
        duration: probe?.duration,
        kind,
        origin: 'local',
        cues: parsed,
        createdAt: Date.now(),
      };
      if (subtitleName !== undefined) {
        item.subtitleName = subtitleName;
        item.subtitlePath = subtitlePath;
      }
      await saveMediaItem(item);
      await refreshList();
      await openItem(item);
      setToast(
        parsed.length > 0
          ? `已导入「${item.title}」，共 ${parsed.length} 条字幕`
          : `已导入「${item.title}」（暂无字幕：之后可提取内嵌字幕或添加字幕文件）`,
      );
    },
    [openItem, refreshList],
  );

  const importDesktopVideo = useCallback(
    async (picked: { path: string; name: string }, external?: { path: string; name: string } | null) => {
      const d = desktopMedia();
      if (!d) return;
      let probe: MediaProbe | undefined;
      const pr = await d.probe(picked.path);
      if (pr.ok && pr.probe) {
        probe = pr.probe;
      } else if (pr.error?.includes('缺少 ffmpeg')) {
        setFfmpegMissing(true);
      }
      // 拖入时同批带了字幕文件：直接用它（解析失败则提示后继续无字幕导入）
      if (external) {
        const ext = await readSubtitlePath(external);
        if (ext) {
          await finishDesktopImport(picked, probe, ext.cues, ext.name, ext.path);
          return;
        }
      }
      const textStreams = (probe?.subtitles ?? []).filter((s) => s.text);
      const graphicCount = (probe?.subtitles ?? []).filter((s) => !s.text).length;
      if (textStreams.length > 0) {
        // 有内嵌文字字幕轨：让用户勾选要提取的字幕轨（弹窗里也可选「无字幕直接导入」）
        setSubPick({
          filePath: picked.path,
          fileName: picked.name,
          probe,
          streams: textStreams,
          graphicCount,
          selected: defaultSelectedStreams(textStreams),
        });
        return;
      }
      // 没有内嵌文字字幕：先看同目录有没有同名字幕文件
      const sib = await readSiblingSubtitles(picked.path);
      if (sib) {
        await finishDesktopImport(picked, probe, sib.cues, sib.label, sib.path);
        setToast(`已导入并自动匹配字幕「${sib.label}」，共 ${sib.cues.length} 条`);
        return;
      }
      // 没字幕也允许导入：之后可提取内嵌字幕或添加字幕文件
      await finishDesktopImport(picked, probe, [], undefined, null);
      if (graphicCount > 0) {
        setToast('已导入（该视频只带图形字幕 PGS/DVD，无法提取成文字；可稍后添加字幕文件）');
      }
    },
    [finishDesktopImport, readSiblingSubtitles, readSubtitlePath],
  );

  const importDesktop = useCallback(async () => {
    const d = desktopMedia();
    if (!d) return;
    const picked = await d.pickVideo();
    if (!picked) return;
    await importDesktopVideo(picked);
  }, [importDesktopVideo]);

  const confirmEmbeddedImport = useCallback(async () => {
    const sp = subPick;
    if (!sp || importing) return;
    if (sp.selected.length === 0) {
      setToast('请至少勾选一条字幕轨');
      return;
    }
    setImporting(true);
    try {
      const r = await runExtract(sp.filePath, sp.selected);
      await finishDesktopImport(
        { path: sp.filePath, name: sp.fileName },
        sp.probe,
        r.cues,
        r.label,
        null,
      );
    } catch (err) {
      setToast(err instanceof Error ? err.message : '提取字幕失败');
    } finally {
      setImporting(false);
      setSubPick(null);
    }
  }, [finishDesktopImport, importing, runExtract, subPick]);

  const chooseExternalFromPicker = useCallback(async () => {
    const sp = subPick;
    if (!sp || importing) return;
    const ext = await pickExternalSubtitle();
    if (!ext) {
      setToast('已取消：请重新选择字幕文件');
      return;
    }
    setImporting(true);
    try {
      await finishDesktopImport(
        { path: sp.filePath, name: sp.fileName },
        sp.probe,
        ext.cues,
        ext.name,
        ext.path,
      );
    } finally {
      setImporting(false);
      setSubPick(null);
    }
  }, [finishDesktopImport, importing, pickExternalSubtitle, subPick]);

  const importWithoutSubtitle = useCallback(async () => {
    const sp = subPick;
    if (!sp || importing) return;
    setImporting(true);
    try {
      await finishDesktopImport({ path: sp.filePath, name: sp.fileName }, sp.probe, [], undefined, null);
    } finally {
      setImporting(false);
      setSubPick(null);
    }
  }, [finishDesktopImport, importing, subPick]);

  const startImport = useCallback(() => {
    if (desktopMedia()) {
      void importDesktop();
    } else {
      videoInputRef.current?.click();
    }
  }, [importDesktop]);

  const importWebVideoFile = useCallback(
    async (vf: File, subFile?: File | null) => {
      let parsed: MediaCue[] = [];
      let subOk = false;
      if (subFile) {
        try {
          const buf = await subFile.arrayBuffer();
          parsed = parseSubtitles(decodeSubtitleBytes(buf), subFile.name);
          subOk = parsed.length > 0;
        } catch (err) {
          setToast(err instanceof Error ? err.message : '字幕解析失败，已按无字幕导入');
        }
      }
      const sourceKey = makeWebSourceKey({ name: vf.name, size: vf.size, lastModified: vf.lastModified });
      const kind = mediaKindOf(vf.name);
      const existing = await findMediaItemByWebFile(vf);
      let item: MediaItem;
      if (existing) {
        // 同一个文件重新导入：复用原条目（续播进度保留），本次带字幕才更新字幕
        const patch: Partial<MediaItem> = { sourceKey, fileName: vf.name, videoPath: null, kind };
        if (subOk && subFile) {
          patch.subtitleName = subFile.name;
          patch.subtitlePath = null;
          patch.cues = parsed;
        }
        await patchMediaItem(existing.id, patch);
        item = (await getMediaItem(existing.id)) ?? { ...existing, ...patch };
        setSessionVideo(item.id, vf);
        setToast(
          subOk && subFile
            ? `已更新「${item.title}」的字幕（续播进度保留）`
            : `已重新关联「${item.title}」（续播进度${existing.cues.length ? '与字幕' : ''}保留）`,
        );
      } else {
        item = {
          id: makeMediaId(),
          sourceKey,
          title: stripExt(vf.name),
          fileName: vf.name,
          videoPath: null,
          subtitlePath: null,
          kind,
          origin: 'local',
          cues: parsed,
          createdAt: Date.now(),
        };
        if (subOk && subFile) item.subtitleName = subFile.name;
        await saveMediaItem(item);
        setSessionVideo(item.id, vf);
        setToast(
          subOk && subFile
            ? `已导入「${item.title}」，共 ${parsed.length} 条字幕`
            : `已导入「${item.title}」（暂无字幕：可播放后点「添加字幕文件」）`,
        );
      }
      await refreshList();
      await openItem(item);
    },
    [openItem, refreshList],
  );

  const onWebVideoPicked = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      void importWebVideoFile(file);
    },
    [importWebVideoFile],
  );

  const attachWebSubtitle = useCallback(
    async (subFile: File) => {
      if (!active) {
        setToast('请先打开或导入一集视频，再添加字幕');
        return;
      }
      let parsed: MediaCue[];
      try {
        const buf = await subFile.arrayBuffer();
        parsed = parseSubtitles(decodeSubtitleBytes(buf), subFile.name);
      } catch (err) {
        setToast(err instanceof Error ? err.message : '字幕解析失败');
        return;
      }
      const had = active.cues.length > 0;
      await patchMediaItem(active.id, { subtitleName: subFile.name, subtitlePath: null, cues: parsed });
      setActive((prev) =>
        prev && prev.id === active.id
          ? { ...prev, subtitleName: subFile.name, subtitlePath: null, cues: parsed }
          : prev,
      );
      setSelected(null);
      setToast(`${had ? '已换用' : '已添加'}字幕「${subFile.name}」，共 ${parsed.length} 条`);
    },
    [active],
  );

  const onWebSubtitlePicked = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const subFile = e.target.files?.[0];
      e.target.value = '';
      if (!subFile) return;
      await attachWebSubtitle(subFile);
    },
    [attachWebSubtitle],
  );

  /** 找不到文件时重新选视频（桌面端写完路径并重探测；Web 端换 blob） */
  const repickVideo = useCallback(async () => {
    if (!active) return;
    const d = desktopMedia();
    if (d) {
      const picked = await d.pickVideo();
      if (!picked) return;
      let probe = active.probe;
      try {
        const pr = await d.probe(picked.path);
        if (pr.ok && pr.probe) probe = pr.probe;
        else if (pr.error?.includes('缺少 ffmpeg')) setFfmpegMissing(true);
      } catch {
        /* 探测失败保留旧信息 */
      }
      const patch: Partial<MediaItem> = {
        sourceKey: makeDesktopSourceKey(picked.path),
        videoPath: picked.path,
        fileName: picked.name,
        duration: probe?.duration ?? active.duration,
      };
      if (probe) patch.probe = probe;
      await patchMediaItem(active.id, patch);
      setActive((prev) => (prev ? { ...prev, ...patch } : prev));
      setVideoMissing(false);
      setPrepNonce((n) => n + 1);
      await refreshList();
      return;
    }
    reselectInputRef.current?.click();
  }, [active, refreshList]);

  const onWebReselect = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !active) return;
      const url = setSessionVideo(active.id, file);
      const sourceKey = makeWebSourceKey({ name: file.name, size: file.size, lastModified: file.lastModified });
      await patchMediaItem(active.id, { sourceKey, fileName: file.name });
      setActive((prev) => (prev ? { ...prev, sourceKey, fileName: file.name } : prev));
      setVideoUrl(url);
      setVideoMissing(false);
      setToast('已重新关联视频文件（仅本次会话有效）');
    },
    [active],
  );

  /* ── 播放中：提取内嵌字幕 / 换外部字幕 / 取消转码 ────────────────────── */

  const openExtractDialog = useCallback(async () => {
    if (!active) return;
    const d = desktopMedia();
    if (!d) return;
    let probe = active.probe;
    if (!probe) {
      if (!active.videoPath) {
        setToast('找不到原视频文件，无法提取内嵌字幕');
        return;
      }
      const pr = await d.probe(active.videoPath);
      if (!pr.ok || !pr.probe) {
        if (pr.error?.includes('缺少 ffmpeg')) setFfmpegMissing(true);
        setToast(pr.error ?? '无法探测视频');
        return;
      }
      const freshProbe = pr.probe;
      probe = freshProbe;
      await patchMediaItem(active.id, { probe: freshProbe, duration: freshProbe.duration });
      setActive((prev) =>
        prev && prev.id === active.id ? { ...prev, probe: freshProbe, duration: freshProbe.duration } : prev,
      );
    }
    const streams = (probe?.subtitles ?? []).filter((s) => s.text);
    const graphicCount = (probe?.subtitles ?? []).length - streams.length;
    if (streams.length === 0) {
      setToast(graphicCount > 0 ? '该视频只有图形字幕（PGS/DVD），无法提取成文字' : '该视频没有内嵌字幕轨');
      return;
    }
    setExtract({ streams, graphicCount, selected: defaultSelectedStreams(streams) });
  }, [active]);

  const confirmExtract = useCallback(async () => {
    const ex = extract;
    if (!ex || !active || !active.videoPath || extracting) return;
    if (ex.selected.length === 0) {
      setToast('请至少勾选一条字幕轨');
      return;
    }
    setExtracting(true);
    try {
      const r = await runExtract(active.videoPath, ex.selected);
      await patchMediaItem(active.id, { cues: r.cues, subtitleName: r.label, subtitlePath: null });
      setActive((prev) =>
        prev && prev.id === active.id ? { ...prev, cues: r.cues, subtitleName: r.label, subtitlePath: null } : prev,
      );
      setExtract(null);
      setSelected(null);
      setToast(`已提取 ${r.cues.length} 条内嵌字幕`);
    } catch (err) {
      setToast(err instanceof Error ? err.message : '提取字幕失败');
    } finally {
      setExtracting(false);
    }
  }, [active, extract, extracting, runExtract]);

  const applyDesktopSubtitle = useCallback(
    async (sub: { path: string; name: string }) => {
      if (!active) return;
      const ext = await readSubtitlePath(sub);
      if (!ext) return;
      const had = active.cues.length > 0;
      await patchMediaItem(active.id, { cues: ext.cues, subtitleName: ext.name, subtitlePath: ext.path });
      setActive((prev) =>
        prev && prev.id === active.id ? { ...prev, cues: ext.cues, subtitleName: ext.name, subtitlePath: ext.path } : prev,
      );
      setSelected(null);
      setToast(`${had ? '已换用' : '已添加'}字幕「${ext.name}」，共 ${ext.cues.length} 条`);
    },
    [active, readSubtitlePath],
  );

  const changeExternalSubtitle = useCallback(async () => {
    if (!active) return;
    const ext = await pickExternalSubtitle();
    if (!ext) return;
    await applyDesktopSubtitle(ext);
  }, [active, applyDesktopSubtitle, pickExternalSubtitle]);

  /* ── 拖拽导入（视频 + 字幕可一起拖入） ─────────────────────────────────── */

  const hasFiles = (e: DragEvent<HTMLDivElement>) => Array.from(e.dataTransfer.types ?? []).includes('Files');

  const onDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }, []);

  const onDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }, []);

  const onDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length === 0) return;
      const d = desktopMedia();
      if (d) {
        const entries = files.map((f) => ({
          name: f.name,
          path: d.getPathForFile(f),
          ext: extsLower(f.name),
        }));
        const videos = entries.filter((x) => x.path && MEDIA_FILE_EXTS.has(x.ext));
        const subs = entries.filter((x) => x.path && SUBTITLE_FILE_EXTS.has(x.ext));
        if (videos.length === 0 && subs.length === 0) {
          setToast('未识别到本地视频 / 音频或字幕文件（支持 mp4 / webm / mov / mkv / avi… mp3 / m4a / wav… 与 SRT / VTT / ASS）');
          return;
        }
        if (videos.length > 0) {
          const v = videos[0];
          await importDesktopVideo(
            { path: v.path, name: v.name },
            subs[0] ? { path: subs[0].path, name: subs[0].name } : null,
          );
          if (videos.length > 1) {
            setToast(`一次导入一个文件：已导入「${stripExt(v.name)}」，其余 ${videos.length - 1} 个请再拖一次`);
          }
          return;
        }
        if (active) {
          await applyDesktopSubtitle({ path: subs[0].path, name: subs[0].name });
        } else {
          setToast('把视频和字幕一起拖入即可；或打开某一集后再把字幕拖进来');
        }
        return;
      }
      const videoFiles = files.filter((f) => MEDIA_FILE_EXTS.has(extsLower(f.name)));
      const subFiles = files.filter((f) => SUBTITLE_FILE_EXTS.has(extsLower(f.name)));
      if (videoFiles.length > 0) {
        await importWebVideoFile(videoFiles[0], subFiles[0] ?? null);
        if (videoFiles.length > 1) {
          setToast(`一次导入一个文件：已导入「${stripExt(videoFiles[0].name)}」，其余 ${videoFiles.length - 1} 个请再拖一次`);
        }
        return;
      }
      if (subFiles.length > 0) {
        if (active) {
          await attachWebSubtitle(subFiles[0]);
        } else {
          setToast('把视频和字幕一起拖入即可；或打开某一集后再把字幕拖进来');
        }
        return;
      }
      setToast('未识别到视频 / 音频或字幕文件（支持 mp4 / webm / mov / mkv / avi… mp3 / m4a / wav… 与 SRT / VTT / ASS）');
    },
    [active, applyDesktopSubtitle, attachWebSubtitle, importDesktopVideo, importWebVideoFile],
  );

  const cancelPrep = useCallback(() => {
    const jobId = prep?.jobId;
    if (!jobId) return;
    void desktopMedia()?.cancelJob(jobId);
  }, [prep]);

  const onClearCache = useCallback(async () => {
    const d = desktopMedia();
    if (!d) return;
    if (
      !window.confirm(
        '清空转码缓存？已缓存的可播放副本会被删除，下次播放这些视频时需要重新转码（原视频文件不受影响）。',
      )
    ) {
      return;
    }
    const r = await d.clearCache();
    await refreshCache();
    setToast(r.ok ? `已清空缓存：${r.removed} 个文件，释放 ${formatBytes(r.bytes)}` : '清空缓存失败');
  }, [refreshCache]);

  /* ── 点词 / 生词 / 收藏 ─────────────────────────────────────────────── */

  const onWord = useCallback(
    (word: string, _raw: string, cue: MediaCue) => {
      // 点词暂停视频，方便看释义
      player.pause();
      clearSelection();
      if (!glossaryReady) {
        setToast('释义表还在加载，请稍候再点');
        return;
      }
      const entry = lookupArticleWord(word);
      setSelected({ word, entry, cue });
    },
    [glossaryReady, clearSelection],
  );

  /** 在字幕上划选单词/整句：暂停视频，显示释义或翻译 */
  const handleSubtitleMouseUp = useCallback(
    (cue: MediaCue, e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button')) return; // 字幕浮层里的小按钮不触发划选
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (!text) return;
      const anchor = sel.anchorNode;
      const focus = sel.focusNode;
      if (!anchor || !focus || !e.currentTarget.contains(anchor) || !e.currentTarget.contains(focus)) return;
      player.pause();
      if (!glossaryReady) {
        setToast('释义表还在加载，请稍候再点');
        return;
      }
      const seen = new Set<string>();
      const words: string[] = [];
      const re = /[A-Za-z][A-Za-z'’-]*/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) && words.length < 12) {
        const w = m[0].replace(/['’-]+$/, '');
        const key = w.toLowerCase();
        if (!w || seen.has(key)) continue;
        seen.add(key);
        words.push(w);
      }
      if (words.length === 1 && !/[\u4e00-\u9fff]/.test(text)) {
        setSelection(null);
        setSelected({ word: words[0], entry: lookupArticleWord(words[0]), cue });
        return;
      }
      const entries = words.map((word) => ({ word, entry: lookupArticleWord(word) }));
      setSelected(null);
      setSelection({ text, cue, entries });
      if (!cue.zh) {
        const cfg = loadAiConfig();
        if (!isAssistantConfigured(cfg)) {
          setSelection((prev) => (prev ? { ...prev, translationState: 'need-config' } : prev));
        } else {
          requestSelectionTranslation(text);
        }
      }
    },
    [glossaryReady, requestSelectionTranslation],
  );

  const addCurrentWord = useCallback(async () => {
    if (!selected) return;
    if (!selected.entry) {
      setToast('释义表里没有收录这个词');
      return;
    }
    const r = await addMediaWord(selected.entry);
    setToast(
      r.created
        ? `已加入「看剧生词」：${selected.entry.w}（可在词库与复习里找到）`
        : `「${selected.entry.w}」已经在「看剧生词」里了（学习进度保留）`,
    );
  }, [selected]);

  const favoriteCue = useCallback(async (cue: MediaCue) => {
    const r = await addMediaFavoriteSentence(cue.text, cue.zh ?? '');
    setToast(
      r.added
        ? `已收藏到「看剧收藏」（共 ${r.total} 句，可在文章页跟打）`
        : '这句已经在「看剧收藏」里了',
    );
  }, []);

  /* ── 在线字幕 / 时间校准 / 导出 .srt ──────────────────────────────────── */

  const handleOnlineImported = useCallback(
    async (updated: MediaItem, cand: OnlineSubtitleCandidate) => {
      setActive((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
      setOnlineDialog(null);
      setSelected(null);
      setCalib(null);
      await refreshList();
      setToast(
        `已导入在线字幕：${updated.cues.length} 句（来源：${cand.assistantUsed ? 'AI 助手提取 · ' : ''}${cand.title || '网页文字稿'}）${
          cand.estimated ? '；时间轴为估算，可在字幕列表点「✎ 校准」逐句微调' : ''
        }`,
      );
    },
    [refreshList],
  );

  const handleAiImported = useCallback(
    async (updated: MediaItem) => {
      setActive((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
      setAiDialog(false);
      setSelected(null);
      setCalib(null);
      await refreshList();
      setToast(
        `AI 已生成 ${updated.cues.length} 句字幕，可在字幕列表点「✎ 校准」逐句微调时间，或导出 .srt 继续校对`,
      );
    },
    [refreshList],
  );

  const openCalib = useCallback(
    (index: number) => {
      const cue = cuesRef.current[index];
      if (!cue) return;
      if (ps.playing) player.pause();
      setSelected(null);
      if (videoRef.current && Math.abs(timeRef.current.t - cue.start) > 0.05) {
        player.seek(cue.start);
      }
      setCalib({ index, start: formatCueTime(cue.start), end: formatCueTime(cue.end) });
    },
    [ps.playing],
  );

  const applyCalib = useCallback(async () => {
    if (!calib || !active) return;
    const s = parseTimeInput(calib.start);
    const e = parseTimeInput(calib.end);
    if (s === null || e === null) {
      setCalib({ ...calib, error: '时间格式应为 mm:ss.SS（如 01:23.45）或秒数' });
      return;
    }
    const res = applyCueTiming(cuesRef.current, calib.index, s, e, ps.duration || active.duration || undefined);
    if (!res.ok) {
      setCalib({ ...calib, error: res.error });
      return;
    }
    await patchMediaItem(active.id, { cues: res.cues });
    setActive((prev) => (prev && prev.id === active.id ? { ...prev, cues: res.cues } : prev));
    setCalib(null);
    setToast(`已校准第 ${calib.index + 1} 句：${formatCueTime(s)} → ${formatCueTime(e)}`);
    void refreshList();
  }, [calib, active, ps.duration, refreshList]);

  const exportSrt = useCallback(() => {
    const list = cuesRef.current;
    if (!active || list.length === 0) return;
    const srt = cuesToSrt(list);
    const blob = new Blob([srt], { type: 'application/x-subrip;charset=utf-8' });
    const link = document.createElement('a');
    const safe = active.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'subtitles';
    link.href = URL.createObjectURL(blob);
    link.download = `${safe}.srt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    setToast(`已导出字幕：${safe}.srt（可在外部工具继续校对后导入）`);
  }, [active]);

  /* ── 渲染 ────────────────────────────────────────────────────────────── */

  const subtitleLang = ps.subtitleLang;
  const showEn = subtitleLang !== 'zh';
  const showZh = subtitleLang !== 'en';

  /** 视频（非纯音频）在播时字幕显示在视频画面内的浮层里，不占下方大字幕区 */
  const showOverlay = Boolean(videoUrl && active && active.kind !== 'audio');
  const calibCue = calib && active ? active.cues[calib.index] ?? null : null;

  const prepBusy = prep?.phase === 'preparing' || prep?.phase === 'transcoding';

  /* 媒体库分类统计与筛选：全部 / 视频 / 音频 / 播客 */
  const categoryCounts: Record<MediaCategory, number> = { video: 0, audio: 0, podcast: 0 };
  for (const it of items ?? []) categoryCounts[mediaCategoryOf(it)] += 1;
  const visibleItems: MediaItem[] =
    kindFilter === 'all' ? (items ?? []) : (items ?? []).filter((it) => mediaCategoryOf(it) === kindFilter);
  const categoryOptions: { value: 'all' | MediaCategory; label: string; count: number }[] = [
    { value: 'all', label: '全部', count: items?.length ?? 0 },
    { value: 'video', label: MEDIA_CATEGORY_LABELS.video, count: categoryCounts.video },
    { value: 'audio', label: MEDIA_CATEGORY_LABELS.audio, count: categoryCounts.audio },
    { value: 'podcast', label: MEDIA_CATEGORY_LABELS.podcast, count: categoryCounts.podcast },
  ];

  const lookupVisible = Boolean(selected || selection);

  const renderLookupBody = () => {
    if (selected) {
      return (
        <>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-lg font-semibold text-ink">{selected.word}</span>
                {selected.entry?.p && <span className="tf-mono text-xs text-muted">{selected.entry.p}</span>}
                <button
                  type="button"
                  onClick={() => speak(selected.word)}
                  className="rounded p-1 text-muted hover:text-accent"
                  title="朗读"
                  aria-label="朗读单词"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 5 6 9H2v6h4l5 4z" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" />
                  </svg>
                </button>
              </div>
              {selected.entry ? (
                <div className="mt-1 text-sm leading-relaxed text-ink">{selected.entry.t}</div>
              ) : (
                <div className="mt-1 text-sm text-muted">
                  释义表里没有收录这个词。点「加入生词」会先以无释义形式记下，可稍后在词库页补全。
                </div>
              )}
              <div className="mt-2 text-xs leading-relaxed text-muted">
                <Tokenized text={selected.cue.text} onWord={(w, raw) => onWord(w, raw, selected.cue)} />
                {selected.cue.zh && <div className="mt-0.5">{selected.cue.zh}</div>}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setSelected(null);
                clearSelection();
              }}
              className="shrink-0 rounded p-1 text-muted hover:text-ink"
              aria-label="关闭释义卡"
            >
              ✕
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void addCurrentWord()}
              disabled={!selected.entry}
              className="tf-btn tf-btn-primary px-3 py-1 text-xs"
            >
              + 加入看剧生词
            </button>
            <button
              type="button"
              onClick={() => void favoriteCue(selected.cue)}
              className="tf-btn px-3 py-1 text-xs"
            >
              ☆ 收藏这句
            </button>
            <span className="text-[11px] text-muted">生词进「看剧生词」词库，收藏进「看剧收藏」文章</span>
          </div>
        </>
      );
    }
    if (!selection) return null;
    const sel = selection;
    const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
    const sameAsCue = norm(sel.text) === norm(sel.cue.text);
    return (
      <>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium tracking-wide text-muted">划选</div>
            <div className="mt-0.5 text-sm font-medium leading-relaxed text-ink">“{sel.text}”</div>
            {!sameAsCue && (
              <>
                <div className="mt-2 text-[11px] text-muted">本句原文</div>
                <div className="text-xs leading-relaxed text-muted">{sel.cue.text}</div>
              </>
            )}
            <div className="mt-2 rounded-lg border border-line bg-surface2/60 px-2.5 py-2">
              <div className="text-[11px] text-muted">{sel.cue.zh ? '本句译文' : 'AI 翻译'}</div>
              {sel.cue.zh ? (
                <div className="mt-0.5 text-sm leading-relaxed text-ink">{sel.cue.zh}</div>
              ) : sel.translationState === 'loading' ? (
                <div className="mt-0.5 text-xs text-muted">AI 翻译中…</div>
              ) : sel.translationState === 'done' && sel.translation ? (
                <div className="mt-0.5 text-sm leading-relaxed text-ink">{sel.translation}</div>
              ) : sel.translationState === 'error' ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-error">
                  <span>{sel.translationError || 'AI 翻译失败'}</span>
                  <button
                    type="button"
                    onClick={() => requestSelectionTranslation(sel.text)}
                    className="tf-btn px-2 py-0.5 text-[11px]"
                  >
                    重试
                  </button>
                </div>
              ) : sel.translationState === 'need-config' ? (
                <div className="mt-0.5 text-[11px] leading-relaxed text-muted">
                  这句没有中文译文；配置文本助手（DeepSeek 等）后可自动翻译。
                  <button
                    type="button"
                    onClick={() => navigate('/settings', { state: { section: 'ai' } })}
                    className="ml-1 text-accent hover:underline"
                  >
                    去设置
                  </button>
                </div>
              ) : null}
            </div>
            {sel.entries.length > 0 && (
              <div className="mt-2">
                <div className="text-[11px] text-muted">单词释义</div>
                <div className="mt-1 flex flex-col gap-1">
                  {sel.entries.map(({ word, entry }) => (
                    <div key={word} className="text-xs leading-snug">
                      <span className="font-medium text-ink">{word}</span>
                      {entry?.p && <span className="tf-mono ml-1 text-[10px] text-muted">{entry.p}</span>}
                      <span className="ml-1 text-muted">{entry ? entry.t : '未收录'}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => clearSelection()}
            className="shrink-0 rounded p-1 text-muted hover:text-ink"
            aria-label="关闭翻译卡"
          >
            ✕
          </button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void favoriteCue(sel.cue)}
            className="tf-btn px-3 py-1 text-xs"
          >
            ☆ 收藏这句
          </button>
          <span className="text-[11px] text-muted">选中字幕里的单词或整句会暂停视频并显示释义 / 翻译</span>
        </div>
      </>
    );
  };

  return (
    <div
      className="tf-page"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={(e) => void onDrop(e)}
    >
      {dragActive && (
        <div className="pointer-events-none fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-6">
          <div className="rounded-2xl border-2 border-dashed border-accent bg-surface px-8 py-6 text-center shadow-xl">
            <div className="text-base font-semibold text-ink">松开以导入</div>
            <div className="mt-1 text-xs text-muted">
              视频（mp4 / webm / mov / mkv / avi…）、音频（mp3 / m4a / wav…）与字幕（SRT / VTT / ASS）可一起拖入并自动配对
            </div>
          </div>
        </div>
      )}
      {!active && (
        <PageHeader
          title="看剧学习 · 原声媒体"
          subtitle={
            tab === 'library'
              ? '本地视频 / 音频 + 播客订阅：点台词里的词查释义、加生词、收藏好句；常见格式自动适配播放并记住看到哪儿，没有字幕也能先导入'
              : '粘贴 RSS / Atom 地址订阅播客电台，挑一集加入学习；离线或没有字幕时可以 AI 听写生成带时间戳的字幕'
          }
          actions={
            <>
              <Segmented<'library' | 'rss'>
                ariaLabel="媒体来源"
                size="sm"
                value={tab}
                onChange={(v) => setTab(v)}
                options={[
                  { value: 'library', label: '我的媒体' },
                  { value: 'rss', label: '播客 / 电台订阅' },
                ]}
              />
              {tab === 'library' && (
                <button type="button" onClick={startImport} className="tf-btn tf-btn-primary">
                  ＋ 导入剧集
                </button>
              )}
            </>
          }
        />
      )}

      {/* 隐藏的 Web 文件选择器 */}
      <input
        ref={videoInputRef}
        type="file"
        accept="video/*,audio/*,.mkv,.mp4,.webm,.mov,.m4v,.avi,.ts,.mp3,.m4a,.aac,.wav,.flac,.ogg"
        className="hidden"
        onChange={onWebVideoPicked}
      />
      <input
        ref={subtitleInputRef}
        type="file"
        accept=".srt,.vtt,.ass,.ssa,text/vtt"
        className="hidden"
        onChange={(e) => void onWebSubtitlePicked(e)}
      />
      <input
        ref={reselectInputRef}
        type="file"
        accept="video/*,audio/*,.mkv,.mp4,.webm,.mov,.m4v,.avi,.ts,.mp3,.m4a,.aac,.wav,.flac,.ogg"
        className="hidden"
        onChange={(e) => void onWebReselect(e)}
      />

      {toast && (
        <div className="pointer-events-none fixed left-1/2 top-4 z-[70] w-[min(680px,calc(100vw-2rem))] -translate-x-1/2">
          <Notice
            tone="info"
            className="pointer-events-auto shadow-lg"
            action={
              <button
                type="button"
                onClick={() => setToast(null)}
                aria-label="关闭提示"
                className="shrink-0 text-muted hover:text-ink"
              >
                ✕
              </button>
            }
          >
            <span className="break-words">{toast}</span>
          </Notice>
        </div>
      )}

      {!active ? (
        tab === 'rss' ? (
          <RssPanel
            onOpen={(item) => {
              void refreshList();
              void openItem(item);
            }}
            onToast={(m) => setToast(m)}
          />
        ) : (
        /* ── 剧集列表 ── */
        <>
          {desktop && ffmpegMissing && (
            <div className="mb-3 rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-xs text-muted">
              未找到 ffmpeg 组件：多格式转码与内嵌字幕提取暂不可用（开发环境可运行 <code>npm run fetch:ffmpeg</code>；安装版自带）。
            </div>
          )}
          {items === null ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-28" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              icon={<span className="text-4xl">🎬</span>}
              title="还没有剧集"
              hint={
                desktop
                  ? '点右上角「导入剧集」，或直接把视频 / 音频文件拖进来（mp4 / webm / mov / mkv / avi… mp3 / m4a / wav…）。带内嵌字幕的会提示提取；没有字幕也能先导入——之后可以提取内嵌字幕、添加字幕文件，或自动匹配同目录的同名字幕（SRT / VTT / ASS）。想听播客或电台，切到上方「播客 / 电台订阅」粘贴 RSS 地址。文件不会复制进应用，只记住路径和播放进度。'
                  : '点右上角「导入剧集」，或直接把视频 / 音频文件拖进来。没有字幕也能先导入，字幕可以之后再添加（SRT / VTT / ASS）；视频和字幕一起拖入会自动配对。浏览器版不保存视频文件，每次打开页面需要重新选择视频；字幕文本和播放进度会保存。'
              }
              action={
                <button type="button" onClick={startImport} className="tf-btn tf-btn-primary px-3 py-1.5 text-sm">
                  ＋ 导入剧集
                </button>
              }
            />
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
                <span>
                  共 {items.length} 集
                  {kindFilter !== 'all' ? `，当前显示 ${visibleItems.length} 集` : ''} · 查过的词会进入自定义词库「看剧生词」，收藏的台词会进入自定义文章「看剧收藏」
                  {desktop ? '' : ' · 浏览器版每次打开需重新选择视频文件'}
                </span>
                {desktop && cache && (cache.files > 0 || cache.bytes > 0) && (
                  <span className="flex items-center gap-2">
                    转码缓存：{formatBytes(cache.bytes)}（{cache.files} 个文件）
                    <button type="button" onClick={() => void onClearCache()} className="text-accent hover:underline">
                      清空缓存
                    </button>
                  </span>
                )}
              </div>
              <div className="mb-4 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="媒体分类">
                {categoryOptions.map((opt) => {
                  const active = kindFilter === opt.value;
                  const icon = opt.value === 'all' ? '📚' : opt.value === 'video' ? '🎬' : opt.value === 'audio' ? '🎧' : '🎙️';
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setKindFilter(opt.value)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition ${
                        active
                          ? 'border-accent bg-accent/15 font-medium text-accent'
                          : 'border-line bg-surface text-muted hover:border-accent/60 hover:text-ink'
                      }`}
                    >
                      <span aria-hidden="true" className="text-[13px] leading-none">
                        {icon}
                      </span>
                      {opt.label}
                      <span
                        className={`rounded-full px-1.5 py-px text-[10px] ${
                          active ? 'bg-accent/20 text-accent' : 'bg-surface2 text-muted'
                        }`}
                      >
                        {opt.count}
                      </span>
                    </button>
                  );
                })}
              </div>
              {visibleItems.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-xs text-muted">
                  {kindFilter === 'all'
                    ? '还没有媒体'
                    : `还没有${kindFilter === 'video' ? '视频' : kindFilter === 'audio' ? '本机音频' : '播客'}——`}
                  {kindFilter === 'podcast'
                    ? '切到上方「播客 / 电台订阅」粘贴 RSS 地址添加并「加入学习」。'
                    : kindFilter !== 'all'
                      ? '点右上角「导入剧集」或把文件拖进来。'
                      : ''}
                </div>
              ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {visibleItems.map((it) => {
                  const pct =
                    it.progress && it.duration && it.duration > 0
                      ? Math.min(100, (it.progress.currentTime / it.duration) * 100)
                      : 0;
                  return (
                    <div key={it.id} className="tf-card p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span aria-hidden="true" className="shrink-0">
                              {it.origin === 'rss' || it.kind === 'audio' ? '🎧' : '🎬'}
                            </span>
                            <span className="truncate text-sm font-medium text-ink" title={it.title}>
                              {it.title}
                            </span>
                            {it.origin === 'rss' && <Chip>播客</Chip>}
                            {it.origin !== 'rss' && it.kind === 'audio' && <Chip>音频</Chip>}
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-muted">
                            {it.subtitleName ?? '无字幕'} · {it.cues.length} 条字幕
                          </div>
                        </div>
                        {!desktop && !getSessionVideo(it.id) && <Chip tone="warn">需重选视频</Chip>}
                      </div>
                      <Progress value={pct} className="mt-3" />
                      <div className="mt-3 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-muted">
                          {it.progress?.currentTime
                            ? `上次看到 ${formatClock(it.progress.currentTime)}`
                            : '还没有开始'}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void openItem(it)}
                            className="tf-btn px-2.5 py-1 text-xs"
                          >
                            {it.progress?.currentTime ? '继续播放' : '开始播放'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void removeItem(it)}
                            className="rounded-md p-1.5 text-muted hover:text-error"
                            title="删除这一集"
                            aria-label={`删除 ${it.title}`}
                          >
                            <IconTrash width={14} height={14} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              )}
            </>
          )}
        </>
        )
      ) : (
        /* ── 播放器 ── */
        <div>
          <div className="mb-4 flex flex-col gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <button type="button" onClick={() => void goBack()} className="tf-btn shrink-0">
                ← 剧集列表
              </button>
              <h1 className="min-w-0 flex-1 truncate text-lg font-semibold text-ink" title={active.title}>
                {active.title}
              </h1>
              <span className="tf-chip hidden shrink-0 sm:inline-flex">
                {active.cues.length} 条字幕 · {active.subtitleName ?? '—'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-surface px-2.5 py-2">
              <span className="mr-1 text-[11px] font-medium text-muted">字幕工具</span>
              <button
                type="button"
                onClick={() => setOnlineDialog({})}
                className="tf-btn tf-btn-sm"
                title="从订阅单集网页或文字稿页在线获取文字稿 / 字幕，或粘贴文字稿、导入在线 .srt / .vtt"
              >
                {active.cues.length > 0 ? '在线换字幕' : '在线获取字幕'}
              </button>
              {desktop && (
                <>
                  <button
                    type="button"
                    onClick={() => setAiDialog(true)}
                    className="tf-btn tf-btn-sm"
                    title="用 AI 听写音频生成带时间戳的字幕（云端 API 或本机 Whisper，无需自己找文字稿）"
                  >
                    AI 生成字幕
                  </button>
                  <button
                    type="button"
                    onClick={() => void openExtractDialog()}
                    className="tf-btn tf-btn-sm"
                    title="从视频内嵌的字幕轨里提取文字字幕（替换当前字幕，进度不受影响）"
                  >
                    提取内嵌字幕
                  </button>
                  <button
                    type="button"
                    onClick={() => void changeExternalSubtitle()}
                    className="tf-btn tf-btn-sm"
                    title="使用外部的 SRT / VTT / ASS 字幕文件（替换当前字幕，进度不受影响）"
                  >
                    {active.cues.length > 0 ? '换外部字幕' : '添加字幕文件'}
                  </button>
                </>
              )}
              {!desktop && (
                <button
                  type="button"
                  onClick={() => subtitleInputRef.current?.click()}
                  className="tf-btn tf-btn-sm"
                  title="使用外部的 SRT / VTT / ASS 字幕文件（替换当前字幕，进度不受影响）"
                >
                  {active.cues.length > 0 ? '换字幕文件' : '添加字幕文件'}
                </button>
              )}
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
            {/* 左列：视频 + 当前字幕 + 控件 + 点词卡 */}
            <div className="min-w-0">
              {prep?.phase === 'error' ? (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line bg-surface2 px-6 text-center">
                  <div className="text-sm text-ink">无法播放这个视频</div>
                  <div className="max-w-md break-all text-xs text-muted">{prep.error}</div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPrepNonce((n) => n + 1)}
                      className="tf-btn tf-btn-primary px-3 py-1.5 text-sm"
                    >
                      重试
                    </button>
                    <button type="button" onClick={() => void repickVideo()} className="tf-btn px-3 py-1.5 text-sm">
                      重新选择视频
                    </button>
                  </div>
                </div>
              ) : prep?.phase === 'transcoding' ? (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line bg-surface2 px-6 text-center">
                  <div className="text-sm text-ink">
                    {prep.mode === 'remux'
                      ? '正在转换封装（不重新编码，稍等片刻）…'
                      : '正在转码为可播放格式（H.264 / AAC MP4）…'}
                  </div>
                  <div className="w-64 max-w-full">
                    <Progress value={Math.round((prep.progress ?? 0) * 100)} />
                  </div>
                  <div className="tf-mono text-[11px] text-muted">
                    {Math.round((prep.progress ?? 0) * 100)}%{prep.speed ? ` · ${prep.speed}` : ''}
                  </div>
                  <div className="max-w-md text-[11px] text-muted">
                    首次播放这类格式需要转码，完成后会缓存；可以取消，也可以返回列表——转码在后台继续。
                  </div>
                  <button type="button" onClick={cancelPrep} className="tf-btn px-3 py-1.5 text-xs">
                    取消转码
                  </button>
                </div>
              ) : videoMissing ? (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line bg-surface2 px-6 text-center">
                  <div className="text-sm text-ink">找不到视频文件</div>
                  <div className="max-w-sm break-all text-xs text-muted">
                    {active.fileName}
                    {desktop
                      ? '（文件可能被移动或删除）'
                      : '：浏览器版不保存视频文件，刷新页面后需要重新选择'}
                  </div>
                  <button
                    type="button"
                    onClick={() => void repickVideo()}
                    className="tf-btn tf-btn-primary px-3 py-1.5 text-sm"
                  >
                    重新选择视频
                  </button>
                </div>
              ) : videoUrl ? (
                <div
                  ref={stageRef}
                  style={stageStyle}
                  className={
                    active.kind === 'audio'
                      ? 'relative'
                      : `media-stage relative overflow-hidden rounded-xl bg-black${isFullscreen ? ' media-stage-fs' : ''}`
                  }
                >
                <video
                  ref={videoRef}
                  src={videoUrl}
                  className={
                    active.kind === 'audio'
                      ? 'hidden'
                      : 'max-h-[56vh] w-full cursor-pointer bg-black'
                  }
                  playsInline
                  preload="metadata"
                  onClick={() => {
                    if (selected || selection) {
                      setSelected(null);
                      clearSelection();
                      return;
                    }
                    player.toggle();
                  }}
                  onLoadedMetadata={(e) => {
                    player.syncFromVideo();
                    const v = e.currentTarget;
                    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
                    const seekTo = pendingSeek.current;
                    pendingSeek.current = null;
                    const clamped = clampMediaTime(seekTo ?? 0, dur > 0 ? dur : undefined);
                    timeRef.current = { t: clamped, d: dur };
                    if (clamped > 0.5) {
                      try {
                        v.currentTime = clamped;
                      } catch {
                        /* 元数据未就绪：忽略 */
                      }
                    }
                    if (dur > 0 && active && Math.abs((active.duration ?? 0) - dur) > 0.5) {
                      void patchMediaItem(active.id, { duration: dur });
                      setActive((prev) => (prev && prev.id === active.id ? { ...prev, duration: dur } : prev));
                    }
                  }}
                  onTimeUpdate={(e) => {
                    const v = e.currentTarget;
                    const prevT = timeRef.current.t;
                    timeRef.current = {
                      t: v.currentTime,
                      d: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : timeRef.current.d,
                    };
                    player.syncFromVideo();
                    if (loopCueRef.current) {
                      const cur = currentCueRef.current;
                      if (cur && v.currentTime >= cur.end - 0.03) {
                        v.currentTime = cur.start;
                      }
                      return;
                    }
                    // 留白跟读：播到当前句末尾 → 暂停 gapSec 秒 → 自动从下一句起点续播
                    if (ps.shadowGap && !shadowActive && gapNextStartRef.current === null && !v.paused) {
                      const list = cuesRef.current;
                      const idx = findCueIndex(list, v.currentTime);
                      const cue = idx >= 0 ? list[idx] : null;
                      if (
                        cue &&
                        prevT < cue.end - 0.03 &&
                        v.currentTime >= cue.end - 0.03 &&
                        v.currentTime <= cue.end + 0.5
                      ) {
                        const next = list[idx + 1];
                        if (next) {
                          gapNextStartRef.current = next.start;
                          gapPauseRef.current = true;
                          v.pause();
                          const gapMs = Math.max(1000, Math.min(8000, Math.round(ps.gapSec * 1000)));
                          gapTimerRef.current = window.setTimeout(() => {
                            gapTimerRef.current = null;
                            const startAt = gapNextStartRef.current;
                            gapNextStartRef.current = null;
                            const el = videoRef.current;
                            if (startAt === null || !el) return;
                            try {
                              el.currentTime = startAt;
                            } catch {
                              /* ignore */
                            }
                            void el.play()?.catch(() => {
                              /* 自动播放被拦：保持暂停，用户手动点播放 */
                            });
                          }, gapMs);
                        }
                      }
                    }
                  }}
                  onSeeked={(e) => {
                    const v = e.currentTarget;
                    timeRef.current = {
                      t: v.currentTime,
                      d: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : timeRef.current.d,
                    };
                    if (gapNextStartRef.current === null) clearGap();
                  }}
                  onPlay={() => {
                    // 留白停顿期间用户手动点了播放：取消排队的「跳下一句」
                    if (gapNextStartRef.current !== null) clearGap();
                    player.syncFromVideo();
                  }}
                  onPause={(e) => {
                    const v = e.currentTarget;
                    timeRef.current = {
                      t: v.currentTime,
                      d: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : timeRef.current.d,
                    };
                    player.syncFromVideo();
                    // 用户主动暂停时取消留白计时；留白逻辑自身触发的暂停不清
                    if (gapPauseRef.current) {
                      gapPauseRef.current = false;
                    } else {
                      clearGap();
                    }
                    void saveNow();
                  }}
                  onEnded={(e) => {
                    const v = e.currentTarget;
                    timeRef.current = {
                      t: v.currentTime,
                      d: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : timeRef.current.d,
                    };
                    clearGap();
                    player.syncFromVideo();
                    void saveNow();
                  }}
                  onError={() =>
                    setPrep({ phase: 'error', progress: 0, error: '无法播放该视频（可能是编码不受支持或文件损坏）' })
                  }
                />
                {active.kind === 'audio' && (
                  <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-xl border border-line bg-gradient-to-br from-surface2 via-surface to-surface2 px-6 text-center">
                    {active.coverUrl ? (
                      <img
                        src={active.coverUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="h-32 w-32 rounded-xl object-cover shadow-md"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    ) : (
                      <div className="text-5xl" aria-hidden="true">
                        🎧
                      </div>
                    )}
                    <div className="max-w-md truncate text-base font-medium text-ink" title={active.title}>
                      {active.title}
                    </div>
                    <div className="text-[11px] text-muted">
                      {active.origin === 'rss' ? '播客 / 电台单集' : '本地音频'} · 音频学习
                    </div>
                    <button
                      type="button"
                      onClick={() => player.toggle()}
                      className="tf-btn tf-btn-primary px-4 py-1.5 text-sm"
                    >
                      {ps.playing ? '暂停' : '播放'}
                    </button>
                  </div>
                )}
                {/* 视频内字幕浮层：画面上直接显示当前句，点词/划选查释义与翻译；全屏时同样可见 */}
                {active.kind !== 'audio' && ps.subtitleOn && currentCue && (
                  <div
                    className="absolute inset-x-0 bottom-0 z-10 flex flex-col items-center gap-1 bg-gradient-to-t from-black/85 via-black/55 to-transparent px-3 pb-2.5 pt-10 text-center"
                    onClick={(e) => e.stopPropagation()}
                    onMouseUp={(e) => handleSubtitleMouseUp(currentCue, e)}
                  >
                    {showEn && !shadowStep?.hideText && (
                      <div className="media-sub-en media-sub-tokens max-w-[94%] text-white">
                        <Tokenized
                          text={currentCue.text}
                          selectable
                          onWord={(w, raw) => onWord(w, raw, currentCue)}
                        />
                      </div>
                    )}
                    {showZh && !shadowStep?.hideTranslation && currentCue.zh && (
                      <div className="media-sub-zh max-w-[94%] text-white/90">{currentCue.zh}</div>
                    )}
                    {shadowStep && (shadowStep.hideText || shadowStep.hideTranslation) && (
                      <div className="media-sub-meta rounded-md bg-accent/25 px-2 py-0.5 text-white">
                        影子跟读 · {shadowStep.name}：{shadowStep.hideText ? '字幕已遮挡' : '译文已遮挡'}，专心用耳朵听
                      </div>
                    )}
                    <div className="media-sub-meta flex w-full items-center justify-between gap-2 text-white/80">
                      <span className="tf-mono">
                        {formatCueTime(currentCue.start)} → {formatCueTime(currentCue.end)}
                      </span>
                      <div className="flex items-center gap-2">
                        {isFullscreen && (
                          <>
                            <button
                              type="button"
                              onClick={() => player.nudgeSubtitleSize(-SUBTITLE_SIZE_STEP)}
                              disabled={ps.subtitleSize <= SUBTITLE_SIZE_MIN}
                              className="rounded px-1 py-0.5 hover:text-white disabled:opacity-40"
                              aria-label="缩小字幕"
                              title="缩小字幕（−）"
                            >
                              A−
                            </button>
                            <button
                              type="button"
                              onClick={() => player.setSubtitleSize(1)}
                              className="tf-mono rounded px-1 py-0.5 hover:text-white"
                              title="恢复默认字幕大小"
                              aria-label="恢复默认字幕大小"
                            >
                              {Math.round(ps.subtitleSize * 100)}%
                            </button>
                            <button
                              type="button"
                              onClick={() => player.nudgeSubtitleSize(SUBTITLE_SIZE_STEP)}
                              disabled={ps.subtitleSize >= SUBTITLE_SIZE_MAX}
                              className="rounded px-1 py-0.5 hover:text-white disabled:opacity-40"
                              aria-label="放大字幕"
                              title="放大字幕（+）"
                            >
                              A+
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => openCalib(curIdx)}
                          className="rounded px-1 py-0.5 hover:text-white"
                          title="校准这句的显示时间"
                        >
                          ✎ 校准时间
                        </button>
                        <button
                          type="button"
                          onClick={() => void favoriteCue(currentCue)}
                          className="rounded px-1 py-0.5 hover:text-white"
                        >
                          ☆ 收藏这句
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {/* 全屏时释义卡/划选翻译卡浮在画面内右侧（普通模式在舞台下方） */}
                {isFullscreen && lookupVisible && (
                  <div className="media-wordcard p-4" onClick={(e) => e.stopPropagation()}>
                    {renderLookupBody()}
                  </div>
                )}
                {isFullscreen && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleFullscreen();
                      }}
                      className="absolute right-3 top-3 z-20 rounded-lg bg-black/60 px-2.5 py-1 text-xs text-white hover:bg-black/80"
                    >
                      退出全屏 (Esc)
                    </button>
                    <div className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-full bg-black/45 px-3 py-1 text-[10px] text-white/70">
                      空格 播放/暂停 · ←/→ 5 秒 · F 退出全屏 · − / + 字幕大小
                    </div>
                  </>
                )}
                </div>
              ) : (
                <div className="flex aspect-video w-full items-center justify-center rounded-xl bg-surface2 text-xs text-muted">
                  {prepBusy ? '正在准备视频…' : '正在准备视频…'}
                </div>
              )}

              {/* 当前台词大字幕（视频在播时由画面内浮层承担；这里兜底纯音频 / 无视频 / 无字幕提示） */}
              {ps.subtitleOn && (!showOverlay || active.cues.length === 0) && (
                <div
                  className="mt-2 min-h-[76px] rounded-xl border border-line bg-surface px-4 py-3"
                  onMouseUp={(e) => {
                    if (currentCue) handleSubtitleMouseUp(currentCue, e);
                  }}
                >
                  {active.cues.length === 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 py-1">
                      <div className="text-xs text-muted">
                        这一集还没有字幕：可以让 AI 听写生成、在线获取文字稿 / 字幕、提取内嵌字幕、添加字幕文件，或把字幕文件拖进来。
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {desktop && (
                          <button
                            type="button"
                            onClick={() => setAiDialog(true)}
                            className="tf-btn tf-btn-primary px-2 py-1 text-[11px]"
                            title="不用自己找文字稿：AI 直接听写音频，生成带时间戳的字幕"
                          >
                            AI 生成字幕
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setOnlineDialog({})}
                          className={`tf-btn px-2 py-1 text-[11px] ${desktop ? '' : 'tf-btn-primary'}`}
                        >
                          在线获取文字稿 / 字幕
                        </button>
                        {desktop && (
                          <button
                            type="button"
                            onClick={() => void openExtractDialog()}
                            disabled={extracting}
                            className="tf-btn px-2 py-1 text-[11px]"
                          >
                            提取内嵌字幕
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            desktop ? void changeExternalSubtitle() : subtitleInputRef.current?.click()
                          }
                          className="tf-btn px-2 py-1 text-[11px]"
                        >
                          添加字幕文件
                        </button>
                      </div>
                    </div>
                  ) : currentCue ? (
                    <>
                      {showEn && !shadowStep?.hideText && (
                        <div
                          className="leading-relaxed text-ink"
                          style={{ fontSize: `${Math.round(18 * ps.subtitleSize)}px` }}
                        >
                          <Tokenized
                            text={currentCue.text}
                            selectable
                            onWord={(w, raw) => onWord(w, raw, currentCue)}
                          />
                        </div>
                      )}
                      {showZh && !shadowStep?.hideTranslation && currentCue.zh && (
                        <div
                          className="mt-1 leading-relaxed text-muted"
                          style={{ fontSize: `${Math.round(13 * ps.subtitleSize)}px` }}
                        >
                          {currentCue.zh}
                        </div>
                      )}
                      {shadowStep && (shadowStep.hideText || shadowStep.hideTranslation) && (
                        <div className="mt-1 rounded-md bg-accent/10 px-2 py-1 text-[11px] text-accent">
                          影子跟读 · {shadowStep.name}：{shadowStep.hideText ? '字幕已遮挡' : '译文已遮挡'}，专心用耳朵听
                        </div>
                      )}
                      <div className="mt-1.5 flex items-center justify-between">
                        <span className="tf-mono text-[10px] text-muted">
                          {formatClock(currentCue.start)} → {formatClock(currentCue.end)}
                        </span>
                        <button
                          type="button"
                          onClick={() => void favoriteCue(currentCue)}
                          className="text-[11px] text-muted hover:text-accent"
                        >
                          ☆ 收藏这句
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="py-1 text-xs text-muted">（当前没有台词，拖动进度条到有字幕的地方）</div>
                  )}
                </div>
              )}

              {/* 进度条 */}
              <div className="mt-3 flex items-center gap-2">
                <span className="tf-mono w-12 shrink-0 text-right text-[11px] tabular-nums text-muted">
                  {formatClock(ps.time)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={ps.duration > 0 ? ps.duration : 0.01}
                  step={0.1}
                  value={Math.min(ps.time, ps.duration || 0.01)}
                  onChange={(e) => player.seek(Number(e.target.value))}
                  className="h-1.5 w-full flex-1 cursor-pointer accent-accent"
                  aria-label="播放进度"
                />
                <span className="tf-mono w-12 shrink-0 text-[11px] tabular-nums text-muted">
                  {formatClock(ps.duration)}
                </span>
              </div>

              {/* 控制条：第一排播放控制，第二排学习开关 */}
              <div className="mt-2 flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => player.nudge(-5)} className="tf-btn px-2 py-1 text-xs">
                  -5s
                </button>
                <button
                  type="button"
                  onClick={() => player.toggle()}
                  className="tf-btn tf-btn-primary min-w-[64px] px-3 py-1 text-sm"
                  title="空格"
                >
                  {ps.playing ? '暂停' : '播放'}
                </button>
                <button type="button" onClick={() => player.nudge(5)} className="tf-btn px-2 py-1 text-xs">
                  +5s
                </button>
                <select
                  value={ps.rate}
                  onChange={(e) => player.setRate(Number(e.target.value))}
                  className="tf-input !h-8 !w-auto shrink-0 px-2 py-1 text-xs"
                  aria-label="播放速度"
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                    <option key={r} value={r}>
                      {r}×
                    </option>
                  ))}
                </select>
                {active.kind !== 'audio' && videoUrl && (
                  <button
                    type="button"
                    onClick={() => void toggleFullscreen()}
                    className={`tf-btn ml-auto px-2 py-1 text-xs ${isFullscreen ? 'text-accent' : ''}`}
                    title="全屏播放（F）；字幕显示在画面内，点击单词仍可查释义"
                  >
                    {isFullscreen ? '退出全屏' : '⛶ 全屏'}
                  </button>
                )}
                </div>

                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-2">
                <span className="mr-1 text-[11px] font-medium text-muted">循环与字幕</span>
                <button
                  type="button"
                  onClick={() => player.setLoop(!ps.loop)}
                  className={`tf-btn px-2 py-1 text-xs ${ps.loop ? 'text-accent' : ''}`}
                  title="整集循环（L）"
                >
                  循环
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLoopCue((v) => {
                      if (!v) {
                        // 单句循环与留白跟读互斥
                        if (ps.shadowGap) player.setShadowGap(false);
                        clearGap();
                      }
                      return !v;
                    });
                  }}
                  disabled={shadowActive}
                  className={`tf-btn px-2 py-1 text-xs ${loopCue ? 'text-accent' : ''} ${shadowActive ? 'opacity-40' : ''}`}
                  title={shadowActive ? '片段精练进行中：循环由精练片段接管' : '反复播放当前这句'}
                >
                  单句循环
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = !ps.shadowGap;
                    if (next) setLoopCue(false);
                    clearGap();
                    player.setShadowGap(next);
                  }}
                  disabled={shadowActive}
                  className={`tf-btn px-2 py-1 text-xs ${ps.shadowGap ? 'text-accent' : ''} ${shadowActive ? 'opacity-40' : ''}`}
                  title={
                    shadowActive
                      ? '片段精练进行中：段落循环由精练面板接管'
                      : '留白跟读：每句播完暂停几秒，留时间给你开口跟读，再自动播下一句'
                  }
                >
                  留白跟读{ps.shadowGap ? ' 开' : ''}
                </button>
                {ps.shadowGap && !shadowActive && (
                  <select
                    value={ps.gapSec}
                    onChange={(e) => {
                      player.setGapSec(Number(e.target.value));
                    }}
                    className="tf-input !h-8 !w-auto shrink-0 px-2 py-1 text-xs"
                    aria-label="留白停顿秒数"
                    title="每句播完后停顿的秒数"
                  >
                    {[1, 2, 3, 4, 5].map((s) => (
                      <option key={s} value={s}>
                        停顿 {s}s
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => player.setMuted(!ps.muted)}
                  className={`tf-btn px-2 py-1 text-xs ${ps.muted ? 'text-accent' : ''}`}
                  title="静音（M）"
                >
                  {ps.muted ? '已静音' : '静音'}
                </button>
                <button
                  type="button"
                  onClick={() => player.setSubtitleOn(!ps.subtitleOn)}
                  className={`tf-btn px-2 py-1 text-xs ${ps.subtitleOn ? '' : 'text-muted'}`}
                >
                  字幕{ps.subtitleOn ? '开' : '关'}
                </button>
                <Segmented<'bilingual' | 'en' | 'zh'>
                  size="sm"
                  value={ps.subtitleLang}
                  onChange={(v) => player.setSubtitleLang(v)}
                  options={[
                    { value: 'bilingual', label: '双语' },
                    { value: 'en', label: '英' },
                    { value: 'zh', label: '中' },
                  ]}
                />
                <div className="flex items-center gap-0.5" role="group" aria-label="字幕大小">
                  <button
                    type="button"
                    onClick={() => player.nudgeSubtitleSize(-SUBTITLE_SIZE_STEP)}
                    disabled={!ps.subtitleOn || ps.subtitleSize <= SUBTITLE_SIZE_MIN}
                    className="tf-btn px-1.5 py-1 text-xs disabled:opacity-40"
                    aria-label="缩小字幕"
                    title="缩小字幕（−）"
                  >
                    A−
                  </button>
                  <button
                    type="button"
                    onClick={() => player.setSubtitleSize(1)}
                    className="tf-btn tf-mono min-w-[46px] px-1.5 py-1 text-xs"
                    title="恢复默认字幕大小"
                    aria-label="恢复默认字幕大小"
                  >
                    {Math.round(ps.subtitleSize * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => player.nudgeSubtitleSize(SUBTITLE_SIZE_STEP)}
                    disabled={!ps.subtitleOn || ps.subtitleSize >= SUBTITLE_SIZE_MAX}
                    className="tf-btn px-1.5 py-1 text-xs disabled:opacity-40"
                    aria-label="放大字幕"
                    title="放大字幕（+）"
                  >
                    A+
                  </button>
                </div>
                </div>
              </div>

              {/* 字幕时间校准（针对当前选中的那一句） */}
              {calib && calibCue && (
                <div className="mt-3 rounded-xl border border-accent/40 bg-surface p-3 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 text-xs font-medium text-ink">
                      校准第 {calib.index + 1} / {active.cues.length} 句的显示时间
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={calib.index <= 0}
                        onClick={() => {
                          const c = active.cues[calib.index - 1];
                          if (c) setCalib({ index: calib.index - 1, start: formatCueTime(c.start), end: formatCueTime(c.end) });
                        }}
                        className="tf-btn px-2 py-0.5 text-[11px] disabled:opacity-40"
                      >
                        ‹ 上一句
                      </button>
                      <button
                        type="button"
                        disabled={calib.index >= active.cues.length - 1}
                        onClick={() => {
                          const c = active.cues[calib.index + 1];
                          if (c) setCalib({ index: calib.index + 1, start: formatCueTime(c.start), end: formatCueTime(c.end) });
                        }}
                        className="tf-btn px-2 py-0.5 text-[11px] disabled:opacity-40"
                      >
                        下一句 ›
                      </button>
                    </div>
                  </div>
                  <div className="mt-1.5 text-xs leading-relaxed text-ink/85">
                    {calibCue.text}
                    {calibCue.zh && <div className="mt-0.5 text-[11px] text-muted">{calibCue.zh}</div>}
                  </div>
                  <div className="mt-2 flex flex-wrap items-end gap-2">
                    <label className="flex flex-col gap-0.5 text-[10px] text-muted">
                      开始
                      <input
                        type="text"
                        value={calib.start}
                        onChange={(e) => setCalib({ ...calib, start: e.target.value, error: undefined })}
                        className="tf-input tf-mono w-28 px-2 py-1 text-xs"
                        placeholder="mm:ss.SS"
                        aria-label="字幕开始时间"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5 text-[10px] text-muted">
                      结束
                      <input
                        type="text"
                        value={calib.end}
                        onChange={(e) => setCalib({ ...calib, end: e.target.value, error: undefined })}
                        className="tf-input tf-mono w-28 px-2 py-1 text-xs"
                        placeholder="mm:ss.SS"
                        aria-label="字幕结束时间"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => setCalib({ ...calib, start: formatCueTime(ps.time), error: undefined })}
                      className="tf-btn px-2 py-1 text-[11px]"
                      title="把当前播放位置填入开始时间"
                    >
                      设为开始
                    </button>
                    <button
                      type="button"
                      onClick={() => setCalib({ ...calib, end: formatCueTime(ps.time), error: undefined })}
                      className="tf-btn px-2 py-1 text-[11px]"
                      title="把当前播放位置填入结束时间"
                    >
                      设为结束
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const s = parseTimeInput(calib.start);
                        if (s === null) {
                          setCalib({ ...calib, error: '开始时间格式应为 mm:ss.SS' });
                          return;
                        }
                        player.seek(Math.max(0, s - 0.2));
                        player.play();
                      }}
                      className="tf-btn px-2 py-1 text-[11px]"
                      title="从开始时间前 0.2 秒试听"
                    >
                      ▶ 试听
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => void applyCalib()} className="tf-btn tf-btn-primary px-3 py-1 text-xs">
                      保存校准
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCalib(null);
                        setToast('已取消校准');
                      }}
                      className="tf-btn px-3 py-1 text-xs"
                    >
                      取消
                    </button>
                    <span className="text-[10px] text-muted">
                      当前播放位置 <span className="tf-mono">{formatCueTime(ps.time)}</span> · 空白键播放/暂停，听准后点「设为开始 / 设为结束」或直接输入
                    </span>
                  </div>
                  {calib.error && <div className="mt-1.5 text-[11px] text-error">{calib.error}</div>}
                </div>
              )}

              {/* 跟读录音对比（当前句） */}
              <ClipRecorder
                key={`${active?.id ?? 'none'}:${curIdx}`}
                cue={curIdx >= 0 ? (cues[curIdx] ?? null) : null}
                onToast={(m) => setToast(m)}
              />

              {/* 点词卡 / 划选翻译卡（普通模式显示在舞台下方；全屏时浮在画面内右侧） */}
              {!isFullscreen && lookupVisible && (
                <div className="mt-3 rounded-xl border border-line bg-surface p-4 shadow-sm">
                  {renderLookupBody()}
                </div>
              )}

              <div className="mt-3 text-[11px] text-muted">
                快捷键：空格 播放/暂停 · ←/→ 5 秒 · Shift+←/→ 1 秒 · L 循环 · M 静音 · F 全屏 · − / + 字幕大小 · 点词/划选会自动暂停 · 点字幕时间可跳到该句
                {desktop ? ' · 退出/切到后台/暂停时会自动保存看到哪儿' : ''}
              </div>
            </div>

            {/* 右列：片段精练 + 字幕列表 */}
            <aside className="min-w-0 self-start lg:sticky lg:top-4">
              <div className="mb-3">
                <ShadowingPanel
                  item={active}
                  cues={cues}
                  currentTime={ps.time}
                  onToast={(m) => setToast(m)}
                  onStepChange={(s) => setShadowStep(s)}
                  onActiveChange={(a) => {
                    setShadowActive(a);
                    if (a) setLoopCue(false);
                  }}
                />
              </div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <div className="text-sm font-medium text-ink">台词字幕</div>
                  {active.subtitleEstimated && active.cues.length > 0 && (
                    <Chip tone="warn">时间轴估算</Chip>
                  )}
                </div>
                <div className="flex items-center gap-2 text-[11px] text-muted">
                  <label className="flex cursor-pointer items-center gap-1 select-none">
                    <input
                      type="checkbox"
                      checked={follow}
                      onChange={(e) => setFollow(e.target.checked)}
                      className="accent-accent"
                    />
                    跟随
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowAllCues((v) => !v)}
                    className="text-accent hover:underline"
                  >
                    {showAllCues ? '只看附近' : `显示全部 ${cues.length}`}
                  </button>
                  {cues.length > 0 && (
                    <button
                      type="button"
                      onClick={exportSrt}
                      className="text-accent hover:underline"
                      title="导出当前字幕（含校准后的时间）为 .srt 文件，可在外部工具继续校对"
                    >
                      导出 .srt
                    </button>
                  )}
                </div>
              </div>
              {active.cues.length > 0 && (
                <div className="mb-2 text-[10px] leading-relaxed text-muted">
                  {active.subtitleEstimated
                    ? '时间轴按词数估算：点每句时间旁的「✎ 校准」可在画面里对语音逐句校准；也可导出 .srt 到外部工具校对后再导入。'
                    : '时间对不上？点每句时间旁的「✎ 校准」可对语音微调这一句的起止时间。'}
                </div>
              )}
              <div
                ref={listRef}
                className="max-h-[70vh] overflow-y-auto rounded-xl border border-line bg-surface p-1.5"
              >
                {cues.length === 0 && (
                  <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs leading-relaxed text-muted">
                    <div>
                      暂无字幕。可以让 AI 直接听写生成带时间戳的字幕，也可以在线找文字稿、
                      {desktop ? '提取内嵌字幕、' : ''}添加字幕文件，或把字幕文件拖到本页。
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {desktop && (
                        <button
                          type="button"
                          onClick={() => setAiDialog(true)}
                          className="tf-btn tf-btn-primary px-2.5 py-1 text-[11px]"
                          title="不用自己找文字稿：AI 直接听写音频，生成带时间戳的字幕"
                        >
                          AI 生成字幕
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setOnlineDialog({})}
                        className={`tf-btn px-2.5 py-1 text-[11px] ${desktop ? '' : 'tf-btn-primary'}`}
                      >
                        在线获取文字稿 / 字幕
                      </button>
                    </div>
                  </div>
                )}
                {(showAllCues
                  ? cues.map((c, i) => [i, c] as const)
                  : cues.slice(Math.max(0, curIdx - 25), Math.max(0, curIdx) + 75).map((c, i) => {
                      const start = Math.max(0, Math.max(0, curIdx) - 25);
                      return [start + i, c] as const;
                    })
                ).map(([i, c]) => {
                  const isCurrent = i === curIdx && !!currentCue;
                  return (
                    <div
                      key={i}
                      data-cue={i}
                      className={`rounded-lg px-2 py-1.5 transition-colors ${
                        isCurrent ? 'bg-accent/15 ring-1 ring-accent/40' : 'hover:bg-surface2/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            player.seek(c.start);
                            setSelected(null);
                          }}
                          className="tf-mono text-[10px] tabular-nums text-muted hover:text-accent"
                          title="跳到这一句"
                        >
                          {formatClock(c.start)}
                          {c.end > c.start ? ` → ${formatClock(c.end)}` : ''}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openCalib(i);
                          }}
                          className="rounded px-1 py-0.5 text-[10px] text-muted hover:text-accent"
                          title="校准这句的显示时间（起止时间戳）"
                        >
                          ✎ 校准
                        </button>
                      </div>
                      <div className="mt-0.5 text-[13px] leading-snug text-ink">
                        {shadowStep?.hideText ? (
                          <span className="text-xs text-muted">（{shadowStep.name}步骤已隐藏英文）</span>
                        ) : (
                          <Tokenized text={c.text} onWord={(w, raw) => onWord(w, raw, c)} />
                        )}
                      </div>
                      {c.zh && showZh && !shadowStep?.hideTranslation && (
                        <div className="mt-0.5 text-[12px] leading-snug text-muted">{c.zh}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </aside>
          </div>
        </div>
      )}

      {/* ── 弹窗：导入时选择内嵌字幕轨 ── */}
      {subPick && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="选择内嵌字幕"
        >
          <div className="w-full max-w-lg rounded-xl border border-line bg-surface p-4 shadow-xl">
            <div className="text-sm font-semibold text-ink">发现内嵌字幕</div>
            <div className="mt-1 text-xs leading-relaxed text-muted">
              「{subPick.fileName}」带 {subPick.streams.length} 条文字字幕轨。勾选要提取的轨（选一条英文 + 一条中文会自动合并成双语字幕）：
            </div>
            <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto">
              {subPick.streams.map((s) => {
                const checked = subPick.selected.includes(s.index);
                return (
                  <label
                    key={s.index}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-xs hover:bg-surface2"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSubPick((p) =>
                          p
                            ? {
                                ...p,
                                selected: p.selected.includes(s.index)
                                  ? p.selected.filter((x) => x !== s.index)
                                  : [...p.selected, s.index],
                              }
                            : p,
                        )
                      }
                      className="accent-accent"
                    />
                    <span className="min-w-0 flex-1 break-words text-ink">{streamLabel(s)}</span>
                    {s.isDefault && (
                      <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">默认</span>
                    )}
                  </label>
                );
              })}
            </div>
            {subPick.graphicCount > 0 && (
              <div className="mt-2 text-[11px] text-muted">
                另有 {subPick.graphicCount} 条图形字幕（PGS/DVD），无法提取成文字。
              </div>
            )}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSubPick(null)}
                disabled={importing}
                className="tf-btn px-3 py-1.5 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void chooseExternalFromPicker()}
                disabled={importing}
                className="tf-btn px-3 py-1.5 text-xs"
              >
                改选外部字幕文件…
              </button>
              <button
                type="button"
                onClick={() => void importWithoutSubtitle()}
                disabled={importing}
                className="tf-btn px-3 py-1.5 text-xs"
                title="不提取内嵌字幕，之后再补（字幕可稍后从播放页添加或拖入）"
              >
                无字幕直接导入
              </button>
              <button
                type="button"
                onClick={() => void confirmEmbeddedImport()}
                disabled={importing || subPick.selected.length === 0}
                className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
              >
                {importing ? '正在提取…' : '提取所选并导入'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 弹窗：播放中提取内嵌字幕 ── */}
      {extract && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="提取内嵌字幕"
        >
          <div className="w-full max-w-lg rounded-xl border border-line bg-surface p-4 shadow-xl">
            <div className="text-sm font-semibold text-ink">提取内嵌字幕</div>
            <div className="mt-1 text-xs leading-relaxed text-muted">
              从视频里提取文字字幕并替换当前字幕（播放进度不受影响）。勾选一条英文 + 一条中文会自动合并成双语字幕：
            </div>
            <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto">
              {extract.streams.map((s) => {
                const checked = extract.selected.includes(s.index);
                return (
                  <label
                    key={s.index}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-2.5 py-2 text-xs hover:bg-surface2"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setExtract((p) =>
                          p
                            ? {
                                ...p,
                                selected: p.selected.includes(s.index)
                                  ? p.selected.filter((x) => x !== s.index)
                                  : [...p.selected, s.index],
                              }
                            : p,
                        )
                      }
                      className="accent-accent"
                    />
                    <span className="min-w-0 flex-1 break-words text-ink">{streamLabel(s)}</span>
                    {s.isDefault && (
                      <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">默认</span>
                    )}
                  </label>
                );
              })}
            </div>
            {extract.graphicCount > 0 && (
              <div className="mt-2 text-[11px] text-muted">
                另有 {extract.graphicCount} 条图形字幕（PGS/DVD），无法提取成文字。
              </div>
            )}
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setExtract(null)}
                disabled={extracting}
                className="tf-btn px-3 py-1.5 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void confirmExtract()}
                disabled={extracting || extract.selected.length === 0}
                className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
              >
                {extracting ? '正在提取…' : '提取并替换字幕'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 弹窗：在线获取文字稿 / 字幕 ── */}
      {onlineDialog && active && (
        <OnlineSubtitleDialog
          item={active}
          initialUrl={onlineDialog.url}
          onClose={() => setOnlineDialog(null)}
          onImported={(updated, cand) => void handleOnlineImported(updated, cand)}
          onPickSubtitleFile={() => {
            setOnlineDialog(null);
            if (desktop) void changeExternalSubtitle();
            else subtitleInputRef.current?.click();
          }}
          onAiGenerate={() => {
            setOnlineDialog(null);
            setAiDialog(true);
          }}
          onOpenSettings={() => {
            setOnlineDialog(null);
            navigate('/settings', { state: { section: 'ai' } });
          }}
          onToast={(m) => setToast(m)}
        />
      )}

      {/* ── 弹窗：AI 生成字幕 ── */}
      {aiDialog && active && (
        <AiSubtitleDialog
          item={active}
          onClose={() => setAiDialog(false)}
          onImported={(updated) => void handleAiImported(updated)}
          onToast={(m) => setToast(m)}
          onOpenSettings={() => {
            setAiDialog(false);
            navigate('/settings', { state: { section: 'ai' } });
          }}
        />
      )}
    </div>
  );
}
