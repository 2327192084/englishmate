/**
 * 片段精练 · 影子跟读六步法纯函数单元测试。
 */
import { describe, expect, it } from 'vitest';
import type { MediaLesson } from '@/types';
import {
  REVIEW_INTERVALS_DAYS,
  SHADOW_STEPS,
  advanceStep,
  clampStep,
  completeReview,
  createLesson,
  isLessonDue,
  recordLoop,
  stepInfo,
} from './shadowing';

const DAY = 24 * 60 * 60 * 1000;
/** 固定基准时间，避免测试依赖真实时钟 */
const T0 = Date.UTC(2024, 0, 1, 0, 0, 0);
const LAST_STEP = SHADOW_STEPS.length - 1;

/** 构造处于某一步的课程（targetLoops 与步骤同步，模拟正常推进后的状态） */
function lessonAtStep(step: number): MediaLesson {
  return {
    ...createLesson('item-1', 2, 5, T0),
    step,
    loops: 0,
    targetLoops: SHADOW_STEPS[step].targetLoops,
  };
}

/** 构造已掌握的课程，便于测试到期判定与复习排期 */
function masteredLesson(reps = 0, dueAt = T0): MediaLesson {
  return {
    ...createLesson('item-1', 2, 5, T0),
    step: LAST_STEP,
    loops: 0,
    targetLoops: 0,
    mastery: 'mastered',
    reps,
    dueAt,
  };
}

describe('createLesson', () => {
  it('初始状态：第 0 步、loops 0、targetLoops 取首步目标、learning', () => {
    const lesson = createLesson('item-1', 2, 5, T0);

    expect(lesson).toEqual({
      id: 'item-1:2-5',
      itemId: 'item-1',
      fromCue: 2,
      toCue: 5,
      step: 0,
      loops: 0,
      targetLoops: SHADOW_STEPS[0].targetLoops,
      mastery: 'learning',
      createdAt: T0,
      updatedAt: T0,
    });
    expect(lesson.targetLoops).toBe(3);
    expect(lesson.dueAt).toBeUndefined();
    expect(lesson.reps).toBeUndefined();
  });

  it('id 格式为 `${itemId}:${fromCue}-${toCue}`', () => {
    expect(createLesson('item-1', 2, 5, T0).id).toBe('item-1:2-5');
    expect(createLesson('ep-9', 0, 0, T0).id).toBe('ep-9:0-0');
  });
});

describe('recordLoop', () => {
  it('未达目标只累加 loops，不推进步骤', () => {
    const lesson = createLesson('item-1', 2, 5, T0); // 第 0 步目标 3

    const r1 = recordLoop(lesson, T0 + 1000);
    expect(r1.advanced).toBe(false);
    expect(r1.lesson.loops).toBe(1);
    expect(r1.lesson.step).toBe(0);
    expect(r1.lesson.targetLoops).toBe(3);
    expect(r1.lesson.mastery).toBe('learning');
    expect(r1.lesson.updatedAt).toBe(T0 + 1000);

    const r2 = recordLoop(r1.lesson, T0 + 2000);
    expect(r2.advanced).toBe(false);
    expect(r2.lesson.loops).toBe(2);
    expect(r2.lesson.step).toBe(0);
    expect(r2.lesson.mastery).toBe('learning');
  });

  it('达到 targetLoops 自动进入下一步并返回 advanced:true', () => {
    const atTwo = { ...createLesson('item-1', 2, 5, T0), loops: 2 };

    const r3 = recordLoop(atTwo, T0 + 3000);
    expect(r3.advanced).toBe(true);
    expect(r3.lesson.step).toBe(1);
    expect(r3.lesson.loops).toBe(0);
    expect(r3.lesson.targetLoops).toBe(SHADOW_STEPS[1].targetLoops);
    expect(r3.lesson.targetLoops).toBe(10);
    expect(r3.lesson.mastery).toBe('learning');
    expect(r3.lesson.updatedAt).toBe(T0 + 3000);
  });

  it('中间步骤打满目标同样推进到下一步（第 2 步 → 第 3 步）', () => {
    const shadow = { ...lessonAtStep(2), loops: 9 }; // 第 2 步（影子跟读）目标 10

    const r = recordLoop(shadow, T0 + 500);
    expect(r.advanced).toBe(true);
    expect(r.lesson.step).toBe(3);
    expect(r.lesson.targetLoops).toBe(SHADOW_STEPS[3].targetLoops);
    expect(r.lesson.targetLoops).toBe(30);
    expect(r.lesson.loops).toBe(0);
  });

  it('targetLoops=0 的步骤不自动前进，只累加 loops', () => {
    const recite = lessonAtStep(4); // 复述：targetLoops = 0

    expect(recite.targetLoops).toBe(0);
    const r1 = recordLoop(recite, T0 + 100);
    expect(r1.advanced).toBe(false);
    expect(r1.lesson.step).toBe(4);
    expect(r1.lesson.loops).toBe(1);
    expect(r1.lesson.mastery).toBe('learning');
    expect(r1.lesson.updatedAt).toBe(T0 + 100);

    // 反复记循环也不会自行越过复述步
    const r2 = recordLoop(r1.lesson, T0 + 200);
    expect(r2.advanced).toBe(false);
    expect(r2.lesson.step).toBe(4);
    expect(r2.lesson.loops).toBe(2);
  });
});

