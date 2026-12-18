import { describe, expect, it } from 'vitest';
import {
  clampMediaTime,
  fnv1a,
  makeDesktopSourceKey,
  makeWebSourceKey,
  mediaIdFromSourceKey,
  mergeMediaProgress,
  normalizePathKey,
} from './mediaIdentity';

describe('mediaIdentity', () => {
  it('Windows 路径规范化：反斜杠、大小写、重复斜杠、末尾斜杠', () => {
    expect(normalizePathKey('E:\\Movies\\S01\\E01.MKV')).toBe('e:/movies/s01/e01.mkv');
    expect(normalizePathKey('E:/Movies//S01/E01.mkv/')).toBe('e:/movies/s01/e01.mkv');
  });

  it('POSIX 路径保留大小写', () => {
    expect(normalizePathKey('/Users/Me/Show.MP4')).toBe('/Users/Me/Show.MP4');
  });

  it('桌面 sourceKey 同一文件不同写法得到同一个 key', () => {
    expect(makeDesktopSourceKey('E:\\Show\\EP1.mp4')).toBe(makeDesktopSourceKey('e:/show/ep1.mp4'));
  });

  it('Web sourceKey 反映文件名、大小、修改时间', () => {
    const a = makeWebSourceKey({ name: 'ep1.mp4', size: 123, lastModified: 99 });
    const b = makeWebSourceKey({ name: 'ep1.mp4', size: 124, lastModified: 99 });
    expect(a).toBe('web:ep1.mp4|123|99');
    expect(a).not.toBe(b);
  });

  it('fnv1a 稳定且输出 8 位十六进制', () => {
    expect(fnv1a('hello')).toBe(fnv1a('hello'));
    expect(fnv1a('hello')).toMatch(/^[0-9a-f]{8}$/);
    expect(fnv1a('hello')).not.toBe(fnv1a('hellp'));
  });

  it('条目 id 由 sourceKey 稳定派生', () => {
    const key = makeDesktopSourceKey('E:\\Show\\EP1.mp4');
    expect(mediaIdFromSourceKey(key)).toBe(mediaIdFromSourceKey(key));
    expect(mediaIdFromSourceKey(key)).toMatch(/^mk-[0-9a-f]{8}$/);
  });

  it('clampMediaTime 夹到时长范围内，时长未知时只保证非负', () => {
    expect(clampMediaTime(-3, 100)).toBe(0);
    expect(clampMediaTime(120, 100)).toBe(99.5);
    expect(clampMediaTime(30, 100)).toBe(30);
    expect(clampMediaTime(120, 0)).toBe(120);
    expect(clampMediaTime(Number.NaN, 100)).toBe(0);
  });

  it('mergeMediaProgress 取更新时间较新的一份，并按当前时长夹取', () => {
    const db = { currentTime: 10, updatedAt: 100 };
    const local = { currentTime: 20, updatedAt: 200 };
    expect(mergeMediaProgress(db, local, 300)?.currentTime).toBe(20);
    expect(mergeMediaProgress(local, db, 300)?.currentTime).toBe(20);
    expect(mergeMediaProgress(db, local, 15)?.currentTime).toBe(14.5);
    expect(mergeMediaProgress(undefined, null)).toBeNull();
  });
});
