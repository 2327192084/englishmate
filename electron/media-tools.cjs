/**
 * EnglishMate · 看剧学习媒体工具（主进程侧）
 *
 * 负责：
 *  - 定位随包分发的 ffmpeg / ffprobe（resources/ffmpeg 或开发环境 vendor/ffmpeg）
 *  - ffprobe 探测视频（时长、编码、内嵌字幕轨）
 *  - 按需生成「可播放副本」缓存（remux 或转码 H.264/AAC MP4），带进度/取消/队列
 *  - 从视频提取内嵌文字字幕（输出 SRT 文本）
 *  - 缓存统计与清理
 *
 * 安全口径：渲染进程永远拿不到 fs/child_process，也拿不到任意路径 ——
 * 路径来自系统文件对话框选择、或从 DB 恢复且通过扩展名白名单校验的记录。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

/** 可直接提取成 SRT 的文字字幕编码（其余如图形字幕 PGS/DVD 无法提取） */
const TEXT_SUB_CODECS = new Set([
  'subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'subviewer',
  'subviewer1', 'microdvd', 'sami', 'jacosub', 'mpl2', 'pjs', 'realtext',
  'stl', 'vplayer', 'aqtitle',
]);

const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
const MAX_PROBE_BYTES = 2 * 1024 * 1024;
const CACHE_LIMIT_BYTES = 6 * 1024 * 1024 * 1024; // 6GB
const CACHE_PROFILE = 'v1';

/* ── ffmpeg 定位 ─────────────────────────────────────────────────────────── */

/**
 * 解析 ffmpeg / ffprobe 可执行文件路径；找不到返回 null。
 * 优先级：
 *   1. ENGLISHMATE_FFMPEG_DIR 环境变量（显式指定目录）
 *   2. <resourcesPath>/ffmpeg（安装版 / release 运行目录）
 *   3. <应用目录>/../vendor/ffmpeg（仓库开发：electron electron/main.cjs）
 *   4. <exe 所在目录>/resources/ffmpeg（便携解压场景兜底）
 */
function resolveFfmpegPaths(resourcesPath) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const dirs = [];
  if (process.env.ENGLISHMATE_FFMPEG_DIR) dirs.push(process.env.ENGLISHMATE_FFMPEG_DIR);
  if (resourcesPath) dirs.push(path.join(resourcesPath, 'ffmpeg'));
  dirs.push(path.join(__dirname, '..', 'vendor', 'ffmpeg'));
  dirs.push(path.join(path.dirname(process.execPath), 'resources', 'ffmpeg'));
  for (const dir of dirs) {
    const ffmpeg = path.join(dir, `ffmpeg${exe}`);
    const ffprobe = path.join(dir, `ffprobe${exe}`);
    try {
      if (fs.existsSync(ffmpeg) && fs.statSync(ffmpeg).isFile() && fs.existsSync(ffprobe) && fs.statSync(ffprobe).isFile()) {
        return { ffmpeg, ffprobe, dir };
      }
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

/* ── 通用子进程执行 ──────────────────────────────────────────────────────── */

/**
 * 运行子进程并收集 stdout（上限 maxBytes）。
 * resolve { code, stdout:Buffer, stderr:string, timedOut }
 */
function runCapture(bin, args, { timeoutMs = 30000, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(err && err.message ? err.message : err), timedOut: false });
      return;
    }
    const chunks = [];
    let size = 0;
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(chunks, Math.min(size, maxBytes)),
        stderr: stderr.slice(-4000),
        timedOut,
        truncated,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on('data', (buf) => {
      size += buf.length;
      if (size <= maxBytes) {
        chunks.push(buf);
      } else {
        if (!truncated) {
          const remain = maxBytes - (size - buf.length);
          if (remain > 0) chunks.push(buf.subarray(0, remain));
        }
        truncated = true;
      }
    });
    child.stderr.on('data', (buf) => {
      stderr += buf.toString('utf8');
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      stderr += String(err && err.message ? err.message : err);
      finish(-1);
    });
    child.on('close', (code) => finish(code == null ? -1 : code));
  });
}

