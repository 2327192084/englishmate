/**
 * 看剧学习：本地媒体条目、桌面桥接、生词/收藏落库。
 *
 * 视频和字幕文件本体不进 IndexedDB：
 * - 桌面端只存绝对路径（`videoPath` / `subtitlePath`），播放时由主进程
 *   通过 `app://englishmate/__media__/<token>` 流式回传（支持 Range 拖动）。
 * - Web 端没有磁盘路径，视频用 `URL.createObjectURL(file)` 作为「本次会话
 *   有效」的地址，存在模块级 Map 里；刷新后需要重新选择视频文件（字幕
 *   文本已随条目持久化，不受影响）。
 */
import { db, type CustomArticle, type CustomBank } from '@/db';
import type {
  MediaItem,
  MediaJobEvent,
  MediaProbe,
  UserWord,
  WordEntry,
} from '@/types';
import { createCard } from '@/lib/fsrs';
import { wordKey } from '@/services/learning';
import { invalidateCache } from '@/data/wordbanks';
import {
  makeWebSourceKey,
  mediaIdFromSourceKey,
  mergeMediaProgress,
  normalizePathKey,
  type MediaProgressLike,
  type WebFileIdentity,
} from '@/lib/mediaIdentity';

/* ---------- 桌面端桥接 ---------- */

export interface MediaProbeResult {
  ok: boolean;
  probe?: MediaProbe;
  error?: string;
}

export interface EnsurePlayableResult {
  ok: boolean;
  /** direct：原文件直接播；remux/transcode：任务已启动或命中缓存 */
  mode?: 'direct' | 'remux' | 'transcode';
  /** 命中缓存或 direct 时直接给播放地址 */
  url?: string;
  jobId?: string;
  cacheKey?: string;
  error?: string;
}

export interface MediaCacheInfo {
  bytes: number;
  files: number;
}

/** 转码/封装任务状态（主动查询） */
export interface MediaJobStatus {
  jobId: string;
  cacheKey?: string;
  state: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  speed?: string;
  url?: string;
  error?: string;
  mode?: 'direct' | 'remux' | 'transcode';
}

export interface DesktopMediaBridge {
  pickVideo: () => Promise<{ path: string; name: string; url: string } | null>;
  pickSubtitle: () => Promise<{ path: string; name: string } | null>;
  /** 查找视频同目录下的同名字幕文件 */
  findSubtitle: (
    filePath: string,
  ) => Promise<{ ok: boolean; items?: { path: string; name: string }[]; error?: string }>;
  /** 拖拽进来的 File → 本地路径（桌面端）；取不到返回空串 */
  getPathForFile: (file: File) => string;
  readSubtitle: (
    filePath: string,
  ) => Promise<{ ok: boolean; content?: string; error?: string }>;
  register: (
    filePath: string,
  ) => Promise<{ ok: boolean; url?: string; path?: string; name?: string; error?: string }>;
  probe: (filePath: string) => Promise<MediaProbeResult>;
  ensurePlayable: (filePath: string, fileName?: string) => Promise<EnsurePlayableResult>;
  cancelJob: (jobId: string) => Promise<{ ok: boolean }>;
  jobStatus: (jobId: string) => Promise<MediaJobStatus | null>;
  extractSubtitle: (
    filePath: string,
    streamIndex: number,
  ) => Promise<{ ok: boolean; content?: string; error?: string }>;
  cacheInfo: () => Promise<MediaCacheInfo>;
  clearCache: () => Promise<{ ok: boolean; removed: number; bytes: number }>;
  /** 订阅主进程推送的转码任务事件；返回取消订阅函数 */
  onJob: (cb: (ev: MediaJobEvent) => void) => () => void;
  /** 给远程媒体地址（RSS enclosure）签发同源播放 URL */
  registerRemote: (url: string, type?: string) => Promise<{ ok: boolean; url?: string; error?: string }>;
  /** 主进程抓取 RSS / Atom 文本（绕过 CORS） */
  fetchFeed: (url: string) => Promise<{ ok: boolean; text?: string; finalUrl?: string; error?: string }>;
  /** 主进程抓取网页 HTML / 纯文本 / 字幕（在线文字稿用，绕过 CORS） */
  fetchText: (
    url: string,
  ) => Promise<{ ok: boolean; text?: string; finalUrl?: string; contentType?: string; status?: number; error?: string }>;
}

export function desktopMedia(): DesktopMediaBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { englishmate?: { media?: DesktopMediaBridge } };
  return w.englishmate?.media ?? null;
}

/** 桌面端窗口级桥接（全屏播放用；Web 端没有，走网页全屏 API） */
export interface DesktopWindowBridge {
  setFullscreen: (flag: boolean) => Promise<{ ok: boolean; fullscreen?: boolean; error?: string }>;
  isFullscreen: () => Promise<{ ok: boolean; fullscreen?: boolean }>;
  onFullscreenChange: (cb: (fullscreen: boolean) => void) => () => void;
}

