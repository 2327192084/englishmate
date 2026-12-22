/**
 * EnglishMate · AI 字幕工具（主进程用，CommonJS）
 *
 * 两条转写路线：
 * 1. 云端：OpenAI 兼容 `/audio/transcriptions`（mp3 → multipart 上传），只需要用户的 Base URL / Key / 模型名；
 * 2. 本机：一键安装 whisper.cpp（whisper-cli.exe + ggml-*.en.bin 模型）到 userData/whisper，离线转写。
 *
 * 这里不直接 require('electron')：网络下载用的 fetch 由 main.cjs 注入（net.fetch，能吃到系统代理），
 * 单测里注入 Node 自带 fetch / 本地 mock 即可。所有会阻塞的函数都接受 AbortSignal 以便取消。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

/** whisper.cpp 官方预编译构建（tag b5907）：Windows x64 CPU 通用版，约 9MB */
const WHISPER_ENGINE_VERSION = 'b5907';
const WHISPER_ENGINE_ZIP = 'whisper-bin-x64.zip';
const WHISPER_ENGINE_URLS = [
  // 国内镜像优先：github.com 直连在很多网络下会挂起，先试镜像，最后再回退直连
  `https://gh-proxy.com/https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_ENGINE_VERSION}/${WHISPER_ENGINE_ZIP}`,
  `https://ghfast.top/https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_ENGINE_VERSION}/${WHISPER_ENGINE_ZIP}`,
  `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_ENGINE_VERSION}/${WHISPER_ENGINE_ZIP}`,
];

/** 本机模型清单（与 src/lib/ai.ts 的 LOCAL_WHISPER_MODELS 保持一致） */
const WHISPER_MODELS = {
  'tiny.en': { fileName: 'ggml-tiny.en.bin', sizeBytes: 77_704_715 },
  'base.en': { fileName: 'ggml-base.en.bin', sizeBytes: 147_951_465 },
  'small.en': { fileName: 'ggml-small.en.bin', sizeBytes: 487_601_967 },
};

function modelUrls(fileName) {
  return [
    `https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${fileName}`,
    `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${fileName}`,
  ];
}

/** 云端转写单文件上限（OpenAI whisper-1 官方 25MB，留一点余量） */
const MAX_CLOUD_BYTES = 24 * 1024 * 1024;

function abortError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

function isAborted(signal) {
  return Boolean(signal && signal.aborted);
}

function throwIfAborted(signal) {
  if (isAborted(signal)) throw abortError();
}

function makeAbortError() {
  return abortError();
}

function whisperPaths(dir) {
  const root = path.resolve(dir);
  return {
    root,
    binDir: path.join(root, 'bin'),
    modelsDir: path.join(root, 'models'),
    tmpDir: path.join(root, 'tmp'),
    manifest: path.join(root, 'manifest.json'),
    cli: path.join(root, 'bin', 'whisper-cli.exe'),
  };
}

async function readManifest(p) {
  try {
    const raw = await fsp.readFile(p.manifest, 'utf-8');
    const m = JSON.parse(raw);
    if (m && typeof m === 'object') return m;
  } catch {
    /* 未安装或文件损坏 */
  }
  return null;
}

/**
 * 查询本机 Whisper 安装状态。
 * 返回 { ok, installed, engine, model, modelFile, models: {id: {installed, sizeBytes}}, dir }
 */