describe('advanceStep', () => {
  it('中间步骤递增：重置 loops、更新 targetLoops，保持 learning', () => {
    const atFirst = { ...lessonAtStep(0), loops: 3 };

    const next = advanceStep(atFirst, T0 + 1000);
    expect(next.step).toBe(1);
    expect(next.loops).toBe(0);
    expect(next.targetLoops).toBe(SHADOW_STEPS[1].targetLoops);
    expect(next.mastery).toBe('learning');
    expect(next.updatedAt).toBe(T0 + 1000);
    expect(next.dueAt).toBeUndefined();

    const nextFromShadow = advanceStep(lessonAtStep(2), T0 + 2000);
    expect(nextFromShadow.step).toBe(3);
    expect(nextFromShadow.targetLoops).toBe(SHADOW_STEPS[3].targetLoops);
    expect(nextFromShadow.mastery).toBe('learning');
  });

  it('从复述（倒数第二步）前进 → 掌握、进入最后一步、dueAt = now + 1 天', () => {
    const recite = { ...lessonAtStep(4), loops: 2 };
    const NOW = T0 + 5000;

    const res = advanceStep(recite, NOW);

    expect(res.mastery).toBe('mastered');
    expect(res.step).toBe(LAST_STEP);
    expect(res.step).toBe(5);
    expect(res.loops).toBe(0);
    expect(res.targetLoops).toBe(0);
    expect(res.reps).toBe(0);
    expect(res.dueAt).toBe(NOW + 1 * DAY);
    expect(res.updatedAt).toBe(NOW);
    // 其余身份字段保持不变
    expect(res.id).toBe('item-1:2-5');
    expect(res.itemId).toBe('item-1');
    expect(res.fromCue).toBe(2);
    expect(res.toCue).toBe(5);
  });

  it('已掌握后再次前进仍保持 mastered，并按已有 reps 取复习间隔', () => {
    const NOW = T0 + 9000;
    const mastered = masteredLesson(2, T0); // reps=2 → 间隔表第 3 档 7 天

    const res = advanceStep(mastered, NOW);
    expect(res.mastery).toBe('mastered');
    expect(res.step).toBe(LAST_STEP);
    expect(res.reps).toBe(2);
    expect(res.dueAt).toBe(NOW + 7 * DAY);
  });
});

describe('isLessonDue', () => {
  it('mastered 且 dueAt <= now 时为 true（含到期边界）', () => {
    const lesson = masteredLesson(0, T0);

    expect(isLessonDue(lesson, T0)).toBe(true);
    expect(isLessonDue(lesson, T0 + 1)).toBe(true);
    expect(isLessonDue(lesson, T0 + 30 * DAY)).toBe(true);
  });

  it('未到期、learning 或没有 dueAt 时为 false', () => {
    const lesson = masteredLesson(0, T0 + DAY);

    expect(isLessonDue(lesson, T0)).toBe(false); // 未到期
    expect(isLessonDue(lesson, T0 + DAY - 1)).toBe(false);

    const learningWithDue = {
      ...createLesson('item-1', 2, 5, T0),
      mastery: 'learning' as const,
      dueAt: T0,
    };
    expect(isLessonDue(learningWithDue, T0 + DAY)).toBe(false);

    const masteredNoDue = { ...lesson, dueAt: undefined };
    expect(isLessonDue(masteredNoDue, T0 + DAY)).toBe(false);
  });
});

