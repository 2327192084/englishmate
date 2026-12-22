/**
 * AI 生成字幕弹窗：云端 API（OpenAI 兼容转写接口）或本机 Whisper（一键安装）。
 *
 * 设计：
 * - 云端优先（更快、更准，只需填一个兼容接口的 Base URL / Key / 模型名）；
 * - 本机 Whisper 是零费用、离线、无需 Key 的备选，弹窗里点「一键安装」即可自动下载引擎 + 模型；
 * - AI 配置只存在本机 localStorage（`englishmate.ai.config`），API Key 不会进入导出的学习数据备份；
 * - 转写完成后直接写入条目（替换现有字幕），提示可在播放器里继续「校准时间」「导出 .srt」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MediaItem } from '@/types';
import {
  CLOUD_PROVIDER_EXAMPLES,
  describeAiStage,
  isCloudConfigured,
  LOCAL_WHISPER_MODELS,
  LOCAL_WHISPER_MODEL_IDS,
  loadAiConfig,
  normalizeBaseUrl,
  pickAiRoute,
  saveAiConfig,
  type AiConfig,
  type AiRoute,
  type LocalWhisperModel,
} from '@/lib/ai';
import {
  applyAiOutcome,
  cancelAiRequest,
  desktopAi,
  getLocalWhisperStatus,
  isDesktopAiAvailable,
  newAiRequestId,
  transcribeItemWithAi,
  type AiLocalStatus,
  type AiProgressEvent,
} from '@/data/aiSubtitle';

interface Props {
  item: MediaItem;
  onClose: () => void;
  onImported: (item: MediaItem) => void;
  onToast?: (msg: string) => void;
}

interface RunState {
  requestId: string;
  stage: string;
  percent?: number;
}

export default function AiSubtitleDialog({ item, onClose, onImported, onToast }: Props) {
  const desktop = useMemo(() => isDesktopAiAvailable(), []);
  const [cfg, setCfg] = useState<AiConfig>(() => loadAiConfig());
  const [tab, setTab] = useState<AiRoute>('cloud');
  const [status, setStatus] = useState<AiLocalStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [showKey, setShowKey] = useState(false);
  const [install, setInstall] = useState<RunState | null>(null);
  const [run, setRun] = useState<RunState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const tabTouched = useRef(false);
  const aliveRef = useRef(true);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const updateCfg = useCallback((updater: (prev: AiConfig) => AiConfig) => {
    setCfg((prev) => {
      const next = updater(prev);
      saveAiConfig(next);
      return next;
    });
  }, []);

  /* 读取本机 Whisper 状态；未手动选过 tab 时，按配置自动落到更合适的一页 */
  useEffect(() => {
    let cancelled = false;
    if (!desktop) {
      setStatusLoading(false);
      return;
    }
    void getLocalWhisperStatus().then((st) => {
      if (cancelled || !aliveRef.current) return;
      setStatus(st);
      setStatusLoading(false);
      if (!tabTouched.current) {
        const preferred = pickAiRoute(cfg, st.installed);
        if (preferred === 'local') setTab('local');
        else if (!isCloudConfigured(cfg) && cfg.route === 'local' && st.installed) setTab('local');
      }
    });
    return () => {
      cancelled = true;
    };
    // 只在首次加载时自动选 tab；cfg 变化由用户操作触发，不重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const busy = run !== null || install !== null;
  const currentModel = cfg.local.model;
  const modelReady = Boolean(status?.models?.[currentModel]?.installed);
  const engineReady = Boolean(status?.engine);
  const localReady = Boolean(status?.installed) && modelReady;

  const cancelActive = useCallback(() => {
    const id = run?.requestId || install?.requestId;
    if (!id) return;
    setCancelling(true);
    void cancelAiRequest(id).finally(() => {
      if (aliveRef.current) setCancelling(false);
    });
  }, [run, install]);

  /* Esc：有任务先取消，否则关闭 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (run || install) cancelActive();
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [run, install, cancelActive, onClose]);

  const chooseTab = (next: AiRoute) => {
    if (busy) return;
    tabTouched.current = true;
    setError(null);
    setTab(next);
    updateCfg((prev) => ({ ...prev, route: next === 'local' ? 'local' : prev.route === 'local' ? 'auto' : prev.route }));
  };

  /* ---------- 本机 Whisper 一键安装 ---------- */
  const startInstall = async () => {
    if (busy || !desktop) return;
    const bridge = desktopAi();
    if (!bridge) return;
    setError(null);
    const requestId = newAiRequestId();
    setInstall({ requestId, stage: engineReady ? 'download-model' : 'download-engine', percent: 0 });
    try {
      const res = await bridge.installLocal({ requestId, model: currentModel });
      if (!aliveRef.current) return;
      setInstall(null);
      if (res.ok && res.status) {
        setStatus(res.status);
        onToast?.(
          res.status.installed
            ? `本机 Whisper 已就绪（${res.status.model ?? currentModel}）`
            : '本机 Whisper 安装完成，请检查模型状态',
        );
      } else if (!res.aborted) {
        setError(res.error || '安装本机 Whisper 失败');
        // 安装失败后刷新状态（可能是引擎已成功、模型失败）
        const st = await getLocalWhisperStatus();
        if (aliveRef.current) setStatus(st);
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setInstall(null);
      setError(err instanceof Error ? err.message : '安装本机 Whisper 失败');
    }
  };

  /* ---------- 开始转写 ---------- */
  const startTranscribe = async () => {
    if (busy || !desktop) return;
    setError(null);
    saveAiConfig(cfg);
    if (tab === 'cloud' && !isCloudConfigured(cfg)) {
      setError('请先填写云端接口的 Base URL、API Key 和模型名（Key 只保存在本机），或切到「本机 Whisper」一键安装。');
      return;
    }
    if (tab === 'local' && !localReady) {
      setError(
        status?.installed && !modelReady
          ? `当前模型 ${currentModel} 还没下载，请先点「下载所选模型」。`
          : '本机 Whisper 还没安装，请先点「一键安装 Whisper」。',
      );
      return;
    }
    const requestId = newAiRequestId();
    const onProgress = (ev: AiProgressEvent) => {
      if (!aliveRef.current || !ev) return;
      setRun((prev) => (prev && prev.requestId === requestId ? { ...prev, stage: ev.stage, percent: ev.percent } : prev));
    };
    setRun({ requestId, stage: tab === 'local' ? 'extract' : 'compress', percent: undefined });
    try {
      const out = await transcribeItemWithAi({
        route: tab,
        item,
        config: cfg,
        durationSec: item.duration,
        requestId,
        onProgress,
      });
      if (!aliveRef.current) return;
      setRun(null);
      if (out.aborted) {
        onToast?.('已取消转写');
        return;
      }
      if (!out.ok) {
        setError(out.error || '转写失败');
        return;
      }
      const updated = await applyAiOutcome(item, out);
      if (!aliveRef.current) return;
      onToast?.(`AI 已生成 ${out.cues?.length ?? 0} 条字幕（${out.name}），可在播放时逐句校准时间`);
      onImported(updated);
    } catch (err) {
      if (!aliveRef.current) return;
      setRun(null);
      setError(err instanceof Error ? err.message : '转写失败');
    }
  };

  const handleBackdrop = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (busy) return;
    onClose();
  };

  const activeProgress = run ?? install;
  const progressLabel = activeProgress
    ? describeAiStage(activeProgress.stage, activeProgress.percent)
    : '';
  const progressPct =
    typeof activeProgress?.percent === 'number' && Number.isFinite(activeProgress.percent)
      ? Math.max(0, Math.min(100, activeProgress.percent))
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="AI 生成字幕"
      onClick={handleBackdrop}
    >
      <div
        ref={resultRef}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
      >
        {/* 头部 */}
        <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-ink">AI 生成字幕</div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-muted">
              自动识别语音并生成带时间戳的字幕。云端 API 更快（推荐）；本机 Whisper 离线免费，可一键安装。
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="tf-btn shrink-0 px-2 py-1 text-xs"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>

        {/* 内容区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {/* 当前条目 */}
          <div className="mb-3 rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] leading-relaxed text-muted">
            <div className="truncate text-xs font-medium text-ink" title={item.title}>
              {item.title}
            </div>
            <div className="mt-0.5">
              {item.videoPath
                ? '来源：本地文件（用 ffmpeg 抽取音轨后转写）'
                : item.remoteUrl
                  ? '来源：远程音频（会先下载到本机临时目录再转写，不会改动订阅内容）'
                  : '来源：未知（找不到媒体文件）'}
              {item.duration ? ` · 时长约 ${Math.round(item.duration)} 秒` : ''}
            </div>
          </div>

          {!desktop && (
            <div className="mb-3 rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-[11px] leading-relaxed text-muted">
              当前是网页版：AI 转写需要 ffmpeg 与主进程网络能力，请在桌面客户端里使用。
            </div>
          )}

          {/* 路线选择 */}
          <div className="grid grid-cols-2 gap-2" role="tablist" aria-label="转写方式">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'cloud'}
              disabled={busy}
              onClick={() => chooseTab('cloud')}
              className={`rounded-lg border px-3 py-2 text-left transition ${
                tab === 'cloud'
                  ? 'border-accent bg-accent/10'
                  : 'border-line bg-surface2 hover:border-accent/60'
              } ${busy ? 'cursor-not-allowed opacity-60' : ''}`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                云端 API
                <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">推荐 · 快</span>
              </div>
              <div className="mt-0.5 text-[10px] leading-relaxed text-muted">
                填一个 OpenAI 兼容接口（Base URL + Key），无需下载，速度取决于网络
              </div>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'local'}
              disabled={busy}
              onClick={() => chooseTab('local')}
              className={`rounded-lg border px-3 py-2 text-left transition ${
                tab === 'local'
                  ? 'border-accent bg-accent/10'
                  : 'border-line bg-surface2 hover:border-accent/60'
              } ${busy ? 'cursor-not-allowed opacity-60' : ''}`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                本机 Whisper
                {localReady && (
                  <span className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    已安装
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-[10px] leading-relaxed text-muted">
                离线免费、音频不出本机；需下载一次引擎（约 15MB）与模型（74MB 起）
              </div>
            </button>
          </div>

          {/* ---------- 云端设置 ---------- */}
          {tab === 'cloud' && (
            <div className="mt-3 space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                <span>快速填入服务商：</span>
                {CLOUD_PROVIDER_EXAMPLES.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      updateCfg((prev) => ({
                        ...prev,
                        cloud: { ...prev.cloud, baseUrl: p.baseUrl, transcribeModel: p.model },
                      }));
                    }}
                    className="tf-btn px-2 py-0.5 text-[11px]"
                    title={`${p.baseUrl} · ${p.model}`}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="text-[11px] text-muted">Base URL（以 /v1 结尾）</span>
                <input
                  type="url"
                  value={cfg.cloud.baseUrl}
                  disabled={busy}
                  onChange={(e) =>
                    updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, baseUrl: e.target.value } }))
                  }
                  onBlur={() =>
                    updateCfg((prev) => ({
                      ...prev,
                      cloud: { ...prev.cloud, baseUrl: normalizeBaseUrl(prev.cloud.baseUrl) },
                    }))
                  }
                  placeholder="https://api.openai.com/v1"
                  className="tf-input mt-1 w-full text-xs"
                  aria-label="云端 Base URL"
                />
              </label>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[11px] text-muted">API Key（只保存在本机）</span>
                  <div className="mt-1 flex items-center gap-1.5">
                    <input
                      type={showKey ? 'text' : 'password'}
                      value={cfg.cloud.apiKey}
                      disabled={busy}
                      onChange={(e) =>
                        updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, apiKey: e.target.value } }))
                      }
                      placeholder="sk-..."
                      autoComplete="off"
                      spellCheck={false}
                      className="tf-input min-w-0 flex-1 text-xs"
                      aria-label="云端 API Key"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      className="tf-btn shrink-0 px-2 py-1 text-[11px]"
                      title={showKey ? '隐藏 Key' : '显示 Key'}
                    >
                      {showKey ? '隐藏' : '显示'}
                    </button>
                  </div>
                </label>
                <label className="block">
                  <span className="text-[11px] text-muted">转写模型</span>
                  <input
                    type="text"
                    value={cfg.cloud.transcribeModel}
                    disabled={busy}
                    onChange={(e) =>
                      updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, transcribeModel: e.target.value } }))
                    }
                    placeholder="whisper-1 / whisper-large-v3-turbo"
                    spellCheck={false}
                    className="tf-input mt-1 w-full text-xs"
                    aria-label="云端转写模型"
                  />
                </label>
              </div>
              <label className="block">
                <span className="text-[11px] text-muted">音频语言</span>
                <select
                  value={cfg.cloud.language}
                  disabled={busy}
                  onChange={(e) => updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, language: e.target.value } }))}
                  className="tf-input mt-1 w-full text-xs"
                  aria-label="音频语言"
                >
                  <option value="en">英文（推荐，识别更稳）</option>
                  <option value="">自动检测</option>
                </select>
              </label>
              <div className="rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] leading-relaxed text-muted">
                上传的是 ffmpeg 压缩后的单声道音频（16kHz · 32kbps mp3，体积约为原视频的 1/100），不会上传视频画面；
                单个音频超过约 24MB（约 1.5 小时）会被服务商拒绝，长内容建议改用本机 Whisper。
                接口需兼容 OpenAI 的 <code className="text-ink">POST /audio/transcriptions</code>（multipart，返回 verbose_json 时最准；只返回文本时按词数估算时间轴）。
              </div>
              {!isCloudConfigured(cfg) && (
                <div className="text-[11px] leading-relaxed text-muted">
                  填入 Base URL、API Key 与模型名后即可开始。没有 API Key？切到右侧「本机 Whisper」，点一键安装即可离线转写。
                </div>
              )}
            </div>
          )}

          {/* ---------- 本机 Whisper ---------- */}
          {tab === 'local' && (
            <div className="mt-3 space-y-2.5">
              {statusLoading ? (
                <div className="flex items-center gap-2 rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] text-muted">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                  正在检查本机 Whisper…
                </div>
              ) : (
                <>
                  <div className="rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] leading-relaxed text-muted">
                    {status?.installed ? (
                      <>
                        状态：<span className="font-medium text-emerald-400">已安装</span> · 当前模型{' '}
                        <span className="text-ink">{status.model}</span>
                        {status.dir ? ` · 目录 ${status.dir}` : ''}
                      </>
                    ) : engineReady ? (
                      <>状态：引擎已就绪，还需下载模型才会启用（选择下面的模型后点「下载所选模型」）。</>
                    ) : (
                      <>状态：未安装。点「一键安装 Whisper」会自动下载引擎（约 15MB）和所选模型，安装后即可离线转写。</>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {LOCAL_WHISPER_MODEL_IDS.map((m) => {
                      const meta = LOCAL_WHISPER_MODELS[m];
                      const installed = Boolean(status?.models?.[m]?.installed);
                      const active = currentModel === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            updateCfg((prev) => ({ ...prev, local: { model: m as LocalWhisperModel } }));
                            setError(null);
                          }}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition ${
                            active ? 'border-accent bg-accent/10' : 'border-line bg-surface2 hover:border-accent/60'
                          } ${busy ? 'cursor-not-allowed opacity-60' : ''}`}
                          aria-pressed={active}
                        >
                          <span className="min-w-0">
                            <span className="text-xs font-medium text-ink">{meta.label}</span>
                            <span className="ml-1.5 text-[11px] text-muted">{meta.hint}</span>
                          </span>
                          <span className="shrink-0 text-[11px] text-muted">
                            {installed ? <span className="text-emerald-400">已下载 ✓</span> : '未下载'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!modelReady || !engineReady ? (
                      <button
                        type="button"
                        onClick={() => void startInstall()}
                        disabled={busy || !desktop}
                        className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
                      >
                        {engineReady ? '下载所选模型' : '一键安装 Whisper'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void startInstall()}
                        disabled={busy || !desktop}
                        className="tf-btn px-3 py-1.5 text-xs"
                        title="重新下载引擎与当前模型（用于修复损坏文件）"
                      >
                        重新安装 / 修复
                      </button>
                    )}
                    <span className="text-[11px] leading-relaxed text-muted">
                      引擎来自 whisper.cpp 官方预编译版（b5907），模型来自 Hugging Face（hf-mirror 镜像优先）；
                      首次安装网络慢时可稍等，支持取消后重试。
                    </span>
                  </div>
                  {engineReady && !modelReady && (
                    <div className="text-[11px] leading-relaxed text-amber-400">
                      已安装的模型：{Object.entries(status?.models ?? {}).filter(([, v]) => v.installed).map(([k]) => k).join('、') || '无'}
                      ；当前选择 {currentModel} 尚未下载。
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 进行中的进度 */}
          {activeProgress && (
            <div className="mt-3 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2 text-xs text-ink">
                <span className="flex items-center gap-2">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                  {progressLabel}
                </span>
                <button
                  type="button"
                  onClick={cancelActive}
                  disabled={cancelling}
                  className="tf-btn px-2 py-0.5 text-[11px]"
                >
                  {cancelling ? '取消中…' : '取消任务'}
                </button>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface2">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: progressPct === null ? '35%' : `${progressPct}%` }}
                />
              </div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-muted">
                {run
                  ? tab === 'cloud'
                    ? '正在抽取音频并上传转写，完成后会自动替换当前条目的字幕。'
                    : '正在本机转写，完成后会自动替换当前条目的字幕；期间请保持应用运行。'
                  : '正在下载并安装本机 Whisper，可随时取消；已完成的部分会保留，下次点安装会续上。'}
              </div>
            </div>
          )}

          {/* 错误 */}
          {error && (
            <div className="mt-3 rounded-lg border border-red-400/40 bg-red-400/10 px-3 py-2 text-[11px] leading-relaxed text-red-400">
              {error}
            </div>
          )}
        </div>

        {/* 底部 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-3">
          <div className="text-[10px] leading-relaxed text-muted">
            AI 转写会替换当前条目的字幕（原字幕可重新导入）；生成后可在播放器里逐句校准时间或导出 .srt。
          </div>
          <div className="flex items-center gap-2">
            {busy ? (
              <button type="button" onClick={cancelActive} disabled={cancelling} className="tf-btn px-3 py-1.5 text-xs">
                {cancelling ? '取消中…' : '取消任务'}
              </button>
            ) : (
              <button type="button" onClick={onClose} className="tf-btn px-3 py-1.5 text-xs">
                关闭
              </button>
            )}
            <button
              type="button"
              onClick={() => void startTranscribe()}
              disabled={!desktop || busy || (tab === 'cloud' ? !isCloudConfigured(cfg) : !localReady)}
              className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
            >
              {run ? '生成中…' : tab === 'cloud' ? '开始生成字幕' : '本机转写生成字幕'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