async function whisperStatus(dir) {
  const p = whisperPaths(dir);
  const manifest = await readManifest(p);
  const engine = await exists(p.cli);
  const models = {};
  for (const [id, meta] of Object.entries(WHISPER_MODELS)) {
    const file = path.join(p.modelsDir, meta.fileName);
    let size = 0;
    try {
      size = (await fsp.stat(file)).size;
    } catch {
      size = 0;
    }
    // 小于期望的一半视为残包（下载中断留下的 .part 不会命中这里）
    models[id] = { installed: size > meta.sizeBytes * 0.5, sizeBytes: size };
  }
  const currentModel = manifest && typeof manifest.model === 'string' && WHISPER_MODELS[manifest.model]
    ? manifest.model
    : null;
  const modelFile = currentModel ? WHISPER_MODELS[currentModel].fileName : null;
  const modelOk = Boolean(currentModel && modelFile && models[currentModel] && models[currentModel].installed);
  return {
    ok: true,
    installed: Boolean(engine && modelOk),
    engine,
    model: currentModel,
    modelFile,
    models,
    dir: p.root,
  };
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/* ---------- 下载（支持多个镜像源 + 进度 + 取消） ---------- */

async function downloadToFile(fetchImpl, url, destPath, opts = {}) {
  const { onProgress, signal, expectedSize } = opts;
  throwIfAborted(signal);
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有可用的网络下载能力');
  // 组合外层取消信号 + 超时看门狗（20 秒连不上 / 30 秒收不到数据就切下一个镜像）
  const inner = new AbortController();
  let timedOut = false;
  let stalled = false;
  const onOuterAbort = () => inner.abort();
  if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  };
  let timer = setTimeout(() => {
    timedOut = true;
    inner.abort();
  }, 20000);
  let res;
  try {
    res = await fetchFn(url, { redirect: 'follow', signal: inner.signal, headers: { 'User-Agent': 'EnglishMate/1.0' } });
  } catch (err) {
    clearTimeout(timer);
    cleanup();
    if (isAborted(signal) || (err && err.name === 'AbortError' && !timedOut)) throw abortError();
    if (timedOut) throw new Error('下载超时（连接服务器超过 20 秒没有响应）');
    throw new Error(`下载失败：${err && err.message ? err.message : String(err)}`);
  }
  clearTimeout(timer);
  if (!res || !res.ok || !res.body) {
    cleanup();
    const status = res ? res.status : 0;
    const e = new Error(`下载失败（HTTP ${status}）`);
    e.httpStatus = status;
    throw e;
  }
  const lenHeader = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
  const total = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : Number(expectedSize) || 0;
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const out = fs.createWriteStream(partPath);
  const reader = res.body.getReader ? res.body.getReader() : null;
  if (!reader) {
    out.destroy();
    cleanup();
    throw new Error('下载失败：响应不支持流式读取');
  }
  let loaded = 0;
  let lastTick = 0;
  const report = (force) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastTick < 150) return;
    lastTick = now;
    const percent = total > 0 ? Math.min(100, (loaded / total) * 100) : undefined;
    onProgress({ loaded, total, percent });
  };
  const resetWatchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      try {
        inner.abort();
      } catch {
        /* ignore */
      }
    }, 30000);
  };
  resetWatchdog();
  try {
    for (;;) {
      if (isAborted(signal)) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      resetWatchdog();
      if (value && value.byteLength) {
        loaded += value.byteLength;
        if (!out.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onError);
              resolve();
            };
            const onError = (e) => {
              out.off('drain', onDrain);
              reject(e);
            };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
        report(false);
      }
    }
    await new Promise((resolve, reject) => {
      out.end(() => resolve());
      out.once('error', reject);
    });
    report(true);
    await fsp.rename(partPath, destPath);
    return { bytes: loaded, total };
  } catch (err) {
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    try {
      await fsp.rm(partPath, { force: true });
    } catch {
      /* ignore */
    }
    if (isAborted(signal) || (err && err.name === 'AbortError' && !stalled)) throw abortError();
    if (stalled) throw new Error('下载中断（超过 30 秒没有收到数据）');
    throw err;
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

async function downloadFromUrls(fetchImpl, urls, destPath, opts = {}) {
  const errors = [];
  for (let i = 0; i < urls.length; i++) {
    throwIfAborted(opts.signal);
    try {
      return await downloadToFile(fetchImpl, urls[i], destPath, {
        ...opts,
        onProgress: opts.onProgress
          ? (p) => opts.onProgress({ ...p, mirror: i, mirrors: urls.length, url: urls[i] })
          : undefined,
      });
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'ABORTED')) throw err;
      errors.push(err && err.message ? err.message : String(err));
    }
  }
  throw new Error(`全部下载源都失败了：${errors.join('；')}`);
}

