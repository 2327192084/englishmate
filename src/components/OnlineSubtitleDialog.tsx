/**
 * 在线获取文字稿 / 字幕弹窗。
 *
 * 两种来源：
 * 1. 在线查找：桌面端由主进程抓取单集网页 / 文字稿页（podcast:transcript → 单集页 → 页内文字稿链接），
 *    自动抽取文字稿并按词数估算时间轴，也支持直接抓 .srt / .vtt / 纯文本地址；
 * 2. 手动兜底：粘贴文字稿文字（或字幕文本 / 上传本地字幕文件）。
 * 导入前先给出预览；没有逐句时间戳的文字稿会提示「时间轴为估算，可导入后逐句校准」。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaItem } from '@/types';
import { isDesktopMediaAvailable } from '@/data/media';
import {
  buildPastedCandidate,
  findOnlineSubtitle,
  importOnlineSubtitle,
  type OnlineSubtitleCandidate,
  type OnlineSubtitleErrorCode,
} from '@/data/onlineSubtitle';
import { formatCueTime } from '@/lib/subtitles';
import { cuesToSrt } from '@/lib/transcript';
import { assistantProviderLabel, isAssistantConfigured, loadAiConfig } from '@/lib/ai';

export interface OnlineSubtitleDialogProps {
  item: MediaItem;
  /** 预填的网页地址（单集页 / 文字稿页） */
  initialUrl?: string;
  onClose: () => void;
  /** 导入成功：父级更新当前条目、提示并关闭弹窗 */
  onImported: (item: MediaItem, candidate: OnlineSubtitleCandidate) => void;
  /** 选用本地字幕文件（复用父级文件选择器） */
  onPickSubtitleFile?: () => void;
  /** 找不到文字稿时直接用 AI 听写生成（桌面端） */
  onAiGenerate?: () => void;
  /** 去设置页的「AI 字幕 → 文本助手」配置聊天模型（DeepSeek 等） */
  onOpenSettings?: () => void;
  onToast?: (msg: string) => void;
}

type Phase = 'idle' | 'searching' | 'done' | 'error';

const SOURCE_LABEL: Record<string, string> = {
  'page-transcript': '网页文字稿',
  jsonld: '网页数据（JSON-LD）',
  article: '网页正文',
  plain: '粘贴的文字稿',
  'subtitle-file': '字幕文件',
  assistant: 'AI 助手提取',
};

