/**
 * EnglishMate · Electron 主进程
 *
 * ── 为什么用自定义协议 app:// 而不是直接 loadFile ──────────────────────────
 * 实测：file:// 下 Chromium 的 IndexedDB 会直接返回 `UnknownError`（origin 是 "file://"，
 * 是不透明源，存储被禁用）。而本项目所有学习数据都存在 IndexedDB 里，
 * 用 file:// 打开会卡在"正在加载本地数据…"永不进入。
 *
 * 解决办法是注册一个标准、安全的自定义协议 app://englishmate/，把 dist 目录映射上去。
 * 这样页面有了正常的 origin（app://englishmate），IndexedDB / localStorage /
 * fetch 相对路径全部恢复正常语义，也不需要给 file 协议开特权。
 *
 * 安全边界：
 *  - 只暴露 dist 目录，路径经过规范化校验，不允许 ../ 逃逸
 *  - 渲染进程 nodeIntegration:false + contextIsolation + sandbox
 *  - 外域链接走系统浏览器，窗口内禁止导航
 *  - 权限申请一律拒绝
 */
const { app, BrowserWindow, protocol, shell, ipcMain, Menu, dialog, net } = require('electron');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const mediaTools = require('./media-tools.cjs');
const aiTools = require('./ai-tools.cjs');

const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';
const DEV_URL = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5173';

const SCHEME = 'app';
const APP_HOST = 'englishmate';
const APP_ORIGIN = `${SCHEME}://${APP_HOST}`;
/**
 * dist 目录的位置随运行方式而变：
 *   开发 / 打包进 asar：__dirname 是 electron/ 或 app.asar，dist 在上一级
 *   手工组装的运行目录：__dirname 是 resources/app，dist 就在同级
 * 按实际存在性挑，避免写死导致白屏。
 */
function resolveDistDir() {
  const candidates = [path.join(__dirname, 'dist'), path.join(__dirname, '..', 'dist')];
  for (const d of candidates) {
    if (fs.existsSync(path.join(d, 'index.html'))) return d;
  }
  return candidates[1];
}

const DIST_DIR = resolveDistDir();

/** 必须在 app ready 之前声明为「标准 + 安全」，否则 IDB 和 fetch 不会按正常源处理 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      // 关键：非 http(s) 的标准协议默认拿不到存储配额，
      // 不加这个 IndexedDB 会抛 UnknownError，Dexie 只能反复重试
      allowServiceWorkers: false,
      bypassCSP: false,
    },
  },
]);

/**
 * ── 为什么必须显式指定数据目录 ────────────────────────────────────────────
 * Chromium 把所有站点数据（IndexedDB/localStorage/缓存）放在 userData 下。
 * 实测本机：默认路径 %APPDATA%\Electron 对 Electron 进程返回 EPERM
 * （而 PowerShell / 纯 Node 可写，属该目录被第三方创建并锁住的环境问题），
 * 导致 IndexedDB 抛 UnknownError，页面永远卡在"正在加载本地数据…"。
 *
 * 做法：给应用一个自己的、能确保可写的目录，并按优先级回退。
 * 这样既不依赖那个被锁的目录，也符合"每个应用一份数据"的惯例。
 */
function resolveUserDataDir() {
  const candidates = [];
  // 0) 显式指定（自动验证脚本用：避免与正在运行的正式应用抢单实例锁 / 污染用户数据）
  if (process.env.ENGLISHMATE_USER_DATA) {
    candidates.push(path.resolve(process.env.ENGLISHMATE_USER_DATA));
  }
  // 1) %LOCALAPPDATA%\EnglishMate —— 本机已验证可写（openLearner 就装在这里）
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'EnglishMate'));
  }
  // 2) 标准位置 %APPDATA%\EnglishMate（部分机器上该目录会被第三方锁住）
  try {
    candidates.push(path.join(app.getPath('appData'), 'EnglishMate'));
  } catch {
    /* ignore */
  }
  // 3) 便携模式：exe 同级 data 目录（U 盘 / 受限环境）
  //    注意安装目录可能无写权限，所以排在 LOCALAPPDATA 之后
  candidates.push(path.join(path.dirname(app.getPath('exe')), 'data'));
  // 4) 兜底：临时目录（至少能跑，虽然重启会丢缓存以外的数据）
  candidates.push(path.join(require('node:os').tmpdir(), 'EnglishMate'));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.write-probe');
      fs.writeFileSync(probe, 'x');
      fs.unlinkSync(probe);
      return dir;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

const userDataDir = resolveUserDataDir();
if (userDataDir) {
  app.setPath('userData', userDataDir);
  // 新版 Electron 把缓存单独放在 sessionData，一并指过去
  try {
    app.setPath('sessionData', userDataDir);
  } catch {
    /* 旧版本没有这个路径，忽略 */
  }
}

let mainWindow = null;

function isInternalUrl(url) {
  if (url.startsWith(`${APP_ORIGIN}/`)) return true;
  if (url === APP_ORIGIN) return true;
  if (isDev && url.startsWith(DEV_URL)) return true;
  return false;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8',
};

/* ══════════════════════════════════════════════════════════════════════════
 * 看剧学习：本地视频/字幕访问
 *
 * ── 为什么不能让 <video src="file://..."> 直接读 ──────────────────────────
 * 页面 origin 是 app://englishmate 且 webSecurity 开启，file:// 属于跨源，
 * 和 TTS 音频一样会被静默拦掉。所以复用同一个 app:// 协议，开
 * `/__media__/<token>` 子路径，由主进程把 token 映射回用户选过的绝对路径。
 *
 * ── 为什么用 token 而不是把路径放 URL 里 ─────────────────────────────────
 * URL 里直接拼路径等于把「任意读盘」暴露给页面（以及可能被 devtools 改）。
 * token → 路径的映射只存在主进程内存：只有用户通过系统对话框选过的文件
 * （或从 DB 里恢复的、扩展名合法的旧记录）才会被登记，且会话结束即失效。
 *
 * ── Range 支持 ───────────────────────────────────────────────────────────
 * 拖动进度条 / 跳秒会让 Chromium 发 Range 请求；不支持的话每次都要整段重下，
 * 大视频无法拖动。这里实现单段 Range（206 Partial Content）+ 流式传输，
 * 不把整部电影读进内存。
 */
