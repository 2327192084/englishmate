/**
 * 片段精练 · 影子跟读六步法（纯函数）。
 *
 * 参考影子跟读（shadowing）与 100LS 的核心做法，但把「一遍遍听」拆成有目标的步骤，
 * 每一步都给明确的循环次数或手动进入下一步，适合 1–8 句左右的短片段：
 *
 *   1 盲听      不看字幕整段听，抓大意（3 遍）
 *   2 逐句精听  逐句循环，听清每个词（10 遍）
 *   3 影子跟读  延迟半拍跟着音频开口读（10 遍）
 *   4 盲跟      遮住字幕跟读 / 复述，检查是否真的听清（30 遍）
 *   5 复述      暂停播放，用自己的话复述这段内容（手动）
 *   6 隔天复习  按 1/3/7/14/30/60 天排期回听（手动）
 *
 * 完成六步即「掌握」；之后到期复习自动进入到期列表。
 */
import type { MediaLesson } from '@/types';

export type ShadowStepId = 'listen' | 'intensive' | 'shadow' | 'blind' | 'recite' | 'review';

export interface ShadowStep {
  id: ShadowStepId;
  name: string;
  /** 给用户看的一句话做法 */
  hint: string;
  /** 该步骤目标循环次数；0 表示不计数，由用户手动「下一步」 */
  targetLoops: number;
  /** 是否在字幕区隐藏英文原文 */
  hideText: boolean;
  /** 是否隐藏中文译文 */
  hideTranslation: boolean;
  /** 是否显示「延迟跟读」提示（影子跟读步骤） */
  shadowing: boolean;
}

export const SHADOW_STEPS: readonly ShadowStep[] = [
  {
    id: 'listen',
    name: '盲听',
    hint: '不看字幕，把整段听完，抓住大意即可',
    targetLoops: 3,
    hideText: true,
    hideTranslation: true,
    shadowing: false,
  },
  {
    id: 'intensive',
    name: '逐句精听',
    hint: '对着字幕逐句反复听，听清每个词和连读',
    targetLoops: 10,
    hideText: false,
    hideTranslation: false,
    shadowing: false,
  },
  {
    id: 'shadow',
    name: '影子跟读',
    hint: '比音频慢半拍开口，音调、连读尽量贴近原声',
    targetLoops: 10,
    hideText: false,
    hideTranslation: true,
    shadowing: true,
  },
  {
    id: 'blind',
    name: '盲跟',
    hint: '遮住字幕跟读 / 复述，检查是不是真的听懂了',
    targetLoops: 30,
    hideText: true,
    hideTranslation: true,
    shadowing: true,
  },
  {
    id: 'recite',
    name: '复述',
    hint: '暂停播放，用自己的话把这整段复述出来',
    targetLoops: 0,
    hideText: true,
    hideTranslation: true,
    shadowing: false,
  },
  {
    id: 'review',
    name: '隔天复习',
    hint: '隔一天再听一遍，能直接听懂、不靠字幕就算掌握',
    targetLoops: 0,
    hideText: true,
    hideTranslation: true,
    shadowing: false,
  },
];

/** 复习间隔（天）：掌握后依次按 1/3/7/14/30/60 天排期 */
export const REVIEW_INTERVALS_DAYS = [1, 3, 7, 14, 30, 60] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 片段精练记录 id：同一集里的同一段字幕只保留一份 */
export function lessonId(itemId: string, fromCue: number, toCue: number): string {
  return `${itemId}:${fromCue}-${toCue}`;
}

export function clampStep(step: number): number {
  if (!Number.isFinite(step)) return 0;
  return Math.min(Math.max(0, Math.trunc(step)), SHADOW_STEPS.length - 1);
}

export function stepInfo(step: number): ShadowStep {
  return SHADOW_STEPS[clampStep(step)];
}

export function createLesson(itemId: string, fromCue: number, toCue: number, now: number): MediaLesson {
  const first = SHADOW_STEPS[0];
  return {
    id: lessonId(itemId, fromCue, toCue),
    itemId,
    fromCue,
    toCue,
    step: 0,
    loops: 0,
    targetLoops: first.targetLoops,
    mastery: 'learning',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 进入下一步。
 * 从最后一步学习步骤（复述）再前进即「掌握」：排期到明天复习，进入复习步骤。
 */
export function advanceStep(lesson: MediaLesson, now: number): MediaLesson {
  const current = clampStep(lesson.step);
  const lastLearning = SHADOW_STEPS.length - 2;
  if (current >= lastLearning) {
    const reps = lesson.reps ?? 0;
    const index = Math.min(reps, REVIEW_INTERVALS_DAYS.length - 1);
    return {
      ...lesson,
      step: SHADOW_STEPS.length - 1,
      loops: 0,
      targetLoops: 0,
      mastery: 'mastered',
      dueAt: now + REVIEW_INTERVALS_DAYS[index] * DAY_MS,
      reps,
      updatedAt: now,
    };
  }
  const next = SHADOW_STEPS[current + 1];
  return {
    ...lesson,
    step: current + 1,
    loops: 0,
    targetLoops: next.targetLoops,
    mastery: 'learning',
    updatedAt: now,
  };
}

/**
 * 记一次循环。达到当前步骤目标次数时自动进入下一步（返回 advanced: true）。
 */
export function recordLoop(
  lesson: MediaLesson,
  now: number,
): { lesson: MediaLesson; advanced: boolean } {
  const target = lesson.targetLoops;
  const loops = lesson.loops + 1;
  if (target > 0 && loops >= target) {
    const next = advanceStep({ ...lesson, loops }, now);
    return { lesson: next, advanced: true };
  }
  return { lesson: { ...lesson, loops, updatedAt: now }, advanced: false };
}

export function isLessonDue(lesson: MediaLesson, now: number): boolean {
  return lesson.mastery === 'mastered' && typeof lesson.dueAt === 'number' && lesson.dueAt <= now;
}

/** 到期复习的排期：pass=true 时按间隔表推后，pass=false 回到第 2 步重新练 */
export function completeReview(lesson: MediaLesson, now: number, pass: boolean): MediaLesson {
  if (!pass) {
    return {
      ...lesson,
      mastery: 'learning',
      step: 1,
      loops: 0,
      targetLoops: SHADOW_STEPS[1].targetLoops,
      dueAt: undefined,
      updatedAt: now,
    };
  }
  const reps = (lesson.reps ?? 0) + 1;
  const index = Math.min(reps, REVIEW_INTERVALS_DAYS.length - 1);
  return {
    ...lesson,
    mastery: 'mastered',
    step: SHADOW_STEPS.length - 1,
    loops: 0,
    targetLoops: 0,
    dueAt: now + REVIEW_INTERVALS_DAYS[index] * DAY_MS,
    reps,
    updatedAt: now,
  };
}