/* ---------- 极简 ZIP 解包（只取 whisper-cli.exe 与 *.dll，纯 Node 实现） ---------- */

/**
 * 解压 zip 到 destDir（扁平化，只取 whisper-cli.exe 和 .dll）。
 * 不依赖系统 tar / PowerShell；忽略目录条目，防路径穿越。
 * 返回 { files: string[] }。
 */
async function unzipWhisperBin(zipPath, destDir) {
  const buf = await fsp.readFile(zipPath);
  // 找 End of Central Directory（0x06054b50），从尾部往前 64KB 内
  const minPos = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Whisper 引擎压缩包损坏（找不到 ZIP 结尾）');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  await fsp.mkdir(destDir, { recursive: true });
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('Whisper 引擎压缩包目录损坏');
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    offset += 46 + nameLen + extraLen + commentLen;
    const base = name.split('/').pop() || '';
    const wanted = /^whisper-cli\.exe$/i.test(base) || /\.dll$/i.test(base);
    if (!wanted || name.endsWith('/')) continue;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('Whisper 引擎压缩包文件头损坏');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    let out;
    if (method === 0) out = data;
    else if (method === 8) out = zlib.inflateRawSync(data);
    else throw new Error(`Whisper 引擎压缩包使用了不支持的压缩方式（${method}）`);
    const safeBase = base.replace(/[\\/:*?"<>|]/g, '_');
    await fsp.writeFile(path.join(destDir, safeBase), out);
    files.push(safeBase);
  }
  if (!files.some((f) => /^whisper-cli\.exe$/i.test(f))) {
    throw new Error('Whisper 引擎压缩包里没有 whisper-cli.exe');
  }
  return { files };
}

/* ---------- 一键安装 Whisper 引擎 + 模型 ---------- */

/**
 * 安装/补齐本机 Whisper。
 * @param {object} opts { fetchImpl, dir, model, onProgress?, signal?, engineUrls?, modelUrls? }
 *   engineUrls / modelUrls 主要给单测与本机镜像用；线上默认走 GitHub 多镜像 + hf-mirror。
 *   onProgress({ stage: 'download-engine'|'download-model', percent?, loaded?, total? })
 */
async function installWhisper(opts = {}) {
  const { fetchImpl, dir, model, onProgress, signal } = opts;
  const engineUrls = Array.isArray(opts.engineUrls) && opts.engineUrls.length ? opts.engineUrls : WHISPER_ENGINE_URLS;
  if (!WHISPER_MODELS[model]) throw new Error(`不支持的 Whisper 模型：${model}`);
  const p = whisperPaths(dir);
  await fsp.mkdir(p.binDir, { recursive: true });
  await fsp.mkdir(p.modelsDir, { recursive: true });
  await fsp.mkdir(p.tmpDir, { recursive: true });
  const emit = (ev) => {
    try {
      if (typeof onProgress === 'function') onProgress(ev);
    } catch {
      /* 忽略回调异常 */
    }
  };

  const manifest = (await readManifest(p)) || {};
  const engineOk = (await exists(p.cli)) && manifest.engineVersion === WHISPER_ENGINE_VERSION;
  if (!engineOk) {
    emit({ stage: 'download-engine', percent: 0 });
    const zipPath = path.join(p.tmpDir, WHISPER_ENGINE_ZIP);
    await downloadFromUrls(fetchImpl, engineUrls, zipPath, {
      signal,
      onProgress: (pr) => emit({ stage: 'download-engine', percent: pr.percent, loaded: pr.loaded, total: pr.total }),
    });
    throwIfAborted(signal);
    emit({ stage: 'download-engine', percent: 100 });
    // 解压到临时目录再整体换入，避免半成品 bin 目录
    const staging = path.join(p.tmpDir, 'bin-staging');
    await fsp.rm(staging, { recursive: true, force: true });
    await unzipWhisperBin(zipPath, staging);
    const staged = await fsp.readdir(staging);
    await fsp.rm(p.binDir, { recursive: true, force: true });
    await fsp.mkdir(p.binDir, { recursive: true });
    for (const f of staged) {
      await fsp.rename(path.join(staging, f), path.join(p.binDir, f));
    }
    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.rm(zipPath, { force: true });
  }

  const modelMeta = WHISPER_MODELS[model];
  const modelPath = path.join(p.modelsDir, modelMeta.fileName);
  const statusBefore = await whisperStatus(dir);
  const modelInstalled = statusBefore.models[model] && statusBefore.models[model].installed;
  if (!modelInstalled) {
    emit({ stage: 'download-model', percent: 0 });
    const urls = Array.isArray(opts.modelUrls) && opts.modelUrls.length ? opts.modelUrls : modelUrls(modelMeta.fileName);
    await downloadFromUrls(fetchImpl, urls, modelPath, {
      signal,
      expectedSize: modelMeta.sizeBytes,
      onProgress: (pr) => emit({ stage: 'download-model', percent: pr.percent, loaded: pr.loaded, total: pr.total }),
    });
    throwIfAborted(signal);
    const st = await fsp.stat(modelPath).catch(() => null);
    if (!st || st.size < modelMeta.sizeBytes * 0.5) {
      await fsp.rm(modelPath, { force: true });
      throw new Error('Whisper 模型下载不完整，请重试');
    }
    emit({ stage: 'download-model', percent: 100 });
  }

  const nextManifest = {
    engineVersion: WHISPER_ENGINE_VERSION,
    model,
    installedAt: Date.now(),
  };
  await fsp.writeFile(p.manifest, JSON.stringify(nextManifest, null, 2), 'utf-8');
  const status = await whisperStatus(dir);
  if (!status.installed) throw new Error('Whisper 安装后校验失败（缺少 whisper-cli.exe 或模型文件）');
  emit({ stage: 'done', percent: 100 });
  return status;
}

/* ---------- 子进程辅助（ffmpeg / whisper-cli） ---------- */

function runProcess(cmd, args, opts = {}) {
  const { onStderrLine, onStdoutLine, signal } = opts;
  return new Promise((resolve, reject) => {
    if (isAborted(signal)) return reject(abortError());
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return reject(new Error(`无法启动 ${path.basename(cmd)}：${err.message}`));
    }
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      if (onStdoutLine) {
        outBuf += s;
        const lines = outBuf.split(/\r?\n|\r/);
        outBuf = lines.pop() || '';
        for (const line of lines) onStdoutLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      if (onStderrLine) {
        errBuf += s;
        const lines = errBuf.split(/\r?\n|\r/);
        errBuf = lines.pop() || '';
        for (const line of lines) onStderrLine(line);
      }
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`无法启动 ${path.basename(cmd)}：${err.message}`));
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (errBuf && onStderrLine) onStderrLine(errBuf);
      if (isAborted(signal)) return reject(abortError());
      resolve({ code, stdout, stderr });
    });
  });
}