const mediaTokens = new Map(); // token -> 绝对路径
let mediaTokenSeq = 0;

const MEDIA_EXTENSIONS = new Set([
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi',
  '.flv', '.ts', '.mpg', '.mpeg', '.wmv', '.ogv',
  '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg',
]);
const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const MEDIA_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
};

function registerMediaPath(filePath) {
  const abs = path.resolve(filePath);
  for (const [token, p] of mediaTokens) {
    if (p === abs) return token;
  }
  mediaTokenSeq += 1;
  const token = `m${mediaTokenSeq.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  mediaTokens.set(token, abs);
  return token;
}

/** `/__media__/<token>` → 绝对路径；其它 URL 返回 null */
function resolveMediaPath(requestUrl) {
  const { pathname } = new URL(requestUrl);
  if (!pathname.startsWith('/__media__/')) return null;
  const token = decodeURIComponent(pathname.slice('/__media__/'.length));
  if (!token || token.includes('/')) return null;
  return mediaTokens.get(token) ?? null;
}

/**
 * 流媒体（RSS 播客 / 电台）：`app://englishmate/__remote__/<token>` 由主进程代理远程媒体。
 *
 * 为什么不在渲染层直接 `<audio src="https://...">`：页面 origin 是 app://englishmate，
 * 远程站点普遍不带 CORS 头，直接加载会被 webSecurity 拦截（与 file:// 同理）；
 * 交给主进程带 Range 透传，同源回传，播放器拖动/续播都照常工作。
 * token 只由主进程签发，渲染层无法让主进程访问任意地址。
 */
const remoteTokens = new Map(); // token -> { url, type }

function registerRemoteUrl(rawUrl, type) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const url = parsed.toString();
  for (const [token, entry] of remoteTokens) {
    if (entry.url === url) return token;
  }
  mediaTokenSeq += 1;
  const token = `r${mediaTokenSeq.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  remoteTokens.set(token, { url, type: type ? String(type) : '' });
  return token;
}

function resolveRemoteUrl(requestUrl) {
  const { pathname } = new URL(requestUrl);
  if (!pathname.startsWith('/__remote__/')) return null;
  const token = decodeURIComponent(pathname.slice('/__remote__/'.length));
  if (!token || token.includes('/')) return null;
  return remoteTokens.get(token) ?? null;
}

async function respondWithRemote(request) {
  const entry = resolveRemoteUrl(request.url);
  if (!entry) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const headers = {};
  const range = request.headers.get('range');
  if (range) headers.range = range;

  // 只限制「拿到响应头」之前的等待时间；正文可能是长音频流，不能设总超时
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let upstream;
  try {
    upstream = await fetch(entry.url, {
      method,
      headers,
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain' } });
  }
  clearTimeout(timer);

  if (!upstream.ok && upstream.status !== 206) {
    return new Response('Bad Gateway', {
      status: upstream.status === 416 ? 416 : 502,
      headers: { 'content-type': 'text/plain' },
    });
  }

  const outHeaders = {
    'content-type': upstream.headers.get('content-type') || entry.type || 'application/octet-stream',
    'accept-ranges': upstream.headers.get('accept-ranges') || 'bytes',
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'same-origin',
  };
  for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) outHeaders[name] = value;
  }
  if (method === 'HEAD' || !upstream.body) {
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

function parseRangeHeader(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  let start = m[1] ? Number(m[1]) : null;
  let end = m[2] ? Number(m[2]) : null;
  if (start === null && end === null) return null;
  if (start === null) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return { unsatisfiable: true };
  }
  return { start, end };
}

async function respondWithMedia(request) {
  const filePath = resolveMediaPath(request.url);
  if (!filePath) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = MEDIA_MIME[ext] || 'application/octet-stream';
  const size = stat.size;
  const baseHeaders = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'same-origin',
  };

  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const parsed = parseRangeHeader(rangeHeader, size);
    if (parsed?.unsatisfiable) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'content-range': `bytes */${size}` },
      });
    }
    if (parsed) {
      const { start, end } = parsed;
      const headers = {
        ...baseHeaders,
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${size}`,
      };
      if (request.method === 'HEAD') return new Response(null, { status: 206, headers });
      const stream = Readable.toWeb(fs.createReadStream(filePath, { start, end }));
      return new Response(stream, { status: 206, headers });
    }
  }

  const headers = { ...baseHeaders, 'content-length': String(size) };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  const stream = Readable.toWeb(fs.createReadStream(filePath));
  return new Response(stream, { status: 200, headers });
}

/** 字幕文本解码：BOM → UTF-8（严格）→ GBK 回退 → 宽容 UTF-8 */
function decodeSubtitleBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  const start = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(start));
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch {
      return new TextDecoder('utf-8').decode(buf.subarray(start));
    }
  }
}

const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;

/**
 * 把 app:// 请求映射到 dist 下的真实文件。
 * 越界（../）与不存在统一返回 404，不泄露磁盘结构。
 *
 * 特例：`/__tts__/<文件名>` 映射到本次会话的 TTS 临时目录。
 *
 * ── 为什么音频要走 app:// 而不是 file:// ────────────────────────────────
 * 页面 origin 是 `app://englishmate`，window 开了 `webSecurity: true`。
 * 这种情况下 `<audio src="file://...">` 属于跨源加载本地文件，会被拦掉，
 * 表现为「点了没声音且没有任何报错」——极难排查。
 * 所以让同一个协议顺便服务 TTS 音频：同源、无需放宽 webSecurity。
 */