export function desktopWindow(): DesktopWindowBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { englishmate?: { window?: DesktopWindowBridge } };
  return w.englishmate?.window ?? null;
}

export function isDesktopMediaAvailable(): boolean {
  return desktopMedia() !== null;
}

/* ---------- Web 端会话级视频地址 ---------- */

const sessionVideoUrls = new Map<string, { url: string; fileName: string }>();

export function setSessionVideo(itemId: string, file: File): string {
  clearSessionVideo(itemId);
  const url = URL.createObjectURL(file);
  sessionVideoUrls.set(itemId, { url, fileName: file.name });
  return url;
}

export function getSessionVideo(itemId: string): string | null {
  return sessionVideoUrls.get(itemId)?.url ?? null;
}

export function clearSessionVideo(itemId: string): void {
  const cur = sessionVideoUrls.get(itemId);
  if (cur) {
    URL.revokeObjectURL(cur.url);
    sessionVideoUrls.delete(itemId);
  }
}

/* ---------- 条目 DB 读写 ---------- */

export async function listMediaItems(): Promise<MediaItem[]> {
  return db.mediaItems.orderBy('createdAt').reverse().toArray();
}

export async function getMediaItem(id: string): Promise<MediaItem | undefined> {
  return db.mediaItems.get(id);
}

export async function saveMediaItem(item: MediaItem): Promise<void> {
  await db.mediaItems.put(item);
}

/** 局部更新条目（不会覆盖未提及的字段，避免把播放中写入的进度冲掉） */
export async function patchMediaItem(id: string, patch: Partial<MediaItem>): Promise<void> {
  await db.mediaItems.update(id, patch);
}

export async function deleteMediaItem(id: string): Promise<void> {
  clearSessionVideo(id);
  clearLocalMediaProgress(id);
  const lessons = (await db.mediaLessons.toArray()).filter((l) => l.itemId === id);
  await db.transaction('rw', [db.mediaItems, db.mediaLessons], async () => {
    await db.mediaItems.delete(id);
    if (lessons.length) await db.mediaLessons.bulkDelete(lessons.map((l) => l.id));
  });
}

/** 桌面端：按规范化路径找已有条目（含没有 sourceKey 的旧条目） */
export async function findMediaItemByPath(filePath: string): Promise<MediaItem | undefined> {
  const norm = normalizePathKey(filePath);
  const all = await db.mediaItems.toArray();
  return all.find((it) => it.videoPath && normalizePathKey(it.videoPath) === norm);
}

/** Web 端：按 name|size|lastModified 指纹找已有条目 */
export async function findMediaItemByWebFile(file: WebFileIdentity): Promise<MediaItem | undefined> {
  const key = makeWebSourceKey(file);
  const all = await db.mediaItems.toArray();
  return all.find((it) => it.sourceKey === key);
}

/** 已存在的条目里是否有这个 id（用于派生 id 冲突时回退随机 id） */
export async function mediaIdExists(id: string): Promise<boolean> {
  return (await db.mediaItems.get(id)) !== undefined;
}

/* ---------- 续播进度：DB + localStorage 双写 ---------- */

const PROGRESS_KEY_PREFIX = 'englishmate.media.progress.';

function progressStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function writeLocalMediaProgress(id: string, progress: MediaProgressLike): void {
  try {
    progressStorage()?.setItem(PROGRESS_KEY_PREFIX + id, JSON.stringify(progress));
  } catch {
    /* 配额/隐私模式：忽略，DB 仍然有 */
  }
}