/* ── 探测 ────────────────────────────────────────────────────────────────── */

/** 把 ffprobe JSON 解析成精简 MediaProbe；失败返回 null */
function parseProbeJson(json) {
  if (!json || typeof json !== 'object') return null;
  const fmt = json.format || {};
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1));
  const audio = streams.find((s) => s.codec_type === 'audio');
  let duration = Number.parseFloat(fmt.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    const fromStream = streams
      .map((s) => Number.parseFloat(s.duration))
      .filter((n) => Number.isFinite(n) && n > 0);
    duration = fromStream.length ? Math.max(...fromStream) : 0;
  }
  const subtitles = streams
    .filter((s) => s.codec_type === 'subtitle')
    .map((s) => {
      const tags = s.tags || {};
      const codec = String(s.codec_name || '').toLowerCase();
      return {
        index: Number(s.index),
        codec,
        lang: tags.language || tags.LANGUAGE || undefined,
        title: tags.title || tags.TITLE || undefined,
        text: TEXT_SUB_CODECS.has(codec),
        isDefault: Boolean(s.disposition && s.disposition.default === 1),
      };
    });
  return {
    duration: Math.round(duration * 1000) / 1000,
    container: String(fmt.format_name || ''),
    videoCodec: video ? String(video.codec_name || '') : '',
    width: video && Number.isFinite(Number(video.width)) ? Number(video.width) : undefined,
    height: video && Number.isFinite(Number(video.height)) ? Number(video.height) : undefined,
    audioCodec: audio ? String(audio.codec_name || '') : '',
    audioChannels: audio && Number.isFinite(Number(audio.channels)) ? Number(audio.channels) : undefined,
    hasAudio: Boolean(audio),
    subtitles,
  };
}

async function probeFile(ffprobePath, filePath) {
  const r = await runCapture(
    ffprobePath,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeoutMs: 20000, maxBytes: MAX_PROBE_BYTES },
  );
  if (r.timedOut) return { ok: false, error: '探测视频超时' };
  if (r.code !== 0) return { ok: false, error: r.stderr.trim() || '无法识别的媒体文件' };
  let json;
  try {
    json = JSON.parse(r.stdout.toString('utf8'));
  } catch {
    return { ok: false, error: '探测结果解析失败' };
  }
  const probe = parseProbeJson(json);
  if (!probe) return { ok: false, error: '探测结果为空' };
  if (!probe.videoCodec) return { ok: true, probe };
  return { ok: true, probe };
}

/* ── 播放决策（与 src/lib/playbackPlan.ts 保持同一规则） ─────────────────── */

const MP4_EXTS = new Set(['mp4', 'm4v', 'mov']);
const WEBM_EXTS = new Set(['webm']);

function containerFamily(fileName, container) {
  const m = /\.([a-z0-9]+)$/i.exec(String(fileName || '').trim());
  const ext = m ? m[1].toLowerCase() : '';
  if (MP4_EXTS.has(ext)) return 'mp4';
  if (WEBM_EXTS.has(ext)) return 'webm';
  if (ext) return 'other';
  const tokens = String(container || '').toLowerCase().split(',').map((t) => t.trim());
  if (tokens.includes('webm') && !tokens.includes('matroska')) return 'webm';
  if (tokens.some((t) => ['mp4', 'mov', 'm4a', '3gp', '3g2', 'mj2'].includes(t))) return 'mp4';
  return 'other';
}