function resolveAssetPath(requestUrl) {
  const { pathname } = new URL(requestUrl);
  let rel = decodeURIComponent(pathname);

  // TTS 音频：只允许访问本次会话的临时目录，且只允许 .wav
  if (rel.startsWith('/__tts__/')) {
    if (!ttsTmpDir) return null;
    const name = rel.slice('/__tts__/'.length);
    if (!name || name.includes('/') || name.includes('..')) return null;
    if (!name.endsWith('.wav')) return null;
    const target = path.join(ttsTmpDir, name);
    if (!target.startsWith(ttsTmpDir)) return null;
    return target;
  }

  if (rel === '/' || rel === '') rel = '/index.html';

  // 规范化后必须仍在 dist 内，防止 ../ 穿越
  const target = path.normalize(path.join(DIST_DIR, rel));
  const rootWithSep = DIST_DIR.endsWith(path.sep) ? DIST_DIR : DIST_DIR + path.sep;
  if (target !== DIST_DIR && !target.startsWith(rootWithSep)) return null;
  return target;
}

async function serveAppProtocol(request) {
  // 看剧学习：本地视频/字幕经 token 流式访问（支持 Range）
  if (new URL(request.url).pathname.startsWith('/__media__/')) {
    return respondWithMedia(request);
  }
  // 流媒体：RSS 远程音频经主进程代理由 token 访问（支持 Range 透传）
  if (new URL(request.url).pathname.startsWith('/__remote__/')) {
    return respondWithRemote(request);
  }
  const filePath = resolveAssetPath(request.url);
  if (!filePath) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }

  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }

  // SPA 回退：没有扩展名的路径当作前端路由，返回 index.html
  if (!stat || !stat.isFile()) {
    const ext = path.extname(filePath);
    if (!ext) {
      return respondWithFile(path.join(DIST_DIR, 'index.html'));
    }
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
  return respondWithFile(filePath);
}

function respondWithFile(filePath) {
  const data = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  return new Response(data, {
    status: 200,
    headers: {
      'content-type': MIME[ext] || 'application/octet-stream',
      // 本地资源不需要缓存协商，但保留一个短缓存避免重复 IO
      'cache-control': 'no-cache',
    },
  });
}

function resolveWindowIcon() {
  // 应用图标：开发态在 electron/icon.ico，打包后在 resources/app/icon.ico
  const candidates = [
    path.join(__dirname, 'icon.ico'),
    path.join(__dirname, '..', 'resources', 'app', 'icon.ico'),
    path.join(__dirname, 'icon.png'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 880,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#0d1117',
    title: 'EnglishMate',
    icon: resolveWindowIcon(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  // 窗口全屏状态变化（看剧播放全屏；用户用系统快捷键退出全屏时也要通知渲染层）
  // 注意：Windows 上 enter-full-screen/leave-full-screen 触发时 isFullScreen() 还没翻转，
  // 必须延后一小段再读，否则会把进入全屏报成 false、退出报成 true。
  const sendFullscreenState = () => {
    setTimeout(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('englishmate:window-fullscreen', mainWindow.isFullScreen());
        }
      } catch { /* ignore */ }
    }, 80);
  };
  mainWindow.on('enter-full-screen', sendFullscreenState);
  mainWindow.on('leave-full-screen', sendFullscreenState);

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadURL(`${APP_ORIGIN}/`);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url)) return { action: 'allow' };
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isInternalUrl(url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  /**
   * 麦克风权限：只放行「本应用主窗口主帧、同源页面、只要音频」的 media 请求
   * （跟读录音对比用 getMediaUser）。其它权限（摄像头、地理位置、通知…）一律拒绝。
   */
  const session = mainWindow.webContents.session;
  const isTrustedAudioRequest = (wc, permission, details, requestingUrl) => {
    if (!mainWindow || wc !== mainWindow.webContents) return false;
    if (permission !== 'media') return false;
    if (!isInternalUrl(requestingUrl || wc.getURL())) return false;
    const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
    return types.length > 0 && types.every((t) => t === 'audio');
  };
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    let ok = false;
    try {
      const frame = details?.requestingUrl || wc?.getURL();
      ok = isTrustedAudioRequest(wc, permission, details, frame);
    } catch {
      ok = false;
    }
    callback(ok);
  });
  session.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    try {
      if (!mainWindow || wc !== mainWindow.webContents || permission !== 'media') return false;
      if (!isInternalUrl(requestingOrigin || wc.getURL())) return false;
      const mediaType = String(details?.mediaType || '').toLowerCase();
      if (mediaType && mediaType !== 'audio' && mediaType !== 'audiocapture') return false;
      return true;
    } catch {
      return false;
    }
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (isDev) return;
    const key = input.key.toLowerCase();
    if ((input.control || input.meta) && input.shift && ['i', 'j', 'c'].includes(key)) {
      event.preventDefault();
    }
    if (key === 'f12') event.preventDefault();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    protocol.handle(SCHEME, serveAppProtocol);
    Menu.setApplicationMenu(null);
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

ipcMain.handle('englishmate:version', () => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return { app: pkg.version, electron: process.versions.electron, origin: APP_ORIGIN };
  } catch {
    return { app: '0.1.0', electron: process.versions.electron, origin: APP_ORIGIN };
  }
});

/* ── AI 字幕生成（云端转写 / 本机 Whisper 一键安装） ─────────────────── */

function aiWhisperDir() {
  return path.join(userDataDir || app.getPath('userData'), 'whisper');
}

/** 下载走 Chromium 网络栈（系统代理 / 证书都自动生效），并统一带 UA */
function aiFetch(url, init) {
  return net.fetch(url, init);
}

/** 进行中的 AI 任务：requestId → AbortController（安装与转写共用，取消按 id 找） */
const aiTasks = new Map();

function aiEmit(requestId, ev) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('englishmate:ai-progress', { requestId, ...ev });
    }
  } catch {
    /* 窗口已关闭，忽略 */
  }
}

ipcMain.handle('englishmate:ai-local-status', async () => {
  try {
    return await aiTools.whisperStatus(aiWhisperDir());
  } catch (err) {
    return { ok: false, installed: false, error: err?.message || '读取本机 Whisper 状态失败' };
  }
});