function sourceLabel(candidate: OnlineSubtitleCandidate): string {
  if (candidate.isSubtitleFile) {
    return candidate.assistantUsed ? 'AI 助手找到的字幕文件' : '字幕文件';
  }
  if (candidate.source === 'assistant' || candidate.assistantUsed) return 'AI 助手提取';
  return SOURCE_LABEL[candidate.source] ?? '在线文字稿';
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

const ERROR_HINT: Partial<Record<OnlineSubtitleErrorCode, string>> = {
  'fetch-failed': '抓取失败',
  'no-transcript': '没有找到文字稿',
  'no-url': '缺少地址',
  'web-unsupported': '网页版不支持在线抓取',
};

export default function OnlineSubtitleDialog({
  item,
  initialUrl,
  onClose,
  onImported,
  onPickSubtitleFile,
  onAiGenerate,
  onOpenSettings,
  onToast,
}: OnlineSubtitleDialogProps) {
  const defaultUrl = (initialUrl ?? item.pageUrl ?? '').trim();
  const [url, setUrl] = useState(defaultUrl);
  const [phase, setPhase] = useState<Phase>('idle');
  const [candidate, setCandidate] = useState<OnlineSubtitleCandidate | null>(null);
  const [error, setError] = useState<{ message: string; code?: OnlineSubtitleErrorCode } | null>(null);
  const [pageUrl, setPageUrl] = useState<string | undefined>(item.pageUrl);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [desktop] = useState<boolean>(() => isDesktopMediaAvailable());
  const [assistantInfo] = useState(() => {
    const cfg = loadAiConfig();
    return {
      ready: isAssistantConfigured(cfg),
      label: assistantProviderLabel(cfg.assistant),
      model: cfg.assistant.model || '未设置模型',
    };
  });
  const startedRef = useRef(false);
  const resultRef = useRef<HTMLDivElement | null>(null);

  const runSearch = useCallback(
    async (override?: string) => {
      const target = (override ?? url).trim();
      setPhase('searching');
      setError(null);
      setCandidate(null);
      setPasteOpen(false);
      setPasteError(null);
      const res = await findOnlineSubtitle(item, target ? { url: target } : {});
      if (res.ok) {
        const first = res.candidates[0];
        setCandidate(first);
        setPageUrl(res.pageUrl ?? item.pageUrl);
        setPhase('done');
      } else {
        setError({ message: res.error, code: res.code });
        setPageUrl(res.pageUrl ?? item.pageUrl);
        setPhase('error');
      }
    },
    [item, url],
  );

  // 打开弹窗时如果条目本身带单集网页 / 文字稿地址，自动查一次
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (!desktop) return;
    if (!defaultUrl && !item.transcriptUrl && !item.pageUrl) return;
    void runSearch('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [importing, onClose]);

  const handleFind = () => {
    const target = url.trim();
    if (target && !/^https?:\/\//i.test(target)) {
      setError({ message: '地址需要以 http:// 或 https:// 开头', code: 'no-url' });
      setPhase('error');
      return;
    }
    void runSearch(target);
  };

  const handlePasteParse = () => {
    const res = buildPastedCandidate(pasteText, item.duration);
    if (!res.ok) {
      setPasteError(res.error);
      return;
    }
    setPasteError(null);
    setCandidate(res.candidate);
    setError(null);
    setPhase('done');
    setPasteOpen(false);
  };

  const handleDownloadSrt = () => {
    if (!candidate) return;
    const srt = cuesToSrt(candidate.cues);
    const blob = new Blob([srt], { type: 'application/x-subrip;charset=utf-8' });
    const link = document.createElement('a');
    const safe = item.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'subtitles';
    link.href = URL.createObjectURL(blob);
    link.download = `${safe}.srt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    onToast?.('已下载 .srt 文件（可自行校对后再导入）');
  };

  const handleImport = async () => {
    if (!candidate || importing) return;
    setImporting(true);
    try {
      const updated = await importOnlineSubtitle(item, candidate);
      onImported(updated, candidate);
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : '导入字幕失败');
    } finally {
      setImporting(false);
    }
  };

  const openRef = pageUrl || defaultUrl || undefined;
  const host = candidate ? hostOf(candidate.url) : '';
  const previewParagraphs = candidate
    ? candidate.isSubtitleFile
      ? candidate.cues
          .slice(0, 6)
          .map((c) => `${formatCueTime(c.start)}  ${c.text}${c.zh ? `  /  ${c.zh}` : ''}`)
      : candidate.paragraphs.slice(0, 3)
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="在线获取文字稿或字幕"
      onClick={(e) => {
        if (e.target === e.currentTarget && !importing) onClose();
      }}
    >
      <div
        ref={resultRef}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
      >
        {/* 头部 */}
        <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-ink">在线获取文字稿 / 字幕</div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-muted">
              从播客订阅或单集网页里找文字稿并切成字幕；没有逐句时间轴时按词数估算，导入后可逐句校准。
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={importing}
            className="tf-btn shrink-0 px-2 py-1 text-xs"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>

        {/* 内容区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {!desktop && (
            <div className="mb-3 rounded-lg border border-line bg-surface2 px-3 py-2 text-[11px] leading-relaxed text-muted">
              当前是网页版，浏览器无法直接跨域抓取外部网页：可以直接粘贴文字稿文字，或上传本地字幕文件；在线自动查找请在桌面端使用。
            </div>
          )}

          {/* URL 行 */}
          {desktop && (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                handleFind();
              }}
            >
              <input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="粘贴单集网页 / 文字稿网页 / .srt 地址（留空则用订阅里的单集网页）"
                className="min-w-0 flex-1 rounded-lg border border-line bg-surface2 px-3 py-2 text-xs text-ink outline-none placeholder:text-muted focus:border-accent"
                aria-label="文字稿或网页地址"
              />
              <button
                type="submit"
                disabled={phase === 'searching'}
                className="tf-btn tf-btn-primary px-3 py-2 text-xs"
              >
                {phase === 'searching' ? '查找中…' : '查找'}
              </button>
            </form>
          )}

          {desktop && (!url.trim() || url.trim() !== defaultUrl) && (
            <div className="mt-1.5 text-[11px] leading-relaxed text-muted">
              {defaultUrl
                ? '留空直接点「查找」：依次尝试订阅声明的文字稿地址和单集网页（含页内文字稿链接）。'
                : '这一集没有单集网页地址；可以粘贴文字稿网页地址，或使用下方「粘贴文字稿 / 上传字幕文件」。'}
            </div>
          )}

          {/* 查找中 */}
          {phase === 'searching' && (
            <div className="mt-4 flex items-center gap-2 rounded-lg border border-line bg-surface2 px-3 py-3 text-xs text-muted">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
              <span>
                正在查找文字稿…
                {assistantInfo.ready && (
                  <span className="text-muted/80">
                    （网页里没直接抽到文字稿时，会请 AI 助手 {assistantInfo.label} 读页面帮忙找）
                  </span>
                )}
              </span>
            </div>
          )}

          {/* 错误 */}
          {phase === 'error' && error && (
            <div className="mt-4 rounded-lg border border-line bg-surface2 px-3 py-3">
              <div className="text-xs font-medium text-ink">
                {ERROR_HINT[error.code ?? 'no-transcript'] ?? '没有找到文字稿'}
              </div>
              <div className="mt-1 text-[11px] leading-relaxed text-muted">{error.message}</div>
              {!assistantInfo.ready && onOpenSettings && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-surface px-2.5 py-2 text-[11px] leading-relaxed text-muted">
                  <span>
                    在「设置 → AI 字幕 → 文本助手」配置 DeepSeek 等聊天模型后，没抽到文字稿的网页会自动让 AI
                    读页面帮忙找文字稿。
                  </span>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="tf-btn shrink-0 px-2.5 py-1 text-[11px]"
                  >
                    去配置 AI 助手
                  </button>
                </div>
              )}
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {openRef && (
                  <a
                    href={openRef}
                    target="_blank"
                    rel="noreferrer"
                    className="tf-btn px-3 py-1.5 text-xs"
                    title="在系统浏览器中打开原网页，复制文字稿后再粘贴回来"
                  >
                    打开原网页 ↗
                  </a>
                )}
                <button type="button" onClick={() => setPasteOpen(true)} className="tf-btn px-3 py-1.5 text-xs">
                  粘贴文字稿
                </button>
                {onPickSubtitleFile && (
                  <button type="button" onClick={onPickSubtitleFile} className="tf-btn px-3 py-1.5 text-xs">
                    上传字幕文件
                  </button>
                )}
                {desktop && onAiGenerate && (
                  <button
                    type="button"
                    onClick={onAiGenerate}
                    className="tf-btn px-3 py-1.5 text-xs"
                    title="没有现成文字稿时，用 AI 听写音频生成带时间戳的字幕（云端 API 或本机 Whisper）"
                  >
                    AI 听写生成字幕
                  </button>
                )}
                {desktop && (
                  <button type="button" onClick={handleFind} className="tf-btn px-3 py-1.5 text-xs">
                    重新查找
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 结果预览 */}
          {phase === 'done' && candidate && (
            <div className="mt-4 rounded-lg border border-line bg-surface2 px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                  {sourceLabel(candidate)}
                </span>
                {candidate.assistantUsed && (
                  <span
                    className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] text-emerald-400"
                    title={`由文本助手（${assistantInfo.label}）分析网页后找到/整理`}
                  >
                    AI 助手 · {assistantInfo.label}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink" title={candidate.title}>
                  {candidate.title || '（无标题）'}
                </span>
                {host && <span className="shrink-0 text-[10px] text-muted">{host}</span>}
              </div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-muted">
                {candidate.isSubtitleFile
                  ? `共 ${candidate.cues.length} 句，时间轴来自字幕文件，可直接导入。`
                  : `共切成 ${candidate.cues.length} 句字幕。${
                      candidate.estimated
                        ? '文字稿没有逐句时间戳，时间轴为按词数估算，导入后可用「校准时间」逐句微调。'
                        : ''
                    }`}
              </div>
              {previewParagraphs.length > 0 && (
                <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto rounded-md border border-line bg-surface px-2.5 py-2">
                  {previewParagraphs.map((p, i) => (
                    <p key={i} className="whitespace-pre-wrap text-[11px] leading-relaxed text-ink/85">
                      {p.length > 360 ? `${p.slice(0, 360)}…` : p}
                    </p>
                  ))}
                </div>
              )}
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleImport()}
                  disabled={importing}
                  className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
                >
                  {importing ? '正在导入…' : '导入为字幕'}
                </button>
                <button type="button" onClick={handleDownloadSrt} disabled={importing} className="tf-btn px-3 py-1.5 text-xs">
                  下载 .srt 校对
                </button>
                {desktop && (
                  <button
                    type="button"
                    onClick={handleFind}
                    disabled={importing}
                    className="tf-btn px-3 py-1.5 text-xs"
                  >
                    重新查找
                  </button>
                )}
                <button type="button" onClick={() => setPasteOpen(true)} className="tf-btn px-3 py-1.5 text-xs">
                  粘贴文字稿
                </button>
              </div>
              {candidate.url && (
                <div className="mt-2 truncate text-[10px] text-muted" title={candidate.url}>
                  来源：{candidate.url}
                </div>
              )}
            </div>
          )}

          {/* 粘贴区 */}
          {pasteOpen && (
            <div className="mt-4 rounded-lg border border-line bg-surface2 px-3 py-3">
              <div className="text-xs font-medium text-ink">粘贴文字稿 / 字幕文本</div>
              <div className="mt-1 text-[11px] leading-relaxed text-muted">
                从网页复制的纯文字稿，或 SRT / VTT / ASS 字幕文本都可以；纯文字会按句子切分并估算时间轴。
              </div>
              <textarea
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  setPasteError(null);
                }}
                rows={7}
                placeholder="把文字稿或字幕文本粘贴到这里…"
                className="mt-2 w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-xs leading-relaxed text-ink outline-none placeholder:text-muted focus:border-accent"
                aria-label="文字稿文本"
              />
              {pasteError && <div className="mt-1.5 text-[11px] text-red-400">{pasteError}</div>}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button type="button" onClick={handlePasteParse} className="tf-btn tf-btn-primary px-3 py-1.5 text-xs">
                  解析并预览
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPasteOpen(false);
                    setPasteError(null);
                  }}
                  className="tf-btn px-3 py-1.5 text-xs"
                >
                  收起
                </button>
              </div>
            </div>
          )}

          {/* 底部快捷入口 */}
          {!pasteOpen && (phase === 'idle' || phase === 'done' || phase === 'error') && (
            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3 text-[11px] text-muted">
              <span>找不到文字稿？</span>
              <button type="button" onClick={() => setPasteOpen(true)} className="tf-btn px-2.5 py-1 text-[11px]">
                粘贴文字稿
              </button>
              {onPickSubtitleFile && (
                <button type="button" onClick={onPickSubtitleFile} className="tf-btn px-2.5 py-1 text-[11px]">
                  上传字幕文件
                </button>
              )}
              {desktop && onAiGenerate && (
                <button
                  type="button"
                  onClick={onAiGenerate}
                  className="tf-btn px-2.5 py-1 text-[11px]"
                  title="用 AI 听写音频生成带时间戳的字幕（云端 API 或本机 Whisper）"
                >
                  AI 听写生成字幕
                </button>
              )}
              {openRef && (
                <a
                  href={openRef}
                  target="_blank"
                  rel="noreferrer"
                  className="tf-btn px-2.5 py-1 text-[11px]"
                  title="在浏览器打开原网页，复制文字稿"
                >
                  打开原网页 ↗
                </a>
              )}
            </div>
          )}
        </div>

        {/* 底部 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5">
          <div className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted">
            <div>
              {desktop && onAiGenerate
                ? '没有现成文字稿？让 AI 听写音频直接生成带时间戳的字幕。'
                : '网页文字稿没有逐句时间轴时按词数估算，导入后可逐句校准。'}
            </div>
            {desktop &&
              (assistantInfo.ready ? (
                <div className="mt-0.5 text-muted/80" data-assistant-status="ready">
                  AI 助手已就绪：{assistantInfo.label} · {assistantInfo.model}（网页没直接抽到文字稿时自动帮找）
                </div>
              ) : onOpenSettings ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5" data-assistant-status="off">
                  <span>AI 助手未配置：配置 DeepSeek 等聊天模型，可让 AI 帮你从网页里找文字稿</span>
                  <button type="button" onClick={onOpenSettings} className="tf-btn px-2 py-0.5 text-[11px]">
                    去配置
                  </button>
                </div>
              ) : null)}
          </div>
          <div className="flex items-center gap-2">
            {desktop && onAiGenerate && (
              <button
                type="button"
                onClick={onAiGenerate}
                className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
                title="用 AI 听写音频生成带时间戳的字幕（云端 API 或本机 Whisper）"
              >
                AI 听写生成字幕
              </button>
            )}
            <button type="button" onClick={onClose} disabled={importing} className="tf-btn px-3 py-1.5 text-xs">
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
