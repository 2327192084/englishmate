/**
 * 片段精练面板 · 影子跟读六步法。
 *
 * 由 MediaPage 在播放器右侧渲染：
 *  - 选一段连续字幕（1–8 句左右）作为精练片段；
 *  - 进入精练后，本组件接管播放循环：播到片段末尾自动跳回片段开头并记一次循环；
 *  - 按当前步骤自动切换「是否隐藏英文 / 中文」（通过 onStepChange 通知父级）；
 *  - 掌握后按 1/3/7/14/30/60 天排期，到期后「还记得 / 没记住」完成复习。
 *
 * 所有记录写入 DB.mediaLessons（src/data/lessons.ts），跨会话保留。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaCue, MediaItem, MediaLesson } from '@/types';
import { deleteLesson, getOrCreateLesson, listLessons, saveLesson } from '@/data/lessons';
import {
  SHADOW_STEPS,
  advanceStep,
  completeReview,
  isLessonDue,
  recordLoop,
  stepInfo,
} from '@/lib/shadowing';
import type { ShadowStep } from '@/lib/shadowing';
import { findCueIndex, formatClock } from '@/lib/subtitles';
import { player } from '@/lib/playerState';
import { IconTrash } from '@/components/Icons';

export interface ShadowingPanelProps {
  item: MediaItem;
  cues: MediaCue[];
  /** 当前播放时间（秒），来自 player 状态 */
  currentTime: number;
  onToast?: (msg: string) => void;
  /** 精练步骤变化（null = 不在精练中）；父级据此隐藏英文/中文 */
  onStepChange?: (step: ShadowStep | null) => void;
  /** 精练是否进行中；父级据此关闭单句循环（循环由本组件接管） */
  onActiveChange?: (active: boolean) => void;
}