export function readLocalMediaProgress(id: string): MediaProgressLike | null {
  try {
    const raw = progressStorage()?.getItem(PROGRESS_KEY_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MediaProgressLike;
    if (!parsed || !Number.isFinite(parsed.currentTime)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearLocalMediaProgress(id: string): void {
  try {
    progressStorage()?.removeItem(PROGRESS_KEY_PREFIX + id);
  } catch {
    /* ignore */
  }
}

/**
 * 保存续播进度（只在条目仍存在时写，避免删除后又被回写）。
 * 同时同步写一份 localStorage 镜像：崩溃/强制关窗时 DB 的异步写可能来不及，
 * 下次打开取两者中更新时间较新的。
 */
export async function saveMediaProgress(
  id: string,
  progress: { currentTime: number; cueIndex?: number },
): Promise<void> {
  const full: MediaProgressLike = { ...progress, updatedAt: Date.now() };
  // 先同步写 localStorage 镜像：关窗/崩溃时 IndexedDB 的异步事务可能来不及提交
  writeLocalMediaProgress(id, full);
  const updated = await db.mediaItems.update(id, { progress: full });
  if (!updated) clearLocalMediaProgress(id);
}

/** 读取续播进度：合并 DB 与本地镜像，并按当前已知时长夹取 */
export async function readMediaProgress(
  id: string,
  duration?: number,
): Promise<MediaProgressLike | null> {
  const item = await db.mediaItems.get(id);
  if (!item) return null;
  const dur = duration ?? item.probe?.duration ?? item.duration;
  return mergeMediaProgress(item.progress, readLocalMediaProgress(id), dur);
}

/** 由稳定身份派生条目 id；若该 id 已被其它文件占用则返回 null 由调用方回退随机 id */
export async function pickStableMediaId(sourceKey: string): Promise<string | null> {
  const id = mediaIdFromSourceKey(sourceKey);
  const existing = await db.mediaItems.get(id);
  if (!existing) return id;
  if (existing.sourceKey === sourceKey) return id;
  return null;
}


/* ---------- 看剧生词：写入自定义词库「看剧生词」+ 复习卡片 ---------- */

export const MEDIA_WORD_BANK_ID = 'media-words';
export const MEDIA_WORD_BANK_FULL_ID = `custom:${MEDIA_WORD_BANK_ID}`;
export const MEDIA_FAVORITE_ARTICLE_ID = 'media-favorites';

/** 确保「看剧生词」词库存在，并把词条加进去（按小写词形去重） */
export async function ensureMediaWordInBank(entry: WordEntry): Promise<CustomBank> {
  const now = Date.now();
  const existing = await db.customBanks.get(MEDIA_WORD_BANK_ID);
  const bank: CustomBank = existing ?? {
    id: MEDIA_WORD_BANK_ID,
    name: '看剧生词',
    description: '看美剧时查过的生词，自动收集在这里',
    createdAt: now,
    words: [],
  };
  const lower = entry.w.toLowerCase();
  if (!bank.words.some((w) => w.w.toLowerCase() === lower)) {
    bank.words.push({ w: entry.w, t: entry.t, p: entry.p });
    bank.description = `${bank.description.replace(/（\d+ 词）$/, '')}（${bank.words.length} 词）`;
    await db.customBanks.put(bank);
    invalidateCache(MEDIA_WORD_BANK_FULL_ID);
  }
  return bank;
}

/**
 * 「查词 + 加入生词」一步完成：词库里有这个词，且生成一张待学卡片。
 * 已存在卡片时保留原进度（不重置 FSRS）。
 */
export async function addMediaWord(entry: WordEntry): Promise<{ created: boolean }> {
  await ensureMediaWordInBank(entry);
  const id = wordKey(MEDIA_WORD_BANK_FULL_ID, entry.w);
  const now = Date.now();
  const existing = await db.userWords.get(id);
  if (existing) {
    // 只刷新释义快照，不动学习进度
    if (existing.trans !== entry.t || existing.phonetic !== entry.p) {
      await db.userWords.put({
        ...existing,
        trans: entry.t || existing.trans,
        phonetic: entry.p ?? existing.phonetic,
        updatedAt: now,
      });
    }
    return { created: false };
  }
  const uw: UserWord = {
    id,
    bankId: MEDIA_WORD_BANK_FULL_ID,
    word: entry.w,
    trans: entry.t,
    phonetic: entry.p,
    mistakes: 0,
    corrects: 0,
    favorite: false,
    mastered: false,
    card: createCard(now),
    createdAt: now,
    updatedAt: now,
  };
  await db.userWords.put(uw);
  return { created: true };
}

/* ---------- 看剧收藏：写入自定义文章「看剧收藏」 ---------- */

export async function addMediaFavoriteSentence(
  en: string,
  zh: string,
): Promise<{ added: boolean; total: number }> {
  const cleanEn = en.trim();
  const cleanZh = zh.trim();
  if (!cleanEn) return { added: false, total: 0 };
  const now = Date.now();
  const existing = await db.customArticles.get(MEDIA_FAVORITE_ARTICLE_ID);
  const sentences = existing ? [...existing.sentences] : [];
  const dup = sentences.some((s) => s.en.trim() === cleanEn);
  if (!dup) {
    sentences.push({ en: cleanEn, zh: cleanZh });
    const row: CustomArticle = {
      id: MEDIA_FAVORITE_ARTICLE_ID,
      title: '看剧收藏',
      titleZh: '看剧收藏的台词',
      level: 'CET-6',
      author: 'EnglishMate · 看剧',
      sentences,
      source: '从看剧页面收藏的台词',
      createdAt: existing?.createdAt ?? now,
    };
    await db.customArticles.put(row);
  }
  return { added: !dup, total: sentences.length };
}
