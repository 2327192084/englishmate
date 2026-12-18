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
import type { MediaItem, UserWord, WordEntry } from '@/types';
import { createCard } from '@/lib/fsrs';
import { wordKey } from '@/services/learning';
import { invalidateCache } from '@/data/wordbanks';

/* ---------- 桌面端桥接 ---------- */

export interface DesktopMediaBridge {
  pickVideo: () => Promise<{ path: string; name: string; url: string } | null>;
  pickSubtitle: () => Promise<{ path: string; name: string } | null>;
  readSubtitle: (
    filePath: string,
  ) => Promise<{ ok: boolean; content?: string; error?: string }>;
  register: (
    filePath: string,
  ) => Promise<{ ok: boolean; url?: string; path?: string; name?: string; error?: string }>;
}

export function desktopMedia(): DesktopMediaBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { englishmate?: { media?: DesktopMediaBridge } };
  return w.englishmate?.media ?? null;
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

export async function deleteMediaItem(id: string): Promise<void> {
  clearSessionVideo(id);
  await db.mediaItems.delete(id);
}

/** 保存续播进度（只在条目仍存在时写，避免删除后又被回写） */
export async function saveMediaProgress(
  id: string,
  progress: { currentTime: number; cueIndex?: number },
): Promise<void> {
  const item = await db.mediaItems.get(id);
  if (!item) return;
  await db.mediaItems.put({
    ...item,
    progress: { ...progress, updatedAt: Date.now() },
  });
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
