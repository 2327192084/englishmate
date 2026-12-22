import { describe, expect, it } from 'vitest';
import {
  aiSubtitleName,
  ASSISTANT_PROVIDERS,
  assistantEndpoint,
  assistantProviderLabel,
  buildAssistantMessages,
  CLOUD_PROVIDERS,
  CLOUD_PROVIDER_GROUPS,
  cloudProviderLabel,
  CUSTOM_PROVIDER_ID,
  describeHttpError,
  detectCloudProvider,
  findAssistantProvider,
  findCloudProvider,
  isAssistantConfigured,
  maskApiKey,
  parseAssistantExtraction,
  resolveAssistantUrl,
  describeAiStage,
  isCloudConfigured,
  isValidBaseUrl,
  LOCAL_WHISPER_MODELS,
  normalizeBaseUrl,
  normalizeSegments,
  parseTranscriptionResult,
  parseWhisperTimestamp,
  pickAiRoute,
  routeRequirementHint,
  transcriptionEndpoint,
  DEFAULT_AI_CONFIG,
  type AiConfig,
} from '@/lib/ai';

function cfg(
  over: Partial<Omit<AiConfig, 'cloud' | 'local'>> & {
    cloud?: Partial<AiConfig['cloud']>;
    local?: Partial<AiConfig['local']>;
  } = {},
): AiConfig {
  return {
    ...DEFAULT_AI_CONFIG,
    ...over,
    cloud: { ...DEFAULT_AI_CONFIG.cloud, ...(over.cloud ?? {}) },
    local: { ...DEFAULT_AI_CONFIG.local, ...(over.local ?? {}) },
  };
}

