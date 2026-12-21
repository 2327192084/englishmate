/**
 * 播客 / 电台（RSS）流媒体面板。
 *
 * 独立组件，由 MediaPage 的「订阅」tab 渲染：
 * - 顶部粘贴 RSS 地址添加订阅；
 * - 订阅卡片展示封面、说明、条目数与刷新时间，可刷新 / 删除 / 展开条目；
 * - 条目可「加入学习」导入为 MediaItem（已导入的显示为「已加入 · 打开」）。
 *
 * 所有异步操作只通过 onToast 反馈错误，不向父级抛出。
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { MediaItem, RssEpisode, RssFeed } from '@/types';
import {
  addFeed,
  deleteFeed,
  importEpisode,
  listFeeds,
  normalizeFeedUrl,
  refreshFeed,
} from '@/data/rss';
import { listMediaItems } from '@/data/media';

export interface RssPanelProps {
  /** 把某集导入为 MediaItem 成功后通知父级（父级会刷新列表并打开它） */
  onOpen: (item: MediaItem) => void;
  /** 父级弹 toast */
  onToast?: (msg: string) => void;
}

/** 已导入条目缓存键：订阅 id + 条目 guid */
function importedKey(feedId: string, guid: string): string {
  return `${feedId}::${guid}`;
}

