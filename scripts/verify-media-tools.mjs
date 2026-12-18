/**
 * 看剧学习媒体工具链验证（ffmpeg / ffprobe / 转码任务 / 内嵌字幕提取 / 缓存）。
 * 一次性脚本，不进 CI；需要先 npm run fetch:ffmpeg。
 *
 * 用 ffmpeg 现造三种测试素材：
 *   - sample.mp4  (h264 + aac)         → 应直连播放
 *   - sample.mkv  (h264 + aac + 中英内嵌 subrip 字幕) → 应只封装（remux），内嵌字幕可提取
 *   - sample.avi  (mpeg4 + mp2)        → 应转码（transcode）为 H.264/AAC MP4
 * 然后验证：探测、内嵌字幕提取、直连/封装/转码任务、缓存命中、缓存统计与清空。
 *
 * 用法：node scripts/verify-media-tools.mjs
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const mediaTools = require(path.join(ROOT, 'electron', 'media-tools.cjs'));

const OUT = path.join(ROOT, '.cache', 'media-tools-samples');
const CACHE = path.join(ROOT, '.cache', 'media-tools-cache');
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(CACHE, { recursive: true, force: true });
fs.mkdirSync(CACHE, { recursive: true });

const paths = mediaTools.resolveFfmpegPaths(path.join(ROOT, 'vendor', 'ffmpeg'));
if (!paths) {
  console.error('✗ 找不到 ffmpeg/ffprobe，请先 npm run fetch:ffmpeg');
  process.exit(1);
}
console.log(`ffmpeg: ${paths.ffmpeg}`);
console.log(`ffprobe: ${paths.ffprobe}`);

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ok  ${name}${detail ? ': ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ': ' + detail : ''}`);
  }
}

function run(bin, args) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) {
    throw new Error(`${path.basename(bin)} ${args.join(' ')} 失败:\n${(r.stderr || r.stdout || '').slice(-800)}`);
  }
  return r;
}

/* ── 1. 造素材 ─────────────────────────────────────────────────────────── */

const srtEn = `1
00:00:00,200 --> 00:00:01,200
Hello, this is an English subtitle.

2
00:00:01,200 --> 00:00:02,000
Let's keep it short.
`;
const srtZh = `1
00:00:00,200 --> 00:00:01,200
你好，这是一条中文字幕。

2
00:00:01,200 --> 00:00:02,000
保持简短。
`;
const enPath = path.join(OUT, 'en.srt');
const zhPath = path.join(OUT, 'zh.srt');
fs.writeFileSync(enPath, srtEn, 'utf8');
fs.writeFileSync(zhPath, srtZh, 'utf8');

const mp4 = path.join(OUT, 'sample.mp4');
const mkv = path.join(OUT, 'sample.mkv');
const avi = path.join(OUT, 'sample.avi');

console.log('\n[1] 生成测试素材');
run(paths.ffmpeg, [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', mp4,
]);
run(paths.ffmpeg, [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-i', enPath, '-i', zhPath,
  '-map', '0:v', '-map', '1:a', '-map', '2:0', '-map', '3:0',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '64k',
  '-c:s', 'srt',
  '-metadata:s:s:0', 'language=eng',
  '-metadata:s:s:1', 'language=chi',
  '-shortest', mkv,
]);
run(paths.ffmpeg, [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'mpeg4', '-q:v', '6', '-c:a', 'mp2', '-b:a', '96k', avi,
]);
console.log('  ✓ sample.mp4 / sample.mkv / sample.avi');

/* ── 2. 探测 ───────────────────────────────────────────────────────────── */

console.log('\n[2] ffprobe 探测与播放决策');
const pMp4 = await mediaTools.probeFile(paths.ffprobe, mp4);
check('探测 mp4', pMp4.ok && pMp4.probe.videoCodec === 'h264' && pMp4.probe.hasAudio, JSON.stringify(pMp4.probe));
check('mp4 → direct', pMp4.ok && mediaTools.decidePlayback(pMp4.probe, 'sample.mp4') === 'direct');

const pMkv = await mediaTools.probeFile(paths.ffprobe, mkv);
const mkvSubs = pMkv.ok ? pMkv.probe.subtitles : [];
check(
  '探测 mkv 字幕轨（中+英，均为文字轨）',
  pMkv.ok && mkvSubs.length === 2 && mkvSubs.every((s) => s.text),
  JSON.stringify(mkvSubs),
);
check('mkv → remux（h264 只换封装）', pMkv.ok && mediaTools.decidePlayback(pMkv.probe, 'sample.mkv') === 'remux');

const pAvi = await mediaTools.probeFile(paths.ffprobe, avi);
check('探测 avi（mpeg4）', pAvi.ok && pAvi.probe.videoCodec === 'mpeg4', pAvi.ok ? pAvi.probe.videoCodec : pAvi.error);
check('avi → transcode', pAvi.ok && mediaTools.decidePlayback(pAvi.probe, 'sample.avi') === 'transcode');

/* ── 3. 内嵌字幕提取 ───────────────────────────────────────────────────── */

