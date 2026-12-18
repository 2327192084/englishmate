/**
 * 看剧学习：条目身份与续播进度合并（纯函数，无 DOM / React 依赖）。
 *
 * 目的：同一个视频文件再次导入 / 重新选择时能匹配回原条目，而不是新建一条
 * 把续播进度丢掉。
 *  - 桌面端身份 = 规范化后的绝对路径（Windows 盘符路径不区分大小写，统一小写）。
 *  - Web 端没有路径，用 `name|size|lastModified` 指纹（同一个 File 跨刷新稳定）。
 */

/** 规范化 Windows 路径用于身份比较：反斜杠转 /、去掉重复斜杠与末尾斜杠、盘符路径转小写 */
export function normalizePathKey(p: string): string {
  let s = String(p || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  // Windows 盘符路径（C:/...）大小写不敏感；其它（POSIX / UNC）保留原样
  if (/^[A-Za-z]:\//.test(s)) s = s.toLowerCase();
  return s;
}

export function makeDesktopSourceKey(absPath: string): string {
  return `path:${normalizePathKey(absPath)}`;
}

export interface WebFileIdentity {
  name: string;
  size: number;
  /** File.lastModified（毫秒时间戳） */
  lastModified: number;
}

export function makeWebSourceKey(file: WebFileIdentity): string {
  return `web:${file.name}|${file.size}|${file.lastModified}`;
}

/** FNV-1a 32 位哈希，返回 8 位小写十六进制 */
export function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 由稳定身份派生条目 id（重导入同一个文件得到同一个 id） */
export function mediaIdFromSourceKey(sourceKey: string): string {
  return `mk-${fnv1a(sourceKey)}`;
}

export interface MediaProgressLike {
  currentTime: number;
  cueIndex?: number;
  updatedAt: number;
}

/** 把续播时间夹到合法范围；duration 未知（<=0）时只保证非负 */
export function clampMediaTime(t: number, duration?: number): number {
  if (!Number.isFinite(t) || t < 0) return 0;
  if (Number.isFinite(duration) && (duration as number) > 0) {
    const max = Math.max(0, (duration as number) - 0.5);
    return Math.min(t, max);
  }
  return t;
}

/**
 * 合并 DB 进度与本地镜像进度：取 updatedAt 更新的一份；
 * 时间超过时长时夹到 `[0, duration-0.5]`。都没有时返回 null。
 */
export function mergeMediaProgress(
  dbProgress: MediaProgressLike | undefined | null,
  localProgress: MediaProgressLike | undefined | null,
  duration?: number,
): MediaProgressLike | null {
  const a = dbProgress && Number.isFinite(dbProgress.currentTime) ? dbProgress : null;
  const b = localProgress && Number.isFinite(localProgress.currentTime) ? localProgress : null;
  const pick =
    a && b ? (b.updatedAt >= a.updatedAt ? b : a) : (a ?? b);
  if (!pick) return null;
  const currentTime = clampMediaTime(pick.currentTime, duration);
  return { currentTime, cueIndex: pick.cueIndex, updatedAt: pick.updatedAt };
}