/** 复习到期显示成「YYYY-MM-DD HH:mm」 */
function formatDueAt(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function snippet(text: string, max = 30): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

const PRIMARY_BTN =
  'rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BTN =
  'rounded-lg border border-line px-2.5 py-1.5 text-xs text-ink hover:bg-surface2 disabled:cursor-not-allowed disabled:opacity-50';

export default function ShadowingPanel({
  item,
  cues,
  currentTime,
  onToast,
  onStepChange,
  onActiveChange,
}: ShadowingPanelProps): JSX.Element {
  const [lessons, setLessons] = useState<MediaLesson[]>([]);
  const [active, setActive] = useState<MediaLesson | null>(null);
  const [fromIdx, setFromIdx] = useState(0);
  const [toIdx, setToIdx] = useState(0);
  const [busy, setBusy] = useState(false);

  const mountedRef = useRef(true);
  const prevTimeRef = useRef(currentTime);
  const lastLoopAtRef = useRef(0);
  const cuesLenRef = useRef(cues.length);
  cuesLenRef.current = cues.length;

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onStepChangeRef = useRef(onStepChange);
  onStepChangeRef.current = onStepChange;
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  const toast = useCallback((msg: string) => {
    onToastRef.current?.(msg);
  }, []);

  const reloadLessons = useCallback(async () => {
    try {
      const ls = await listLessons(item.id);
      if (mountedRef.current) setLessons(ls);
    } catch {
      /* 读取失败不阻塞练习 */
    }
  }, [item.id]);

  /* 挂载/卸载：离开时通知父级退出精练状态 */
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onStepChangeRef.current?.(null);
      onActiveChangeRef.current?.(false);
    };
  }, []);

  /* 切换剧集：退出精练，重置片段范围到当前句 */
  useEffect(() => {
    setActive(null);
    onStepChangeRef.current?.(null);
    onActiveChangeRef.current?.(false);
    prevTimeRef.current = currentTime;
    const len = cuesLenRef.current;
    if (len > 0) {
      const idx = findCueIndex(cues, currentTime);
      const from = Math.max(0, Math.min(idx < 0 ? 0 : idx, len - 1));
      const to = Math.min(from + 1, len - 1);
      setFromIdx(from);
      setToIdx(to);
    } else {
      setFromIdx(0);
      setToIdx(0);
    }
    void reloadLessons();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);

  /* 片段循环：播到片段末尾 → 跳回开头并记一次循环 */
  useEffect(() => {
    const prev = prevTimeRef.current;
    prevTimeRef.current = currentTime;
    const l = active;
    if (!l || cues.length === 0) return;
    const first = cues[l.fromCue];
    const last = cues[l.toCue];
    if (!first || !last) return;
    const start = first.start;
    const end = last.end;
    const prevCrossed = prev < end - 0.03;
    const nowCrossed = currentTime >= end - 0.03;
    if (!prevCrossed || !nowCrossed || currentTime > end + 1.5) return;
    const now = Date.now();
    if (now - lastLoopAtRef.current < 350) return;
    lastLoopAtRef.current = now;
    player.seek(start);
    const res = recordLoop(l, now);
    setActive(res.lesson);
    void saveLesson(res.lesson).catch(() => {});
    if (res.advanced) {
      const nextStep = stepInfo(res.lesson.step);
      onStepChangeRef.current?.(nextStep);
      if (res.lesson.mastery === 'mastered') {
        toast(`完成「${stepInfo(l.step).name}」：已掌握，下次复习 ${formatDueAt(res.lesson.dueAt ?? now)}`);
      } else {
        toast(`完成「${stepInfo(l.step).name}」，进入下一步：${nextStep.name}`);
      }
    }
  }, [currentTime, active, cues, toast]);

  const startRange = useCallback(
    async (from: number, to: number) => {
      const len = cues.length;
      if (len === 0) {
        toast('这一集还没有字幕：先把字幕加进来，才能选片段精练');
        return;
      }
      const a = Math.max(0, Math.min(from, to, len - 1));
      const b = Math.max(a, Math.min(Math.max(from, to), len - 1));
      setBusy(true);
      try {
        const lesson = await getOrCreateLesson(item.id, a, b);
        if (!mountedRef.current) return;
        setActive(lesson);
        onActiveChangeRef.current?.(true);
        onStepChangeRef.current?.(stepInfo(lesson.step));
        const c = cues[a];
        if (c) {
          player.seek(c.start + 0.01);
          player.play();
        }
        prevTimeRef.current = c ? c.start : 0;
        lastLoopAtRef.current = Date.now();
        void reloadLessons();

        // 如果续练时已掌握且在等复习，提示下次复习时间
        if (lesson.mastery === 'mastered' && typeof lesson.dueAt === 'number') {
          const due = lesson.dueAt <= Date.now() ? '现在可以复习' : `下次复习 ${formatDueAt(lesson.dueAt)}`;
          toast(`这段已掌握（${due}）`);
        } else {
          toast(`开始精练：${stepInfo(lesson.step).name}`);
        }
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [cues, item.id, reloadLessons, toast],
  );

  const exitPractice = useCallback(async () => {
    setActive(null);
    onStepChangeRef.current?.(null);
    onActiveChangeRef.current?.(false);
    await reloadLessons();
  }, [reloadLessons]);

  const manualNext = useCallback(async () => {
    if (!active) return;
    const now = Date.now();
    const next = advanceStep(active, now);
    await saveLesson(next).catch(() => {});
    if (!mountedRef.current) return;
    setActive(next);
    onStepChangeRef.current?.(stepInfo(next.step));
    if (next.mastery === 'mastered') {
      toast(`已掌握，下次复习 ${formatDueAt(next.dueAt ?? now)}`);
    } else {
      toast(`进入下一步：${stepInfo(next.step).name}`);
    }
    // 从复习步手动前进就退出精练
    if (next.step >= SHADOW_STEPS.length - 1) {
      setActive(null);
      onStepChangeRef.current?.(null);
      onActiveChangeRef.current?.(false);
      await reloadLessons();
    }
  }, [active, reloadLessons, toast]);

  const answerReview = useCallback(
    async (pass: boolean) => {
      if (!active) return;
      const now = Date.now();
      const next = completeReview(active, now, pass);
      await saveLesson(next).catch(() => {});
      if (!mountedRef.current) return;
      setActive(next);
      onStepChangeRef.current?.(stepInfo(next.step));
      if (pass) {
        toast(`复习完成，下次复习 ${formatDueAt(next.dueAt ?? now)}`);
      } else {
        toast('没记住：回到「逐句精听」重新练');
      }
      await reloadLessons();
    },
    [active, reloadLessons, toast],
  );

  const removeLesson = useCallback(
    async (id: string) => {
      if (!window.confirm('删除这条精练记录？该段的步骤与复习排期会一起清除。')) return;
      try {
        await deleteLesson(id);
        if (active?.id === id) {
          setActive(null);
          onStepChangeRef.current?.(null);
          onActiveChangeRef.current?.(false);
        }
        await reloadLessons();
        toast('已删除精练记录');
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
    },
    [active?.id, reloadLessons, toast],
  );

  /* ── 渲染 ──────────────────────────────────────────────────────────── */

  let body: JSX.Element;

  if (cues.length === 0) {
    body = (
      <div className="rounded-lg border border-line bg-surface2 px-3 py-3 text-xs leading-relaxed text-muted">
        这一集还没有字幕。添加字幕（或提取内嵌字幕）后，才能选一段台词做片段精练。
      </div>
    );
  } else if (active) {
    const step = stepInfo(active.step);
    const masteredWaiting =
      active.mastery === 'mastered' &&
      active.step >= SHADOW_STEPS.length - 1 &&
      !isLessonDue(active, Date.now());
    const dueNow = isLessonDue(active, Date.now());
    const segStart = cues[active.fromCue]?.start ?? 0;
    body = (
      <div className="rounded-xl border border-accent/40 bg-accent/5 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-semibold text-ink">
            片段精练 · {active.step + 1}/{SHADOW_STEPS.length} · {step.name}
          </div>
          <button type="button" onClick={() => void exitPractice()} className="text-xs text-muted hover:text-ink">
            结束精练
          </button>
        </div>
        <div className="mt-1 text-xs leading-relaxed text-muted">{step.hint}</div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted">
          <span className="tf-mono">
            片段 #{active.fromCue + 1}–#{active.toCue + 1} · {formatClock(segStart)} →{' '}
            {formatClock(cues[active.toCue]?.end ?? segStart)}
          </span>
          {step.targetLoops > 0 && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 font-medium text-accent">
              本步循环 {active.loops}/{step.targetLoops}
            </span>
          )}
        </div>

        {masteredWaiting && (
          <div className="mt-2 rounded-lg bg-surface2 px-3 py-2 text-xs leading-relaxed text-ink">
            这段已经掌握 👍 下次复习：<span className="tf-mono">{formatDueAt(active.dueAt ?? 0)}</span>
            <div className="mt-1 text-muted">到时间后回来点「还记得 / 没记住」就行。</div>
          </div>
        )}
        {dueNow && (
          <div className="mt-2 rounded-lg bg-surface2 px-3 py-2 text-xs leading-relaxed text-ink">
            到复习时间了：再不看字幕听一遍，能听懂吗？
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" onClick={() => void answerReview(true)} className={PRIMARY_BTN}>
                还记得
              </button>
              <button type="button" onClick={() => void answerReview(false)} className={SECONDARY_BTN}>
                没记住
              </button>
            </div>
          </div>
        )}

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              player.seek(segStart + 0.01);
              player.play();
            }}
            className={SECONDARY_BTN}
          >
            ▶ 重播片段
          </button>
          {!masteredWaiting && !dueNow && (
            <button
              type="button"
              onClick={() => void manualNext()}
              className={PRIMARY_BTN}
              title={step.targetLoops > 0 ? '觉得练够了就手动进入下一步' : '完成本步，进入下一步'}
            >
              {step.id === 'recite' ? '完成复述 → 下一步' : '下一步 →'}
            </button>
          )}
        </div>
      </div>
    );
  } else {
    const from = Math.min(Math.max(0, fromIdx), cues.length - 1);
    const to = Math.min(Math.max(from, toIdx), cues.length - 1);
    body = (
      <div className="rounded-xl border border-line bg-surface2/60 p-3">
        <div className="text-xs font-medium text-ink">选一段台词精练（影子跟读六步法）</div>
        <div className="mt-1 text-[11px] leading-relaxed text-muted">
          盲听 → 逐句精听 → 影子跟读 → 盲跟 → 复述 → 隔天复习。片段建议控制在 1–8 句，太长会累。
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <label className="block text-[11px] text-muted">
            起始句
            <select
              value={from}
              onChange={(e) => {
                const v = Number(e.target.value);
                setFromIdx(v);
                if (v > toIdx) setToIdx(v);
              }}
              className="mt-1 w-full rounded-md border border-line bg-surface px-1.5 py-1 text-xs text-ink"
            >
              {cues.map((c, i) => (
                <option key={i} value={i}>
                  #{i + 1} {formatClock(c.start)} {snippet(c.text, 22)}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-[11px] text-muted">
            结束句
            <select
              value={to}
              onChange={(e) => setToIdx(Number(e.target.value))}
              className="mt-1 w-full rounded-md border border-line bg-surface px-1.5 py-1 text-xs text-ink"
            >
              {cues.slice(from).map((c, k) => {
                const i = from + k;
                return (
                  <option key={i} value={i}>
                    #{i + 1} {formatClock(c.end)} {snippet(c.text, 22)}
                  </option>
                );
              })}
            </select>
          </label>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void startRange(from, to)}
            className={PRIMARY_BTN}
          >
            开始精练（{to - from + 1} 句）
          </button>
          <button
            type="button"
            className={SECONDARY_BTN}
            onClick={() => {
              const idx = findCueIndex(cues, currentTime);
              const i = Math.max(0, Math.min(idx < 0 ? 0 : idx, cues.length - 1));
              setFromIdx(i);
              if (toIdx < i) setToIdx(Math.min(i + 1, cues.length - 1));
            }}
            title="把当前播放到的那句设为起始句"
          >
            用当前句作为起点
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {body}

      {lessons.length > 0 && (
        <div className="rounded-xl border border-line bg-surface p-2.5">
          <div className="mb-1.5 text-[11px] font-medium text-muted">本集精练记录（{lessons.length}）</div>
          <ul className="space-y-1.5">
            {lessons.map((l) => {
              const step = stepInfo(l.step);
              const startCue = cues[l.fromCue];
              const endCue = cues[l.toCue];
              const isCurrent = active?.id === l.id;
              const dueLabel =
                l.mastery === 'mastered' && typeof l.dueAt === 'number'
                  ? l.dueAt <= Date.now()
                    ? '· 待复习'
                    : `· 下次 ${formatDueAt(l.dueAt)}`
                  : '';
              return (
                <li
                  key={l.id}
                  className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11px] ${
                    isCurrent ? 'bg-accent/10' : 'bg-surface2/50'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ink">
                      #{l.fromCue + 1}–#{l.toCue + 1}{' '}
                      <span className="tf-mono text-muted">
                        {formatClock(startCue?.start ?? 0)}–{formatClock(endCue?.end ?? 0)}
                      </span>
                    </div>
                    <div className="text-muted">
                      {step.name}
                      {l.mastery === 'mastered' ? ` · 已掌握 ${dueLabel}` : ` · 循环 ${l.loops}/${l.targetLoops || '–'}`}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void startRange(l.fromCue, l.toCue)}
                    className="shrink-0 rounded-md border border-line px-2 py-1 text-[11px] text-ink hover:bg-surface"
                  >
                    {isCurrent ? '进行中' : l.mastery === 'mastered' ? '复习' : '继续'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeLesson(l.id)}
                    className="shrink-0 rounded-md p-1 text-muted hover:text-error"
                    title="删除这条精练记录"
                    aria-label="删除精练记录"
                  >
                    <IconTrash width={12} height={12} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
