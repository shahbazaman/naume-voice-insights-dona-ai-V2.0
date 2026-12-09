import { useCallback, useEffect, useRef, useState } from 'react';
import WaveSurfer from 'wavesurfer.js';
import { Pause, Play, RefreshCw, Volume2 } from 'lucide-react';
import { api } from '@/lib/api';
import { fmtDuration } from '@/lib/utils';
import { Button } from './ui/button';
import { Select, Spinner } from './ui/primitives';

const RETENTION_MSG = 'Audio file was removed per retention policy; transcript and AI summary remain available.';

interface AudioUrlRes {
  url: string | null;
  audioDeleted?: boolean;
  message?: string;
}

function preferNativeAudio(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth < 768);
}

/** Fetches a short-lived signed URL (ownership checked on the server) and plays audio reliably on desktop and mobile. */
export function AudioPlayer({
  recordingId,
  audioDeletedAt,
  onTime,
}: {
  recordingId: string;
  audioDeletedAt?: string | null;
  onTime?: (t: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const ws = useRef<WaveSurfer | null>(null);
  const nativeAudio = useRef<HTMLAudioElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'fallback' | 'deleted' | 'error'>(
    audioDeletedAt ? 'deleted' : 'loading',
  );
  const [err, setErr] = useState(audioDeletedAt ? RETENTION_MSG : '');
  const [audioUrl, setAudioUrl] = useState('');
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [vol, setVol] = useState(1);
  const [reloadNonce, setReloadNonce] = useState(0);

  const applyNativeSpeed = useCallback((rate: number) => {
    setSpeed(rate);
    if (nativeAudio.current) nativeAudio.current.playbackRate = rate;
    ws.current?.setPlaybackRate(rate);
  }, []);

  useEffect(() => {
    if (audioDeletedAt) {
      setState('deleted');
      setErr(RETENTION_MSG);
      return;
    }
    let dead = false;
    let loadTimeout: ReturnType<typeof setTimeout> | undefined;
    setState('loading');
    setErr('');
    setAudioUrl('');
    setPlaying(false);
    setT(0);
    setDur(0);
    (async () => {
      try {
        const res = await api<AudioUrlRes>(`/recordings/${recordingId}/audio-url`);
        if (dead) return;
        if (res.audioDeleted || !res.url) {
          setErr(res.message || RETENTION_MSG);
          setState('deleted');
          return;
        }
        const url = res.url;
        setAudioUrl(url);

        // Mobile browsers stream reliably via native <audio> without downloading full audio blobs into AudioContext RAM.
        if (preferNativeAudio() || !box.current) {
          setState('fallback');
          return;
        }

        const switchToFallback = () => {
          if (dead) return;
          if (loadTimeout) clearTimeout(loadTimeout);
          ws.current?.destroy();
          ws.current = null;
          setState('fallback');
        };

        loadTimeout = setTimeout(switchToFallback, 5000);

        const s = WaveSurfer.create({
          container: box.current,
          url,
          height: 40,
          waveColor: '#9a74ee66',
          progressColor: '#7c49e3',
          cursorWidth: 1,
          barWidth: 2,
          barGap: 1,
          barRadius: 2,
        });
        ws.current = s;
        s.on('ready', () => {
          if (loadTimeout) clearTimeout(loadTimeout);
          if (!dead) {
            setDur(s.getDuration());
            setState('ready');
          }
        });
        s.on('timeupdate', (x) => {
          setT(x);
          onTime?.(x);
        });
        s.on('play', () => setPlaying(true));
        s.on('pause', () => setPlaying(false));
        s.on('finish', () => setPlaying(false));
        s.on('error', switchToFallback);
      } catch (e) {
        if (!dead) {
          setErr((e as Error).message);
          setState('error');
        }
      }
    })();
    return () => {
      dead = true;
      if (loadTimeout) clearTimeout(loadTimeout);
      ws.current?.destroy();
      ws.current = null;
    };
  }, [recordingId, audioDeletedAt, reloadNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state === 'deleted') {
    return (
      <p role="note" className="text-xs text-muted-foreground">
        {err || RETENTION_MSG}
      </p>
    );
  }
  if (state === 'error') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground">{err || 'No audio available for this call.'}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
          <RefreshCw className="size-3.5" />
          Reload audio
        </Button>
      </div>
    );
  }
  if (state === 'fallback' && audioUrl) {
    return (
      <div className="space-y-2">
        <audio
          ref={nativeAudio}
          controls
          playsInline
          preload="metadata"
          src={audioUrl}
          className="w-full"
          onLoadedMetadata={(e) => {
            (e.target as HTMLAudioElement).playbackRate = speed;
          }}
          onTimeUpdate={(e) => onTime?.((e.target as HTMLAudioElement).currentTime)}
          onError={() => {
            setErr('Audio stream failed or signed link expired.');
            setState('error');
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>Streaming directly via browser audio player.</span>
          <div className="flex items-center gap-2">
            <Select
              aria-label="Playback speed"
              className="h-7 w-20 text-xs"
              value={speed}
              onChange={(e) => applyNativeSpeed(Number(e.target.value))}
            >
              {[0.75, 1, 1.25, 1.5, 2].map((v) => (
                <option key={v} value={v}>
                  {v}x
                </option>
              ))}
            </Select>
            <Button type="button" size="sm" variant="ghost" onClick={() => setReloadNonce((n) => n + 1)}>
              <RefreshCw className="size-3.5" />
              Refresh link
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div ref={box} aria-label="Audio waveform" />
      {state === 'loading' && <Spinner />}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <Button
          size="icon"
          aria-label={playing ? 'Pause' : 'Play'}
          disabled={state !== 'ready'}
          onClick={() => void ws.current?.playPause()?.catch(() => setState('fallback'))}
        >
          {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
        </Button>
        <span className="font-mono text-xs text-muted-foreground">
          {fmtDuration(t)} / {fmtDuration(dur)}
        </span>
        <Select
          aria-label="Playback speed"
          className="ml-auto h-8 w-20 text-xs"
          value={speed}
          onChange={(e) => applyNativeSpeed(Number(e.target.value))}
        >
          {[0.75, 1, 1.25, 1.5, 2].map((v) => (
            <option key={v} value={v}>
              {v}x
            </option>
          ))}
        </Select>
        <div className="hidden items-center gap-2 sm:flex">
          <Volume2 className="size-4 text-muted-foreground" aria-hidden />
          <input
            aria-label="Volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={vol}
            className="w-20"
            onChange={(e) => {
              const v = Number(e.target.value);
              setVol(v);
              ws.current?.setVolume(v);
            }}
          />
        </div>
      </div>
    </div>
  );
}
