/**
 * 片段精练（影子跟读课）DB 读写。
 * id = `${itemId}:${fromCue}-${toCue}`，同一段字幕只保留一份进度。
 */
import { db } from '@/db';
import type { MediaLesson } from '@/types';
import { createLesson, isLessonDue, lessonId } from '@/lib/shadowing';

export async function listLessons(itemId?: string): Promise<MediaLesson[]> {
  const all = await db.mediaLessons.toArray();
  const filtered = itemId ? all.filter((l) => l.itemId === itemId) : all;
  return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getLesson(id: string): Promise<MediaLesson | undefined> {
  return db.mediaLessons.get(id);
}

/** 取已有记录，没有则按初始步骤创建并保存 */
export async function getOrCreateLesson(
  itemId: string,
  fromCue: number,
  toCue: number,
  now = Date.now(),
): Promise<MediaLesson> {
  const id = lessonId(itemId, fromCue, toCue);
  const existing = await db.mediaLessons.get(id);
  if (existing) return existing;
  const lesson = createLesson(itemId, fromCue, toCue, now);
  await db.mediaLessons.put(lesson);
  return lesson;
}

export async function saveLesson(lesson: MediaLesson): Promise<void> {
  await db.mediaLessons.put(lesson);
}

export async function deleteLesson(id: string): Promise<void> {
  await db.mediaLessons.delete(id);
}

/** 到期需要复习的课（掌握且 dueAt <= now），按到期时间从早到晚 */
export async function listDueLessons(now = Date.now()): Promise<MediaLesson[]> {
  const all = await db.mediaLessons.toArray();
  return all
    .filter((l) => isLessonDue(l, now))
    .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0));
}
