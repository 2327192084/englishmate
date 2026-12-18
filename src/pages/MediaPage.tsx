/**
 * 看剧学习页。
 *
 * 结构：
 *  - 剧集列表：导入过的每一集（标题、字幕条数、续播进度）
 *  - 播放器：<video> + 自制控制条 + 当前台词大字幕（点词查释义）
 *  - 字幕侧栏：整集台词列表，点时间跳播、点词查释义；自动跟随当前句
 *
 * 关键约束：
 *  - 视频不进入 IndexedDB。桌面端存绝对路径，经主进程 `__media__/<token>`
 *    流式回传（支持 Range）；Web 端用会话级 blob URL，刷新后需重选文件。
 *  - 释义复用「文章点词释义表」（`lookupArticleWord`），不额外下载大词库。
 *  - 生词写入自定义词库「看剧生词」并生成一张待学卡片；收藏的台词追加到
 *    自定义文章「看剧收藏」，可在文章页跟打。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { MediaCue, MediaItem, WordEntry } from '@/types';
import {
  addMediaFavoriteSentence,
  addMediaWord,
  deleteMediaItem,
  desktopMedia,
  getMediaItem,
  getSessionVideo,
  isDesktopMediaAvailable,
  listMediaItems,
  saveMediaItem,
  saveMediaProgress,
  setSessionVideo,
} from '@/data/media';
import { decodeSubtitleBytes, findCueIndex, formatClock, parseSubtitles } from '@/lib/subtitles';
import { player } from '@/lib/playerState';
import type { PlayerState } from '@/lib/playerState';
import { loadArticleGlossary, lookupArticleWord } from '@/data/articleGlossary';
import { speak } from '@/lib/speech';
import { Chip, EmptyState, Progress, Segmented, Skeleton } from '@/components/ui';
import { IconTrash } from '@/components/Icons';

/* ── 小工具 ─────────────────────────────────────────────────────────────── */

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '');
}

