import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampSubtitleSize,
  player,
  SUBTITLE_SIZE_MAX,
  SUBTITLE_SIZE_MIN,
  SUBTITLE_SIZE_STEP,
} from '@/lib/playerState';

describe('字幕字号倍率', () => {
  it('clampSubtitleSize 夹取范围并保留两位小数', () => {
    expect(clampSubtitleSize(0.2)).toBe(0.6);
    expect(clampSubtitleSize(3)).toBe(2);
    expect(clampSubtitleSize(1.234)).toBe(1.23);
    expect(clampSubtitleSize(Number.NaN)).toBe(1);
    expect(clampSubtitleSize(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('默认值为 1，step 为 0.1', () => {
    expect(player.state.subtitleSize).toBe(1);
    expect(SUBTITLE_SIZE_STEP).toBe(0.1);
    expect(SUBTITLE_SIZE_MIN).toBe(0.6);
    expect(SUBTITLE_SIZE_MAX).toBe(2);
  });

  it('setSubtitleSize 写入并夹取，nudgeSubtitleSize 在边界处停住', () => {
    player.setSubtitleSize(1.55);
    expect(player.state.subtitleSize).toBe(1.55);
    player.setSubtitleSize(10);
    expect(player.state.subtitleSize).toBe(SUBTITLE_SIZE_MAX);
    player.nudgeSubtitleSize(SUBTITLE_SIZE_STEP);
    expect(player.state.subtitleSize).toBe(SUBTITLE_SIZE_MAX);
    player.setSubtitleSize(0.1);
    expect(player.state.subtitleSize).toBe(SUBTITLE_SIZE_MIN);
    player.nudgeSubtitleSize(-SUBTITLE_SIZE_STEP);
    expect(player.state.subtitleSize).toBe(SUBTITLE_SIZE_MIN);
    player.setSubtitleSize(1);
  });

  it('setSubtitleSize 会通知订阅者', () => {
    const seen: number[] = [];
    const unsub = player.subscribe((s) => seen.push(s.subtitleSize));
    player.setSubtitleSize(1.4);
    unsub();
    expect(seen).toContain(1.4);
    player.setSubtitleSize(1);
  });
});

describe('translateWithAssistant', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('未配置文本助手时返回 needConfig；空文本返回错误', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    const { translateWithAssistant } = await import('@/data/aiSubtitle');
    expect(await translateWithAssistant('   ')).toEqual({ ok: false, error: '没有可翻译的文本' });
    expect(await translateWithAssistant('Hello')).toEqual({ ok: false, needConfig: true });
  });

  it('调用桌面端文本助手并去掉首尾引号', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    const chat = vi.fn().mockResolvedValue({ ok: true, content: '“这真是非常奇怪。”' });
    vi.stubGlobal('window', { englishmate: { ai: { chat } } });
    const { loadAiConfig, saveAiConfig } = await import('@/lib/ai');
    const cfg = loadAiConfig();
    cfg.assistant = {
      ...cfg.assistant,
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
    };
    saveAiConfig(cfg);
    const { translateWithAssistant } = await import('@/data/aiSubtitle');
    const res = await translateWithAssistant('  which is  very-very weird because- ');
    expect(res).toEqual({ ok: true, translation: '这真是非常奇怪。' });
    expect(chat).toHaveBeenCalledTimes(1);
    const call = chat.mock.calls[0][0];
    expect(call.model).toBe('deepseek-chat');
    expect(call.messages[1].content).toBe('which is very-very weird because-');
  });

  it('助手调用失败时透传错误文案', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    const chat = vi.fn().mockResolvedValue({ ok: false, status: 401, detail: 'bad key' });
    vi.stubGlobal('window', { englishmate: { ai: { chat } } });
    const { loadAiConfig, saveAiConfig } = await import('@/lib/ai');
    const cfg = loadAiConfig();
    cfg.assistant = { ...cfg.assistant, apiKey: 'sk-bad', model: 'deepseek-chat' };
    saveAiConfig(cfg);
    const { translateWithAssistant } = await import('@/data/aiSubtitle');
    const res = await translateWithAssistant('Hello there.');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('401');
  });
});
