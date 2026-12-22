/**
 * 流媒体（RSS 播客 / 电台 / 节目订阅）DB 读写与抓取。
 *
 * - 订阅源（RssFeed）与解析出的条目存在 IndexedDB；
 * - 用户点「加入看剧学习」时才把单集变成 MediaItem（带字幕/续播进度/片段精练）；
 * - 远程音频不下载、不落盘：桌面端经主进程 `__remote__/<token>` 代理播放（Range 透传）；
 *   Web 端直接给远程地址，受浏览器 CORS / 防盗链限制时提示。
 */
import { db } from '@/db';
import type { MediaItem, RssEpisode, RssFeed } from '@/types';
import { parseFeed, stableHash } from '@/lib/rss';
import { desktopMedia } from './media';

function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 规范化订阅地址（去首尾空白；协议与主机小写由 URL 处理） */
export function normalizeFeedUrl(input: string): string {
  const s = input.trim();
  try {
    return new URL(s).toString();
  } catch {
    return s;
  }
}

export function feedIdForUrl(url: string): string {
  return `feed-${stableHash(normalizeFeedUrl(url))}`;
}

export function episodeItemId(feedId: string, guid: string): string {
  return `rss-${feedId}-${stableHash(guid)}`;
}

export async function listFeeds(): Promise<RssFeed[]> {
  return db.rssFeeds.orderBy('lastFetchedAt').reverse().toArray();
}

export async function getFeed(id: string): Promise<RssFeed | undefined> {
  return db.rssFeeds.get(id);
}

export async function saveFeed(feed: RssFeed): Promise<void> {
  await db.rssFeeds.put(feed);
}

/** 删除订阅：连同该订阅下尚未……已导入的 MediaItem 与片段精练记录一起删掉 */
export async function deleteFeed(id: string): Promise<void> {
  const items = (await db.mediaItems.toArray()).filter((i) => i.feedId === id);
  const itemIds = new Set(items.map((i) => i.id));
  const lessons = (await db.mediaLessons.toArray()).filter((l) => itemIds.has(l.itemId));
  await db.transaction('rw', [db.rssFeeds, db.mediaItems, db.mediaLessons], async () => {
    await db.rssFeeds.delete(id);
    if (items.length) await db.mediaItems.bulkDelete(items.map((i) => i.id));
    if (lessons.length) await db.mediaLessons.bulkDelete(lessons.map((l) => l.id));
  });
}

/** 抓取订阅源文本：桌面端走主进程（无 CORS），Web 端直接 fetch */
export async function fetchFeedText(url: string): Promise<string> {
  if (!isHttpUrl(url)) throw new Error('只支持 http / https 地址');
  const bridge = desktopMedia();
  if (bridge) {
    const res = await bridge.fetchFeed(url);
    if (!res.ok || !res.text) throw new Error(res.error || '抓取订阅源失败');
    return res.text;
  }
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error('浏览器无法直接抓取该订阅源（跨域限制），请在桌面端添加');
  }
  if (!res.ok) throw new Error(`服务器返回 ${res.status}`);
  return res.text();
}

function feedFromParsed(url: string, xml: string, existing?: RssFeed): RssFeed {
  const parsed = parseFeed(xml, url);
  if (!parsed.episodes.length) {
    throw new Error('没有找到可播放的条目（订阅源需要带 enclosure 或媒体链接）');
  }
  const now = Date.now();
  return {
    id: feedIdForUrl(url),
    url: normalizeFeedUrl(url),
    title: parsed.title,
    description: parsed.description,
    imageUrl: parsed.imageUrl,
    siteUrl: parsed.siteUrl,
    episodes: parsed.episodes,
    lastFetchedAt: now,
    createdAt: existing?.createdAt ?? now,
  };
}

/** 添加订阅（同地址重复添加会更新已有订阅） */
export async function addFeed(
  rawUrl: string,
): Promise<{ feed: RssFeed; created: boolean; newCount: number }> {
  const url = normalizeFeedUrl(rawUrl);
  const xml = await fetchFeedText(url);
  const id = feedIdForUrl(url);
  const existing = await db.rssFeeds.get(id);
  const feed = feedFromParsed(url, xml, existing);
  const oldGuids = new Set(existing?.episodes.map((e) => e.guid) ?? []);
  const newCount = feed.episodes.filter((e) => !oldGuids.has(e.guid)).length;
  await db.rssFeeds.put(feed);
  return { feed, created: !existing, newCount };
}

/** 刷新订阅：重新抓取并合并条目（已导入的单集不受影响） */
export async function refreshFeed(
  feedId: string,
): Promise<{ feed: RssFeed; newCount: number; total: number }> {
  const existing = await db.rssFeeds.get(feedId);
  if (!existing) throw new Error('订阅不存在');
  const xml = await fetchFeedText(existing.url);
  const parsed = parseFeed(xml, existing.url);
  if (!parsed.episodes.length) {
    throw new Error('没有找到可播放的条目（订阅源需要带 enclosure 或媒体链接）');
  }
  const oldGuids = new Set(existing.episodes.map((e) => e.guid));
  const newCount = parsed.episodes.filter((e) => !oldGuids.has(e.guid)).length;
  const feed: RssFeed = {
    ...existing,
    title: parsed.title || existing.title,
    description: parsed.description ?? existing.description,
    imageUrl: parsed.imageUrl ?? existing.imageUrl,
    siteUrl: parsed.siteUrl ?? existing.siteUrl,
    episodes: parsed.episodes,
    lastFetchedAt: Date.now(),
  };
  await db.rssFeeds.put(feed);
  return { feed, newCount, total: feed.episodes.length };
}

/** 把一条订阅条目加入学习库（已存在直接返回） */
export async function importEpisode(feed: RssFeed, episode: RssEpisode): Promise<MediaItem> {
  const id = episodeItemId(feed.id, episode.guid);
  const existing = await db.mediaItems.get(id);
  if (existing) return existing;
  const isVideo = Boolean(episode.type && episode.type.startsWith('video/'));
  const item: MediaItem = {
    id,
    title: episode.title,
    show: feed.title,
    fileName: episode.title,
    videoPath: null,
    sourceKey: `rss:${feed.id}:${episode.guid}`,
    subtitleName: undefined,
    subtitlePath: null,
    duration: episode.duration,
    cues: [],
    createdAt: Date.now(),
    kind: isVideo ? 'video' : 'audio',
    origin: 'rss',
    remoteUrl: episode.url,
    feedId: feed.id,
    guid: episode.guid,
    coverUrl: feed.imageUrl,
    publishedAt: episode.publishedAt,
    pageUrl: episode.link,
    transcriptUrl: episode.transcriptUrl,
  };
  await db.mediaItems.put(item);
  return item;
}

/**
 * 拉取远程媒体的可播放地址：
 * - 桌面端：主进程签发的同源 `__remote__/<token>`（支持 Range）；
 * - Web 端：直接使用远程地址（媒体元素通常可跨域加载，但可能被防盗链拦）。
 */
export async function resolveRemoteUrl(
  item: MediaItem,
): Promise<{ url: string | null; error?: string }> {
  if (!item.remoteUrl) return { url: null, error: '缺少远程地址' };
  const bridge = desktopMedia();
  if (bridge) {
    const res = await bridge.registerRemote(
      item.remoteUrl,
      item.kind === 'video' ? 'video/*' : 'audio/*',
    );
    if (res.ok && res.url) return { url: res.url };
    return { url: null, error: res.error || '无法解析远程地址' };
  }
  return { url: item.remoteUrl };
}