describe('Base URL 规范化', () => {
  it('去掉尾部斜杠与误粘贴的 /audio/transcriptions', () => {
    expect(normalizeBaseUrl(' https://api.openai.com/v1/ ')).toBe('https://api.openai.com/v1');
    expect(normalizeBaseUrl('https://api.openai.com/v1/audio/transcriptions')).toBe('https://api.openai.com/v1');
    expect(normalizeBaseUrl('https://api.groq.com/openai/v1///')).toBe('https://api.groq.com/openai/v1');
  });

  it('校验 http/https 根地址', () => {
    expect(isValidBaseUrl('https://api.openai.com/v1')).toBe(true);
    expect(isValidBaseUrl('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isValidBaseUrl('api.openai.com/v1')).toBe(false);
    expect(isValidBaseUrl('ftp://example.com')).toBe(false);
    expect(isValidBaseUrl('')).toBe(false);
  });

  it('拼出转写接口地址', () => {
    expect(transcriptionEndpoint('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(transcriptionEndpoint('http://127.0.0.1:9000/v1')).toBe('http://127.0.0.1:9000/v1/audio/transcriptions');
  });
});

describe('云端配置与路由选择', () => {
  it('没有 Key 不算已配置', () => {
    expect(isCloudConfigured(cfg({ cloud: { apiKey: '' } }))).toBe(false);
    expect(isCloudConfigured(cfg({ cloud: { apiKey: '   ' } }))).toBe(false);
    expect(isCloudConfigured(cfg({ cloud: { apiKey: 'sk-test' } }))).toBe(true);
    expect(isCloudConfigured(cfg({ cloud: { apiKey: 'sk-test', transcribeModel: ' ' } }))).toBe(false);
  });

  it('auto：云端已配置则云端优先，否则已安装本机则本机', () => {
    const cloudReady = cfg({ cloud: { apiKey: 'sk-test' } });
    expect(pickAiRoute(cloudReady, false)).toBe('cloud');
    expect(pickAiRoute(cloudReady, true)).toBe('cloud');
    expect(pickAiRoute(cfg(), true)).toBe('local');
    expect(pickAiRoute(cfg(), false)).toBeNull();
  });

  it('显式偏好 route=local 时不自动切云端；route=cloud 时没 Key 返回 null', () => {
    const cloudReady = cfg({ route: 'local', cloud: { apiKey: 'sk-test' } });
    expect(pickAiRoute(cloudReady, true)).toBe('local');
    expect(pickAiRoute(cloudReady, false)).toBeNull();
    const cloudOnly = cfg({ route: 'cloud' });
    expect(pickAiRoute(cloudOnly, true)).toBeNull();
    expect(pickAiRoute(cloudOnly, false)).toBeNull();
  });

  it('缺少条件时给出可操作提示', () => {
    expect(routeRequirementHint(cfg(), false, 'cloud')).toContain('Base URL');
    expect(routeRequirementHint(cfg(), false, 'local')).toContain('一键安装');
    expect(routeRequirementHint(cfg({ cloud: { apiKey: 'sk-test' } }), true, 'cloud')).toBeNull();
    expect(routeRequirementHint(cfg(), true, 'local')).toBeNull();
  });
});

describe('转写结果解析', () => {
  it('解析 OpenAI 兼容 verbose_json 的 segments', () => {
    const raw = {
      text: ' Hello there. Welcome to the show.',
      language: 'english',
      segments: [
        { start: 0, end: 2.4, text: ' Hello there.' },
        { start: 2.4, end: 5.68, text: ' Welcome to the show. ' },
        { start: 5.7, end: 6.0, text: '   ' },
      ],
    };
    const r = parseTranscriptionResult(raw, 20);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.estimated).toBe(false);
    expect(r.result.language).toBe('english');
    expect(r.result.cues).toEqual([
      { start: 0, end: 2.4, text: 'Hello there.' },
      { start: 2.4, end: 5.68, text: 'Welcome to the show.' },
    ]);
    expect(r.result.text).toBe('Hello there. Welcome to the show.');
  });

  it('解析 whisper.cpp JSON（offsets 毫秒）', () => {
    const raw = {
      result: { language: 'en' },
      transcription: [
        { offsets: { from: 0, to: 5680 }, timestamps: { from: '00:00:00,000', to: '00:00:05,680' }, text: ' Hello there. Welcome to the show.' },
        { offsets: { from: 6560, to: 12400 }, text: ' Instead of waiting, start now.' },
      ],
    };
    const r = parseTranscriptionResult(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.estimated).toBe(false);
    expect(r.result.language).toBe('en');
    expect(r.result.cues).toHaveLength(2);
    expect(r.result.cues[0]).toEqual({ start: 0, end: 5.68, text: 'Hello there. Welcome to the show.' });
    expect(r.result.cues[1]).toEqual({ start: 6.56, end: 12.4, text: 'Instead of waiting, start now.' });
  });

  it('whisper.cpp 只有时间字符串时也能解析', () => {
    const raw = {
      transcription: [{ timestamps: { from: '00:00:06,560', to: '00:00:12,400' }, text: 'Second line.' }],
    };
    const r = parseTranscriptionResult(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.cues[0]).toEqual({ start: 6.56, end: 12.4, text: 'Second line.' });
  });

  it('只有 text 字段时按词数估算时间轴并标记 estimated', () => {
    const r = parseTranscriptionResult({ text: 'Hello there. Welcome to the show. Today we talk about learning English.' }, 30);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.estimated).toBe(true);
    expect(r.result.cues.length).toBeGreaterThan(0);
    expect(r.result.cues[r.result.cues.length - 1].end).toBeCloseTo(30, 1);
  });

  it('纯文本字符串同样兜底为估算字幕；空结果报错', () => {
    const r = parseTranscriptionResult('Hello there. Welcome to the show. Today we talk about learning English.');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result.estimated).toBe(true);
    expect(parseTranscriptionResult('   ').ok).toBe(false);
    expect(parseTranscriptionResult(null).ok).toBe(false);
    expect(parseTranscriptionResult({ segments: [] }).ok).toBe(false);
  });

  it('时间戳乱序、重叠、缺 end 会被规整', () => {
    const cues = normalizeSegments([
      { start: 5, end: 8, text: 'B' },
      { start: 1, end: 3, text: 'A' },
      { start: 2.8, end: 4, text: 'A2' },
      { start: 9, end: 8, text: 'C' },
      { start: 0, end: 1, text: '   ' },
    ]);
    expect(cues.map((c) => c.text)).toEqual(['A', 'A2', 'B', 'C']);
    for (let i = 0; i < cues.length; i++) {
      expect(cues[i].end).toBeGreaterThan(cues[i].start);
      if (i > 0) expect(cues[i].start).toBeGreaterThanOrEqual(cues[i - 1].end);
    }
    // 时间单位是秒，超过 60 秒仍按原值（whisper 长音频）
    expect(normalizeSegments([{ start: 3600, end: 3605.5, text: 'Long' }])[0]).toEqual({ start: 3600, end: 3605.5, text: 'Long' });
  });

  it('parseWhisperTimestamp 支持多种格式', () => {
    expect(parseWhisperTimestamp('00:01:02,500')).toBeCloseTo(62.5, 5);
    expect(parseWhisperTimestamp('01:02.5')).toBeCloseTo(62.5, 5);
    expect(parseWhisperTimestamp(3600)).toBe(3600);
    expect(parseWhisperTimestamp('not-a-time')).toBeNull();
  });
});

describe('错误文案与名称', () => {
  it('HTTP 状态码映射成中文提示', () => {
    expect(describeHttpError(401)).toContain('API Key');
    expect(describeHttpError(403)).toContain('API Key');
    expect(describeHttpError(404)).toContain('/v1');
    expect(describeHttpError(413)).toContain('本机 Whisper');
    expect(describeHttpError(429)).toContain('本机 Whisper');
    expect(describeHttpError(502, 'Bad Gateway')).toContain('502');
    expect(describeHttpError(418)).toContain('418');
  });

  it('字幕名称区分云端/本机', () => {
    expect(aiSubtitleName('cloud', 'whisper-1')).toBe('AI 转写 · 云端（whisper-1）');
    expect(aiSubtitleName('local', 'base.en')).toBe('AI 转写 · 本机 Whisper（base.en）');
  });

  it('进度文案带百分比', () => {
    expect(describeAiStage('transcribe', 42)).toBe('本机转写中… 42%');
    expect(describeAiStage('download-model', 7.6)).toBe('下载 Whisper 模型… 8%');
    expect(describeAiStage('done', 100)).toBe('完成');
    expect(describeAiStage('unknown-stage')).toBe('unknown-stage');
  });

  it('模型清单包含三种英文模型', () => {
    expect(Object.keys(LOCAL_WHISPER_MODELS)).toEqual(['tiny.en', 'base.en', 'small.en']);
    expect(LOCAL_WHISPER_MODELS['base.en'].fileName).toBe('ggml-base.en.bin');
  });
});

describe('云端服务商预设', () => {
  it('默认配置使用国产硅基流动（国内直连），而不是海外服务商', () => {
    expect(DEFAULT_AI_CONFIG.cloud.provider).toBe('siliconflow');
    expect(DEFAULT_AI_CONFIG.cloud.baseUrl).toBe('https://api.siliconflow.cn/v1');
    expect(DEFAULT_AI_CONFIG.cloud.transcribeModel).toBe('FunAudioLLM/SenseVoiceSmall');
  });

  it('国内直连服务商排在最前，海外与自定义分组在后，id 唯一、默认值合法', () => {
    const ids = CLOUD_PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['openai', 'groq', 'siliconflow', '302ai', 'aihubmix', 'together', 'fireworks', 'deepinfra', 'mistral', CUSTOM_PROVIDER_ID]) {
      expect(ids).toContain(id);
    }
    // 分组顺序：cn → intl → custom
    const groups = CLOUD_PROVIDERS.map((p) => p.group);
    expect(groups.indexOf('intl')).toBeGreaterThan(groups.lastIndexOf('cn'));
    expect(groups.lastIndexOf('cn')).toBeLessThan(groups.indexOf('intl'));
    expect(groups[groups.length - 1]).toBe('custom');
    // 第一个就是国产硅基流动
    expect(CLOUD_PROVIDERS[0].id).toBe('siliconflow');
    expect(CLOUD_PROVIDER_GROUPS.map((g) => g.id)).toEqual(['cn', 'intl', 'custom']);
    for (const p of CLOUD_PROVIDERS) {
      expect(p.name.length).toBeGreaterThan(0);
      expect(p.note.length).toBeGreaterThan(0);
      if (p.id === CUSTOM_PROVIDER_ID) {
        expect(p.baseUrl).toBe('');
        expect(p.models).toEqual([]);
        continue;
      }
      expect(isValidBaseUrl(p.baseUrl)).toBe(true);
      expect(p.models).toContain(p.defaultModel);
    }
  });

  it('findCloudProvider 按 id 取预设，未知返回 undefined', () => {
    expect(findCloudProvider('groq')?.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(findCloudProvider(CUSTOM_PROVIDER_ID)?.name).toContain('自定义');
    expect(findCloudProvider('not-exist')).toBeUndefined();
    expect(findCloudProvider(undefined)).toBeUndefined();
  });

  it('detectCloudProvider 按地址识别服务商', () => {
    expect(detectCloudProvider('https://api.groq.com/openai/v1')?.id).toBe('groq');
    expect(detectCloudProvider('https://api.siliconflow.cn/v1/')?.id).toBe('siliconflow');
    expect(detectCloudProvider('https://api.together.xyz/v1')?.id).toBe('together');
    expect(detectCloudProvider('https://my-proxy.example.com/v1')).toBeUndefined();
    expect(detectCloudProvider('')).toBeUndefined();
  });

  it('cloudProviderLabel：预设名 → 按地址推断 → 自定义端点', () => {
    expect(cloudProviderLabel({ provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1' })).toBe('Groq');
    expect(cloudProviderLabel({ provider: '', baseUrl: 'https://api.together.xyz/v1' })).toBe('Together AI');
    expect(cloudProviderLabel({ provider: 'nope', baseUrl: 'https://my-proxy.example.com/v1' })).toBe('自定义端点');
    expect(cloudProviderLabel({})).toBe('自定义端点');
  });

  it('maskApiKey 只保留前缀与末 4 位', () => {
    expect(maskApiKey('sk-1234567890abcd')).toBe('sk-…abcd');
    expect(maskApiKey('gsk_ABCDEFG1234')).toBe('gs…1234');
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('short')).toBe('sh…rt');
  });
});

describe('文本助手（DeepSeek 等聊天模型，辅助在线获取字幕）', () => {
  it('默认配置：DeepSeek 开启但未填 Key', () => {
    expect(DEFAULT_AI_CONFIG.assistant.enabled).toBe(true);
    expect(DEFAULT_AI_CONFIG.assistant.provider).toBe('deepseek');
    expect(DEFAULT_AI_CONFIG.assistant.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(DEFAULT_AI_CONFIG.assistant.model).toBe('deepseek-chat');
    expect(isAssistantConfigured(DEFAULT_AI_CONFIG)).toBe(false);
  });

  it('ASSISTANT_PROVIDERS：首个是国产 DeepSeek，含国产/海外/自定义三组', () => {
    expect(ASSISTANT_PROVIDERS[0].id).toBe('deepseek');
    expect(ASSISTANT_PROVIDERS[0].group).toBe('cn');
    const groups = ASSISTANT_PROVIDERS.map((p) => p.group);
    expect(groups).toContain('cn');
    expect(groups).toContain('intl');
    expect(groups[groups.length - 1]).toBe('custom');
    for (const p of ASSISTANT_PROVIDERS) {
      expect(p.name.length).toBeGreaterThan(0);
      expect(p.note.length).toBeGreaterThan(0);
      if (p.id === CUSTOM_PROVIDER_ID) continue;
      expect(isValidBaseUrl(p.baseUrl)).toBe(true);
      expect(p.models).toContain(p.defaultModel);
    }
  });

  it('findAssistantProvider / assistantProviderLabel', () => {
    expect(findAssistantProvider('deepseek')?.name).toBe('DeepSeek 深度求索');
    expect(findAssistantProvider('nope')).toBeUndefined();
    expect(assistantProviderLabel({ provider: 'deepseek' })).toBe('DeepSeek 深度求索');
    expect(assistantProviderLabel({ provider: CUSTOM_PROVIDER_ID, baseUrl: 'https://my-proxy.example.com/v1' })).toBe(
      '自定义 · my-proxy.example.com',
    );
    expect(assistantProviderLabel({})).toBe('自定义端点');
  });

  it('assistantEndpoint 补全 /chat/completions 且不重复', () => {
    expect(assistantEndpoint('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(assistantEndpoint('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(assistantEndpoint('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1/chat/completions',
    );
  });

  it('isAssistantConfigured：开关 + 地址 + Key + 模型', () => {
    const base = {
      assistant: { ...DEFAULT_AI_CONFIG.assistant, apiKey: 'sk-test' },
    };
    expect(isAssistantConfigured(base)).toBe(true);
    expect(isAssistantConfigured({ assistant: { ...base.assistant, enabled: false } })).toBe(false);
    expect(isAssistantConfigured({ assistant: { ...base.assistant, apiKey: '' } })).toBe(false);
    expect(isAssistantConfigured({ assistant: { ...base.assistant, model: '' } })).toBe(false);
    expect(isAssistantConfigured({ assistant: { ...base.assistant, baseUrl: 'not-a-url' } })).toBe(false);
  });

  it('buildAssistantMessages：两条消息且带上页面地址/标题/链接/正文', () => {
    const msgs = buildAssistantMessages({
      pageUrl: 'https://www.npr.org/2026/12/18/nx-s1-1/show',
      pageTitle: 'What If AI Goes Right',
      links: ['https://www.npr.org/transcripts/nx-s1-1'],
      pageText: 'Episode description only.',
    });
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('STRICT JSON');
    expect(msgs[0].content).toContain('transcriptUrl');
    const user = msgs[1].content;
    expect(user).toContain('Page URL: https://www.npr.org/2026/12/18/nx-s1-1/show');
    expect(user).toContain('Page title: What If AI Goes Right');
    expect(user).toContain('- https://www.npr.org/transcripts/nx-s1-1');
    expect(user).toContain('Page text:\nEpisode description only.');
  });

  it('buildAssistantMessages：正文最多 18000 字符', () => {
    const msgs = buildAssistantMessages({ pageText: 'word '.repeat(8000) });
    expect(msgs[1].content.length).toBeLessThan(19000);
  });

  it('parseAssistantExtraction：纯 JSON / 围栏 / 大小写字段', () => {
    expect(
      parseAssistantExtraction(
        '{"transcript":"HOST: Hello.\\nGUEST: Hi.","transcriptUrl":"https://x.test/transcripts/1"}',
      ),
    ).toEqual({ transcript: 'HOST: Hello.\nGUEST: Hi.', transcriptUrl: 'https://x.test/transcripts/1' });
    expect(parseAssistantExtraction('```json\n{"Transcript":"Long text here","URL":"/transcripts/2"}\n```')).toEqual({
      transcript: 'Long text here',
      transcriptUrl: '/transcripts/2',
    });
    expect(parseAssistantExtraction('好的，结果如下：\n{"transcript":"abc","transcript_url":""}\n祝好')).toEqual({
      transcript: 'abc',
      transcriptUrl: '',
    });
  });

  it('parseAssistantExtraction：transcript 为字符串数组时按段拼接', () => {
    const r = parseAssistantExtraction(JSON.stringify({ transcript: ['para one', 'para two'] }));
    expect(r.transcript).toBe('para one\n\npara two');
  });

  it('parseAssistantExtraction：非 JSON 长文本当文字稿，拒绝/短回复视为空', () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    expect(parseAssistantExtraction(long)).toEqual({ transcript: long, transcriptUrl: '' });
    expect(parseAssistantExtraction('Sorry, I cannot extract the transcript.')).toEqual({
      transcript: '',
      transcriptUrl: '',
    });
    expect(parseAssistantExtraction('')).toEqual({ transcript: '', transcriptUrl: '' });
  });

  it('resolveAssistantUrl：绝对地址保留，/ 开头的相对地址按页面补全，其余丢弃', () => {
    expect(resolveAssistantUrl('https://x.test/transcripts/1')).toBe('https://x.test/transcripts/1');
    expect(resolveAssistantUrl('/transcripts/nx-s1-1', 'https://www.npr.org/2026/12/18/nx-s1-1/show')).toBe(
      'https://www.npr.org/transcripts/nx-s1-1',
    );
    expect(resolveAssistantUrl('transcripts/1.txt', 'https://x.test/page')).toBe('');
    expect(resolveAssistantUrl('', 'https://x.test/page')).toBe('');
  });
});