ipcMain.handle('englishmate:ai-install-local', async (_e, payload) => {
  const requestId = String(payload?.requestId || '');
  const model = payload?.model && aiTools.WHISPER_MODELS[payload.model] ? payload.model : null;
  if (!requestId) return { ok: false, error: '缺少请求标识' };
  if (!model) return { ok: false, error: '不支持的 Whisper 模型' };
  if (aiTasks.has(requestId)) return { ok: false, error: '该任务已在运行' };
  const controller = new AbortController();
  aiTasks.set(requestId, controller);
  try {
    const status = await aiTools.installWhisper({
      fetchImpl: aiFetch,
      dir: aiWhisperDir(),
      model,
      signal: controller.signal,
      onProgress: (ev) => aiEmit(requestId, ev),
    });
    return { ok: true, status };
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORTED') {
      return { ok: false, aborted: true, error: '已取消安装' };
    }
    return { ok: false, error: err?.message || '安装本机 Whisper 失败' };
  } finally {
    aiTasks.delete(requestId);
  }
});

ipcMain.handle('englishmate:ai-cancel', (_e, requestId) => {
  const controller = aiTasks.get(String(requestId || ''));
  if (controller) controller.abort();
  return { ok: Boolean(controller) };
});

ipcMain.handle('englishmate:ai-test-cloud', async (_e, payload) => {
  try {
    const out = await aiTools.testCloud({
      baseUrl: payload?.baseUrl,
      apiKey: payload?.apiKey,
      model: payload?.model,
      language: typeof payload?.language === 'string' ? payload.language : '',
      fetchImpl: aiFetch,
    });
    return out;
  } catch (err) {
    if (err && typeof err.httpStatus === 'number') {
      return { ok: false, status: err.httpStatus, detail: err.detail || '' };
    }
    return { ok: false, error: err?.message || '连接测试失败' };
  }
});

ipcMain.handle('englishmate:ai-test-chat', async (_e, payload) => {
  try {
    const out = await aiTools.testChat({
      baseUrl: payload?.baseUrl,
      apiKey: payload?.apiKey,
      model: payload?.model,
      fetchImpl: aiFetch,
    });
    return out;
  } catch (err) {
    if (err && typeof err.httpStatus === 'number') {
      return { ok: false, status: err.httpStatus, detail: err.detail || '' };
    }
    return { ok: false, error: err?.message || '连接测试失败' };
  }
});

ipcMain.handle('englishmate:ai-chat', async (_e, payload) => {
  try {
    const out = await aiTools.chat({
      baseUrl: payload?.baseUrl,
      apiKey: payload?.apiKey,
      model: payload?.model,
      messages: payload?.messages,
      maxTokens: payload?.maxTokens,
      temperature: payload?.temperature,
      timeoutMs: payload?.timeoutMs,
      fetchImpl: aiFetch,
    });
    return out;
  } catch (err) {
    if (err && typeof err.httpStatus === 'number') {
      return { ok: false, status: err.httpStatus, detail: err.detail || '' };
    }
    return { ok: false, error: err?.message || 'AI 助手请求失败' };
  }
});

ipcMain.handle('englishmate:ai-transcribe', async (_e, payload) => {
  const requestId = String(payload?.requestId || '');
  const route = payload?.route === 'local' ? 'local' : 'cloud';
  if (!requestId) return { ok: false, error: '缺少请求标识' };
  if (aiTasks.has(requestId)) return { ok: false, error: '该任务已在运行' };
  const ff = getMediaFfmpeg();
  if (!ff) return { ok: false, error: FFMPEG_MISSING_ERROR };
  const controller = new AbortController();
  aiTasks.set(requestId, controller);
  let work = null;
  let input = null;
  try {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'englishmate-ai-'));
    input = await aiTools.resolveInput(aiFetch, payload?.source, work, {
      signal: controller.signal,
      onProgress: (ev) => aiEmit(requestId, ev),
    });
    const language =
      typeof payload?.language === 'string' && /^[a-z]{2}$/i.test(payload.language)
        ? payload.language.toLowerCase()
        : '';
    if (route === 'local') {
      const out = await aiTools.transcribeLocal({
        ffmpeg: ff.ffmpeg,
        dir: aiWhisperDir(),
        inputPath: input.path,
        language,
        signal: controller.signal,
        onProgress: (ev) => aiEmit(requestId, ev),
      });
      return { ...out, requestId };
    }
    const out = await aiTools.transcribeCloud({
      ffmpeg: ff.ffmpeg,
      inputPath: input.path,
      baseUrl: payload?.cloud?.baseUrl,
      apiKey: payload?.cloud?.apiKey,
      model: payload?.cloud?.model,
      language,
      duration: Number(payload?.duration) || 0,
      signal: controller.signal,
      fetchImpl: aiFetch,
      onProgress: (ev) => aiEmit(requestId, ev),
    });
    return { ...out, requestId };
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORTED' || controller.signal.aborted) {
      return { ok: false, aborted: true, error: '已取消转写' };
    }
    if (err && typeof err.httpStatus === 'number') {
      return { ok: false, status: err.httpStatus, detail: err.detail || '', requestId };
    }
    return { ok: false, error: err?.message || '转写失败', requestId };
  } finally {
    aiTasks.delete(requestId);
    try {
      if (input) await input.cleanup();
    } catch {
      /* ignore */
    }
    try {
      if (work) fs.rmSync(work, { recursive: true, force: true });
    } catch {
      /* 临时目录清不掉不影响结果 */
    }
  }
});

/* ── 窗口全屏（看剧播放全屏） ──────────────────────────────────────────── */

ipcMain.handle('englishmate:window-set-fullscreen', (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '窗口不存在' };
  win.setFullScreen(Boolean(flag));
  // 延后广播最终状态：Windows 上全屏切换是异步的，事件与 isFullScreen() 可能晚一拍
  setTimeout(() => {
    try {
      if (!win.isDestroyed()) win.webContents.send('englishmate:window-fullscreen', win.isFullScreen());
    } catch { /* ignore */ }
  }, 150);
  return { ok: true, fullscreen: win.isFullScreen() };
});