async function extractWav(ffmpeg, inputPath, outWav, opts = {}) {
  const { signal } = opts;
  const res = await runProcess(
    ffmpeg,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outWav],
    { signal },
  );
  if (res.code !== 0) {
    throw new Error(`音频提取失败（ffmpeg 退出码 ${res.code}）：${(res.stderr || '').trim().slice(-300) || '未知错误'}`);
  }
  const st = await fsp.stat(outWav).catch(() => null);
  if (!st || st.size < 1024) throw new Error('音频提取失败：输出为空（文件可能没有音轨）');
}

async function compressForCloud(ffmpeg, inputPath, outMp3, opts = {}) {
  const { signal } = opts;
  const res = await runProcess(
    ffmpeg,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-c:a', 'libmp3lame', outMp3],
    { signal },
  );
  if (res.code !== 0) {
    throw new Error(`音频压缩失败（ffmpeg 退出码 ${res.code}）：${(res.stderr || '').trim().slice(-300) || '未知错误'}`);
  }
}

/* ---------- 输入来源解析（本地路径 / 远程 URL 先下载到临时文件） ---------- */

async function resolveInput(fetchImpl, source, tmpDir, opts = {}) {
  if (!source || typeof source !== 'object') throw new Error('缺少音频来源');
  if (source.filePath) {
    const p = path.resolve(String(source.filePath));
    const st = await fsp.stat(p).catch(() => null);
    if (!st || !st.isFile()) throw new Error('找不到媒体文件（可能已被移动或删除）');
    return { path: p, cleanup: async () => {} };
  }
  if (source.url) {
    const raw = String(source.url);
    if (!/^https?:\/\//i.test(raw)) throw new Error('远程音频地址必须是 http/https');
    const dest = path.join(tmpDir, 'source.bin');
    await downloadFromUrls(fetchImpl, [raw], dest, {
      signal: opts.signal,
      onProgress: (pr) => {
        if (typeof opts.onProgress === 'function') {
          opts.onProgress({ stage: 'download', percent: pr.percent, loaded: pr.loaded, total: pr.total });
        }
      },
    });
    return { path: dest, cleanup: async () => fsp.rm(dest, { force: true }) };
  }
  throw new Error('缺少音频来源');
}

/* ---------- 本机 Whisper 转写 ---------- */

const WHISPER_PROGRESS_RE = /progress\s*=\s*(\d+)\s*%/i;

/**
 * 本机 Whisper 转写。
 * @param {object} opts { ffmpeg, dir, inputPath, language?, threads?, onProgress?, signal? }
 * @returns {Promise<{ok:true, data:object, model:string, route:'local'}>}
 */
async function transcribeLocal(opts = {}) {
  const { ffmpeg, dir, inputPath, language, onProgress, signal } = opts;
  const status = await whisperStatus(dir);
  if (!status.installed) throw new Error('本机 Whisper 尚未安装，请先点「一键安装 Whisper」');
  const p = whisperPaths(dir);
  const modelId = status.model;
  const modelPath = path.join(p.modelsDir, WHISPER_MODELS[modelId].fileName);
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'englishmate-ai-'));
  const emit = (ev) => {
    try {
      if (typeof onProgress === 'function') onProgress(ev);
    } catch {
      /* ignore */
    }
  };
  try {
    const wav = path.join(work, 'audio.wav');
    emit({ stage: 'extract', percent: 0 });
    throwIfAborted(signal);
    await extractWav(ffmpeg, inputPath, wav, { signal });
    emit({ stage: 'extract', percent: 100 });
    throwIfAborted(signal);

    const outBase = path.join(work, 'transcript');
    const threads = String(Math.max(2, Math.min(8, (opts.threads || os.cpus().length - 1) || 4)));
    const args = [
      '-m', modelPath,
      '-f', wav,
      '-l', language && /^[a-z]{2}$/i.test(language) ? language.toLowerCase() : 'auto',
      '-t', threads,
      '-oj',
      '-of', outBase,
      '-pp',
    ];
    emit({ stage: 'transcribe', percent: 0 });
    let lastPct = 0;
    const res = await runProcess(p.cli, args, {
      signal,
      onStderrLine: (line) => {
        const m = WHISPER_PROGRESS_RE.exec(line);
        if (m) {
          const pct = Math.max(0, Math.min(100, Number(m[1])));
          if (pct !== lastPct) {
            lastPct = pct;
            emit({ stage: 'transcribe', percent: pct });
          }
        }
      },
    });
    if (res.code !== 0) {
      const tail = (res.stderr || '').trim().slice(-400);
      throw new Error(`Whisper 转写失败（退出码 ${res.code}）：${tail || '未知错误'}`);
    }
    const jsonPath = `${outBase}.json`;
    let raw;
    try {
      raw = await fsp.readFile(jsonPath, 'utf-8');
    } catch {
      throw new Error('Whisper 没有产出转写结果文件（可能模型文件不完整）');
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('Whisper 转写结果不是合法的 JSON');
    }
    emit({ stage: 'done', percent: 100 });
    return { ok: true, data, model: modelId, route: 'local' };
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/* ---------- 云端 OpenAI 兼容转写 ---------- */

function buildCloudFormData(fileBuffer, fileName, mime, model, language) {
  const fd = new FormData();
  fd.append('file', new Blob([fileBuffer], { type: mime }), fileName);
  fd.append('model', model);
  fd.append('response_format', 'verbose_json');
  if (language) fd.append('language', language);
  return fd;
}

/**
 * 云端转写：ffmpeg 压成 16k 单声道 mp3 → POST {baseUrl}/audio/transcriptions。
 * 成功返回 { ok:true, data, model, route:'cloud' }；
 * HTTP 错误抛出的 Error 带 status / detail 字段（由渲染层翻译成中文提示）。
 */
async function transcribeCloud(opts = {}) {
  const { ffmpeg, inputPath, baseUrl, apiKey, model, language, duration, onProgress, signal, fetchImpl } = opts;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有可用的网络请求能力');
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/audio\/transcriptions$/i, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('云端 Base URL 需要以 http:// 或 https:// 开头');
  if (!apiKey || !String(apiKey).trim()) throw new Error('请先填写云端 API Key');
  if (!model || !String(model).trim()) throw new Error('请先填写转写模型名');
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'englishmate-ai-'));
  const emit = (ev) => {
    try {
      if (typeof onProgress === 'function') onProgress(ev);
    } catch {
      /* ignore */
    }
  };
  try {
    const mp3 = path.join(work, 'audio.mp3');
    emit({ stage: 'compress', percent: 0 });
    throwIfAborted(signal);
    await compressForCloud(ffmpeg, inputPath, mp3, { signal });
    emit({ stage: 'compress', percent: 100 });
    const st = await fsp.stat(mp3).catch(() => null);
    if (!st || st.size < 256) throw new Error('音频压缩失败：没有可上传的音频内容（文件可能没有音轨）');
    if (st.size > MAX_CLOUD_BYTES) {
      throw new Error('音频压缩后仍超过云端转写上限（约 24MB，对应 1.5 小时以上），请改用本机 Whisper 转写');
    }
    throwIfAborted(signal);
    const buf = await fsp.readFile(mp3);
    const fd = buildCloudFormData(buf, 'audio.mp3', 'audio/mpeg', String(model).trim(), language);
    emit({ stage: 'upload', percent: 0 });
    // 自己组合取消信号 + 超时（10 分钟），不依赖 AbortSignal.any
    const ctrl = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 10 * 60 * 1000);
    let res;
    try {
      res = await fetchFn(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${String(apiKey).trim()}` },
        body: fd,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (isAborted(signal)) throw abortError();
      if (timedOut) throw new Error('云端转写超时（10 分钟），请稍后重试或改用本机 Whisper');
      throw new Error(`网络请求失败：${err && err.message ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const text = await res.text();
        try {
          const j = JSON.parse(text);
          detail = (j && ((j.error && j.error.message) || j.message)) || text;
        } catch {
          detail = text;
        }
      } catch {
        /* ignore */
      }
      const err = new Error(`HTTP ${res.status}`);
      err.httpStatus = res.status;
      err.detail = String(detail || '').slice(0, 300);
      throw err;
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error('云端返回的不是合法 JSON（可能 Base URL 指到了网页而不是 API）');
    }
    emit({ stage: 'done', percent: 100 });
    return { ok: true, data, model: String(model).trim(), route: 'cloud' };
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/** 构造一段 0.5 秒 16k 单声道静音 WAV（测试连接用，不落盘） */
function makeTestWav(seconds = 0.5, sampleRate = 16000) {
  const samples = Math.round(seconds * sampleRate);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/**
 * 测试云端连接：用一段 0.5 秒静音 WAV 发一个最小转写请求。
 * 成功返回 { ok:true, latencyMs, text? }；HTTP 错误抛带 httpStatus / detail 的 Error。
 */
async function testCloud(opts = {}) {
  const { baseUrl, apiKey, model, language, fetchImpl, timeoutMs } = opts;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有可用的网络请求能力');
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/audio\/transcriptions$/i, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('云端 Base URL 需要以 http:// 或 https:// 开头');
  if (!apiKey || !String(apiKey).trim()) throw new Error('请先填写云端 API Key');
  if (!model || !String(model).trim()) throw new Error('请先填写转写模型名');
  const fd = new FormData();
  fd.append('file', new Blob([makeTestWav()], { type: 'audio/wav' }), 'test.wav');
  fd.append('model', String(model).trim());
  if (language) fd.append('language', language);
  const ctrl = new AbortController();
  const limitMs = Math.max(2000, Number(timeoutMs) || 20000);
  const timer = setTimeout(() => ctrl.abort(), limitMs);
  const started = Date.now();
  let res;
  try {
    res = await fetchFn(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${String(apiKey).trim()}` },
      body: fd,
      signal: ctrl.signal,
    });
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new Error(`连接超时（${Math.round(limitMs / 1000)} 秒没有响应），请检查 Base URL 或网络`);
    }
    throw new Error(`网络请求失败：${err && err.message ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
  const latencyMs = Date.now() - started;
  if (!res.ok) {
    let detail = '';
    try {
      const text = await res.text();
      try {
        const j = JSON.parse(text);
        detail = (j && ((j.error && j.error.message) || j.message)) || text;
      } catch {
        detail = text;
      }
    } catch {
      /* ignore */
    }
    const err = new Error(`HTTP ${res.status}`);
    err.httpStatus = res.status;
    err.detail = String(detail || '').slice(0, 300);
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 个别服务对静音返回空响应也算连通 */
  }
  return {
    ok: true,
    latencyMs,
    text: data && typeof data.text === 'string' ? data.text : '',
    model: String(model).trim(),
  };
}

/* ---------- 文本助手（聊天模型：辅助在线获取字幕） ---------- */

function normalizeChatBase(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('文本助手 Base URL 需要以 http:// 或 https:// 开头');
  return base;
}

async function readErrorDetail(res) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      detail = (j && ((j.error && j.error.message) || j.message)) || text;
    } catch {
      detail = text;
    }
  } catch {
    /* ignore */
  }
  return String(detail || '').slice(0, 300);
}

/**
 * 发一次 Chat Completions 请求（OpenAI 兼容 POST {baseUrl}/chat/completions）。
 * 成功返回 { ok:true, content, model, usage? }；HTTP 错误抛带 httpStatus / detail 的 Error。
 */
async function chat(opts = {}) {
  const { baseUrl, apiKey, model, messages, maxTokens, temperature, timeoutMs, fetchImpl, signal } = opts;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有可用的网络请求能力');
  const base = normalizeChatBase(baseUrl);
  if (!apiKey || !String(apiKey).trim()) throw new Error('请先填写文本助手的 API Key');
  if (!model || !String(model).trim()) throw new Error('请先填写文本助手模型名');
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('缺少对话内容');
  const ctrl = new AbortController();
  let timedOut = false;
  let onOuterAbort = null;
  if (signal) {
    onOuterAbort = () => ctrl.abort();
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const limitMs = Math.max(5000, Number(timeoutMs) || 90000);
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, limitMs);
  let res;
  try {
    res = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(apiKey).trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: String(model).trim(),
        messages,
        temperature: typeof temperature === 'number' ? temperature : 0,
        max_tokens: Math.max(64, Number(maxTokens) || 2400),
        stream: false,
      }),
      signal: ctrl.signal,
    });
  } catch (err) {
    if (signal && signal.aborted) throw abortError();
    if (timedOut) throw new Error(`AI 助手响应超时（${Math.round(limitMs / 1000)} 秒没有返回），请稍后重试或换一个模型`);
    throw new Error(`网络请求失败：${err && err.message ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
    if (signal && onOuterAbort) signal.removeEventListener('abort', onOuterAbort);
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.httpStatus = res.status;
    err.detail = await readErrorDetail(res);
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('AI 助手返回的不是合法 JSON（可能 Base URL 指到了网页而不是 API）');
  }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const msg = choice && choice.message ? choice.message : null;
  let content = '';
  if (msg) {
    if (typeof msg.content === 'string') content = msg.content;
    else if (Array.isArray(msg.content)) {
      content = msg.content
        .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
  }
  if (!String(content || '').trim()) throw new Error('AI 助手返回了空内容，请换一个模型或稍后重试');
  return { ok: true, content: String(content), model: String(model).trim(), usage: data && data.usage ? data.usage : undefined };
}

/**
 * 测试文本助手连接：先 GET {baseUrl}/models 校验 Key；若该服务不提供 /models（404/405），
 * 退化为发一次 max_tokens=1 的最小对话请求。成功返回 { ok:true, latencyMs, mode }。
 */
async function testChat(opts = {}) {
  const { baseUrl, apiKey, model, fetchImpl, timeoutMs } = opts;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有可用的网络请求能力');
  const base = normalizeChatBase(baseUrl);
  if (!apiKey || !String(apiKey).trim()) throw new Error('请先填写文本助手的 API Key');
  if (!model || !String(model).trim()) throw new Error('请先填写文本助手模型名');
  const limitMs = Math.max(2000, Number(timeoutMs) || 20000);
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), limitMs);
  const auth = { Authorization: `Bearer ${String(apiKey).trim()}` };
  try {
    let res;
    try {
      res = await fetchFn(`${base}/models`, { method: 'GET', headers: auth, signal: ctrl.signal });
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error(`连接超时（${Math.round(limitMs / 1000)} 秒没有响应），请检查 Base URL 或网络`);
      throw new Error(`网络请求失败：${err && err.message ? err.message : String(err)}`);
    }
    if (res.ok) {
      await res.text().catch(() => '');
      return { ok: true, latencyMs: Date.now() - started, mode: 'models', model: String(model).trim() };
    }
    if (res.status !== 404 && res.status !== 405) {
      const err = new Error(`HTTP ${res.status}`);
      err.httpStatus = res.status;
      err.detail = await readErrorDetail(res);
      throw err;
    }
    // 没有 /models：退化为最小对话
    let res2;
    try {
      res2 = await fetchFn(`${base}/chat/completions`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: String(model).trim(),
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          temperature: 0,
          stream: false,
        }),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error(`连接超时（${Math.round(limitMs / 1000)} 秒没有响应），请检查 Base URL 或网络`);
      throw new Error(`网络请求失败：${err && err.message ? err.message : String(err)}`);
    }
    if (!res2.ok) {
      const err = new Error(`HTTP ${res2.status}`);
      err.httpStatus = res2.status;
      err.detail = await readErrorDetail(res2);
      throw err;
    }
    await res2.text().catch(() => '');
    return { ok: true, latencyMs: Date.now() - started, mode: 'chat', model: String(model).trim() };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  WHISPER_ENGINE_VERSION,
  WHISPER_ENGINE_URLS,
  WHISPER_MODELS,
  MAX_CLOUD_BYTES,
  modelUrls,
  whisperPaths,
  whisperStatus,
  installWhisper,
  downloadToFile,
  downloadFromUrls,
  unzipWhisperBin,
  extractWav,
  compressForCloud,
  resolveInput,
  transcribeLocal,
  transcribeCloud,
  testCloud,
  chat,
  testChat,
  makeAbortError,
};
