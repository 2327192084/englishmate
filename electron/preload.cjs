/**
 * EnglishMate · preload
 *
 * 只暴露一个极小的白名单 API。渲染进程拿不到 Node、拿不到 fs、拿不到 ipcRenderer 本体，
 * 只能调用下面这些明确的方法。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('englishmate', {
  /** 是否运行在桌面客户端里（浏览器里是 undefined） */
  isDesktop: true,
  platform: process.platform,
  /** 读取版本信息 */
  getVersion: () => ipcRenderer.invoke('englishmate:version'),

  /**
   * 窗口级操作（全屏播放用）。
   * 为什么不用网页 API 的 element.requestFullscreen()：在 Electron 里实测该 Promise
   * 一直挂起、全屏不生效；改由主进程 setFullScreen 控制窗口，渲染层再把播放舞台铺满视口。
   */
  window: {
    /** 进入/退出窗口全屏；返回 { ok, fullscreen } */
    setFullscreen: (flag) => ipcRenderer.invoke('englishmate:window-set-fullscreen', Boolean(flag)),
    /** 查询当前窗口是否全屏；返回 { ok, fullscreen } */
    isFullscreen: () => ipcRenderer.invoke('englishmate:window-is-fullscreen'),
    /** 订阅窗口全屏状态变化（用户从系统退出全屏时也能同步）；返回取消订阅函数 */
    onFullscreenChange: (callback) => {
      const listener = (_event, payload) => {
        try { callback(Boolean(payload)); } catch { /* ignore */ }
      };
      ipcRenderer.on('englishmate:window-fullscreen', listener);
      return () => {
        try { ipcRenderer.removeListener('englishmate:window-fullscreen', listener); } catch { /* ignore */ }
      };
    },
  },

  /**
   * 语音合成（Windows SAPI，走主进程）。
   *
   * 为什么需要它：Chromium 的 Web Speech API 只读 OneCore 语音注册表，
   * 实测本机那里一个英文语音都没有，只有中文——于是英文句子会被中文引擎
   * 硬读成"口齿不清"。主进程能调 System.Speech，那里有系统的 en-US 语音。
   *
   * 只传文本、只回收一个文件路径，不暴露任意 IPC 通道。
   */
  tts: {
    /**
     * 合成一段文本，返回 { ok, url }。
     * url 是 app:// 同源地址，渲染进程直接喂给 <audio> 即可
     * （不能是 file://，跨源会被 webSecurity 拦掉且不报错）。
     */
    synthesize: (text) => ipcRenderer.invoke('englishmate:tts-synthesize', text),
    /** 本机是否有可用的英文语音 */
    available: () => ipcRenderer.invoke('englishmate:tts-voices'),
  },

  /**
   * AI 字幕生成：云端转写 / 本机 Whisper 一键安装。
   * 网络请求与 ffmpeg / whisper-cli 都在主进程执行；这里只收发参数与进度事件。
   */
  ai: {
    /** 查询本机 Whisper 是否已安装及模型清单；返回 { ok, installed, engine, model, models, dir } */
    localStatus: () => ipcRenderer.invoke('englishmate:ai-local-status'),
    /**
     * 一键安装/补齐本机 Whisper（引擎 + 模型）。
     * payload: { requestId, model: 'tiny.en'|'base.en'|'small.en' }
     * 返回 { ok:true, status } 或 { ok:false, error, aborted? }
     */
    installLocal: (payload) => ipcRenderer.invoke('englishmate:ai-install-local', payload),
    /**
     * 转写。
     * payload: {
     *   requestId, route: 'cloud'|'local',
     *   source: { filePath } | { url }, language?: 'en',
     *   cloud?: { baseUrl, apiKey, model },
     *   duration?: number
     * }
     * 返回 { ok:true, data, model, route } 或 { ok:false, error } / { ok:false, status, detail } / { ok:false, aborted:true }
     */
    transcribe: (payload) => ipcRenderer.invoke('englishmate:ai-transcribe', payload),
    /**
     * 测试云端连接：{ baseUrl, apiKey, model, language? }
     * 返回 { ok:true, latencyMs, text?, model } 或 { ok:false, status?, detail? } / { ok:false, error }
     */
    testCloud: (payload) => ipcRenderer.invoke('englishmate:ai-test-cloud', payload),
    /**
     * 文本助手（聊天模型）请求：{ baseUrl, apiKey, model, messages, maxTokens?, temperature?, timeoutMs? }
     * 返回 { ok:true, content, model } 或 { ok:false, status?, detail? } / { ok:false, error }
     */
    chat: (payload) => ipcRenderer.invoke('englishmate:ai-chat', payload),
    /** 测试文本助手连接：{ baseUrl, apiKey, model }（先 GET /models，404/405 时退化为最小对话） */
    testChat: (payload) => ipcRenderer.invoke('englishmate:ai-test-chat', payload),
    /** 取消安装或转写；返回 { ok } */
    cancel: (requestId) => ipcRenderer.invoke('englishmate:ai-cancel', requestId),
    /**
     * 订阅进度事件：{ requestId, stage, percent?, loaded?, total?, message? }
     * 返回取消订阅函数。
     */
    onProgress: (callback) => {
      const listener = (_event, payload) => {
        try { callback(payload); } catch { /* ignore */ }
      };
      ipcRenderer.on('englishmate:ai-progress', listener);
      return () => {
        try { ipcRenderer.removeListener('englishmate:ai-progress', listener); } catch { /* ignore */ }
      };
    },
  },

  /**
   * 看剧学习：本地视频/字幕白名单。
   *
   * 渲染进程拿不到 fs，选文件必须走系统对话框（主进程弹），拿回的 `<video src>`
   * 是同源 app:// 地址（`__media__/<token>`），由主进程按 Range 流式回传。
   */
  media: {
    /** 弹出视频选择框；返回 { path, name, url } 或 null（用户取消） */
    pickVideo: () => ipcRenderer.invoke('englishmate:media-pick-video'),
    /** 查找视频同目录下的同名字幕文件（movie.srt / movie.en.srt / movie.zh.srt）；返回 { ok, items } */
    findSubtitle: (filePath) => ipcRenderer.invoke('englishmate:media-find-subtitle', filePath),
    /** 拖拽/选择的 File 对象 → 本地绝对路径（仅桌面端，用于拖入导入） */
    getPathForFile: (file) => {
      try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
    },
    /** 弹出字幕选择框；返回 { path, name } 或 null */
    pickSubtitle: () => ipcRenderer.invoke('englishmate:media-pick-subtitle'),
    /** 读取字幕文本（在主进程解码编码）；返回 { ok, content } 或 { ok:false, error } */
    readSubtitle: (filePath) => ipcRenderer.invoke('englishmate:media-read-subtitle', filePath),
    /** 把上次保存的绝对路径重新登记成播放地址（应用重启后使用）；返回 { ok, url } */
    register: (filePath) => ipcRenderer.invoke('englishmate:media-register', filePath),
    /** 探测视频（时长 / 编码 / 内嵌字幕轨）；返回 { ok, probe } 或 { ok:false, error } */
    probe: (filePath) => ipcRenderer.invoke('englishmate:media-probe', filePath),
    /**
     * 准备可播放地址：直连 / 复用缓存 / 启动转码任务。
     * 返回 { ok, mode:'direct'|'remux'|'transcode', url? , jobId?, cacheKey? } 或 { ok:false, error }
     */
    ensurePlayable: (filePath, fileName) => ipcRenderer.invoke('englishmate:media-ensure-playable', filePath, fileName),
    /** 取消转码任务 */
    cancelJob: (jobId) => ipcRenderer.invoke('englishmate:media-cancel-job', jobId),
    /** 查询转码任务状态（一次性） */
    jobStatus: (jobId) => ipcRenderer.invoke('englishmate:media-job-status', jobId),
    /** 从视频提取内嵌文字字幕（输出 SRT 文本）；返回 { ok, content } 或 { ok:false, error } */
    extractSubtitle: (filePath, streamIndex) => ipcRenderer.invoke('englishmate:media-extract-subtitle', filePath, streamIndex),
    /** 转码缓存占用 { bytes, files } */
    cacheInfo: () => ipcRenderer.invoke('englishmate:media-cache-info'),
    /** 清空转码缓存 { ok, removed, bytes } */
    clearCache: () => ipcRenderer.invoke('englishmate:media-clear-cache'),
    /** 给远程媒体地址（RSS enclosure）签发同源播放 URL；返回 { ok, url } 或 { ok:false, error } */
    registerRemote: (url, type) => ipcRenderer.invoke('englishmate:media-register-remote', url, type),
    /** 主进程抓取 RSS / Atom 文本（绕过 CORS）；返回 { ok, text, finalUrl? } 或 { ok:false, error } */
    fetchFeed: (url) => ipcRenderer.invoke('englishmate:media-fetch-url', url),
    /** 主进程抓取网页 HTML / 纯文本 / 字幕（在线文字稿用）；返回 { ok, text, finalUrl?, contentType? } 或 { ok:false, error } */
    fetchText: (url) => ipcRenderer.invoke('englishmate:media-fetch-text', url),
    /**
     * 订阅转码任务进度事件：{ jobId, cacheKey, state:'running'|'done'|'error'|'cancelled', progress, speed?, url?, error? }
     * 返回取消订阅函数。
     */
    onJob: (callback) => {
      const listener = (_event, payload) => {
        try { callback(payload); } catch { /* 渲染侧回调异常不应冒泡 */ }
      };
      ipcRenderer.on('englishmate:media-job', listener);
      return () => {
        try { ipcRenderer.removeListener('englishmate:media-job', listener); } catch { /* ignore */ }
      };
    },
  },
});