function makeMediaId(): string {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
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

/** 一行可点词的文本 */
function Tokenized({
  text,
  onWord,
  className = '',
}: {
  text: string;
  onWord: (word: string, raw: string) => void;
  className?: string;
}) {
  const parts = useMemo(() => tokenize(text), [text]);
  return (
    <span className={className}>
      {parts.map((p, i) =>
        p.word ? (
          <button
            key={i}
            type="button"
            onClick={() => onWord(p.word as string, p.raw ?? p.text)}
            className="-mx-0.5 rounded px-0.5 text-inherit underline-offset-2 hover:bg-accent/15 hover:underline hover:decoration-dotted"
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

export default function MediaPage() {
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [active, setActive] = useState<MediaItem | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoMissing, setVideoMissing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedWord | null>(null);
  const [glossaryReady, setGlossaryReady] = useState(false);

  const [loopCue, setLoopCue] = useState(false);
  const cuesRef = useRef<MediaCue[]>([]);
  const loopCueRef = useRef(false);
  const currentCueRef = useRef<MediaCue | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const [showAllCues, setShowAllCues] = useState(false);
  const [follow, setFollow] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);

  const videoInputRef = useRef<HTMLInputElement>(null);
  const subtitleInputRef = useRef<HTMLInputElement>(null);
  const reselectInputRef = useRef<HTMLInputElement>(null);
  const pendingVideoFile = useRef<File | null>(null);

  const desktop = isDesktopMediaAvailable();
  const ps = usePlayerState();

  const cues = active?.cues ?? [];
  const curIdx = useMemo(() => findCueIndex(cues, ps.time), [cues, ps.time]);
  const currentCue = useMemo(
    () => (curIdx >= 0 && ps.time <= cues[curIdx].end + 0.25 ? cues[curIdx] : null),
    [cues, curIdx, ps.time],
  );

  cuesRef.current = cues;
  loopCueRef.current = loopCue;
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

  /* 当前剧集变化 → 重置播放状态、待跳进度 */
  useEffect(() => {
    if (!active) return;
    player.resetTime();
    setSelected(null);
    setLoopCue(false);
    pendingSeek.current = active.progress?.currentTime ?? 0;
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /* 解析视频地址：桌面端按路径登记 token；Web 端取会话 blob */
  useEffect(() => {
    if (!active) {
      setVideoUrl(null);
      setVideoMissing(false);
      return;
    }
    let cancelled = false;
    setVideoUrl(null);
    setVideoMissing(false);
    const d = desktopMedia();
    if (d && active.videoPath) {
      void d.register(active.videoPath).then((r) => {
        if (cancelled) return;
        if (r.ok && r.url) setVideoUrl(r.url);
        else setVideoMissing(true);
      });
    } else {
      const u = getSessionVideo(active.id);
      if (u) setVideoUrl(u);
      else setVideoMissing(true);
    }
    return () => {
      cancelled = true;
    };
  }, [active?.id, active?.videoPath]);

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

  /* 进度上报：每 5 秒一次 + 切换/离开时补一次 */
  useEffect(() => {
    const id = active?.id;
    if (!id) return;
    const itemCues = active.cues;
    const save = () => {
      const t = player.state.time;
      if (!Number.isFinite(t) || t <= 0) return;
      void saveMediaProgress(id, { currentTime: t, cueIndex: findCueIndex(itemCues, t) });
    };
    const timer = window.setInterval(() => {
      if (videoRef.current && !videoRef.current.paused) save();
    }, 5000);
    return () => {
      window.clearInterval(timer);
      save();
    };
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveNow = useCallback(() => {
    const id = activeIdRef.current;
    if (!id) return;
    const t = player.state.time;
    if (!Number.isFinite(t) || t <= 0) return;
    void saveMediaProgress(id, { currentTime: t, cueIndex: findCueIndex(cuesRef.current, t) });
  }, []);

  /* 键盘快捷键：空格 / ←→ / L / M */
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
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
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  /* 字幕侧栏跟随当前句 */
  useEffect(() => {
    if (!follow) return;
    if (curIdx < 0) return;
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector<HTMLElement>(`[data-cue="${curIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [curIdx, follow, showAllCues]);

  /* ── 打开 / 返回 / 删除 ──────────────────────────────────────────────── */

  const openItem = useCallback(async (item: MediaItem) => {
    const fresh = (await getMediaItem(item.id)) ?? item;
    pendingSeek.current = fresh.progress?.currentTime ?? 0;
    setActive(fresh);
    setSelected(null);
    setToast(null);
  }, []);

  const goBack = useCallback(() => {
    saveNow();
    player.pause();
    setActive(null);
    setSelected(null);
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

  /* ── 导入 ────────────────────────────────────────────────────────────── */

  const importDesktop = useCallback(async () => {
    const d = desktopMedia();
    if (!d) return;
    const picked = await d.pickVideo();
    if (!picked) return;
    const sub = await d.pickSubtitle();
    if (!sub) {
      setToast('已取消：看剧学习需要字幕文件（SRT / VTT / ASS）');
      return;
    }
    const read = await d.readSubtitle(sub.path);
    if (!read.ok || !read.content) {
      setToast(read.error ?? '读取字幕失败');
      return;
    }
    let parsed: MediaCue[];
    try {
      parsed = parseSubtitles(read.content, sub.name);
    } catch (err) {
      setToast(err instanceof Error ? err.message : '字幕解析失败');
      return;
    }
    const item: MediaItem = {
      id: makeMediaId(),
      title: stripExt(picked.name),
      fileName: picked.name,
      videoPath: picked.path,
      subtitleName: sub.name,
      subtitlePath: sub.path,
      cues: parsed,
      createdAt: Date.now(),
    };
    await saveMediaItem(item);
    await refreshList();
    pendingSeek.current = 0;
    setActive(item);
    setToast(`已导入「${item.title}」，共 ${parsed.length} 条字幕`);
  }, [refreshList]);

  const startImport = useCallback(() => {
    if (desktopMedia()) {
      void importDesktop();
    } else {
      videoInputRef.current?.click();
    }
  }, [importDesktop]);

  const onWebVideoPicked = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    pendingVideoFile.current = file;
    subtitleInputRef.current?.click();
  }, []);

  const onWebSubtitlePicked = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const subFile = e.target.files?.[0];
      e.target.value = '';
      const vf = pendingVideoFile.current;
      pendingVideoFile.current = null;
      if (!subFile || !vf) return;
      let parsed: MediaCue[];
      try {
        const buf = await subFile.arrayBuffer();
        parsed = parseSubtitles(decodeSubtitleBytes(buf), subFile.name);
      } catch (err) {
        setToast(err instanceof Error ? err.message : '字幕解析失败');
        return;
      }
      const item: MediaItem = {
        id: makeMediaId(),
        title: stripExt(vf.name),
        fileName: vf.name,
        videoPath: null,
        subtitleName: subFile.name,
        subtitlePath: null,
        cues: parsed,
        createdAt: Date.now(),
      };
      await saveMediaItem(item);
      const url = setSessionVideo(item.id, vf);
      await refreshList();
      pendingSeek.current = 0;
      setActive(item);
      setVideoUrl(url);
      setVideoMissing(false);
      setToast(`已导入「${item.title}」，共 ${parsed.length} 条字幕`);
    },
    [refreshList],
  );

  /** 找不到文件时重新选视频（桌面端写完路径；Web 端换 blob） */
  const repickVideo = useCallback(async () => {
    if (!active) return;
    const d = desktopMedia();
    if (d) {
      const picked = await d.pickVideo();
      if (!picked) return;
      const updated: MediaItem = { ...active, videoPath: picked.path, fileName: picked.name };
      await saveMediaItem(updated);
      setActive(updated);
      setVideoMissing(false);
      setVideoUrl(picked.url);
      await refreshList();
      return;
    }
    reselectInputRef.current?.click();
  }, [active, refreshList]);

  const onWebReselect = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !active) return;
      const url = setSessionVideo(active.id, file);
      setVideoUrl(url);
      setVideoMissing(false);
      setToast('已重新关联视频文件（仅本次会话有效）');
    },
    [active],
  );

  /* ── 点词 / 生词 / 收藏 ─────────────────────────────────────────────── */

  const onWord = useCallback(
    (word: string, _raw: string, cue: MediaCue) => {
      if (!glossaryReady) {
        setToast('释义表还在加载，请稍候再点');
        return;
      }
      const entry = lookupArticleWord(word);
      setSelected({ word, entry, cue });
    },
    [glossaryReady],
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

  /* ── 渲染 ────────────────────────────────────────────────────────────── */

  const subtitleLang = ps.subtitleLang;
  const showEn = subtitleLang !== 'zh';
  const showZh = subtitleLang !== 'en';

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 md:px-8">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-ink">看剧学习</h1>
          <p className="mt-1 text-sm text-muted">
            本地美剧 + 字幕（SRT / VTT / ASS，双语最佳）：点台词里的词查释义、加生词、收藏好句
          </p>
        </div>
        <button type="button" onClick={startImport} className="tf-btn tf-btn-primary px-3 py-1.5 text-sm">
          ＋ 导入剧集
        </button>
      </header>

      {/* 隐藏的 Web 文件选择器 */}
      <input
        ref={videoInputRef}
        type="file"
        accept="video/*,.mkv,.mp4,.webm,.mov,.m4v"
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
        accept="video/*,.mkv,.mp4,.webm,.mov,.m4v"
        className="hidden"
        onChange={onWebReselect}
      />

      {toast && (
        <div className="mb-3 flex items-start justify-between gap-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-xs text-ink">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast(null)} className="shrink-0 text-muted hover:text-ink">
            ✕
          </button>
        </div>
      )}

      {!active ? (
        /* ── 剧集列表 ── */
        items === null ? (
          <div className="grid gap-3 sm:grid-cols-2">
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
                ? '点右上角「导入剧集」，选一个本地视频（mp4 / webm / mov / mkv…）和它的字幕文件（SRT / VTT / ASS，最好带中文译文）。'
                : '点右上角「导入剧集」，选一个本地视频和它的字幕文件（SRT / VTT / ASS）。浏览器版不保存视频文件，每次打开页面需要重新选择视频；字幕文本会保存。'
            }
            action={
              <button type="button" onClick={startImport} className="tf-btn tf-btn-primary px-3 py-1.5 text-sm">
                ＋ 导入剧集
              </button>
            }
          />
        ) : (
          <>
            <div className="mb-3 text-[11px] text-muted">
              共 {items.length} 集 · 查过的词会进入自定义词库「看剧生词」，收藏的台词会进入自定义文章「看剧收藏」
              {desktop ? '' : ' · 浏览器版每次打开需重新选择视频文件'}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {items.map((it) => {
                const pct =
                  it.progress && it.duration && it.duration > 0
                    ? Math.min(100, (it.progress.currentTime / it.duration) * 100)
                    : 0;
                return (
                  <div key={it.id} className="tf-card p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-ink" title={it.title}>
                          {it.title}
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
                          继续播放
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
          </>
        )
      ) : (
        /* ── 播放器 ── */
        <div>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <button type="button" onClick={goBack} className="tf-btn shrink-0 px-2 py-1 text-xs">
                ← 剧集列表
              </button>
              <h1 className="truncate text-lg font-semibold text-ink" title={active.title}>
                {active.title}
              </h1>
            </div>
            <span className="text-[11px] text-muted">
              {active.cues.length} 条字幕 · 字幕：{active.subtitleName ?? '—'}
            </span>
          </div>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
            {/* 左列：视频 + 当前字幕 + 控件 + 点词卡 */}
            <div className="min-w-0">
              {videoMissing ? (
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
                <video
                  ref={videoRef}
                  src={videoUrl}
                  className="max-h-[56vh] w-full cursor-pointer rounded-xl bg-black"
                  playsInline
                  preload="metadata"
                  onClick={() => player.toggle()}
                  onLoadedMetadata={(e) => {
                    player.syncFromVideo();
                    const v = e.currentTarget;
                    const seekTo = pendingSeek.current;
                    pendingSeek.current = null;
                    if (seekTo != null && seekTo > 0.1) {
                      try {
                        v.currentTime = seekTo;
                      } catch {
                        /* 元数据未就绪：忽略 */
                      }
                    }
                  }}
                  onTimeUpdate={(e) => {
                    player.syncFromVideo();
                    if (loopCueRef.current) {
                      const cur = currentCueRef.current;
                      if (cur && e.currentTarget.currentTime >= cur.end - 0.03) {
                        e.currentTarget.currentTime = cur.start;
                      }
                    }
                  }}
                  onPlay={() => player.syncFromVideo()}
                  onPause={() => {
                    player.syncFromVideo();
                    saveNow();
                  }}
                  onEnded={() => {
                    player.syncFromVideo();
                    saveNow();
                  }}
                  onError={() => setVideoMissing(true)}
                />
              ) : (
                <div className="flex aspect-video w-full items-center justify-center rounded-xl bg-surface2 text-xs text-muted">
                  正在准备视频…
                </div>
              )}

              {/* 当前台词大字幕 */}
              {ps.subtitleOn && (
                <div className="mt-2 min-h-[76px] rounded-xl border border-line bg-surface px-4 py-3">
                  {currentCue ? (
                    <>
                      {showEn && (
                        <div className="text-lg leading-relaxed text-ink">
                          <Tokenized
                            text={currentCue.text}
                            onWord={(w, raw) => onWord(w, raw, currentCue)}
                          />
                        </div>
                      )}
                      {showZh && currentCue.zh && (
                        <div className="mt-1 text-sm leading-relaxed text-muted">{currentCue.zh}</div>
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

              {/* 控制条 */}
              <div className="mt-2 flex flex-wrap items-center gap-2">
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
                  className="tf-input px-2 py-1 text-xs"
                  aria-label="播放速度"
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                    <option key={r} value={r}>
                      {r}×
                    </option>
                  ))}
                </select>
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
                  onClick={() => setLoopCue((v) => !v)}
                  className={`tf-btn px-2 py-1 text-xs ${loopCue ? 'text-accent' : ''}`}
                  title="反复播放当前这句"
                >
                  单句循环
                </button>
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
              </div>

              {/* 点词卡 */}
              {selected && (
                <div className="mt-3 rounded-xl border border-line bg-surface p-4 shadow-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-lg font-semibold text-ink">{selected.word}</span>
                        {selected.entry?.p && (
                          <span className="tf-mono text-xs text-muted">{selected.entry.p}</span>
                        )}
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
                        <Tokenized
                          text={selected.cue.text}
                          onWord={(w, raw) => onWord(w, raw, selected.cue)}
                        />
                        {selected.cue.zh && <div className="mt-0.5">{selected.cue.zh}</div>}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelected(null)}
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
                    <span className="text-[11px] text-muted">
                      生词进「看剧生词」词库，收藏进「看剧收藏」文章
                    </span>
                  </div>
                </div>
              )}

              <div className="mt-3 text-[11px] text-muted">
                快捷键：空格 播放/暂停 · ←/→ 5 秒 · Shift+←/→ 1 秒 · L 循环 · M 静音 · 点字幕时间可跳到该句
              </div>
            </div>

            {/* 右列：字幕列表 */}
            <aside className="min-w-0 self-start lg:sticky lg:top-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="text-sm font-medium text-ink">台词字幕</div>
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
                </div>
              </div>
              <div
                ref={listRef}
                className="max-h-[70vh] overflow-y-auto rounded-xl border border-line bg-surface p-1.5"
              >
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
                      </button>
                      <div className="mt-0.5 text-[13px] leading-snug text-ink">
                        <Tokenized text={c.text} onWord={(w, raw) => onWord(w, raw, c)} />
                      </div>
                      {c.zh && showZh && (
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
    </div>
  );
}