/** 从学习库条目构建「已导入」映射（只关心 RSS 来源） */
function buildImported(items: MediaItem[]): Map<string, MediaItem> {
  const map = new Map<string, MediaItem>();
  for (const item of items) {
    if (item.origin === 'rss' && item.feedId && item.guid) {
      map.set(importedKey(item.feedId, item.guid), item);
    }
  }
  return map;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 把时间戳格式化为 YYYY-MM-DD（本地时间） */
function formatDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 解析发布日期，非法/缺失返回 null */
function parsePublished(iso?: string): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / YYYY-MM-DD */
function relativeTime(ts: number): string {
  const diffMs = Math.max(0, Date.now() - ts);
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return formatDate(ts);
}

/** 时长（秒）格式化为 mm:ss 或 h:mm:ss */
function formatDuration(seconds?: number): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 条目排序：有合法发布日期的按时间倒序，没有日期的保持原顺序排在后面 */
function sortEpisodes(episodes: RssEpisode[]): RssEpisode[] {
  const dated: { ep: RssEpisode; ts: number; idx: number }[] = [];
  const undated: RssEpisode[] = [];
  episodes.forEach((ep, idx) => {
    const ts = parsePublished(ep.publishedAt);
    if (ts !== null) dated.push({ ep, ts, idx });
    else undated.push(ep);
  });
  dated.sort((a, b) => b.ts - a.ts || a.idx - b.idx);
  return [...dated.map((d) => d.ep), ...undated];
}

const PRIMARY_BTN =
  'rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BTN =
  'rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink hover:bg-surface2 disabled:cursor-not-allowed disabled:opacity-50';

export default function RssPanel({ onOpen, onToast }: RssPanelProps): JSX.Element {
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [feeds, setFeeds] = useState<RssFeed[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [imported, setImported] = useState<Map<string, MediaItem>>(() => new Map());
  const [refreshing, setRefreshing] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState<Set<string>>(() => new Set());

  /** 组件是否仍挂载：异步回调里守护 setState */
  const mountedRef = useRef(true);

  // 首次加载：订阅列表 + 学习库条目（用于标记已导入的单集）
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    setLoading(true);
    Promise.all([listFeeds(), listMediaItems()])
      .then(([feedList, items]) => {
        if (cancelled) return;
        setFeeds(feedList);
        setImported(buildImported(items));
      })
      .catch((e: unknown) => {
        if (!cancelled) onToast?.(errMsg(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
    // 仅在首次挂载时拉取；onToast 由父级提供，不参与依赖以免重复加载
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 重新读取订阅列表与学习库（刷新 / 添加 / 删除后调用） */
  async function reloadAll(): Promise<void> {
    const [feedList, items] = await Promise.all([listFeeds(), listMediaItems()]);
    if (!mountedRef.current) return;
    setFeeds(feedList);
    setImported(buildImported(items));
  }

  async function handleAdd(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const raw = url.trim();
    const normalized = normalizeFeedUrl(raw);
    if (!normalized || adding) return;
    setAdding(true);
    try {
      const { feed } = await addFeed(raw);
      if (!mountedRef.current) return;
      setUrl('');
      await reloadAll();
      if (!mountedRef.current) return;
      onToast?.(`已添加订阅：${feed.title}`);
    } catch (err) {
      if (mountedRef.current) onToast?.(errMsg(err));
    } finally {
      if (mountedRef.current) setAdding(false);
    }
  }

  async function handleRefresh(feedId: string): Promise<void> {
    if (refreshing.has(feedId)) return;
    setRefreshing((prev) => new Set(prev).add(feedId));
    try {
      const res = await refreshFeed(feedId);
      await reloadAll();
      if (!mountedRef.current) return;
      onToast?.(res.newCount > 0 ? `新增 ${res.newCount} 条` : '没有新条目');
    } catch (err) {
      if (mountedRef.current) onToast?.(errMsg(err));
    } finally {
      if (mountedRef.current) {
        setRefreshing((prev) => {
          const next = new Set(prev);
          next.delete(feedId);
          return next;
        });
      }
    }
  }

  async function handleDelete(feedId: string): Promise<void> {
    if (deleting.has(feedId)) return;
    if (!window.confirm('删除这个订阅？该订阅下已加入学习的单集也会一起删除。')) return;
    setDeleting((prev) => new Set(prev).add(feedId));
    try {
      await deleteFeed(feedId);
      await reloadAll();
      if (!mountedRef.current) return;
      setExpandedId((prev) => (prev === feedId ? null : prev));
      onToast?.('已删除订阅');
    } catch (err) {
      if (mountedRef.current) onToast?.(errMsg(err));
    } finally {
      if (mountedRef.current) {
        setDeleting((prev) => {
          const next = new Set(prev);
          next.delete(feedId);
          return next;
        });
      }
    }
  }

  async function handleImport(feed: RssFeed, episode: RssEpisode): Promise<void> {
    const key = importedKey(feed.id, episode.guid);
    const existing = imported.get(key);
    if (existing) {
      onOpen(existing);
      return;
    }
    if (importing.has(key)) return;
    setImporting((prev) => new Set(prev).add(key));
    try {
      const item = await importEpisode(feed, episode);
      if (!mountedRef.current) return;
      setImported((prev) => {
        const next = new Map(prev);
        next.set(key, item);
        return next;
      });
      onOpen(item);
      onToast?.('已加入学习');
    } catch (err) {
      if (mountedRef.current) onToast?.(errMsg(err));
    } finally {
      if (mountedRef.current) {
        setImporting((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    }
  }

  return (
    <div className="space-y-3">
      {/* 添加订阅 */}
      <form onSubmit={handleAdd} className="flex flex-col gap-2 sm:flex-row">
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="粘贴播客 / 电台 RSS 订阅地址，例如 https://example.com/feed.xml"
          className="min-w-0 flex-1 rounded-lg border border-line bg-surface2 px-3 py-2 text-sm text-ink placeholder:text-muted focus:border-accent focus:outline-none"
          aria-label="RSS 订阅地址"
          disabled={adding}
        />
        <button
          type="submit"
          disabled={adding || !url.trim()}
          className={`${PRIMARY_BTN} shrink-0`}
        >
          {adding ? '抓取中…' : '添加订阅'}
        </button>
      </form>

      {/* 首次加载 */}
      {loading && feeds.length === 0 && (
        <div className="py-10 text-center text-sm text-muted">正在加载订阅…</div>
      )}

      {/* 空状态 */}
      {!loading && feeds.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-line bg-surface px-6 py-14 text-center">
          <div className="text-4xl" aria-hidden="true">
            🎧
          </div>
          <p className="max-w-md text-sm leading-relaxed text-muted">
            还没有订阅。把播客 / 电台的 RSS 地址粘到上面即可订阅；添加后点某一集「加入学习」就能看字幕、点词、收藏句子，也可以做片段精练。
          </p>
        </div>
      )}

      {/* 订阅卡片列表 */}
      {feeds.map((feed) => {
        const expanded = expandedId === feed.id;
        const isRefreshing = refreshing.has(feed.id);
        const isDeleting = deleting.has(feed.id);
        return (
          <div key={feed.id} className="rounded-xl border border-line bg-surface p-3">
            <div className="flex gap-3">
              {feed.imageUrl ? (
                <img
                  src={feed.imageUrl}
                  alt=""
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="h-14 w-14 shrink-0 rounded-lg border border-line object-cover"
                />
              ) : (
                <div
                  className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-line bg-surface2 text-2xl"
                  aria-hidden="true"
                >
                  🎙
                </div>
              )}

              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => setExpandedId((prev) => (prev === feed.id ? null : feed.id))}
                  className="flex w-full min-w-0 items-center gap-1 text-left text-sm font-medium text-ink hover:text-accent"
                  title={feed.title}
                  aria-expanded={expanded}
                >
                  <span className="truncate">{feed.title}</span>
                  <span className="shrink-0 text-xs text-muted" aria-hidden="true">
                    {expanded ? '▾' : '▸'}
                  </span>
                </button>

                {feed.description && (
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted">
                    {feed.description}
                  </p>
                )}

                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                  <span>{feed.episodes.length} 个条目</span>
                  <span aria-hidden="true">·</span>
                  <span title={new Date(feed.lastFetchedAt).toLocaleString()}>
                    上次刷新：{relativeTime(feed.lastFetchedAt)}
                  </span>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRefresh(feed.id)}
                    disabled={isRefreshing || isDeleting}
                    className={SECONDARY_BTN}
                  >
                    {isRefreshing ? '刷新中…' : '刷新'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(feed.id)}
                    disabled={isDeleting || isRefreshing}
                    className={`${SECONDARY_BTN} text-error hover:bg-error/10`}
                  >
                    {isDeleting ? '删除中…' : '删除'}
                  </button>
                </div>
              </div>
            </div>

            {/* 展开的条目列表 */}
            {expanded && (
              <div className="mt-3 border-t border-line pt-1">
                {feed.episodes.length === 0 ? (
                  <div className="py-4 text-center text-xs text-muted">该订阅暂无条目</div>
                ) : (
                  <ul className="divide-y divide-line/60">
                    {sortEpisodes(feed.episodes).map((ep, idx) => {
                      const key = importedKey(feed.id, ep.guid);
                      const existing = imported.get(key);
                      const isImporting = importing.has(key);
                      const publishedTs = parsePublished(ep.publishedAt);
                      const durationText = formatDuration(ep.duration);
                      const isVideo = Boolean(ep.type && ep.type.startsWith('video/'));
                      return (
                        <li
                          key={`${ep.guid}-${idx}`}
                          className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm text-ink" title={ep.title}>
                              {ep.title}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                              {publishedTs !== null && (
                                <span>{formatDate(publishedTs)}</span>
                              )}
                              {durationText && <span>{durationText}</span>}
                              <span className="rounded border border-line px-1.5 py-0.5 text-[11px]">
                                {isVideo ? '视频' : '音频'}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
                            {existing ? (
                              <button
                                type="button"
                                onClick={() => void handleImport(feed, ep)}
                                className={`${SECONDARY_BTN} whitespace-nowrap`}
                              >
                                已加入 · 打开
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleImport(feed, ep)}
                                disabled={isImporting}
                                className={`${PRIMARY_BTN} whitespace-nowrap`}
                              >
                                {isImporting ? '加入中…' : '加入学习'}
                              </button>
                            )}
                            {ep.url && (
                              <a
                                href={ep.url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-xs text-accent hover:underline"
                              >
                                打开原始链接
                              </a>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