function decidePlayback(probe, fileName) {
  const v = String((probe && probe.videoCodec) || '').toLowerCase();
  const a = String((probe && probe.audioCodec) || '').toLowerCase();
  // 纯音频（无视频流）：直接播放原文件（mp3 / m4a / aac / wav / flac / ogg 等 Chromium 自带解码）
  if (!v) return probe && probe.hasAudio ? 'direct' : 'transcode';
  const fam = containerFamily(fileName, probe.container);
  if (fam === 'mp4' || fam === 'webm') {
    const vOk = fam === 'mp4' ? ['h264', 'vp9', 'av1'] : ['vp8', 'vp9', 'av1'];
    const aOk = fam === 'mp4' ? ['aac', 'mp3', 'opus'] : ['opus', 'vorbis', 'flac'];
    if (vOk.includes(v) && (!probe.hasAudio || aOk.includes(a))) return 'direct';
  }
  if (v === 'h264' && (!probe.hasAudio || a === 'aac' || a === 'mp3')) return 'remux';
  return 'transcode';
}

/* ── 转码参数 ────────────────────────────────────────────────────────────── */

function buildRemuxArgs(filePath, outPath) {
  return [
    '-nostdin', '-v', 'error', '-y', '-i', filePath,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn',
    '-c', 'copy', '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    '-f', 'mp4', outPath,
  ];
}

function buildTranscodeArgs(filePath, outPath) {
  return [
    '-nostdin', '-v', 'error', '-y', '-i', filePath,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    '-f', 'mp4', outPath,
  ];
}

function formatNameForExt(ext) {
  const map = {
    '.mp4': 'mp4', '.m4v': 'mp4', '.mov': 'mov', '.mkv': 'matroska',
    '.webm': 'webm', '.avi': 'avi', '.flv': 'flv', '.ts': 'mpegts', '.mpg': 'mpeg', '.mpeg': 'mpeg',
    '.wmv': 'asf', '.ogv': 'ogg',
  };
  return map[ext] || 'mp4';
}

/* ── 内嵌字幕提取 ────────────────────────────────────────────────────────── */

async function extractSubtitle(ffmpegPath, filePath, streamIndex) {
  const idx = Number(streamIndex);
  if (!Number.isInteger(idx) || idx < 0) return { ok: false, error: '字幕轨序号无效' };
  const r = await runCapture(
    ffmpegPath,
    ['-nostdin', '-v', 'error', '-i', filePath, '-map', `0:${idx}`, '-f', 'srt', '-'],
    { timeoutMs: 60000, maxBytes: MAX_SUBTITLE_BYTES },
  );
  if (r.timedOut) return { ok: false, error: '提取字幕超时' };
  if (r.code !== 0) return { ok: false, error: r.stderr.trim() || '提取字幕失败（可能不是文字字幕轨）' };
  if (r.truncated) return { ok: false, error: '字幕过大（上限 5MB）' };
  const content = r.stdout.toString('utf8').replace(/^\uFEFF/, '');
  if (!content.trim()) return { ok: false, error: '这条字幕轨是空的' };
  return { ok: true, content };
}

/* ── 转码任务管理器 ──────────────────────────────────────────────────────── */

