/**
 * 跟读录音对比（当前句）：
 *  - 「▶ 原声」：从当前句起点播放到句末停止；
 *  - 「● 录音」：getUserMedia 采集麦克风，MediaRecorder 录下自己的跟读 / 影子跟读（最长 60 秒自动停）；
 *  - 「▶ 我的录音」：回放录音，和原声对比节奏、连读、语调。
 *
 * 录音只保存在本次页面会话（Blob URL），不进 IndexedDB、不落盘；切到别的句子、
 * 离开页面或刷新就释放。桌面端需要主进程放行主窗口的麦克风权限（见 electron/main.cjs）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaCue } from '@/types';
import { player } from '@/lib/playerState';
import { formatClock } from '@/lib/subtitles';

export interface ClipRecorderProps {
  cue: MediaCue | null;
  onToast?: (msg: string) => void;
}

const MAX_RECORD_SEC = 60;

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function micErrorMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return '麦克风权限被拒绝：请在系统隐私设置中允许 EnglishMate 使用麦克风后重试';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '没有找到麦克风设备，请检查耳机 / 麦克风连接';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风正被其它程序占用，关闭后重试';
  }
  return err instanceof Error && err.message ? `无法开始录音：${err.message}` : '无法开始录音';
}

export default function ClipRecorder({ cue, onToast }: ClipRecorderProps): JSX.Element {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [recordingUrl, setRecordingUrl] = useState<string | null>(null);
  const [recDuration, setRecDuration] = useState(0);
  const [playingMine, setPlayingMine] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const discardRef = useRef(false);
  const urlRef = useRef<string | null>(null);
  const mineAudioRef = useRef<HTMLAudioElement | null>(null);
  const cueRef = useRef<MediaCue | null>(cue);
  cueRef.current = cue;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const stopTimer = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const releaseStream = () => {
    const st = streamRef.current;
    streamRef.current = null;
    if (st) {
      for (const t of st.getTracks()) {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
    }
  };

  const releaseUrl = () => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    if (mineAudioRef.current) {
      try {
        mineAudioRef.current.pause();
      } catch {
        /* ignore */
      }
    }
    setPlayingMine(false);
    setRecordingUrl(null);
    setRecDuration(0);
  };

  /* 卸载：停止录音、释放麦克风与 Blob URL */
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      discardRef.current = true;
      stopTimer();
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
      }
      releaseStream();
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopRecording = useCallback(() => {
    stopTimer();
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
  }, []);

  const startRecording = useCallback(async () => {
    if (recording) return;
    setError(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setError('当前环境不支持麦克风录音');
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      setError('当前环境不支持录音（MediaRecorder 不可用）');
      return;
    }
    const c = cueRef.current;
    if (!c) {
      setError('当前没有台词：播放到有字幕的句子再录音');
      return;
    }
    discardRef.current = false;
    releaseUrl();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      if (mountedRef.current) setError(micErrorMessage(err));
      return;
    }
    if (!mountedRef.current || discardRef.current) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    streamRef.current = stream;
    let rec: MediaRecorder;
    try {
      const mime = pickMime();
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      releaseStream();
      if (mountedRef.current) setError(micErrorMessage(err));
      return;
    }
    chunksRef.current = [];
    recorderRef.current = rec;
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
    };
    rec.onerror = () => {
      if (mountedRef.current) setError('录音过程中出错，请重试');
    };
    rec.onstop = () => {
      stopTimer();
      releaseStream();
      const chunks = chunksRef.current;
      chunksRef.current = [];
      if (!mountedRef.current) return;
      setRecording(false);
      if (discardRef.current) return;
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      if (blob.size === 0) {
        setError('没有录到声音，请检查麦克风');
        return;
      }
      const dur = Math.max(0, (Date.now() - startedAtRef.current) / 1000);
      const u = URL.createObjectURL(blob);
      urlRef.current = u;
      setRecordingUrl(u);
      setRecDuration(Math.min(MAX_RECORD_SEC, dur));
    };
    startedAtRef.current = Date.now();
    setElapsed(0);
    setRecording(true);
    try {
      rec.start();
    } catch (err) {
      releaseStream();
      setRecording(false);
      if (mountedRef.current) setError(micErrorMessage(err));
      return;
    }
    timerRef.current = window.setInterval(() => {
      const el = (Date.now() - startedAtRef.current) / 1000;
      if (mountedRef.current) setElapsed(el);
      if (el >= MAX_RECORD_SEC) {
        // 到 60 秒自动停
        if (rec.state !== 'inactive') {
          try {
            rec.stop();
          } catch {
            /* ignore */
          }
        }
      }
    }, 200);
  }, [recording, releaseStream, releaseUrl]);

  const playMine = useCallback(() => {
    const a = mineAudioRef.current;
    if (!a || !recordingUrl) return;
    if (playingMine) {
      a.pause();
      return;
    }
    a.currentTime = 0;
    void a.play().catch(() => setPlayingMine(false));
  }, [playingMine, recordingUrl]);

  const playOrigin = useCallback(() => {
    const c = cueRef.current;
    if (!c) return;
    if (mineAudioRef.current && !mineAudioRef.current.paused) mineAudioRef.current.pause();
    player.seek(c.start + 0.01);
    player.play();
    onToastRef.current?.(`播放原声 ${formatClock(c.start)}–${formatClock(c.end)}`);
  }, []);

  return (
    <div className="mt-3 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-ink">跟读录音 · 原声对比</div>
          <div className="mt-0.5 text-[11px] leading-relaxed text-muted">
            {cue
              ? '先听原声，再录下自己的跟读或影子跟读，回放对比节奏、连读和语调。录音只在本次会话保留，不会保存。'
              : '播放到有字幕的句子后，可在此跟读录音并与原声对比。'}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={playOrigin}
            disabled={!cue}
            className="tf-btn px-2.5 py-1 text-xs disabled:opacity-40"
            title="从当前句起点播放原声"
          >
            ▶ 原声{cue ? ` ${formatClock(cue.start)}–${formatClock(cue.end)}` : ''}
          </button>
          {!recording ? (
            <button
              type="button"
              onClick={() => void startRecording()}
              disabled={!cue}
              className="tf-btn tf-btn-primary px-2.5 py-1 text-xs disabled:opacity-40"
              title="录下自己的跟读（最长 60 秒）"
            >
              {recordingUrl ? '● 重录' : '● 录音'}
            </button>
          ) : (
            <button
              type="button"
              onClick={stopRecording}
              className="tf-btn px-2.5 py-1 text-xs text-error"
              title="停止录音"
            >
              ■ 停止 {elapsed.toFixed(1)}s
            </button>
          )}
        </div>
      </div>

      {error && <div className="mt-2 text-[11px] leading-relaxed text-error">{error}</div>}

      {recordingUrl && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <audio
            ref={mineAudioRef}
            src={recordingUrl}
            onPlay={() => setPlayingMine(true)}
            onPause={() => setPlayingMine(false)}
            onEnded={() => setPlayingMine(false)}
            className="hidden"
          />
          <button
            type="button"
            onClick={playMine}
            className="tf-btn px-2.5 py-1 text-xs"
            title="回放我的录音"
          >
            {playingMine ? '■ 停止' : `▶ 我的录音（${recDuration.toFixed(1)}s）`}
          </button>
          <button
            type="button"
            onClick={() => {
              releaseUrl();
              setError(null);
            }}
            className="tf-btn px-2.5 py-1 text-xs"
          >
            删除录音
          </button>
          <span className="text-[11px] text-muted">
            对比：原声 → 我的录音 → 再听原声，找差距
          </span>
        </div>
      )}
    </div>
  );
}