describe('completeReview', () => {
  it('pass=true：掌握后排期依 1/3/7/14/30/60 天递进，封顶 60 天', () => {
    // 从复述步前进即掌握：首次排期 1 天（reps=0）
    const NOW = T0 + 10 * DAY;
    let lesson = advanceStep(lessonAtStep(4), NOW);
    expect(lesson.dueAt).toBe(NOW + 1 * DAY);
    expect(lesson.reps).toBe(0);

    // 之后每次复习通过 reps +1，间隔取表的下一个档位（3/7/14/30/60），到顶后保持 60 天
    const expectedDays = [3, 7, 14, 30, 60, 60];
    let now = NOW + DAY;
    for (let i = 0; i < expectedDays.length; i += 1) {
      now += 1000 * (i + 1);
      lesson = completeReview(lesson, now, true);

      expect(lesson.mastery).toBe('mastered');
      expect(lesson.step).toBe(LAST_STEP);
      expect(lesson.loops).toBe(0);
      expect(lesson.targetLoops).toBe(0);
      expect(lesson.reps).toBe(i + 1);
      expect(lesson.dueAt).toBe(now + expectedDays[i] * DAY);
      expect(lesson.updatedAt).toBe(now);
    }
    // 间隔表本身：1/3/7/14/30/60
    expect([...REVIEW_INTERVALS_DAYS]).toEqual([1, 3, 7, 14, 30, 60]);
  });

  it('pass=true：reps 封顶在间隔表最后一档（60 天）', () => {
    const NOW = T0 + 200 * DAY;
    const res = completeReview(masteredLesson(10, T0), NOW, true);

    expect(res.mastery).toBe('mastered');
    expect(res.reps).toBe(11);
    expect(res.dueAt).toBe(NOW + 60 * DAY);
  });

  it('pass=false：回到 learning 第 1 步（step 1）、清除 dueAt、重置 loops 与目标', () => {
    const NOW = T0 + 5 * DAY;
    const mastered = masteredLesson(3, T0);

    const res = completeReview(mastered, NOW, false);

    expect(res.mastery).toBe('learning');
    expect(res.step).toBe(1);
    expect(res.loops).toBe(0);
    expect(res.targetLoops).toBe(SHADOW_STEPS[1].targetLoops);
    expect(res.targetLoops).toBe(10);
    expect(res.dueAt).toBeUndefined();
    expect(res.updatedAt).toBe(NOW);
    // 身份字段不变
    expect(res.id).toBe('item-1:2-5');
    expect(res.itemId).toBe('item-1');
    expect(res.fromCue).toBe(2);
    expect(res.toCue).toBe(5);
  });
});

describe('clampStep / stepInfo', () => {
  it('clampStep 越界夹取到 [0, 5]，非有限数回落到 0', () => {
    expect(clampStep(-1)).toBe(0);
    expect(clampStep(-999)).toBe(0);
    expect(clampStep(0)).toBe(0);
    expect(clampStep(2)).toBe(2);
    expect(clampStep(5)).toBe(5);
    expect(clampStep(99)).toBe(LAST_STEP);
    expect(clampStep(Number.NaN)).toBe(0);
    expect(clampStep(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampStep(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('clampStep 对小数向零截断', () => {
    expect(clampStep(2.9)).toBe(2);
    expect(clampStep(-0.5)).toBe(0);
    expect(clampStep(5.9)).toBe(5);
  });

  it('stepInfo 返回夹取后的步骤定义', () => {
    expect(stepInfo(-3)).toBe(SHADOW_STEPS[0]);
    expect(stepInfo(-3).id).toBe('listen');
    expect(stepInfo(0)).toBe(SHADOW_STEPS[0]);
    expect(stepInfo(2)).toBe(SHADOW_STEPS[2]);
    expect(stepInfo(2.7).id).toBe('shadow');
    expect(stepInfo(2.7).targetLoops).toBe(10);
    expect(stepInfo(99)).toBe(SHADOW_STEPS[LAST_STEP]);
    expect(stepInfo(99).id).toBe('review');
    expect(stepInfo(Number.NaN).id).toBe('listen');
  });
});
