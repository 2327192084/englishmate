import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// 主进程的媒体工具是 CommonJS；直接加载它来测同名字幕匹配纯函数
const require = createRequire(import.meta.url);
const mediaTools = require(path.resolve(__dirname, '../../electron/media-tools.cjs')) as {
  matchSiblingSubtitles: (videoName: string, names: string[]) => string[];
};

const match = mediaTools.matchSiblingSubtitles;

describe('matchSiblingSubtitles', () => {
  it('同名同扩展一致：movie.srt 配 movie.mkv', () => {
    expect(match('movie.mkv', ['movie.srt', 'readme.txt'])).toEqual(['movie.srt']);
  });

  it('同主语 + 语言标记：en + zh 两条都返回（英文优先）', () => {
    const names = ['movie.zh.srt', 'movie.en.srt'];
    expect(match('movie.mkv', names)).toEqual(['movie.en.srt', 'movie.zh.srt']);
  });

  it('同名优先于带标记的字幕', () => {
    expect(match('movie.mp4', ['movie.en.srt', 'movie.srt'])).toEqual(['movie.srt']);
  });

  it('只有一条语言标记时返回它', () => {
    expect(match('movie.mkv', ['movie.chs.ass'])).toEqual(['movie.chs.ass']);
    expect(match('a.webm', ['a.eng.vtt'])).toEqual(['a.eng.vtt']);
  });

  it('语言标记必须用点分隔，不误伤相邻集（EP01 不匹配 EP010）', () => {
    expect(match('Show.EP01.mp4', ['Show.EP010.srt', 'Show.EP01x.en.srt'])).toEqual([]);
  });

  it('带复合标记 zh-cn / zh-hans 也被识别为中文', () => {
    expect(match('ep2.mkv', ['ep2.en.srt', 'ep2.zh-hans.srt'])).toEqual(['ep2.en.srt', 'ep2.zh-hans.srt']);
  });

  it('忽略非字幕扩展名', () => {
    expect(match('movie.mkv', ['movie.txt', 'movie.ass.bak', 'movie.nfo'])).toEqual([]);
  });

  it('空视频名返回空数组', () => {
    expect(match('', ['a.srt'])).toEqual([]);
  });

  it('大小写不敏感匹配（Windows 常见）', () => {
    expect(match('Movie.MKV', ['movie.EN.srt', 'MOVIE.ZH.SRT'])).toEqual(['movie.EN.srt', 'MOVIE.ZH.SRT']);
  });
});