class MediaJobManager {
  /**
   * @param {object} opts
   * @param {string} opts.ffmpeg
   * @param {string} opts.ffprobe
   * @param {string} opts.cacheDir
   * @param {string} opts.origin      // app://englishmate
   * @param {(filePath:string)=>string} opts.registerPath // 登记 token 并返回 token
   * @param {(ev:object)=>void} [opts.onEvent]
   */
  constructor(opts) {
    this.ffmpeg = opts.ffmpeg;
    this.ffprobe = opts.ffprobe;
    this.cacheDir = opts.cacheDir;
    this.origin = opts.origin;
    this.registerPath = opts.registerPath;
    this.onEvent = opts.onEvent || (() => {});
    this.jobs = new Map();       // jobId -> job
    this.queue = [];             // 待执行的 jobId
    this.active = null;          // 当前执行的 job
    this.byKey = new Map();      // cacheKey -> jobId（运行中/排队中去重）
    this.seq = 0;
    this.disposed = false;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    } catch {
      /* 目录创建失败时 ensurePlayable 会报错 */
    }
  }

  cacheKeyFor(filePath) {
    const abs = path.resolve(filePath);
    const stat = fs.statSync(abs);
    return crypto
      .createHash('sha1')
      .update(`${abs}|${stat.size}|${stat.mtimeMs}|${CACHE_PROFILE}`)
      .digest('hex')
      .slice(0, 24);
  }

  emit(job, extra) {
    try {
      this.onEvent({
        jobId: job.id,
        cacheKey: job.cacheKey,
        state: job.state,
        progress: job.progress,
        speed: job.speed,
        ...extra,
      });
    } catch {
      /* 推送失败不影响任务 */
    }
  }

  urlForFile(filePath) {
    const token = this.registerPath(filePath);
    return `${this.origin}/__media__/${token}`;
  }

  /** 生成可播放副本（或直接返回 direct / 命中缓存 / 运行中任务） */
  async ensurePlayable(filePath, fileName) {
    try {
      const abs = path.resolve(String(filePath || ''));
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return { ok: false, error: '文件不存在' };
      const pr = await probeFile(this.ffprobe, abs);
      if (!pr.ok) return { ok: false, error: pr.error };
      const mode = decidePlayback(pr.probe, fileName || path.basename(abs));
      if (mode === 'audio-only') return { ok: true, mode: 'direct', url: this.urlForFile(abs) };
      if (mode === 'direct') {
        return { ok: true, mode, url: this.urlForFile(abs) };
      }
      const cacheKey = this.cacheKeyFor(abs);
      const outPath = path.join(this.cacheDir, `${cacheKey}.mp4`);
      try {
        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
          const now = new Date();
          try { fs.utimesSync(outPath, now, now); } catch { /* ignore */ }
          return { ok: true, mode, url: this.urlForFile(outPath), cacheKey };
        }
      } catch {
        /* 损坏缓存交给后续重建 */
      }
      const runningId = this.byKey.get(cacheKey);
      if (runningId) {
        const j = this.jobs.get(runningId);
        if (j) return { ok: true, mode: j.mode, jobId: j.id, cacheKey };
      }
      this.seq += 1;
      const jobId = `j${this.seq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const job = {
        id: jobId,
        cacheKey,
        mode,
        filePath: abs,
        fileName: fileName || path.basename(abs),
        outPath,
        partPath: `${outPath}.part`,
        progress: 0,
        speed: '',
        state: 'queued',
        url: undefined,
        error: undefined,
        child: null,
        duration: pr.probe.duration || 0,
        stderr: '',
      };
      this.jobs.set(jobId, job);
      this.byKey.set(cacheKey, jobId);
      this.queue.push(jobId);
      this.pump();
      return { ok: true, mode, jobId, cacheKey };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : '准备播放失败' };
    }
  }

  pump() {
    if (this.active || this.disposed) return;
    let job = null;
    while (this.queue.length) {
      const id = this.queue.shift();
      const j = this.jobs.get(id);
      if (j && j.state === 'queued') {
        job = j;
        break;
      }
    }
    if (!job) return;
    this.active = job;
    job.state = 'running';
    job.progress = 0;
    this.emit(job);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    } catch {
      /* 下面 spawn 失败会给出错误 */
    }
    const args = job.mode === 'remux' ? buildRemuxArgs(job.filePath, job.partPath) : buildTranscodeArgs(job.filePath, job.partPath);
    let child;
    try {
      child = spawn(this.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.finishJob(job, false, err && err.message ? err.message : '无法启动 ffmpeg');
      return;
    }
    job.child = child;
    let buffer = '';
    child.stdout.on('data', (buf) => {
      buffer += buf.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        this.handleProgressLine(job, line);
      }
    });
    child.stderr.on('data', (buf) => {
      job.stderr = (job.stderr + buf.toString('utf8')).slice(-4000);
    });
    child.on('error', (err) => {
      this.finishJob(job, false, err && err.message ? err.message : 'ffmpeg 启动失败');
    });
    child.on('close', (code) => {
      if (job.cancelled) {
        this.finishJob(job, false, 'cancelled');
        return;
      }
      if (code === 0) {
        this.finishJob(job, true);
      } else {
        const tail = (job.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
        this.finishJob(job, false, tail || `ffmpeg 退出码 ${code}`);
      }
    });
  }

  handleProgressLine(job, line) {
    if (!line) return;
    if (line.startsWith('out_time_us=')) {
      const us = Number(line.slice('out_time_us='.length));
      if (Number.isFinite(us) && job.duration > 0) {
        const p = Math.max(0, Math.min(0.999, us / 1e6 / job.duration));
        // 只在明显变化时推送，避免刷爆 IPC
        if (p - job.progress >= 0.005) {
          job.progress = p;
          this.emit(job);
        }
      }
    } else if (line.startsWith('speed=')) {
      job.speed = line.slice('speed='.length).trim();
    } else if (line === 'progress=end') {
      job.progress = 0.999;
      this.emit(job);
    }
  }

  finishJob(job, ok, error) {
    if (job.finished) return;
    job.finished = true;
    job.child = null;
    this.byKey.delete(job.cacheKey);
    if (this.active === job) this.active = null;
    const cleanupPart = () => {
      try { fs.unlinkSync(job.partPath); } catch { /* ignore */ }
    };
    if (ok) {
      try {
        fs.renameSync(job.partPath, job.outPath);
        job.state = 'done';
        job.progress = 1;
        job.url = this.urlForFile(job.outPath);
        this.emit(job, { url: job.url });
        this.enforceLimit();
      } catch (err) {
        cleanupPart();
        job.state = 'error';
        job.error = err && err.message ? err.message : '保存转码文件失败';
        this.emit(job, { error: job.error });
      }
    } else if (error === 'cancelled') {
      cleanupPart();
      job.state = 'cancelled';
      job.error = undefined;
      this.emit(job);
    } else {
      cleanupPart();
      job.state = 'error';
      job.error = error || '转码失败';
      this.emit(job, { error: job.error });
    }
    // 任务结束：从 jobs 里保留最终状态供 status 查询；30 分钟后清理记录
    const jobId = job.id;
    setTimeout(() => {
      if (!this.jobs.get(jobId)?.child) this.jobs.delete(jobId);
    }, 30 * 60 * 1000).unref?.();
    this.pump();
  }

  cancel(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) return { ok: false, error: '任务不存在' };
    if (job.finished) return { ok: true };
    job.cancelled = true;
    if (job.state === 'queued') {
      job.finished = true;
      job.state = 'cancelled';
      this.byKey.delete(job.cacheKey);
      this.emit(job);
      return { ok: true };
    }
    if (job.child) {
      try { job.child.kill(); } catch { /* 等 close 事件收尾 */ }
      return { ok: true };
    }
    this.finishJob(job, false, 'cancelled');
    return { ok: true };
  }

  status(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) return null;
    return {
      jobId: job.id,
      cacheKey: job.cacheKey,
      state: job.state,
      progress: job.progress,
      speed: job.speed,
      url: job.url,
      error: job.error,
      mode: job.mode,
    };
  }

  cacheInfo() {
    let bytes = 0;
    let files = 0;
    try {
      for (const name of fs.readdirSync(this.cacheDir)) {
        if (!name.endsWith('.mp4')) continue;
        try {
          const st = fs.statSync(path.join(this.cacheDir, name));
          if (st.isFile()) {
            bytes += st.size;
            files += 1;
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return { bytes, files };
  }

  enforceLimit() {
    try {
      const entries = fs
        .readdirSync(this.cacheDir)
        .filter((n) => n.endsWith('.mp4'))
        .map((n) => {
          const p = path.join(this.cacheDir, n);
          try {
            const st = fs.statSync(p);
            return { p, size: st.size, mtime: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => a.mtime - b.mtime);
      let total = entries.reduce((s, e) => s + e.size, 0);
      const activeOut = this.active ? this.active.outPath : null;
      for (const e of entries) {
        if (total <= CACHE_LIMIT_BYTES) break;
        if (e.p === activeOut) continue;
        try {
          fs.unlinkSync(e.p);
          total -= e.size;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  clearCache() {
    let removed = 0;
    let bytes = 0;
    const activeOut = this.active ? this.active.outPath : null;
    const activePart = this.active ? this.active.partPath : null;
    try {
      for (const name of fs.readdirSync(this.cacheDir)) {
        const p = path.join(this.cacheDir, name);
        if (p === activeOut || p === activePart) continue;
        if (!name.endsWith('.mp4') && !name.endsWith('.part')) continue;
        try {
          const st = fs.statSync(p);
          if (!st.isFile()) continue;
          fs.unlinkSync(p);
          removed += 1;
          bytes += st.size;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return { ok: true, removed, bytes };
  }

  dispose() {
    this.disposed = true;
    for (const job of this.jobs.values()) {
      if (job.child) {
        job.cancelled = true;
        try { job.child.kill(); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(job.partPath); } catch { /* ignore */ }
    }
    this.queue = [];
  }
}

/** 同目录字幕文件扩展名白名单 */
const SUBTITLE_FILE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

/**
 * 在视频同目录的文件名列表里，找「同名 / 同主语」的字幕文件（纯函数）。
 *
 * 匹配规则：
 *  - 字幕文件名（去扩展名）与视频名完全相同 → 直接采用（常见：单文件双语字幕）
 *  - 否则匹配 `视频名.<语言标记>.<字幕扩展名>`（如 movie.en.srt / movie.zh.srt / movie.chs.ass）
 *    —— 必须带点分隔的语言标记，避免误伤相邻集（EP01 与 EP010）
 *  - 同时命中英文与中文字幕标记时，两条都返回（渲染侧合并成双语）
 *
 * @param {string} videoName 视频文件名（含扩展名）
 * @param {string[]} names 同目录下的文件名列表
 * @returns {string[]} 命中的字幕文件名（按「英文优先、中文其次」排序）
 */
function matchSiblingSubtitles(videoName, names) {
  const videoBase = path.basename(String(videoName || ''), path.extname(String(videoName || ''))).toLowerCase();
  if (!videoBase) return [];
  let exact = null;
  let en = null;
  let zh = null;
  let other = null;
  for (const raw of names) {
    const name = String(raw || '');
    const ext = path.extname(name).toLowerCase();
    if (!SUBTITLE_FILE_EXTS.has(ext)) continue;
    const stem = path.basename(name, path.extname(name)).toLowerCase();
    if (stem === videoBase) {
      if (!exact) exact = name;
      continue;
    }
    if (!stem.startsWith(videoBase + '.')) continue;
    const tag = stem.slice(videoBase.length + 1);
    if (/^(en|eng|english)(\.|$)/.test(tag)) {
      if (!en) en = name;
    } else if (/^(zh|zho|chi|chs|cht|zh-cn|zh-tw|zh-hans|zh-hant|chinese)(\.|$)/.test(tag)) {
      if (!zh) zh = name;
    } else if (!other) {
      other = name;
    }
  }
  if (exact) return [exact];
  if (en && zh) return [en, zh];
  const one = en || zh || other;
  return one ? [one] : [];
}

module.exports = {
  TEXT_SUB_CODECS,
  matchSiblingSubtitles,
  resolveFfmpegPaths,
  parseProbeJson,
  probeFile,
  decidePlayback,
  buildRemuxArgs,
  buildTranscodeArgs,
  formatNameForExt,
  extractSubtitle,
  runCapture,
  MediaJobManager,
};