ipcMain.handle('englishmate:window-is-fullscreen', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  return { ok: true, fullscreen: Boolean(win && !win.isDestroyed() && win.isFullScreen()) };
});

/* ── 看剧学习：文件选择 / 字幕读取 / 路径登记 ──────────────────────────── */

function mediaDialogWindow() {
  return BrowserWindow.getFocusedWindow() || mainWindow || undefined;
}

/** 渲染进程拿到的是「路径 + 同源 URL」，不给它原始 fs 能力 */
ipcMain.handle('englishmate:media-pick-video', async () => {
  const result = await dialog.showOpenDialog(mediaDialogWindow(), {
    title: '选择音频 / 视频文件',
    properties: ['openFile'],
    filters: [
      {
        name: '音频 / 视频文件',
        extensions: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ts', 'flv', 'mpg', 'mpeg', 'wmv', 'ogv', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg'],
      },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths?.[0]) return null;
  const p = path.resolve(result.filePaths[0]);
  const token = registerMediaPath(p);
  return { path: p, name: path.basename(p), url: `${APP_ORIGIN}/__media__/${token}` };
});

ipcMain.handle('englishmate:media-pick-subtitle', async () => {
  const result = await dialog.showOpenDialog(mediaDialogWindow(), {
    title: '选择字幕文件',
    properties: ['openFile'],
    filters: [
      { name: '字幕文件', extensions: ['srt', 'vtt', 'ass', 'ssa'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths?.[0]) return null;
  const p = path.resolve(result.filePaths[0]);
  return { path: p, name: path.basename(p) };
});

ipcMain.handle('englishmate:media-read-subtitle', async (_e, filePath) => {
  try {
    const p = path.resolve(String(filePath || ''));
    const stat = fs.statSync(p);
    if (!stat.isFile()) return { ok: false, error: '不是文件' };
    if (stat.size > MAX_SUBTITLE_BYTES) return { ok: false, error: '字幕文件过大（上限 20MB）' };
    const content = decodeSubtitleBuffer(fs.readFileSync(p));
    return { ok: true, content };
  } catch (err) {
    return { ok: false, error: err?.message || '读取字幕失败' };
  }
});

/**
 * 查找视频同目录下的同名字幕文件（movie.srt / movie.en.srt / movie.zh.srt）。
 * 只读目录名、不读内容；返回的每一项仍走扩展名白名单，读内容由渲染侧调 readSubtitle。
 */
ipcMain.handle('englishmate:media-find-subtitle', async (_e, filePath) => {
  try {
    const p = path.resolve(String(filePath || ''));
    if (!MEDIA_EXTENSIONS.has(path.extname(p).toLowerCase())) {
      return { ok: false, items: [], error: '不是视频文件' };
    }
    const dir = path.dirname(p);
    const names = fs.readdirSync(dir);
    const items = mediaTools
      .matchSiblingSubtitles(path.basename(p), names)
      .map((name) => path.join(dir, name))
      .filter((full) => {
        if (!SUBTITLE_EXTENSIONS.has(path.extname(full).toLowerCase())) return false;
        try { return fs.statSync(full).isFile(); } catch { return false; }
      })
      .map((full) => ({ path: full, name: path.basename(full) }));
    return { ok: true, items };
  } catch (err) {
    return { ok: false, items: [], error: err?.message || '查找同目录字幕失败' };
  }
});

/**
 * 恢复会话：把 DB 里存的绝对路径重新登记成 token。
 * 只放行视频/字幕扩展名且真实存在的文件——即使 DB 被改，也不能凭空读任意文件。
 */
ipcMain.handle('englishmate:media-register', async (_e, filePath) => {
  try {
    const p = path.resolve(String(filePath || ''));
    const ext = path.extname(p).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext) && !SUBTITLE_EXTENSIONS.has(ext)) {
      return { ok: false, error: '不支持的文件类型' };
    }
    if (!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    const token = registerMediaPath(p);
    return { ok: true, url: `${APP_ORIGIN}/__media__/${token}`, path: p, name: path.basename(p) };
  } catch (err) {
    return { ok: false, error: err?.message || '登记失败' };
  }
});

/* ── 看剧学习：ffmpeg 探测 / 内嵌字幕提取 / 多格式转码 ──────────────────── */

function mediaCacheDir() {
  return path.join(userDataDir || app.getPath('userData'), 'media-cache');
}

/** 解析 ffmpeg 工具（懒加载 + 缓存）；找不到返回 null */
let mediaFfmpegResolved = false;
let mediaFfmpegPaths = null;
function getMediaFfmpeg() {
  if (!mediaFfmpegResolved) {
    mediaFfmpegResolved = true;
    try {
      mediaFfmpegPaths = mediaTools.resolveFfmpegPaths(process.resourcesPath);
    } catch {
      mediaFfmpegPaths = null;
    }
  }
  return mediaFfmpegPaths;
}

const FFMPEG_MISSING_ERROR = '缺少 ffmpeg 组件：桌面版安装包自带 resources/ffmpeg；开发环境请运行 npm run fetch:ffmpeg';

/** 转码任务管理器（懒加载单例） */
let mediaManager = null;
function getMediaManager() {
  if (mediaManager) return mediaManager;
  const ff = getMediaFfmpeg();
  if (!ff) return null;
  mediaManager = new mediaTools.MediaJobManager({
    ffmpeg: ff.ffmpeg,
    ffprobe: ff.ffprobe,
    cacheDir: mediaCacheDir(),
    origin: APP_ORIGIN,
    registerPath: registerMediaPath,
    onEvent: (ev) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('englishmate:media-job', ev);
        }
      } catch {
        /* 窗口已关闭，忽略 */
      }
    },
  });
  return mediaManager;
}

ipcMain.handle('englishmate:media-probe', async (_e, filePath) => {
  const ff = getMediaFfmpeg();
  if (!ff) return { ok: false, error: FFMPEG_MISSING_ERROR };
  try {
    const p = path.resolve(String(filePath || ''));
    const ext = path.extname(p).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) return { ok: false, error: '不支持的文件类型' };
    if (!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    return await mediaTools.probeFile(ff.ffprobe, p);
  } catch (err) {
    return { ok: false, error: err?.message || '探测失败' };
  }
});

ipcMain.handle('englishmate:media-ensure-playable', async (_e, filePath, fileName) => {
  const ff = getMediaFfmpeg();
  if (!ff) return { ok: false, error: FFMPEG_MISSING_ERROR };
  try {
    const p = path.resolve(String(filePath || ''));
    const ext = path.extname(p).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) return { ok: false, error: '不支持的文件类型' };
    if (!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    const m = getMediaManager();
    if (!m) return { ok: false, error: FFMPEG_MISSING_ERROR };
    return await m.ensurePlayable(p, fileName);
  } catch (err) {
    return { ok: false, error: err?.message || '准备播放失败' };
  }
});

ipcMain.handle('englishmate:media-cancel-job', (_e, jobId) => {
  const m = getMediaManager();
  if (!m) return { ok: false, error: '任务管理器未初始化' };
  return m.cancel(jobId);
});

ipcMain.handle('englishmate:media-job-status', (_e, jobId) => {
  const m = getMediaManager();
  if (!m) return null;
  return m.status(jobId);
});

ipcMain.handle('englishmate:media-extract-subtitle', async (_e, filePath, streamIndex) => {
  const ff = getMediaFfmpeg();
  if (!ff) return { ok: false, error: FFMPEG_MISSING_ERROR };
  try {
    const p = path.resolve(String(filePath || ''));
    const ext = path.extname(p).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) return { ok: false, error: '不支持的文件类型' };
    if (!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
    return await mediaTools.extractSubtitle(ff.ffmpeg, p, streamIndex);
  } catch (err) {
    return { ok: false, error: err?.message || '提取字幕失败' };
  }
});

ipcMain.handle('englishmate:media-cache-info', () => {
  const m = getMediaManager();
  if (m) return m.cacheInfo();
  // ffmpeg 不可用时也照样能统计已有缓存
  let bytes = 0;
  let files = 0;
  try {
    for (const name of fs.readdirSync(mediaCacheDir())) {
      const p = path.join(mediaCacheDir(), name);
      if (!name.endsWith('.mp4')) continue;
      try {
        const st = fs.statSync(p);
        if (st.isFile()) {
          bytes += st.size;
          files += 1;
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return { bytes, files };
});

ipcMain.handle('englishmate:media-clear-cache', () => {
  const m = getMediaManager();
  if (m) return m.clearCache();
  let removed = 0;
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(mediaCacheDir())) {
      if (!name.endsWith('.mp4') && !name.endsWith('.part')) continue;
      const p = path.join(mediaCacheDir(), name);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        fs.unlinkSync(p);
        removed += 1;
        bytes += st.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return { ok: true, removed, bytes };
});

/**
 * 流媒体（RSS 播客 / 电台）：
 * - register-remote：给远程媒体地址签发同源 token（渲染层只能播放主进程签发过的地址）
 * - fetch-url：主进程抓取 RSS/Atom 文本（避免渲染层被 CORS 拦；带超时与大小上限）
 */
ipcMain.handle('englishmate:media-register-remote', (_e, rawUrl, type) => {
  const token = registerRemoteUrl(rawUrl, type);
  if (!token) return { ok: false, error: '不支持的地址（只允许 http/https）' };
  return { ok: true, url: `${APP_ORIGIN}/__remote__/${token}` };
});

const MAX_FEED_BYTES = 5 * 1024 * 1024;

ipcMain.handle('englishmate:media-fetch-url', async (_e, rawUrl) => {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return { ok: false, error: '地址格式不正确' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '只支持 http / https 地址' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(parsed.toString(), {
      headers: {
        accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        'user-agent': 'EnglishMate/0.2 (+https://github.com/2327192084/englishmate)',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `服务器返回 ${res.status}` };
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_FEED_BYTES) {
      return { ok: false, error: '订阅源文件过大' };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_FEED_BYTES) {
      return { ok: false, error: '订阅源文件过大' };
    }
    return { ok: true, text: decodeSubtitleBuffer(buf), finalUrl: res.url || parsed.toString() };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return { ok: false, error: aborted ? '请求超时' : '网络请求失败' };
  } finally {
    clearTimeout(timer);
  }
});

const MAX_TEXT_BYTES = 10 * 1024 * 1024;

/**
 * 抓取网页 / 纯文本 / 字幕（在线文字稿用）：
 * 用常见浏览器 UA + HTML Accept，跟随重定向；403 等给出可操作的提示。
 */
ipcMain.handle('englishmate:media-fetch-text', async (_e, rawUrl) => {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return { ok: false, error: '地址格式不正确' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '只支持 http / https 地址' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(parsed.toString(), {
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      const msg =
        res.status === 403
          ? '站点拒绝了访问（403），可在浏览器打开该网页后复制文字稿粘贴'
          : res.status === 404
            ? '网页不存在（404），请检查链接'
            : `服务器返回 ${res.status}`;
      return { ok: false, status: res.status, error: msg };
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_TEXT_BYTES) {
      return { ok: false, error: '网页内容过大' };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_TEXT_BYTES) {
      return { ok: false, error: '网页内容过大' };
    }
    return {
      ok: true,
      text: decodeSubtitleBuffer(buf),
      finalUrl: res.url || parsed.toString(),
      contentType: res.headers.get('content-type') || '',
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return { ok: false, error: aborted ? '请求超时' : '网络请求失败' };
  } finally {
    clearTimeout(timer);
  }
});

/* ══════════════════════════════════════════════════════════════════════════
 * 语音合成（Windows SAPI）
 *
 * ── 为什么必须绕这一层 ────────────────────────────────────────────────────
 * Chromium 的 Web Speech API 只读注册表 `HKLM\...\Speech_OneCore\Voices`，
 * 而实测本机那里**一个英文语音都没有**（只有 3 个中文：Huihui/Kangkang/Yaoyao）。
 * 系统的 en-US 语音（Zira）只注册在 SAPI5 下，Chromium 看不到。
 *
 * 后果是渲染进程 `pickVoice('en-US')` 返回 undefined，
 * speechSynthesis 拿中文引擎去念英文——听起来就是"口齿不清"，
 * 长难句尤其明显。这不是参数能调好的，是引擎根本不匹配。
 *
 * 主进程能直接调 System.Speech（SAPI5），那里有 Zira。
 * 所以：渲染进程发现没有英文语音时，改走 IPC 让主进程合成，取回音频自己播。
 *
 * ── 为什么常驻一个 PowerShell ────────────────────────────────────────────
 * 实测每调用一次 powershell.exe 有 ~310ms 固定开销（与文本长度几乎无关），
 * 而真正的合成、哪怕 10 秒音频也只多 30ms。开销全在进程启动。
 * 于是常驻一个 PowerShell，用 stdin 喂命令、stdout 回收结果。
 *
 * ── 为什么用临时文件而不是回传二进制 ────────────────────────────────────
 * 走主进程 → 渲染进程传几 MB 的 Buffer 要经过 IPC 序列化，
 * 还要在渲染侧再转 Blob，链路长且容易出编码问题。
 * 写临时 wav、把路径交给渲染进程用 `file://`/fetch 读，简单且可缓存。
 */

/**
 * 常驻合成器的 PowerShell 脚本。
 *
 * ⚠️ **必须写进 .ps1 文件用 `-File` 执行，不能用 `-Command -` 喂 stdin。**
 * 踩过这个坑：`-Command -` 是**逐行解析执行**的，多行 while 循环会被拆成
 * 互不相干的语句，`{` 之后直接卡死（表现为握手永远等不到 READY）。
 * `-File` 是整份脚本一起解析，循环才正常工作。
 *
 * 协议：stdin 每行一条任务，格式 `<wav路径>\t<文本>`；
 * stdout 回 `READY`（就绪）/ `OK <路径>` / `ERR <消息>`。
 * 用制表符分隔而不是 '|'：文本里可能出现 '|'，制表符几乎不会。
 *
 * ⚠️ 这条脚本整体在 JS 模板字符串里，**注释和正文都不许出现反引号**。
 * 踩过两次：
 *  1. 写 `-split "\`t"` 表示制表符 → 反引号先被 JS 当成字符串定界符，
 *     脚本被截断，Electron 报 `Unexpected identifier 't'` 直接起不来。
 *  2. 把这条教训写成注释放回脚本内部 → 注释里又有反引号，同样截断。
 * 所以：制表符一律用 `[char]9`（纯 ASCII，不经过任何转义层），
 * 说明文字一律写在这个模板字符串**外面**。
 */
const TTS_PS_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $synth.SelectVoice($env:EM_TTS_VOICE) } catch { }

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq '__QUIT__') { break }
  $parts = $line.Split([char]9, 2)
  if ($parts.Length -lt 2) { continue }
  $outPath = $parts[0]
  $text = $parts[1]
  $doneFile = $outPath + '.done'
  try {
    $synth.SetOutputToWaveFile($outPath)
    $synth.Speak($text)
    $synth.SetOutputToNull()
    Set-Content -Path $doneFile -Value 'OK' -NoNewline
  } catch {
    Set-Content -Path $doneFile -Value ('ERR ' + $_.Exception.Message) -NoNewline
  }
}
$synth.Dispose()

`;

/** 诊断日志：Electron 主进程的 stderr 在打包运行时常常看不到，写文件最稳 */
function ttsLog(...args) {
  if (!process.env.EM_TTS_DEBUG) return;
  try {
    const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    fs.appendFileSync(path.join(app.getPath('temp'), 'englishmate-tts.log'), line);
  } catch {
    /* 日志失败不能影响功能 */
  }
}

/** 合成器状态：单例，懒启动，退出时清理 */
let ttsProc = null;
let ttsReady = null;
/** 等待中的任务：按行顺序回收结果 */
let ttsQueue = [];
/** 当前这一行的输出缓冲 */
let ttsBuf = '';
/** 临时目录（每次启动一个，退出时整体删） */
let ttsTmpDir = null;
/** 序号，用来生成不重复的文件名 */
let ttsSeq = 0;

/** 找一个可用的英文 SAPI5 语音名；找不到返回 null */
function pickSapiEnglishVoice() {
  try {
    const { execFileSync } = require('node:child_process');
    const ps =
      "Add-Type -AssemblyName System.Speech; " +
      '(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | ' +
      'ForEach-Object { $_.VoiceInfo.Culture.Name + "|" + $_.VoiceInfo.Name }';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 15000,
      encoding: 'utf8',
    });
    const lines = out.split(/\r?\n/).filter(Boolean);
    const english = lines
      .map((l) => l.split('|'))
      .filter((p) => p.length === 2 && /^en(-|_)/i.test(p[0].trim()));
    if (english.length === 0) return null;
    /**
     * 优先选 Zira（本机实测质量最好），其次任意 en-US，最后任意英文。
     * 顺序写死会让换了机器的用户选不到好声音，所以按优先级逐级回退。
     */
    const zira = english.find((p) => /zira/i.test(p[1]));
    const us = english.find((p) => /^en[-_]us$/i.test(p[0].trim()));
    return (zira || us || english[0])[1].trim();
  } catch {
    return null;
  }
}

/** 启动常驻合成器；返回就绪 Promise（失败则返回 null 表示不可用） */
function ensureTts() {
  if (ttsReady) return ttsReady;
  const voice = pickSapiEnglishVoice();
  if (!voice) {
    ttsReady = Promise.resolve(null);
    return ttsReady;
  }

  ttsTmpDir = path.join(app.getPath('temp'), `englishmate-tts-${process.pid}`);
  let scriptPath;
  try {
    fs.mkdirSync(ttsTmpDir, { recursive: true });
    scriptPath = path.join(ttsTmpDir, 'synth.ps1');
    fs.writeFileSync(scriptPath, TTS_PS_SCRIPT, 'utf8');
  } catch {
    ttsReady = Promise.resolve(null);
    return ttsReady;
  }

  ttsReady = new Promise((resolve) => {
    let settled = false;
    try {
      ttsProc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        {
          env: { ...process.env, EM_TTS_VOICE: voice },
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      if (process.env.EM_TTS_DEBUG) {
        ttsLog('[tts] spawned pid', ttsProc.pid, 'voice', voice, 'script', scriptPath);
      }
    } catch (e) {
      if (process.env.EM_TTS_DEBUG) ttsLog('[tts] spawn 失败', e.message);
      resolve(null);
      return;
    }

    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    ttsProc.stdout.setEncoding('utf8');
    ttsProc.stdout.on('data', (chunk) => {
      if (process.env.EM_TTS_DEBUG) {
        ttsLog('[tts] stdout chunk', JSON.stringify(String(chunk).slice(0, 200)));
      }
      ttsBuf += chunk;
      let nl;
      while ((nl = ttsBuf.indexOf('\n')) >= 0) {
        const line = ttsBuf.slice(0, nl).replace(/\r$/, '');
        ttsBuf = ttsBuf.slice(nl + 1);
        if (line === 'READY') {
          finish({ voice });
          continue;
        }
        const pending = ttsQueue.shift();
        if (!pending) continue;
        /**
         * 诊断日志：合成失败时唯一能看到的现场。
         * 写到 stderr，用 `npm run electron:run` 或 DevTools 能看到；
         * 不开窗口也有输出，因为 Electron 主进程的 stderr 直接进终端。
         */
        if (line.startsWith('OK ')) {
          pending.resolve(line.slice(3));
        } else {
          if (process.env.EM_TTS_DEBUG) {
        ttsLog('[tts] 非 OK 回复:', JSON.stringify(line));
          }
          pending.resolve(null);
        }
      }
    });

    ttsProc.stderr.on('data', () => {
      /* PowerShell 的警告不该影响合成，忽略 */
    });

    ttsProc.on('exit', () => {
      ttsProc = null;
      ttsReady = null;
      // 未完成的任务全部按失败处理，避免调用方永远等下去
      for (const p of ttsQueue) p.resolve(null);
      ttsQueue = [];
      finish(null);
    });

    ttsProc.stdin.write(TTS_PS_SCRIPT);
    ttsProc.stdin.write('\n');

    // 兜底：8 秒还没 READY 就当不可用（PowerShell 起不来时别把界面卡死）
    setTimeout(() => finish(null), 8000);
  });

  return ttsReady;
}

/** 合成一段文本，返回 wav 文件路径；失败返回 null */
async function ttsSynthesize(text, voiceHint) {
  const ready = await ensureTts();
  if (!ready || !ttsProc) return null;
  if (typeof text !== "string" || !text.trim()) return null;

  ttsSeq += 1;
  const file = path.join(ttsTmpDir, `t${ttsSeq}.wav`);
  const doneFile = file + ".done";
  const safe = text.replace(/[\t\r\n]+/g, ' ').trim();
  const line = `${file.replace(/\\/g, '/')}\t${safe}`;

  try {
    ttsProc.stdin.write(line + '\r\n');
  } catch {
    return null;
  }

  /**
   * 轮询 .done 标记文件，而不是靠 stdout 回收。
   *
   * 踩过的坑：最初靠 stdout 行匹配回收结果，在 Electron 里会读到大量
   * "ERR bad-line" 把队列错位（PowerShell 把某些输入当成坏行），
   * 结果合成其实成功了、wav 也写了，但主进程判定失败。
   * 标记文件没有顺序问题：一个任务一个文件，存在即完成。
   */
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (fs.existsSync(doneFile)) {
      let verdict = "OK";
      try {
        verdict = fs.readFileSync(doneFile, "utf8");
      } catch {
        /* 读失败按成功处理，真正的判据是 wav 存在 */
      }
      try {
        fs.unlinkSync(doneFile);
      } catch {
        /* 清不掉不影响本次 */
      }
      if (verdict.startsWith("OK") && fs.existsSync(file)) return file;
      return null;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return null;
}

ipcMain.handle('englishmate:tts-synthesize', async (_e, text) => {
  // 把失败原因带回渲染进程：打包运行时主进程 stderr 看不到，
  // 只回 { ok:false } 无法区分「没起进程」「进程挂了」「写文件失败」。
  const ready = await ensureTts();
  if (!ready) return { ok: false, reason: 'no-voice-or-spawn-failed' };
  if (!ttsProc) return { ok: false, reason: 'proc-not-running' };
  const file = await ttsSynthesize(text);
  if (!file) return { ok: false, reason: 'synth-returned-null' };
  if (!file) return { ok: false };
  /**
   * 返回 **app:// URL 而不是文件路径**。
   *
   * 渲染进程在 `app://englishmate` 页面里，`file://` 属于跨源，
   * webSecurity 会拦掉且不报错（"点了没声音"）。同源 URL 才能播。
   * 附带的好处：渲染进程拿不到任意磁盘路径，安全边界不扩大。
   */
  return { ok: true, url: `${APP_ORIGIN}/__tts__/${path.basename(file)}` };
});

/** 查一下本机有没有可用的英文语音（渲染进程用来决定走哪条路） */

ipcMain.handle('englishmate:tts-voices', async () => {
  const ready = await ensureTts();
  return ready ? { ok: true, voice: ready.voice } : { ok: false, voice: null };
});

app.on('will-quit', () => {
  try {
    if (ttsProc) {
      ttsProc.stdin.write('__QUIT__\n');
      ttsProc.kill();
    }
  } catch {
    /* 退出阶段不折腾 */
  }
  try {
    for (const controller of aiTasks.values()) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    aiTasks.clear();
  } catch {
    /* 退出阶段不折腾 */
  }
  try {
    if (mediaManager) mediaManager.dispose();
  } catch {
    /* 退出阶段不折腾 */
  }
  try {
    if (ttsTmpDir && fs.existsSync(ttsTmpDir)) fs.rmSync(ttsTmpDir, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉不影响下次启动 */
  }
});