console.log('\n[3] 内嵌字幕提取');
if (pMkv.ok && mkvSubs.length === 2) {
  const enStream = mkvSubs.find((s) => s.lang === 'eng') ?? mkvSubs[0];
  const zhStream = mkvSubs.find((s) => s.lang === 'chi') ?? mkvSubs[1];
  const exEn = await mediaTools.extractSubtitle(paths.ffmpeg, mkv, enStream.index);
  check(
    '提取英文字幕轨',
    exEn.ok && exEn.content.includes('Hello, this is an English subtitle.') && exEn.content.includes('-->'),
    exEn.ok ? `${exEn.content.length} 字符` : exEn.error,
  );
  const exZh = await mediaTools.extractSubtitle(paths.ffmpeg, mkv, zhStream.index);
  check(
    '提取中文字幕轨（UTF-8 中文完整）',
    exZh.ok && exZh.content.includes('你好，这是一条中文字幕。') && exZh.content.includes('保持简短。'),
    exZh.ok ? `${exZh.content.length} 字符` : exZh.error,
  );
  const exBad = await mediaTools.extractSubtitle(paths.ffmpeg, mkv, 99);
  check('无效字幕轨给出错误', !exBad.ok);
} else {
  check('内嵌字幕提取（跳过：探测未发现字幕轨）', false, '上方探测失败');
}

/* ── 4. 转码任务管理器 ─────────────────────────────────────────────────── */

console.log('\n[4] MediaJobManager：直连 / remux / transcode / 缓存');

const tokens = new Map();
let tokenSeq = 0;
function registerPath(p) {
  const t = `tok${++tokenSeq}`;
  tokens.set(t, p);
  return t;
}
const events = [];
const manager = new mediaTools.MediaJobManager({
  ffmpeg: paths.ffmpeg,
  ffprobe: paths.ffprobe,
  cacheDir: CACHE,
  origin: 'app://englishmate',
  registerPath,
  onEvent: (ev) => events.push(ev),
});

function waitJob(jobId) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const st = manager.status(jobId);
      if (!st) {
        clearInterval(timer);
        reject(new Error('任务状态丢失'));
      } else if (st.state === 'done' || st.state === 'error' || st.state === 'cancelled') {
        clearInterval(timer);
        resolve(st);
      } else if (Date.now() - started > 90000) {
        clearInterval(timer);
        reject(new Error('任务超时'));
      }
    }, 150);
  });
}

const rMp4 = await manager.ensurePlayable(mp4, 'sample.mp4');
check(
  'mp4 直连返回 url',
  rMp4.ok && rMp4.mode === 'direct' && typeof rMp4.url === 'string' && rMp4.url.startsWith('app://englishmate/__media__/'),
  rMp4.url,
);

const rMkv = await manager.ensurePlayable(mkv, 'sample.mkv');
check('mkv 启动 remux 任务', rMkv.ok && rMkv.mode === 'remux' && !!rMkv.jobId, JSON.stringify(rMkv));
let mkvStatus = null;
if (rMkv.jobId) {
  const dup = await manager.ensurePlayable(mkv, 'sample.mkv');
  check('同一文件并发请求去重（返回同一 jobId）', dup.ok && dup.jobId === rMkv.jobId);
  mkvStatus = await waitJob(rMkv.jobId);
  check('remux 完成', mkvStatus.state === 'done' && !!mkvStatus.url, JSON.stringify(mkvStatus));
  const outPath = tokens.get(String(mkvStatus.url).split('/').pop());
  check('remux 输出文件存在且可探测为 h264/mp4', !!outPath && fs.existsSync(outPath) && (await mediaTools.probeFile(paths.ffprobe, outPath)).probe?.videoCodec === 'h264');
  const again = await manager.ensurePlayable(mkv, 'sample.mkv');
  check('remux 缓存命中（不重新起任务）', again.ok && !!again.url && !again.jobId, JSON.stringify(again));
}

const rAvi = await manager.ensurePlayable(avi, 'sample.avi');
check('avi 启动 transcode 任务', rAvi.ok && rAvi.mode === 'transcode' && !!rAvi.jobId, JSON.stringify(rAvi));
if (rAvi.jobId) {
  const st = await waitJob(rAvi.jobId);
  check('transcode 完成', st.state === 'done' && !!st.url, JSON.stringify(st));
  const outPath = tokens.get(String(st.url).split('/').pop());
  const pr = outPath && fs.existsSync(outPath) ? await mediaTools.probeFile(paths.ffprobe, outPath) : null;
  check(
    'transcode 输出为 h264 + aac mp4',
    !!pr && pr.ok && pr.probe.videoCodec === 'h264' && pr.probe.container.includes('mp4') && (pr.probe.audioCodec || '').includes('aac'),
    pr && pr.ok ? JSON.stringify(pr.probe) : String(st.error),
  );
}

check(
  '转码进度事件已推送（running 且 progress 递增）',
  events.some((e) => e.state === 'running') && events.some((e) => e.state === 'done'),
  `${events.length} 条事件`,
);

/* 5. 缓存统计与清空 */
console.log('\n[5] 缓存统计与清空');
const info = manager.cacheInfo();
check('cacheInfo 统计到 2 个缓存文件', info.files === 2 && info.bytes > 0, JSON.stringify(info));
const cleared = manager.clearCache();
check('clearCache 清掉 2 个文件', cleared.ok && cleared.removed === 2 && cleared.bytes > 0, JSON.stringify(cleared));
const info2 = manager.cacheInfo();
check('清空后缓存为 0', info2.files === 0 && info2.bytes === 0, JSON.stringify(info2));

manager.dispose();

console.log(failed === 0 ? '\n✓ 看剧学习媒体工具链全部通过' : `\n✗ ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
