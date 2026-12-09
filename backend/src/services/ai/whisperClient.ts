import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.js';
import { AiError } from './provider.js';
import { withRetry } from './retry.js';

export interface WhisperRawResult {
  language: string;
  model: string;
  segments: { start?: number; end?: number; text: string }[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
}>;

export function resolveWhisperEndpoint(rawUrl: string): string {
  const u = new URL(rawUrl.trim());
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new AiError('WHISPER_URL must use http or https', false, 'bad_request');
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if (!cleanPath.endsWith('/audio/transcriptions')) {
    u.pathname = `${cleanPath}/v1/audio/transcriptions`.replace(/\/+/g, '/');
  }
  return u.toString();
}

/**
 * Calls an OpenAI-compatible self-hosted Whisper endpoint (e.g. faster-whisper-server / Speaches on a GPU VPS)
 * for Call 1 audio transcription at zero Gemini audio-token cost.
 */
export async function transcribeWithWhisper(
  audio: { path: string; mimeType: string },
  opts: {
    url?: string;
    apiKey?: string;
    model?: string;
    timeoutMs?: number;
    fetchFn?: FetchLike;
  } = {},
): Promise<WhisperRawResult> {
  const cfg = env();
  const endpoint = resolveWhisperEndpoint(opts.url ?? cfg.WHISPER_URL!);
  const model = (opts.model ?? cfg.WHISPER_MODEL).trim();
  const apiKey = opts.apiKey ?? cfg.WHISPER_API_KEY;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const fetchFn: FetchLike = opts.fetchFn ?? (fetch as unknown as FetchLike);

  const buf = await readFile(audio.path);
  const ext = audio.mimeType.includes('flac') ? 'flac' : audio.mimeType.includes('wav') ? 'wav' : 'audio';
  const filename = path.basename(audio.path) === 'enhanced.flac' ? 'call.flac' : `call.${ext}`;

  const data = await withRetry(async () => {
    const form = new FormData();
    form.append('file', new Blob([buf], { type: audio.mimeType }), filename);
    form.append('model', model);
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');

    const headers: Record<string, string> = {};
    if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw Object.assign(new Error(body.slice(0, 300) || `Whisper HTTP ${res.status}`), { status: res.status });
    }
    return (await res.json()) as {
      language?: string;
      text?: string;
      segments?: Array<{ start?: number; end?: number; text?: string }>;
    };
  });

  const segments = (data.segments ?? [])
    .map((s) => ({
      text: (s.text ?? '').trim(),
      ...(typeof s.start === 'number' && Number.isFinite(s.start) && s.start >= 0 ? { start: Math.round(s.start * 100) / 100 } : {}),
      ...(typeof s.end === 'number' && Number.isFinite(s.end) && s.end >= 0 ? { end: Math.round(s.end * 100) / 100 } : {}),
    }))
    .filter((s) => s.text.length > 0);

  if (!segments.length && data.text?.trim()) {
    segments.push({ text: data.text.trim() });
  }
  if (!segments.length) {
    throw new AiError('Whisper returned an empty transcript', false, 'invalid_output');
  }

  return {
    language: data.language?.trim() || 'en',
    model: `whisper:${model}`,
    segments,
  };
}
