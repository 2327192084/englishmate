/**
 * 设置页「AI 字幕」区块：配置云端转写 API 与本机 Whisper。
 *
 * 布局参考 OpenLeaner 的紧凑做法：默认只显示两张状态卡（服务商/模型/可用性 + 两个操作），
 * 点「配置 / 编辑 / 管理」才就地展开表单，避免一进设置页就是一大片输入框。
 *
 * - 云端 API：OpenAI 兼容的 `/audio/transcriptions` 接口，提供多家服务商预设（选中即回填地址与模型），
 *   也可选「自定义 / 中转站」；配置只保存在本机 localStorage（`englishmate.ai.config`），不进备份。
 * - API Key 平时只显示脱敏形式（sk-…4821）；编辑时输入框为密码态、留空不改，可一键清除。
 * - 本机 Whisper：一键安装引擎与模型，离线转写；这里能看状态、切模型、安装/修复、取消。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Segmented } from '@/components/ui';
import {
  ASSISTANT_PROVIDERS,
  CLOUD_PROVIDERS,
  CLOUD_PROVIDER_GROUPS,
  CUSTOM_PROVIDER_ID,
  assistantProviderLabel,
  cloudProviderLabel,
  describeAiStage,
  findAssistantProvider,
  findCloudProvider,
  isAssistantConfigured,
  isCloudConfigured,
  LOCAL_WHISPER_MODELS,
  LOCAL_WHISPER_MODEL_IDS,
  loadAiConfig,
  maskApiKey,
  saveAiConfig,
  type AiConfig,
  type AiRoutePreference,
  type LocalWhisperModel,
} from '@/lib/ai';
import {
  cancelAiRequest,
  desktopAi,
  getLocalWhisperStatus,
  isDesktopAiAvailable,
  newAiRequestId,
  testAssistantConnection,
  testCloudConnection,
  type AiLocalStatus,
  type AiProgressEvent,
} from '@/data/aiSubtitle';

interface InstallState {
  requestId: string;
  stage: string;
  percent?: number;
}

interface CloudTestState {
  state: 'idle' | 'testing' | 'ok' | 'fail';
  message?: string;
}

const inputCls =
  'min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink outline-none placeholder:text-muted focus:border-accent';

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export default function AiSettingsSection() {
  const desktop = isDesktopAiAvailable();
  const [cfg, setCfg] = useState<AiConfig>(() => loadAiConfig());
  const [cloudOpen, setCloudOpen] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState('');
  const [cloudTest, setCloudTest] = useState<CloudTestState>({ state: 'idle' });
  const [assistantShowKey, setAssistantShowKey] = useState(false);
  const [assistantKeyDraft, setAssistantKeyDraft] = useState('');
  const [assistantTest, setAssistantTest] = useState<CloudTestState>({ state: 'idle' });
  const [status, setStatus] = useState<AiLocalStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(desktop);
  const [install, setInstall] = useState<InstallState | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const installRef = useRef<InstallState | null>(null);
  const testSeqRef = useRef(0);
  const assistantTestSeqRef = useRef(0);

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

  const refreshStatus = useCallback(async () => {
    if (!desktop) {
      setStatusLoading(false);
      return;
    }
    const st = await getLocalWhisperStatus();
    if (aliveRef.current) {
      setStatus(st);
      setStatusLoading(false);
    }
  }, [desktop]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  /* 安装进度：订阅主进程 ai-progress 事件（只认当前安装请求的 requestId） */
  useEffect(() => {
    const bridge = desktopAi();
    if (!bridge) return;
    return bridge.onProgress((ev: AiProgressEvent) => {
      if (!aliveRef.current || !ev) return;
      setInstall((prev) => {
        if (!prev || prev.requestId !== ev.requestId) return prev;
        return { ...prev, stage: ev.stage, percent: ev.percent };
      });
    });
  }, []);

  const currentModel = cfg.local.model;
  const modelReady = Boolean(status?.models?.[currentModel]?.installed);
  const engineReady = Boolean(status?.engine);
  const localReady = Boolean(status?.installed) && modelReady;
  const cloudReady = isCloudConfigured(cfg);
  const installing = install !== null;
  const preset = findCloudProvider(cfg.cloud.provider);
  const providerLabel = cloudProviderLabel(cfg.cloud);
  const assistantReady = isAssistantConfigured(cfg);
  const assistantPreset = findAssistantProvider(cfg.assistant.provider);
  const assistantLabel = assistantProviderLabel(cfg.assistant);
  const assistantProvider = cfg.assistant.provider;

  const assistantGroups: { id: string; label: string; hint: string }[] = [
    { id: 'cn', label: '国产', hint: '国内直连可用（推荐）' },
    { id: 'intl', label: '海外', hint: '国内一般需要代理' },
    { id: 'custom', label: '自定义', hint: '任意 OpenAI 兼容端点' },
  ];

  const startInstall = async () => {
    if (installing || !desktop) return;
    const bridge = desktopAi();
    if (!bridge) return;
    setError(null);
    setInfo(null);
    const requestId = newAiRequestId();
    const next: InstallState = {
      requestId,
      stage: engineReady ? 'download-model' : 'download-engine',
      percent: 0,
    };
    installRef.current = next;
    setInstall(next);
    try {
      const res = await bridge.installLocal({ requestId, model: currentModel });
      if (!aliveRef.current) return;
      installRef.current = null;
      setInstall(null);
      if (res.ok && res.status) {
        setStatus(res.status);
        setInfo(
          res.status.installed
            ? `本机 Whisper 已就绪（${res.status.model ?? currentModel}）`
            : '本机 Whisper 安装完成，请检查模型状态',
        );
      } else if (!res.aborted) {
        setError(res.error || '安装本机 Whisper 失败');
        await refreshStatus();
      }
    } catch (err) {
      if (!aliveRef.current) return;
      installRef.current = null;
      setInstall(null);
      setError(err instanceof Error ? err.message : '安装本机 Whisper 失败');
    }
  };

  const cancelInstall = async () => {
    const id = installRef.current?.requestId;
    if (!id) return;
    setCancelling(true);
    try {
      await cancelAiRequest(id);
    } finally {
      if (aliveRef.current) setCancelling(false);
    }
  };

  const closeCloudEditor = () => {
    setCloudOpen(false);
    setShowKey(false);
    setKeyDraft('');
  };

  const beginCloudEdit = () => {
    setError(null);
    setInfo(null);
    setCloudTest({ state: 'idle' });
    setKeyDraft('');
    setShowKey(false);
    setCloudOpen(true);
  };

  const onProviderChange = (id: string) => {
    const p = findCloudProvider(id);
    setCloudTest({ state: 'idle' });
    updateCfg((prev) => {
      if (!p || p.id === CUSTOM_PROVIDER_ID) {
        return { ...prev, cloud: { ...prev.cloud, provider: id || CUSTOM_PROVIDER_ID } };
      }
      return {
        ...prev,
        cloud: {
          ...prev.cloud,
          provider: p.id,
          baseUrl: p.baseUrl,
          transcribeModel: p.defaultModel,
        },
      };
    });
  };

  const runTestCloud = async () => {
    if (cloudTest.state === 'testing' || !cloudReady) return;
    const seq = ++testSeqRef.current;
    setCloudTest({ state: 'testing' });
    const res = await testCloudConnection({
      baseUrl: cfg.cloud.baseUrl,
      apiKey: cfg.cloud.apiKey,
      model: cfg.cloud.transcribeModel,
      language: cfg.cloud.language,
    });
    if (!aliveRef.current || seq !== testSeqRef.current) return;
    setCloudTest(
      res.ok
        ? {
            state: 'ok',
            message: `连接成功${typeof res.latencyMs === 'number' ? `（${res.latencyMs} ms）` : ''}，Key 与模型可用`,
          }
        : { state: 'fail', message: res.error || '连接测试失败' },
    );
  };

  const closeAssistantEditor = () => {
    setAssistantOpen(false);
    setAssistantShowKey(false);
    setAssistantKeyDraft('');
  };

  const beginAssistantEdit = () => {
    setError(null);
    setInfo(null);
    setAssistantTest({ state: 'idle' });
    setAssistantKeyDraft('');
    setAssistantShowKey(false);
    setAssistantOpen(true);
  };

  const onAssistantProviderChange = (id: string) => {
    const p = findAssistantProvider(id);
    setAssistantTest({ state: 'idle' });
    updateCfg((prev) => {
      if (!p || p.id === CUSTOM_PROVIDER_ID) {
        return { ...prev, assistant: { ...prev.assistant, provider: id || CUSTOM_PROVIDER_ID } };
      }
      return {
        ...prev,
        assistant: {
          ...prev.assistant,
          provider: p.id,
          baseUrl: p.baseUrl,
          model: p.defaultModel,
        },
      };
    });
  };

  const runTestAssistant = async () => {
    if (assistantTest.state === 'testing' || !assistantReady) return;
    const seq = ++assistantTestSeqRef.current;
    setAssistantTest({ state: 'testing' });
    const res = await testAssistantConnection({
      baseUrl: cfg.assistant.baseUrl,
      apiKey: cfg.assistant.apiKey,
      model: cfg.assistant.model,
    });
    if (!aliveRef.current || seq !== assistantTestSeqRef.current) return;
    setAssistantTest(
      res.ok
        ? {
            state: 'ok',
            message: `连接成功${typeof res.latencyMs === 'number' ? `（${res.latencyMs} ms）` : ''}，文本助手可用`,
          }
        : { state: 'fail', message: res.error || '连接测试失败' },
    );
  };

  const installLabel = install ? describeAiStage(install.stage, install.percent) : '';
  const installPct =
    typeof install?.percent === 'number' && Number.isFinite(install.percent)
      ? Math.max(0, Math.min(100, install.percent))
      : null;

  const modeHint =
    cfg.route === 'auto'
      ? cloudReady
        ? '云端已配置：自动走云端'
        : localReady
          ? '云端未配置：自动走本机 Whisper'
          : '云端与本机都未就绪'
      : cfg.route === 'cloud'
        ? cloudReady
          ? '生成字幕走云端 API'
          : '云端 API 还没填完整'
        : localReady
          ? '生成字幕走本机 Whisper'
          : '本机 Whisper 还没装好';

  return (
    <section className="mb-4 rounded-xl border border-line bg-surface px-4 py-3.5">
      {/* 头部：标题 + 默认方式，一行搞定 */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-ink">AI 字幕</h2>
          <div className="mt-0.5 text-[11px] leading-snug text-muted">
            自动识别语音并生成带时间戳的字幕。配置只保存在本机，API Key 不会进入备份。
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted">默认方式</span>
          <Segmented<AiRoutePreference>
            size="sm"
            value={cfg.route}
            onChange={(v) => updateCfg((prev) => ({ ...prev, route: v }))}
            options={[
              { value: 'auto', label: '自动', hint: '已配置云端就走云端，否则走已安装的本机 Whisper' },
              { value: 'cloud', label: '云端 API' },
              { value: 'local', label: '本机 Whisper' },
            ]}
          />
          <span className="text-[11px] text-muted">{modeHint}</span>
        </div>
      </div>

      {!desktop && (
        <div className="mt-2.5 rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-[11px] leading-relaxed text-muted">
          当前是网页版：AI 转写需要 ffmpeg 与主进程网络能力，请在桌面客户端里使用（配置会保留在本机浏览器）。
        </div>
      )}

      <div className="mt-3 space-y-2">
        {/* 云端 API 卡片 */}
        <div className="rounded-lg border border-line bg-surface2 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-xs font-semibold text-ink">云端 API</span>
              <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted">
                {providerLabel}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  cloudReady ? 'bg-emerald-400/15 text-emerald-400' : 'bg-surface text-muted'
                }`}
              >
                {cloudReady ? '已配置' : '未配置'}
              </span>
              <span className="min-w-0 truncate text-[11px] text-muted">
                {cloudReady
                  ? `${cfg.cloud.transcribeModel} · ${cfg.cloud.baseUrl}${cfg.cloud.apiKey ? ` · ${maskApiKey(cfg.cloud.apiKey)}` : ''}`
                  : '语音识别模型 · 默认国产硅基流动（国内直连）'}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {cloudReady && !cloudOpen && (
                <button
                  type="button"
                  onClick={() => void runTestCloud()}
                  disabled={cloudTest.state === 'testing'}
                  className="tf-btn px-2.5 py-1 text-[11px]"
                >
                  {cloudTest.state === 'testing' ? '测试中…' : '测试连接'}
                </button>
              )}
              <button
                type="button"
                onClick={() => (cloudOpen ? closeCloudEditor() : beginCloudEdit())}
                className={`px-2.5 py-1 text-[11px] ${!cloudReady && !cloudOpen ? 'tf-btn tf-btn-primary' : 'tf-btn'}`}
              >
                {cloudOpen ? '收起' : cloudReady ? '编辑' : '配置'}
              </button>
            </div>
          </div>

          {cloudTest.state !== 'idle' && cloudTest.state !== 'testing' && (
            <div
              className={`mt-2 text-[11px] leading-relaxed ${
                cloudTest.state === 'ok' ? 'text-emerald-400' : 'text-red-400'
              }`}
              role="status"
            >
              {cloudTest.state === 'ok' ? '✓ ' : '✕ '}
              {cloudTest.message}
            </div>
          )}

          {cloudOpen && (
            <div className="mt-2.5 space-y-2 border-t border-line/70 pt-2.5">
              <div className="flex items-center gap-2">
                <label htmlFor="ai-provider" className="w-16 shrink-0 text-[11px] text-muted">
                  服务商
                </label>
                <select
                  id="ai-provider"
                  aria-label="云端服务商"
                  value={cfg.cloud.provider}
                  onChange={(e) => onProviderChange(e.target.value)}
                  className={inputCls}
                >
                  {CLOUD_PROVIDER_GROUPS.map((group) => {
                    const items = CLOUD_PROVIDERS.filter((p) => p.group === group.id);
                    if (items.length === 0) return null;
                    return (
                      <optgroup key={group.id} label={`${group.label} · ${group.hint}`}>
                        {items.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.id === 'siliconflow' ? '（国产 · 推荐）' : ''}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </select>
              </div>
              <div className="rounded-md bg-surface/70 px-2 py-1.5 pl-[72px] text-[11px] leading-relaxed text-muted">
                AI 字幕需要的是<b className="font-medium text-ink">语音识别（ASR）模型</b>（如 SenseVoice、Whisper），
                DeepSeek、Kimi 等聊天模型不能听音频，所以不在列表里。国产首选「硅基流动」；不想申请 Key 可直接用下方的
                <b className="font-medium text-ink">本机 Whisper</b> 离线转写。
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="ai-base-url" className="w-16 shrink-0 text-[11px] text-muted">
                  Base URL
                </label>
                <input
                  id="ai-base-url"
                  aria-label="云端 Base URL"
                  type="url"
                  spellCheck={false}
                  autoComplete="off"
                  value={cfg.cloud.baseUrl}
                  placeholder="https://api.siliconflow.cn/v1"
                  onChange={(e) => {
                    setCloudTest({ state: 'idle' });
                    updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, baseUrl: e.target.value } }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="ai-model" className="w-16 shrink-0 text-[11px] text-muted">
                  模型
                </label>
                <input
                  id="ai-model"
                  aria-label="云端转写模型"
                  list="ai-cloud-models"
                  spellCheck={false}
                  autoComplete="off"
                  value={cfg.cloud.transcribeModel}
                  placeholder="FunAudioLLM/SenseVoiceSmall"
                  onChange={(e) => {
                    setCloudTest({ state: 'idle' });
                    updateCfg((prev) => ({
                      ...prev,
                      cloud: { ...prev.cloud, transcribeModel: e.target.value },
                    }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
                <datalist id="ai-cloud-models">
                  {(preset?.models ?? []).map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                <select
                  aria-label="音频语言"
                  value={cfg.cloud.language}
                  onChange={(e) =>
                    updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, language: e.target.value } }))
                  }
                  className="shrink-0 rounded-lg border border-line bg-surface px-2 py-1.5 text-[11px] text-ink outline-none focus:border-accent"
                  title="转写语言"
                >
                  <option value="en">英文</option>
                  <option value="">自动</option>
                </select>
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="ai-key" className="w-16 shrink-0 text-[11px] text-muted">
                  API Key
                </label>
                <input
                  id="ai-key"
                  aria-label="云端 API Key"
                  type={showKey ? 'text' : 'password'}
                  spellCheck={false}
                  autoComplete="off"
                  value={keyDraft}
                  placeholder={
                    cfg.cloud.apiKey
                      ? `当前 ${maskApiKey(cfg.cloud.apiKey)}（留空表示不修改）`
                      : '粘贴 API Key，只保存在本机'
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    setKeyDraft(v);
                    setCloudTest({ state: 'idle' });
                    updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, apiKey: v.trim() } }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="tf-btn shrink-0 px-2 py-1 text-[11px]"
                  title={showKey ? '隐藏 Key' : '显示 Key'}
                >
                  {showKey ? '隐藏' : '显示'}
                </button>
                {cfg.cloud.apiKey && (
                  <button
                    type="button"
                    onClick={() => {
                      setKeyDraft('');
                      setCloudTest({ state: 'idle' });
                      updateCfg((prev) => ({ ...prev, cloud: { ...prev.cloud, apiKey: '' } }));
                    }}
                    className="tf-btn shrink-0 px-2 py-1 text-[11px]"
                  >
                    清除
                  </button>
                )}
              </div>

              <div className="pl-[72px] text-[11px] leading-relaxed text-muted">
                {preset?.note ?? '任意 OpenAI 兼容的 POST /audio/transcriptions 端点都可以填。'}
                {preset?.keyHint ? ` ${preset.keyHint}` : ''}
                {cfg.cloud.provider === CUSTOM_PROVIDER_ID
                  ? ' 地址填到 /v1 为止，不要带 /audio/transcriptions。'
                  : ''}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => void runTestCloud()}
                  disabled={cloudTest.state === 'testing' || !cloudReady}
                  className="tf-btn px-3 py-1.5 text-xs"
                  title={cloudReady ? '用一段静音样本请求一次接口' : '先填好服务商地址、Key 与模型'}
                >
                  {cloudTest.state === 'testing' ? '测试中…' : '测试连接'}
                </button>
                <span className="text-[11px] leading-relaxed text-muted">
                  上传的是压缩后的单声道音频（约原体积 1/100），不上传画面。
                </span>
                <button
                  type="button"
                  onClick={closeCloudEditor}
                  className="tf-btn tf-btn-primary ml-auto px-3 py-1.5 text-xs"
                >
                  完成
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 本机 Whisper 卡片 */}
        <div className="rounded-lg border border-line bg-surface2 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-xs font-semibold text-ink">本机 Whisper</span>
              <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted">
                离线 · 免费 · 无需 Key
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  localReady
                    ? 'bg-emerald-400/15 text-emerald-400'
                    : engineReady
                      ? 'bg-amber-400/15 text-amber-400'
                      : 'bg-surface text-muted'
                }`}
              >
                {statusLoading ? '检查中…' : localReady ? '已安装' : engineReady ? '缺模型' : '未安装'}
              </span>
              <span className="min-w-0 truncate text-[11px] text-muted">
                {statusLoading
                  ? '正在检查…'
                  : localReady
                    ? `当前模型 ${status?.model ?? currentModel}（${LOCAL_WHISPER_MODELS[currentModel]?.hint ?? ''}）`
                    : `选择模型后一键安装（默认 ${currentModel}，约 ${formatSize(LOCAL_WHISPER_MODELS[currentModel]?.sizeBytes ?? 0)}）`}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setLocalOpen((v) => !v)}
                className={`px-2.5 py-1 text-[11px] ${!localReady && !localOpen ? 'tf-btn tf-btn-primary' : 'tf-btn'}`}
              >
                {localOpen ? '收起' : localReady ? '管理' : '安装'}
              </button>
            </div>
          </div>

          {localOpen && (
            <div className="mt-2.5 space-y-2 border-t border-line/70 pt-2.5">
              {statusLoading ? (
                <div className="flex items-center gap-2 text-[11px] text-muted">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                  正在检查本机 Whisper…
                </div>
              ) : (
                <>
                  <div className="text-[11px] leading-relaxed text-muted">
                    {status?.installed ? (
                      <>
                        已安装 · 当前模型 <span className="text-ink">{status.model}</span>
                        {status.dir ? ` · ${status.dir}` : ''}
                      </>
                    ) : engineReady ? (
                      <>引擎已就绪，还需下载模型才会启用（选择下面的模型后点「下载所选模型」）。</>
                    ) : (
                      <>
                        未安装。引擎约 15MB + 模型（默认 {formatSize(384 * 1024 * 1024)} 左右），
                        点下面按钮会自动下载并配置好，装完即可离线转写。
                      </>
                    )}
                  </div>

                  <div className="grid gap-1.5 sm:grid-cols-3">
                    {LOCAL_WHISPER_MODEL_IDS.map((m) => {
                      const meta = LOCAL_WHISPER_MODELS[m];
                      const installed = Boolean(status?.models?.[m]?.installed);
                      const active = currentModel === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          disabled={installing}
                          onClick={() => {
                            setError(null);
                            setInfo(null);
                            updateCfg((prev) => ({ ...prev, local: { model: m as LocalWhisperModel } }));
                          }}
                          className={`rounded-lg border px-2.5 py-1.5 text-left transition ${
                            active ? 'border-accent bg-accent/10' : 'border-line bg-surface hover:border-accent/60'
                          } ${installing ? 'cursor-not-allowed opacity-60' : ''}`}
                          aria-pressed={active}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-[11px] font-medium text-ink">{meta.label}</span>
                            <span className="shrink-0 text-[10px] text-muted">
                              {installed ? <span className="text-emerald-400">已下载 ✓</span> : formatSize(meta.sizeBytes)}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10px] leading-snug text-muted">{meta.hint}</div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!modelReady || !engineReady ? (
                      <button
                        type="button"
                        onClick={() => void startInstall()}
                        disabled={installing || !desktop}
                        className="tf-btn tf-btn-primary px-3 py-1.5 text-xs"
                      >
                        {engineReady ? '下载所选模型' : '一键安装 Whisper'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void startInstall()}
                        disabled={installing || !desktop}
                        className="tf-btn px-3 py-1.5 text-xs"
                        title="重新下载引擎与当前模型（用于修复损坏文件）"
                      >
                        重新安装 / 修复
                      </button>
                    )}
                    <span className="text-[11px] leading-relaxed text-muted">
                      引擎 whisper.cpp b5907 · 模型 Hugging Face（镜像优先）· 可取消后重试
                    </span>
                  </div>

                  {engineReady && !modelReady && (
                    <div className="text-[11px] leading-relaxed text-amber-400">
                      已安装的模型：
                      {Object.entries(status?.models ?? {})
                        .filter(([, v]) => v.installed)
                        .map(([k]) => k)
                        .join('、') || '无'}
                      ；当前选择 {currentModel} 尚未下载。
                    </div>
                  )}
                </>
              )}

              {install && (
                <div className="rounded-lg border border-accent/40 bg-accent/5 px-3 py-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-ink">
                    <span className="flex items-center gap-2">
                      <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
                      {installLabel || '正在安装…'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void cancelInstall()}
                      disabled={cancelling}
                      className="tf-btn px-2 py-0.5 text-[11px]"
                    >
                      {cancelling ? '取消中…' : '取消任务'}
                    </button>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface2">
                    <div
                      className="h-full rounded-full bg-accent transition-all"
                      style={{ width: installPct === null ? '35%' : `${installPct}%` }}
                    />
                  </div>
                  <div className="mt-1.5 text-[11px] leading-relaxed text-muted">
                    正在下载并安装，可随时取消；已完成的部分会保留。
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 文本助手卡片 */}
        <div className="rounded-lg border border-line bg-surface2 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-xs font-semibold text-ink">文本助手</span>
              <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted">
                {assistantLabel}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  assistantReady ? 'bg-emerald-400/15 text-emerald-400' : 'bg-surface text-muted'
                }`}
              >
                {assistantReady ? '已配置' : '未配置 · 可选'}
              </span>
              <span className="min-w-0 truncate text-[11px] text-muted">
                {assistantReady
                  ? `${cfg.assistant.model} · ${cfg.assistant.baseUrl}${cfg.assistant.apiKey ? ` · ${maskApiKey(cfg.assistant.apiKey)}` : ''}`
                  : 'DeepSeek 等聊天模型 · 在线获取字幕时帮 AI 读网页找文字稿'}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {assistantReady && !assistantOpen && (
                <button
                  type="button"
                  onClick={() => void runTestAssistant()}
                  disabled={assistantTest.state === 'testing'}
                  className="tf-btn px-2.5 py-1 text-[11px]"
                >
                  {assistantTest.state === 'testing' ? '测试中…' : '测试连接'}
                </button>
              )}
              <button
                type="button"
                onClick={() => (assistantOpen ? closeAssistantEditor() : beginAssistantEdit())}
                className={`px-2.5 py-1 text-[11px] ${!assistantReady && !assistantOpen ? 'tf-btn tf-btn-primary' : 'tf-btn'}`}
              >
                {assistantOpen ? '收起' : assistantReady ? '编辑' : '配置'}
              </button>
            </div>
          </div>

          {assistantTest.state !== 'idle' && assistantTest.state !== 'testing' && (
            <div
              className={`mt-2 text-[11px] leading-relaxed ${
                assistantTest.state === 'ok' ? 'text-emerald-400' : 'text-red-400'
              }`}
              role="status"
            >
              {assistantTest.state === 'ok' ? '✓ ' : '✕ '}
              {assistantTest.message}
            </div>
          )}

          {assistantOpen && (
            <div className="mt-2.5 space-y-2 border-t border-line/70 pt-2.5">
              <label className="flex items-start gap-2 pl-[72px] text-[11px] leading-relaxed text-muted">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={cfg.assistant.enabled}
                  onChange={(e) => {
                    setAssistantTest({ state: 'idle' });
                    updateCfg((prev) => ({
                      ...prev,
                      assistant: { ...prev.assistant, enabled: e.target.checked },
                    }));
                  }}
                />
                <span>
                  启用：在线获取字幕没找到文字稿时，自动让 AI 读网页找文字稿（关闭后只做本地解析与文本助手不参与）
                </span>
              </label>
              <div className="flex items-center gap-2">
                <label htmlFor="assistant-provider" className="w-16 shrink-0 text-[11px] text-muted">
                  服务商
                </label>
                <select
                  id="assistant-provider"
                  aria-label="文本助手服务商"
                  value={assistantProvider}
                  onChange={(e) => onAssistantProviderChange(e.target.value)}
                  className={inputCls}
                >
                  {assistantGroups.map((group) => {
                    const items = ASSISTANT_PROVIDERS.filter((p) => p.group === group.id);
                    if (items.length === 0) return null;
                    return (
                      <optgroup key={group.id} label={`${group.label} · ${group.hint}`}>
                        {items.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.id === 'deepseek' ? '（国产 · 推荐）' : ''}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </select>
              </div>
              <div className="rounded-md bg-surface/70 px-2 py-1.5 pl-[72px] text-[11px] leading-relaxed text-muted">
                文本助手<b className="font-medium text-ink">不处理音频</b>，只读网页正文：在线获取字幕时，网页里没有直接抽到文字稿，
                AI 会帮你找文字稿链接或把正文整理成文字稿，再按词数估算时间轴（导入后可逐句校准）。
                DeepSeek 便宜、国内直连，适合做这件事。
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="assistant-base-url" className="w-16 shrink-0 text-[11px] text-muted">
                  Base URL
                </label>
                <input
                  id="assistant-base-url"
                  aria-label="文本助手 Base URL"
                  type="url"
                  spellCheck={false}
                  autoComplete="off"
                  value={cfg.assistant.baseUrl}
                  placeholder="https://api.deepseek.com/v1"
                  onChange={(e) => {
                    setAssistantTest({ state: 'idle' });
                    updateCfg((prev) => ({
                      ...prev,
                      assistant: { ...prev.assistant, baseUrl: e.target.value },
                    }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="assistant-model" className="w-16 shrink-0 text-[11px] text-muted">
                  模型
                </label>
                <input
                  id="assistant-model"
                  aria-label="文本助手模型"
                  list="ai-assistant-models"
                  spellCheck={false}
                  autoComplete="off"
                  value={cfg.assistant.model}
                  placeholder="deepseek-chat"
                  onChange={(e) => {
                    setAssistantTest({ state: 'idle' });
                    updateCfg((prev) => ({
                      ...prev,
                      assistant: { ...prev.assistant, model: e.target.value },
                    }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
                <datalist id="ai-assistant-models">
                  {(assistantPreset?.models ?? []).map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="assistant-key" className="w-16 shrink-0 text-[11px] text-muted">
                  API Key
                </label>
                <input
                  id="assistant-key"
                  aria-label="文本助手 API Key"
                  type={assistantShowKey ? 'text' : 'password'}
                  spellCheck={false}
                  autoComplete="off"
                  value={assistantKeyDraft}
                  placeholder={
                    cfg.assistant.apiKey
                      ? `当前 ${maskApiKey(cfg.assistant.apiKey)}（留空表示不修改）`
                      : '粘贴 API Key，只保存在本机'
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    setAssistantKeyDraft(v);
                    setAssistantTest({ state: 'idle' });
                    updateCfg((prev) => ({
                      ...prev,
                      assistant: { ...prev.assistant, apiKey: v.trim() },
                    }));
                  }}
                  className={`${inputCls} tf-mono`}
                />
                <button
                  type="button"
                  onClick={() => setAssistantShowKey((v) => !v)}
                  className="tf-btn shrink-0 px-2 py-1 text-[11px]"
                  title={assistantShowKey ? '隐藏 Key' : '显示 Key'}
                >
                  {assistantShowKey ? '隐藏' : '显示'}
                </button>
                {cfg.assistant.apiKey && (
                  <button
                    type="button"
                    onClick={() => {
                      setAssistantKeyDraft('');
                      setAssistantTest({ state: 'idle' });
                      updateCfg((prev) => ({
                        ...prev,
                        assistant: { ...prev.assistant, apiKey: '' },
                      }));
                    }}
                    className="tf-btn shrink-0 px-2 py-1 text-[11px]"
                  >
                    清除
                  </button>
                )}
              </div>

              <div className="pl-[72px] text-[11px] leading-relaxed text-muted">
                {assistantPreset?.note ?? '任意 OpenAI 兼容的 POST /chat/completions 端点都可以填。'}
                {assistantPreset?.keyHint ? ` ${assistantPreset.keyHint}` : ''}
                {cfg.assistant.provider === CUSTOM_PROVIDER_ID
                  ? ' 地址填到 /v1 为止，不要带 /chat/completions。'
                  : ''}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => void runTestAssistant()}
                  disabled={assistantTest.state === 'testing' || !assistantReady}
                  className="tf-btn px-3 py-1.5 text-xs"
                  title={
                    assistantReady ? '检查地址、Key 与模型是否可用' : '先填好服务商地址、Key 与模型，并勾选启用'
                  }
                >
                  {assistantTest.state === 'testing' ? '测试中…' : '测试连接'}
                </button>
                <span className="text-[11px] leading-relaxed text-muted">
                  只在你点「在线获取字幕」且网页没直接抽出文字稿时调用，不发送音频。
                </span>
                <button
                  type="button"
                  onClick={closeAssistantEditor}
                  className="tf-btn tf-btn-primary ml-auto px-3 py-1.5 text-xs"
                >
                  完成
                </button>
              </div>
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-lg border border-red-400/40 bg-red-400/10 px-3 py-2 text-[11px] leading-relaxed text-red-400">
            {error}
          </div>
        )}
        {info && (
          <div className="rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-[11px] leading-relaxed text-accent">
            {info}
          </div>
        )}
      </div>
    </section>
  );
}
