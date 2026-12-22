/**
 * 看剧播放器的轻量状态仓库（模块级单例）。
 *
 * 为什么不用 Zustand：播放状态需要跟随 <video> 的时间事件以 ~4Hz 更新，
 * 走 store 订阅会把整棵组件树的重渲染控制权交出去；这里用「显式订阅 +
 * 只订阅自己关心的字段」的方式，侧栏字幕列表和顶部栏可以各自订阅而互不
 * 牵连。同时它也是 `window` 外面唯一能拿到 <video> 元素的地方，侧栏的
 * 「跳到这一句」直接调 `player.seek()`。
 */
import type { SubtitlePreset } from '@/lib/subtitles';

export interface PlayerState {
  playing: boolean;
  time: number;
  duration: number;
  rate: number;
  loop: boolean;
  muted: boolean;
  subtitleOn: boolean;
  /** 字幕语言展示模式 */
  subtitleLang: 'bilingual' | 'en' | 'zh';
  /** 字幕预设（解析时用；界面改它就重新解析） */
  subtitlePreset: SubtitlePreset;
  /** 留白跟读：每句播完暂停几秒让你开口复述，再自动跳到下一句 */
  shadowGap: boolean;
  /** 留白跟读的停顿秒数（1–8） */
  gapSec: number;
  /** 字幕字号倍率（0.6–2.0，默认 1） */
  subtitleSize: number;
}

const STORAGE_KEY = 'englishmate.media.player';

interface StoredPrefs {
  rate: number;
  loop: boolean;
  muted: boolean;
  subtitleOn: boolean;
  subtitleLang: 'bilingual' | 'en' | 'zh';
  shadowGap: boolean;
  gapSec: number;
  subtitleSize: number;
}

export const SUBTITLE_SIZE_MIN = 0.6;
export const SUBTITLE_SIZE_MAX = 2;
export const SUBTITLE_SIZE_STEP = 0.1;

/** 夹取字幕字号倍率并保留两位小数 */
export function clampSubtitleSize(size: number): number {
  if (!Number.isFinite(size)) return 1;
  const clamped = Math.min(SUBTITLE_SIZE_MAX, Math.max(SUBTITLE_SIZE_MIN, size));
  return Math.round(clamped * 100) / 100;
}

const DEFAULT_PREFS: StoredPrefs = {
  rate: 1,
  loop: false,
  muted: false,
  subtitleOn: true,
  subtitleLang: 'bilingual',
  shadowGap: false,
  gapSec: 2,
  subtitleSize: 1,
};

function loadPrefs(): StoredPrefs {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PREFS };
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<StoredPrefs>;
    const rate = typeof parsed.rate === 'number' && parsed.rate >= 0.5 && parsed.rate <= 2 ? parsed.rate : 1;
    const lang =
      parsed.subtitleLang === 'en' || parsed.subtitleLang === 'zh' || parsed.subtitleLang === 'bilingual'
        ? parsed.subtitleLang
        : 'bilingual';
    const gapSec =
      typeof parsed.gapSec === 'number' && parsed.gapSec >= 1 && parsed.gapSec <= 8 ? parsed.gapSec : 2;
    const subtitleSize =
      typeof parsed.subtitleSize === 'number' && parsed.subtitleSize >= SUBTITLE_SIZE_MIN && parsed.subtitleSize <= SUBTITLE_SIZE_MAX
        ? clampSubtitleSize(parsed.subtitleSize)
        : 1;
    return {
      rate,
      loop: Boolean(parsed.loop),
      muted: Boolean(parsed.muted),
      subtitleOn: parsed.subtitleOn !== false,
      subtitleLang: lang,
      shadowGap: Boolean(parsed.shadowGap),
      gapSec,
      subtitleSize,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(patch: Partial<StoredPrefs>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const cur = loadPrefs();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {
    /* 存储不可用时只是不记忆偏好，不影响播放 */
  }
}

let state: PlayerState = {
  playing: false,
  time: 0,
  duration: 0,
  ...loadPrefs(),
  subtitlePreset: 'auto',
};

type Listener = (state: PlayerState) => void;
const listeners = new Set<Listener>();
let videoEl: HTMLVideoElement | null = null;

function emit(patch: Partial<PlayerState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l(state);
}

export const player = {
  get state(): PlayerState {
    return state;
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /**
   * 绑定/解绑当前视频元素。MediaPage 卸载时传 null。
   * 绑定后把元素上的偏好（速率/静音/循环）立即同步一遍。
   */
  attach(el: HTMLVideoElement | null): void {
    videoEl = el;
    if (el) {
      el.playbackRate = state.rate;
      el.muted = state.muted;
      el.loop = state.loop;
      emit({ duration: Number.isFinite(el.duration) ? el.duration : state.duration });
    }
  },

  play(): void {
    void videoEl?.play()?.catch(() => {
      /* 自动播放限制 / 无音轨：保持暂停态即可 */
    });
  },

  pause(): void {
    videoEl?.pause();
  },

  toggle(): void {
    if (!videoEl) return;
    if (videoEl.paused) this.play();
    else videoEl.pause();
  },

  seek(time: number): void {
    const t = Math.max(0, time);
    if (videoEl) {
      try {
        videoEl.currentTime = t;
      } catch {
        /* 元数据未就绪时忽略 */
      }
    }
    emit({ time: t });
  },

  /** 把当前时间在 -/+ 秒范围内移动（步进按钮用） */
  nudge(delta: number): void {
    this.seek(state.time + delta);
  },

  setRate(rate: number): void {
    if (videoEl) videoEl.playbackRate = rate;
    savePrefs({ rate });
    emit({ rate });
  },

  setLoop(loop: boolean): void {
    if (videoEl) videoEl.loop = loop;
    savePrefs({ loop });
    emit({ loop });
  },

  setMuted(muted: boolean): void {
    if (videoEl) videoEl.muted = muted;
    savePrefs({ muted });
    emit({ muted });
  },

  setSubtitleOn(on: boolean): void {
    savePrefs({ subtitleOn: on });
    emit({ subtitleOn: on });
  },

  setSubtitleLang(lang: 'bilingual' | 'en' | 'zh'): void {
    savePrefs({ subtitleLang: lang });
    emit({ subtitleLang: lang });
  },

  setSubtitlePreset(preset: SubtitlePreset): void {
    emit({ subtitlePreset: preset });
  },

  setShadowGap(on: boolean): void {
    savePrefs({ shadowGap: on });
    emit({ shadowGap: on });
  },

  setGapSec(sec: number): void {
    const v = Math.min(8, Math.max(1, Math.round(sec)));
    savePrefs({ gapSec: v });
    emit({ gapSec: v });
  },

  setSubtitleSize(size: number): void {
    const v = clampSubtitleSize(size);
    savePrefs({ subtitleSize: v });
    emit({ subtitleSize: v });
  },

  nudgeSubtitleSize(delta: number): void {
    const v = clampSubtitleSize(state.subtitleSize + delta);
    savePrefs({ subtitleSize: v });
    emit({ subtitleSize: v });
  },

  /** 从 <video> 读回实时状态（timeupdate / play / pause / loadedmetadata 时调） */
  syncFromVideo(): void {
    const v = videoEl;
    if (!v) return;
    emit({
      playing: !v.paused,
      time: v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : state.duration,
      rate: v.playbackRate,
      muted: v.muted,
      loop: v.loop,
    });
  },

  /** 切集时把时间归零（保留偏好） */
  resetTime(): void {
    emit({ playing: false, time: 0, duration: 0 });
  },
};
