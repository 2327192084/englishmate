/**
 * AI 生成字幕弹窗：只负责「确认当前方式 → 开始转写 → 进度/结果」。
 *
 * - 云端 API 与本机 Whisper 的配置、模型选择、安装都移到了「设置 → AI 字幕」
 *   （`src/components/AiSettingsSection.tsx`），弹窗不再重复让用户填写；
 * - 这里读取已保存的配置与本机 Whisper 状态，按 `pickAiRoute` 选出本次方式；
 *   未配置时给出明确指引和「去设置页配置」按钮；
 * - AI 配置只存在本机 localStorage（`englishmate.ai.config`），API Key 不会进入导出的学习数据备份；
 * - 转写完成后直接写入条目（替换现有字幕），提示可在播放器里继续「校准时间」「导出 .srt」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MediaItem } from '@/types';
import {
  describeAiStage,
  isCloudConfigured,
  loadAiConfig,
  pickAiRoute,
  type AiConfig,
  type AiRoute,
} from '@/lib/ai';
import {
  applyAiOutcome,
  cancelAiRequest,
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
  /** 打开「设置 → AI 字幕」配置（由看剧页提供，会先关闭本弹窗） */
  onOpenSettings?: () => void;
}

interface RunState {
  requestId: string;
  stage: string;
  percent?: number;
}

export default function AiSubtitleDialog({ item, onClose, onImported, onToast, onOpenSettings }: Props) {
  const desktop = useMemo(() => isDesktopAiAvailable(), []);
  const [cfg] = useState<AiConfig>(() => loadAiConfig());
  const [status, setStatus] = useState<AiLocalStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(desktop);
  const [run, setRun] = useState<RunState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const aliveRef = useRef(true);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /* 读取本机 Whisper 状态 */
  useEffect(() => {
    if (!desktop) {
      setStatusLoading(false);
      return;
    }
    void getLocalWhisperStatus().then((st) => {
      if (!aliveRef.current) return;
      setStatus(st);
      setStatusLoading(false);
    });
  }, [desktop]);

  const busy = run !== null;
  const cloudReady = isCloudConfigured(cfg);
  const modelReady = Boolean(status?.models?.[cfg.local.model]?.installed);
  const localReady = Boolean(status?.installed) && modelReady;
  const route: AiRoute | null = statusLoading ? null : pickAiRoute(cfg, localReady);

  const cancelActive = useCallback(() => {
    const id = run?.requestId;
    if (!id) return;
    setCancelling(true);
    void cancelAiRequest(id).finally(() => {
      if (aliveRef.current) setCancelling(false);
    });
  }, [run]);

  /* Esc：有任务先取消，否则关闭 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (run) cancelActive();
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [run, cancelActive, onClose]);

  /* ---------- 开始转写 ---------- */
  const startTranscribe = async () => {
    if (busy || !desktop) return;
    setError(null);
    if (!route) {
      setError('还没有可用的转写方式：请先到「设置 → AI 字幕」配置云端 API，或安装本机 Whisper。');
      return;
    }
    const requestId = newAiRequestId();
    const onProgress = (ev: AiProgressEvent) => {
      if (!aliveRef.current || !ev) return;
      setRun((prev) => (prev && prev.requestId === requestId ? { ...prev, stage: ev.stage, percent: ev.percent } : prev));
    };
    setRun({ requestId, stage: route === 'local' ? 'extract' : 'compress', percent: undefined });
    try {
      const out = await transcribeItemWithAi({
        route,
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

  const progressLabel = run ? describeAiStage(run.stage, run.percent) : '';
  const progressPct =
    typeof run?.percent === 'number' && Number.isFinite(run.percent)
      ? Math.max(0, Math.min(100, run.percent))
      : null;

  /* 没有可用方式时的指引 */
  const missingHint = (() => {
    if (cloudReady || localReady) return null;
    if (cfg.route === 'cloud') {
      return '默认方式为「云端 API」，但 Base URL / API Key / 模型还没填完整。';
    }
    if (cfg.route === 'local') {
      return status?.installed && !modelReady
        ? `默认方式为「本机 Whisper」，但当前模型 ${cfg.local.model} 还没下载。`
        : '默认方式为「本机 Whisper」，但引擎/模型还没安装。';
    }
    return '云端 API 与本机 Whisper 都还没有就绪。';
  })();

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
              自动识别语音并生成带时间戳的字幕。转写方式与 API 配置在「设置 → AI 字幕」里管理。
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

          {/* 当前方式 */}
          {statusLoading ? (
            <div className="flex items-center gap-2 rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] text-muted">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
              正在读取 AI 字幕配置与本机 Whisper 状态…
            </div>
          ) : route ? (
            <div className="rounded-lg border border-accent/40 bg-accent/5 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      当前方式
                    </span>
                    {route === 'cloud' ? '云端 API' : '本机 Whisper'}
                  </div>
                  <div className="mt-1 break-all text-[11px] leading-relaxed text-muted">
                    {route === 'cloud'
                      ? `模型 ${cfg.cloud.transcribeModel} · ${cfg.cloud.baseUrl}`
                      : `模型 ${cfg.local.model}（离线转写，音频不出本机）`}
                    {cfg.route === 'auto' ? ' · 自动选择' : ''} ·{' '}
                    {route === 'cloud'
                      ? '上传 ffmpeg 压缩后的单声道音频（16kHz · 32kbps mp3），不会上传画面'
                      : '用本机 Whisper 识别，首次可能稍慢'}
                  </div>
                </div>
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    disabled={busy}
                    className="tf-btn shrink-0 px-2.5 py-1 text-[11px]"
                  >
                    修改配置
                  </button>
                )}
              </div>
              {route === 'cloud' && (
                <div className="mt-2 text-[11px] leading-relaxed text-muted">
                  单个音频超过约 24MB（约 1.5 小时）会被服务商拒绝，长内容建议改用本机 Whisper。接口需兼容 OpenAI 的{' '}
                  <code className="text-ink">POST /audio/transcriptions</code>（multipart，返回 verbose_json 时最准；只返回文本时按词数估算时间轴）。
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2.5">
              <div className="text-xs font-semibold text-ink">还没有可用的 AI 转写方式</div>
              <div className="mt-1 text-[11px] leading-relaxed text-muted">
                {missingHint} 请到「设置 → AI 字幕」填写云端 API（Base URL / API Key / 模型），或安装本机 Whisper。
              </div>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="tf-btn tf-btn-primary mt-2 px-3 py-1.5 text-xs"
                >
                  去设置页配置
                </button>
              )}
            </div>
          )}

          {/* 进行中的进度 */}
          {run && (
            <div className="mt-3 rounded-lg border border-accent/40 bg-accent/5 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2 text-xs text-ink">
                <span className="flex items-center gap-2">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                  {progressLabel || '正在转写…'}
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
                {route === 'local'
                  ? '正在本机转写，完成后会自动替换当前条目的字幕；期间请保持应用运行。'
                  : '正在抽取音频并上传转写，完成后会自动替换当前条目的字幕。'}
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
              disabled={!desktop || busy || !route}
              className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
            >
              {run ? '生成中…' : route === 'local' ? '本机转写生成字幕' : '开始生成字幕'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
