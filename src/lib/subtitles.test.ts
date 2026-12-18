/**
 * 字幕解析（看剧学习）的单元测试。
 *
 * 覆盖：SRT 单语 / 双行双语 / 独立双语块合并、VTT（含 cue 设置与内联标签）、
 * ASS（覆盖标签与 \N 换行）、预设过滤、坏文件报错、时间索引与时钟格式化、
 * BOM 解码。
 */
import { describe, expect, it } from 'vitest';
import {
  decodeSubtitleBytes,
  findCueIndex,
  formatClock,
  mergeCueTracks,
  parseSubtitles,
} from './subtitles';

describe('SRT 解析', () => {
  it('单语 SRT：时间转秒、序号行忽略、文本保留', () => {
    const srt = [
      '1',
      '00:00:01,500 --> 00:00:03,200',
      'Hello there.',
      '',
      '2',
      '00:00:03,500 --> 00:00:05,000',
      'General Kenobi!',
      '',
    ].join('\r\n');
    const cues = parseSubtitles(srt, 'a.srt');
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ start: 1.5, end: 3.2, text: 'Hello there.', zh: undefined });
    expect(cues[1].start).toBe(3.5);
    expect(cues[1].text).toBe('General Kenobi!');
  });

  it('一条字幕里英文+中文两行 → text/zh 分离', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:03,000',
      '<i>You shall not pass!</i>',
      '你不能过去！',
      '',
    ].join('\n');
    const cues = parseSubtitles(srt);
    expect(cues).toHaveLength(1);
    expect(cues[0].text).toBe('You shall not pass!');
    expect(cues[0].zh).toBe('你不能过去！');
  });

  it('独立两条、时间相同、语言互补 → 合并成双语', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:02,000',
      'Winter is coming.',
      '',
      '2',
      '00:00:01,000 --> 00:00:02,000',
      '凛冬将至。',
      '',
    ].join('\n');
    const cues = parseSubtitles(srt);
    expect(cues).toHaveLength(1);
    expect(cues[0].text).toBe('Winter is coming.');
    expect(cues[0].zh).toBe('凛冬将至。');
  });

  it('中文在前、英文在后的独立双语块也能合并', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:02,000',
      '凛冬将至。',
      '',
      '2',
      '00:00:01,000 --> 00:00:02,000',
      'Winter is coming.',
      '',
    ].join('\n');
    const cues = parseSubtitles(srt);
    expect(cues).toHaveLength(1);
    expect(cues[0].text).toBe('Winter is coming.');
    expect(cues[0].zh).toBe('凛冬将至。');
  });

  it('时间乱序的字幕会按开始时间排序，完全重复的去重', () => {
    const srt = [
      '1',
      '00:00:05,000 --> 00:00:06,000',
      'Second',
      '',
      '2',
      '00:00:01,000 --> 00:00:02,000',
      'First',
      '',
      '3',
      '00:00:01,000 --> 00:00:02,000',
      'First',
      '',
    ].join('\n');
    const cues = parseSubtitles(srt);
    expect(cues.map((c) => c.text)).toEqual(['First', 'Second']);
  });
});

describe('VTT 解析', () => {
  it('WEBVTT 头、cue 设置、内联标签与实体', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:02.500 align:start position:10%',
      '<v Bob>Hi &amp; welcome</v>',
      '',
      '00:00:03.000 --> 00:00:04.000',
      '<c.yellow>Bye</c>',
      '',
    ].join('\n');
    const cues = parseSubtitles(vtt, 'a.vtt');
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ start: 1, end: 2.5, text: 'Hi & welcome' });
    expect(cues[1].text).toBe('Bye');
  });

  it('带小时位与毫秒位不足 3 位的时间', () => {
    const vtt = ['WEBVTT', '', '1:02:03.5 --> 1:02:04.25', 'Late line', ''].join('\n');
    const cues = parseSubtitles(vtt);
    expect(cues[0].start).toBe(3723.5);
    expect(cues[0].end).toBe(3724.25);
  });
});

describe('ASS 解析', () => {
  it('Dialogue 行：覆盖标签清掉、\\N 拆行、文本里的逗号保留', () => {
    const ass = [
      '[Script Info]',
      'Title: test',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\an8}Hello, world!\\NSee you.',
      'Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,你好，世界。',
      'Comment: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,ignored',
    ].join('\n');
    const cues = parseSubtitles(ass, 'a.ass');
    expect(cues).toHaveLength(2);
    expect(cues[0].start).toBe(1);
    expect(cues[0].end).toBe(3.5);
    expect(cues[0].text).toBe('Hello, world! See you.');
    expect(cues[1].text).toBe('你好，世界。');
  });
});

