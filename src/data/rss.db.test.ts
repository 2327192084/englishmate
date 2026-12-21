/**
 * 数据库 v4（RSS 订阅 / 片段精练记录）迁移、导出导入与级联删除测试。
 *
 * 关注点：
 *  - 导出文件带 version 4 与 rssFeeds / mediaLessons 两张新表；
 *  - 导出 → 清空 → 导入能完整还原；
 *  - 旧版备份（缺新字段）导入时保留现有订阅与精练记录（与 customArticles / mediaItems 同一口径）；
 *  - 明确带空数组的新备份会清空对应表；
 *  - 删除媒体条目时连带删除它的精练记录。
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllData, db, exportAllData, importAllData } from '@/db';
import { deleteMediaItem, listMediaItems, saveMediaItem } from './media';
import type { MediaItem, MediaLesson, RssFeed } from '@/types';

const item = (id: string): MediaItem => ({
  id,
  title: `Episode ${id}`,
  fileName: `${id}.mp3`,
  videoPath: null,
  cues: [],
  kind: 'audio',
  origin: 'rss',
  remoteUrl: `https://example.com/${id}.mp3`,
  feedId: 'feed-1',
  createdAt: 1000,
});

const feed: RssFeed = {
  id: 'feed-1',
  url: 'https://example.com/feed.xml',
  title: 'Test Podcast',
  episodes: [
    {
      guid: 'g1',
      title: 'Episode 1',
      url: 'https://example.com/ep1.mp3',
      type: 'audio/mpeg',
      duration: 62,
    },
  ],
  lastFetchedAt: 2000,
  createdAt: 1000,
};

const lesson = (id: string, itemId: string, fromCue: number, toCue: number): MediaLesson => ({
  id,
  itemId,
  fromCue,
  toCue,
  step: 0,
  loops: 1,
  targetLoops: 3,
  mastery: 'learning',
  createdAt: 1000,
  updatedAt: 2000,
});

beforeEach(async () => {
  await clearAllData();
});

describe('DB v4：导出 / 导入', () => {
  it('导出带 version 4 与 rssFeeds / mediaLessons', async () => {
    await saveMediaItem(item('m1'));
    await db.rssFeeds.put(feed);
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    const raw = JSON.parse(await exportAllData());
    expect(raw.app).toBe('englishmate');
    expect(raw.version).toBe(4);
    expect(raw.rssFeeds).toHaveLength(1);
    expect(raw.rssFeeds[0].title).toBe('Test Podcast');
    expect(raw.mediaLessons).toHaveLength(1);
    expect(raw.mediaLessons[0].id).toBe('m1:0-0');
  });

  it('导出 → 清空 → 导入能还原订阅与精练记录', async () => {
    await saveMediaItem(item('m1'));
    await db.rssFeeds.put(feed);
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    const backup = await exportAllData();
    await clearAllData();
    expect(await db.rssFeeds.count()).toBe(0);
    expect(await db.mediaLessons.count()).toBe(0);
    await importAllData(backup);
    expect((await db.rssFeeds.get('feed-1'))?.title).toBe('Test Podcast');
    expect((await db.mediaLessons.get('m1:0-0'))?.loops).toBe(1);
    expect((await listMediaItems()).map((x) => x.id)).toEqual(['m1']);
  });

  it('旧备份（version 3，缺 rssFeeds / mediaLessons 字段）导入保留现状', async () => {
    await saveMediaItem(item('m1'));
    await db.rssFeeds.put(feed);
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    const legacy = JSON.stringify({
      app: 'englishmate',
      version: 3,
      userWords: [],
      sessions: [],
      settings: [],
      achievements: [],
      customBanks: [],
      customArticles: [],
      mediaItems: [item('m1')],
    });
    await importAllData(legacy);
    // 旧备份没带到这两张表：不能把现有数据清掉
    expect(await db.rssFeeds.count()).toBe(1);
    expect(await db.mediaLessons.count()).toBe(1);
    expect(await db.mediaItems.count()).toBe(1);
  });

  it('新备份明确带空数组时清空对应表', async () => {
    await db.rssFeeds.put(feed);
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    const cleared = JSON.stringify({
      app: 'englishmate',
      version: 4,
      userWords: [],
      sessions: [],
      rssFeeds: [],
      mediaLessons: [],
    });
    await importAllData(cleared);
    expect(await db.rssFeeds.count()).toBe(0);
    expect(await db.mediaLessons.count()).toBe(0);
  });

  it('非 EnglishMate 备份被拒绝', async () => {
    await expect(importAllData(JSON.stringify({ app: 'other', version: 4 }))).rejects.toThrow(
      '这不是 EnglishMate 导出的数据文件',
    );
  });
});

describe('DB v4：删除与清空', () => {
  it('删除媒体条目连带删除它的精练记录，其它条目记录保留', async () => {
    await saveMediaItem(item('m1'));
    await saveMediaItem(item('m2'));
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    await db.mediaLessons.put(lesson('m1:1-2', 'm1', 1, 2));
    await db.mediaLessons.put(lesson('m2:0-0', 'm2', 0, 0));
    await deleteMediaItem('m1');
    expect(await db.mediaLessons.count()).toBe(1);
    expect((await db.mediaLessons.toArray()).map((l) => l.id)).toEqual(['m2:0-0']);
  });

  it('clearAllData 清空订阅与精练记录', async () => {
    await db.rssFeeds.put(feed);
    await db.mediaLessons.put(lesson('m1:0-0', 'm1', 0, 0));
    await clearAllData();
    expect(await db.rssFeeds.count()).toBe(0);
    expect(await db.mediaLessons.count()).toBe(0);
  });
});
