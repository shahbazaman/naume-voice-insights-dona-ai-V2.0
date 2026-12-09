import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../config/env.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

export const SPEECH_ENHANCE_FILTER = 'highpass=f=85,lowpass=f=7600,afftdn=nr=12:nf=-25:tn=1,dynaudnorm=f=150:g=15:p=0.9';
export const SPEECH_ENHANCE_TRIM_FILTER =
  'highpass=f=85,lowpass=f=7600,afftdn=nr=12:nf=-25:tn=1,silenceremove=stop_periods=-1:stop_duration=1.5:stop_threshold=-42dB,dynaudnorm=f=150:g=15:p=0.9';

export interface EnhanceResult {
  path: string;
  mimeType: string;
  enhanced: boolean;
}

export type FfmpegRunner = (args: string[], timeoutMs: number) => Promise<void>;

const defaultRunner: FfmpegRunner = async (args, timeoutMs) => {
  await execFileAsync('ffmpeg', args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
};

/**
 * Runs zero-cost local ffmpeg speech enhancement (hum removal, adaptive noise reduction,
 * optional >1.5s dead-silence trimming, dynamic voice leveling for quiet callers, 16 kHz mono lossless FLAC)
 * before AI transcription. Falls back cleanly to the original audio if ffmpeg is unavailable or fails.
 */
export async function enhanceAudioForTranscription(
  inputPath: string,
  originalMimeType: string,
  workDir: string,
  opts: { enabled?: boolean; trimSilence?: boolean; timeoutMs?: number; runner?: FfmpegRunner } = {},
): Promise<EnhanceResult> {
  const enabled = opts.enabled ?? env().AUDIO_DENOISE_ENABLED;
  if (!enabled) return { path: inputPath, mimeType: originalMimeType, enhanced: false };

  const trimSilence = opts.trimSilence ?? env().AUDIO_TRIM_SILENCE;
  const filter = trimSilence ? SPEECH_ENHANCE_TRIM_FILTER : SPEECH_ENHANCE_FILTER;
  const outPath = path.join(workDir, 'enhanced.flac');
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const run = opts.runner ?? defaultRunner;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-threads', '1',
    '-i', inputPath,
    '-vn', '-sn', '-dn',
    '-af', filter,
    '-ac', '1', '-ar', '16000',
    '-c:a', 'flac', '-compression_level', '5',
    outPath,
  ];

  try {
    await run(args, timeoutMs);
    const st = await stat(outPath);
    if (st.size < 256) return { path: inputPath, mimeType: originalMimeType, enhanced: false };
    return { path: outPath, mimeType: 'audio/flac', enhanced: true };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== 'ENOENT') {
      logger.warn({ code, err: (err as Error)?.message?.slice(0, 160) }, 'audio enhance skipped, using original');
    }
    return { path: inputPath, mimeType: originalMimeType, enhanced: false };
  }
}