describe('预设过滤', () => {
  const bilingual = [
    '1',
    '00:00:01,000 --> 00:00:02,000',
    'Hello world',
    '你好世界',
    '',
  ].join('\n');

  it('preset=en 只留英文', () => {
    const cues = parseSubtitles(bilingual, '', 'en');
    expect(cues[0].text).toBe('Hello world');
    expect(cues[0].zh).toBeUndefined();
  });

  it('preset=zh 只留中文', () => {
    const cues = parseSubtitles(bilingual, '', 'zh');
    expect(cues[0].text).toBe('你好世界');
  });
});

describe('坏输入', () => {
  it('没有时间轴时抛明确错误', () => {
    expect(() => parseSubtitles('just some plain text\nno cues here')).toThrow(/没有解析出字幕时间轴/);
  });

  it('空字符串同样报错', () => {
    expect(() => parseSubtitles('')).toThrow(/没有解析出字幕时间轴/);
  });

  it('结束时间早于开始时间的块被跳过', () => {
    const srt = ['1', '00:00:05,000 --> 00:00:02,000', 'bad', '2', '00:00:06,000 --> 00:00:07,000', 'good', ''].join('\n');
    const cues = parseSubtitles(srt);
    expect(cues.map((c) => c.text)).toEqual(['good']);
  });
});

describe('时间辅助函数', () => {
  const cues = [
    { start: 0, end: 2, text: 'a' },
    { start: 3, end: 5, text: 'b' },
    { start: 8, end: 9, text: 'c' },
  ];

  it('findCueIndex 在区间内/间隙/开头前/末尾后', () => {
    expect(findCueIndex(cues, 1)).toBe(0);
    expect(findCueIndex(cues, 2.5)).toBe(0);
    expect(findCueIndex(cues, 4)).toBe(1);
    expect(findCueIndex(cues, 20)).toBe(2);
    expect(findCueIndex(cues, -1)).toBe(-1);
    expect(findCueIndex([], 0)).toBe(-1);
  });

  it('formatClock 超过一小时显示小时位', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(65.9)).toBe('01:05');
    expect(formatClock(3723)).toBe('1:02:03');
    expect(formatClock(-5)).toBe('00:00');
  });
});

describe('decodeSubtitleBytes', () => {
  it('UTF-8 BOM', () => {
    const body = new TextEncoder().encode('hello');
    const buf = new Uint8Array([0xef, 0xbb, 0xbf, ...body]).buffer;
    expect(decodeSubtitleBytes(buf)).toBe('hello');
  });

  it('UTF-16LE BOM', () => {
    const text = 'hi';
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes[0] = 0xff;
    bytes[1] = 0xfe;
    for (let i = 0; i < text.length; i += 1) {
      bytes[2 + i * 2] = text.charCodeAt(i);
    }
    expect(decodeSubtitleBytes(bytes.buffer)).toBe('hi');
  });

  it('纯 UTF-8', () => {
    const buf = new TextEncoder().encode('你好').buffer;
    expect(decodeSubtitleBytes(buf)).toBe('你好');
  });
});

describe('mergeCueTracks 双语轨合并', () => {
  it('按时间重叠把中文轨配对到英文句', () => {
    const en = [
      { start: 1, end: 3, text: 'Hello there.' },
      { start: 4, end: 6, text: 'How are you?' },
    ];
    const zh = [
      { start: 1.1, end: 2.9, text: '你好呀。' },
      { start: 4.2, end: 5.8, text: '你还好吗？' },
    ];
    const out = mergeCueTracks(en, zh);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ text: 'Hello there.', zh: '你好呀。' });
    expect(out[1]).toMatchObject({ text: 'How are you?', zh: '你还好吗？' });
  });

  it('未配上的英文保留原样，未配上的中文单独成条并按时间排序', () => {
    const en = [{ start: 5, end: 7, text: 'Only English.' }];
    const zh = [
      { start: 1, end: 2, text: '只有中文。' },
      { start: 5.2, end: 6.8, text: '只有英文。' },
    ];
    const out = mergeCueTracks(en, zh);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ start: 1, text: '只有中文。' });
    expect(out[1]).toMatchObject({ start: 5, text: 'Only English.', zh: '只有英文。' });
  });

  it('完全无重叠时不硬配', () => {
    const en = [{ start: 1, end: 2, text: 'A' }];
    const zh = [{ start: 10, end: 11, text: '甲' }];
    const out = mergeCueTracks(en, zh);
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.text === 'A')?.zh).toBeUndefined();
  });

  it('空输入返回空数组', () => {
    expect(mergeCueTracks([], [])).toEqual([]);
  });
});

