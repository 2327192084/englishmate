import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@/types';
import { DEFAULT_AI_CONFIG, type AiConfig } from '@/lib/ai';
import { findOnlineSubtitle } from '@/data/onlineSubtitle';

function itemOf(partial: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'media-1',
    title: 'What If AI Goes Right',
    fileName: 'episode.mp3',
    videoPath: '',
    cues: [],
    createdAt: 1,
    duration: 600,
    kind: 'audio',
    ...partial,
  } as MediaItem;
}

function cfgWithAssistant(partial: Partial<AiConfig['assistant']> = {}): AiConfig {
  return {
    ...DEFAULT_AI_CONFIG,
    assistant: {
      ...DEFAULT_AI_CONFIG.assistant,
      enabled: true,
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      ...partial,
    },
  };
}

const HTML_WITHOUT_TRANSCRIPT = `<!doctype html><html><head><title>What If AI Goes Right</title></head><body>
<article class="story"><h1>What If AI Goes Right</h1>
<p>This episode explores a hopeful future for artificial intelligence, from medicine to education and the everyday tools we use at work and at home. Hosts and guests discuss safety, access and what a good outcome could look like for everyone.</p>
<p>Listen to the full conversation above. More details and credits are available on the episode page.</p>
</article></body></html>`;

const ASSISTANT_TEXT = [
  'HOST: Welcome back to the show. Today we are talking about what happens if artificial intelligence goes right.',
  'GUEST: I think the optimistic scenario is not a fantasy. It is something we can deliberately build with good policy and careful engineering.',
  'HOST: So what would that look like in everyday life for people listening right now?',
  'GUEST: It would look like better tools that help teachers, doctors and students without taking away their agency or their privacy.',
  'HOST: That is a powerful way to frame it. Thank you for joining us today.',
].join('\n');

describe('findOnlineSubtitle · 文本助手（DeepSeek 等聊天模型）', () => {
  let fetchText: ReturnType<typeof vi.fn>;
  let chat: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchText = vi.fn(async (url: string) => {
      if (url === 'https://www.npr.org/2026/12/18/nx-s1-1/show') {
        return { ok: true, text: HTML_WITHOUT_TRANSCRIPT, finalUrl: url, contentType: 'text/html' };
      }
      return { ok: false, error: `unexpected fetch ${url}` };
    });
    chat = vi.fn(async () => ({
      ok: true,
      content: JSON.stringify({ transcript: ASSISTANT_TEXT, transcriptUrl: '' }),
    }));
    (globalThis as unknown as { window?: unknown }).window = {
      englishmate: {
        media: { fetchText },
        ai: { chat },
      },
    };
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('网页没直接抽到文字稿时，请文本助手提取并返回 assistant 候选', async () => {
    const res = await findOnlineSubtitle(itemOf({ pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show' }), {
      config: cfgWithAssistant(),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const cand = res.candidates[0];
    expect(cand.source).toBe('assistant');
    expect(cand.assistantUsed).toBe(true);
    expect(cand.estimated).toBe(true);
    expect(cand.cues.length).toBeGreaterThan(1);
    expect(cand.text).toContain('optimistic scenario');
    expect(chat).toHaveBeenCalledTimes(1);
    const call = chat.mock.calls[0][0] as { baseUrl: string; apiKey: string; model: string; messages: { role: string; content: string }[] };
    expect(call.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(call.apiKey).toBe('sk-test');
    expect(call.model).toBe('deepseek-chat');
    expect(call.messages[1].content).toContain('Page URL: https://www.npr.org/2026/12/18/nx-s1-1/show');
  });

  it('文本助手返回文字稿链接且相对地址时，补全并抓取该页面', async () => {
    chat.mockResolvedValueOnce({
      ok: true,
      content: '```json\n{"transcript":"","transcriptUrl":"/transcripts/nx-s1-1"}\n```',
    });
    fetchText.mockImplementation(async (url: string) => {
      if (url === 'https://www.npr.org/2026/12/18/nx-s1-1/show') {
        return { ok: true, text: HTML_WITHOUT_TRANSCRIPT, finalUrl: url, contentType: 'text/html' };
      }
      if (url === 'https://www.npr.org/transcripts/nx-s1-1') {
        return {
          ok: true,
          text: `<html><body><div class="transcript storytext">${ASSISTANT_TEXT}</div></body></html>`,
          finalUrl: url,
          contentType: 'text/html',
        };
      }
      return { ok: false, error: `unexpected fetch ${url}` };
    });
    const res = await findOnlineSubtitle(itemOf({ pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show' }), {
      config: cfgWithAssistant(),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const cand = res.candidates[0];
    expect(cand.assistantUsed).toBe(true);
    expect(cand.source).toBe('page-transcript');
    expect(cand.url).toBe('https://www.npr.org/transcripts/nx-s1-1');
    expect(fetchText.mock.calls.map((c) => c[0])).toContain('https://www.npr.org/transcripts/nx-s1-1');
  });

  it('未配置文本助手时不调用聊天模型，错误里给出配置提示', async () => {
    const res = await findOnlineSubtitle(itemOf({ pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show' }), {
      config: { ...DEFAULT_AI_CONFIG, assistant: { ...DEFAULT_AI_CONFIG.assistant, apiKey: '' } },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('no-transcript');
    expect(res.error).toContain('文本助手');
    expect(chat).not.toHaveBeenCalled();
  });

  it('文本助手回复太短（不是文字稿）时返回明确的错误', async () => {
    chat.mockResolvedValueOnce({
      ok: true,
      content: JSON.stringify({ transcript: 'Sorry, I could not find it.', transcriptUrl: '' }),
    });
    const res = await findOnlineSubtitle(itemOf({ pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show' }), {
      config: cfgWithAssistant(),
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('no-transcript');
    expect(res.error).toContain('AI 助手看过这个页面');
  });

  it('文本助手请求失败时把原因带到错误信息里', async () => {
    chat.mockResolvedValueOnce({ ok: false, status: 401, detail: 'Incorrect API key provided' });
    const res = await findOnlineSubtitle(itemOf({ pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show' }), {
      config: cfgWithAssistant(),
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('AI 助手没能帮忙提取');
    expect(res.error).toContain('401');
  });
});
