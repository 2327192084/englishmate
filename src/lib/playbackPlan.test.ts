import { describe, expect, it } from 'vitest';
import { decidePlayback } from './playbackPlan';

const base = { container: 'matroska,webm', hasAudio: true };

describe('decidePlayback', () => {
  it('mp4 h264+aac 直接播放', () => {
    expect(
      decidePlayback({ ...base, container: 'mov,mp4,m4a,3gp,3g2,mj2', videoCodec: 'h264', audioCodec: 'aac' }, 'a.mp4'),
    ).toBe('direct');
  });

  it('mp4 h264 无音轨也直接播放', () => {
    expect(
      decidePlayback({ ...base, hasAudio: false, container: 'mp4', videoCodec: 'h264', audioCodec: '' }, 'a.mov'),
    ).toBe('direct');
  });

  it('webm vp9+opus 直接播放', () => {
    expect(
      decidePlayback({ ...base, container: 'matroska,webm', videoCodec: 'vp9', audioCodec: 'opus' }, 'a.webm'),
    ).toBe('direct');
  });

  it('mp4 里用 ac3 音频不能直接播（转码）', () => {
    expect(
      decidePlayback({ ...base, container: 'mp4', videoCodec: 'h264', audioCodec: 'ac3' }, 'a.mp4'),
    ).toBe('transcode');
  });

  it('mkv h264+aac 只需换封装', () => {
    expect(
      decidePlayback({ ...base, container: 'matroska,webm', videoCodec: 'h264', audioCodec: 'aac' }, 'a.mkv'),
    ).toBe('remux');
  });

  it('mkv h264 无音轨只需换封装', () => {
    expect(
      decidePlayback({ ...base, hasAudio: false, container: 'matroska,webm', videoCodec: 'h264', audioCodec: '' }, 'a.mkv'),
    ).toBe('remux');
  });

  it('mkv h264+dts 需要转码', () => {
    expect(
      decidePlayback({ ...base, container: 'matroska,webm', videoCodec: 'h264', audioCodec: 'dts' }, 'a.mkv'),
    ).toBe('transcode');
  });

  it('avi mpeg4+mp3 需要转码', () => {
    expect(
      decidePlayback({ ...base, container: 'avi', videoCodec: 'mpeg4', audioCodec: 'mp3' }, 'a.avi'),
    ).toBe('transcode');
  });

  it('hevc 一律转码', () => {
    expect(
      decidePlayback({ ...base, container: 'mp4', videoCodec: 'hevc', audioCodec: 'aac' }, 'a.mp4'),
    ).toBe('transcode');
  });

  it('没有视频流但有音频 → 音频直接播放', () => {
    expect(
      decidePlayback({ ...base, container: 'mp3', videoCodec: '', audioCodec: 'mp3' }, 'a.mp3'),
    ).toBe('direct');
  });

  it('既没有视频流也没有音频流 → 转码失败兜底', () => {
    expect(
      decidePlayback({ ...base, hasAudio: false, container: 'mp3', videoCodec: '', audioCodec: '' }, 'a.mp3'),
    ).toBe('transcode');
  });

  it('无文件名时按容器判断：webm vp8+vorbis 直接播放', () => {
    expect(
      decidePlayback({ ...base, container: 'webm', videoCodec: 'vp8', audioCodec: 'vorbis' }),
    ).toBe('direct');
  });
});
