/**
 * 看剧学习：根据 ffprobe 探测结果决定播放方式（纯函数）。
 *
 *  - direct    浏览器/Electron 自带解码器可直接播放，不生成副本（含纯音频文件）
 *  - remux     视频/音频编码本身能播，只是容器（mkv / ts / flv…）不认，`-c copy` 换封装
 *  - transcode 编码或容器都不兼容，需要重编码为 H.264 + AAC 的 MP4
 *  - audio-only 仅保留作兼容值：纯音频在 decidePlayback 里直接走 direct 播放
 */
import type { MediaProbe } from '@/types';

export type PlaybackMode = 'direct' | 'remux' | 'transcode' | 'audio-only';

const MP4_EXTS = new Set(['mp4', 'm4v', 'mov']);
const WEBM_EXTS = new Set(['webm']);

function extOf(fileName?: string): string {
  if (!fileName) return '';
  const m = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return m ? m[1].toLowerCase() : '';
}

function containerFamily(fileName: string | undefined, container: string): 'mp4' | 'webm' | 'other' {
  const ext = extOf(fileName);
  if (MP4_EXTS.has(ext)) return 'mp4';
  if (WEBM_EXTS.has(ext)) return 'webm';
  if (ext) return 'other';
  // 没有文件名时退回 ffprobe 的 format_name（逗号分隔）
  const tokens = String(container || '').toLowerCase().split(',').map((t) => t.trim());
  if (tokens.includes('webm') && !tokens.includes('matroska')) return 'webm';
  if (tokens.some((t) => ['mp4', 'mov', 'm4a', '3gp', '3g2', 'mj2'].includes(t))) return 'mp4';
  return 'other';
}

export function decidePlayback(probe: Pick<MediaProbe, 'videoCodec' | 'audioCodec' | 'hasAudio' | 'container'>, fileName?: string): PlaybackMode {
  const v = String(probe.videoCodec || '').toLowerCase();
  const a = String(probe.audioCodec || '').toLowerCase();
  // 纯音频（无视频流）：Chromium/Electron 自带解码器，直接播放原文件
  if (!v) return probe.hasAudio ? 'direct' : 'transcode';
  const fam = containerFamily(fileName, probe.container);

  if (fam === 'mp4' || fam === 'webm') {
    const vOk = fam === 'mp4' ? ['h264', 'vp9', 'av1'] : ['vp8', 'vp9', 'av1'];
    const aOk = fam === 'mp4' ? ['aac', 'mp3', 'opus'] : ['opus', 'vorbis', 'flac'];
    if (vOk.includes(v) && (!probe.hasAudio || aOk.includes(a))) return 'direct';
  }

  // 仅换封装：H.264 视频 + AAC/MP3（或无音轨）可以原样拷进 MP4
  if (v === 'h264' && (!probe.hasAudio || a === 'aac' || a === 'mp3')) return 'remux';

  return 'transcode';
}
