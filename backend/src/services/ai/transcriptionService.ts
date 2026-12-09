import { aiProvider } from './index.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { AiError } from './provider.js';
import { TranscriptionSchema, type TranscriptionResult } from './schemas.js';
import { prompts } from './promptTemplates.js';
import { transcribeWithWhisper } from './whisperClient.js';

export interface NormalizedTranscript {
  language: string; fullText: string; timestampsAvailable: boolean;
  segments: { start?: number; end?: number; speakerId: string; text: string }[];
  speakers: { id: string; label: string; role: string }[];
  model: string; mock: boolean; usage: { inputTokens?: number; outputTokens?: number };
}

const LANG_ALIASES: Record<string, string> = {
  english: 'en', malayalam: 'ml', hindi: 'hi', tamil: 'ta', telugu: 'te', kannada: 'kn', arabic: 'ar',
  marathi: 'mr', bengali: 'bn', gujarati: 'gu', punjabi: 'pa', urdu: 'ur', spanish: 'es', french: 'fr',
};

const VALID_ROLES = new Set(['agent', 'customer', 'other', 'unknown']);

export function normalizeLanguageCode(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (LANG_ALIASES[clean]) return LANG_ALIASES[clean];
  const primary = clean.split(/[-_]/)[0];
  if (LANG_ALIASES[primary]) return LANG_ALIASES[primary];
  return primary.slice(0, 10) || 'en';
}

function fromStructuredResult(d: TranscriptionResult) {
  const ids = new Map<string, string>(); // keep speaker ids consistent: S1, S2 ...
  const idOf = (raw: string) => { if (!ids.has(raw)) ids.set(raw, `S${ids.size + 1}`); return ids.get(raw)!; };
  const useTimes = d.timestamps_available;
  const segments = d.segments.map((s) => ({
    speakerId: idOf(s.speaker), text: s.text.trim(),
    ...(useTimes && s.start_seconds !== undefined ? { start: s.start_seconds } : {}),
    ...(useTimes && s.end_seconds !== undefined ? { end: s.end_seconds } : {}),
  }));
  const roleBy = new Map(d.speakers.map((s) => [s.id, s.role]));
  const speakers = [...ids.entries()].map(([raw, id], i) => ({ id, label: `Speaker ${i + 1}`, role: roleBy.get(raw) ?? 'unknown' }));
  return {
    language: normalizeLanguageCode(d.language), segments, speakers,
    timestampsAvailable: useTimes && segments.some((s) => s.start !== undefined),
    fullText: segments.map((s) => `${speakers.find((x) => x.id === s.speakerId)?.label}: ${s.text}`).join('\n'),
  };
}

function parseTimestampToken(tok?: string): number | undefined {
  if (!tok) return undefined;
  const parts = tok.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

export function parseVerbatimTranscript(raw: string) {
  const cleaned = raw.replace(/^```(?:text|json)?\s*|\s*```$/gi, '').trim();
  if (cleaned.startsWith('{')) {
    try {
      const parsed = TranscriptionSchema.safeParse(JSON.parse(cleaned));
      if (parsed.success) return fromStructuredResult(parsed.data);
    } catch { /* fall back to line parser */ }
  }

  let language = 'en';
  const roleByRaw = new Map<string, string>();
  const ids = new Map<string, string>();
  const idOf = (label: string) => {
    const key = label.trim().toLowerCase();
    if (!ids.has(key)) ids.set(key, `S${ids.size + 1}`);
    return ids.get(key)!;
  };
  const segments: { start?: number; speakerId: string; text: string }[] = [];
  let inTranscript = false;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!inTranscript) {
      const langMatch = line.match(/^LANG(?:UAGE)?\s*:\s*(.+)$/i);
      if (langMatch) { language = normalizeLanguageCode(langMatch[1]); continue; }
      const spkMatch = line.match(/^SPEAKERS?\s*:\s*(.+)$/i);
      if (spkMatch) {
        for (const pair of spkMatch[1].split(',')) {
          const [rawId, rawRole] = pair.split(/[=:]/).map((s) => s.trim());
          if (rawId && rawRole && VALID_ROLES.has(rawRole.toLowerCase())) {
            roleByRaw.set(rawId.toLowerCase(), rawRole.toLowerCase());
          }
        }
        continue;
      }
      if (/^TRANSCRIPT\s*:?\s*$/i.test(line)) { inTranscript = true; continue; }
    }

    const candidate = line.match(/^(?:\[(\d+(?::\d+){0,2})s?\]\s*)?([A-Za-z][A-Za-z0-9 _-]{0,20}?)(?:\s*\((agent|customer|other|unknown)\))?\s*:(?!\/\/)\s*(.+)$/i);
    const isSpeakerLabel = candidate && (
      /^(?:s\d+|speaker\s*[a-z0-9]+|agent|customer|caller|client|person\s*\d+|host|guest|other|unknown)$/i.test(candidate[2].trim()) ||
      roleByRaw.has(candidate[2].trim().toLowerCase())
    );
    if (candidate && isSpeakerLabel) {
      inTranscript = true;
      const [, ts, speakerRaw, inlineRole, text] = candidate;
      const key = speakerRaw.trim().toLowerCase();
      if (inlineRole) roleByRaw.set(key, inlineRole.toLowerCase());
      else if (!roleByRaw.has(key)) {
        if (key.includes('agent')) roleByRaw.set(key, 'agent');
        else if (key.includes('customer') || key.includes('client') || key.includes('caller')) roleByRaw.set(key, 'customer');
      }
      const start = parseTimestampToken(ts);
      segments.push({
        speakerId: idOf(speakerRaw),
        text: text.trim(),
        ...(start !== undefined ? { start } : {}),
      });
    } else if (segments.length > 0) {
      segments[segments.length - 1].text += ` ${line}`;
    } else {
      segments.push({ speakerId: idOf('S1'), text: line });
    }
  }

  if (segments.length === 0) throw new AiError('AI returned an empty transcript', false, 'invalid_output');

  const speakers = [...ids.entries()].map(([rawKey, id], i) => ({
    id,
    label: `Speaker ${i + 1}`,
    role: roleByRaw.get(rawKey) ?? roleByRaw.get(id.toLowerCase()) ?? 'unknown',
  }));

  return {
    language,
    segments,
    speakers,
    timestampsAvailable: segments.some((s) => s.start !== undefined),
    fullText: segments.map((s) => `${speakers.find((x) => x.id === s.speakerId)?.label}: ${s.text}`).join('\n'),
  };
}

export async function transcribe(
  audio: { path: string; mimeType: string },
  opts: { whisperUrl?: string; fallbackToGemini?: boolean } = {},
): Promise<NormalizedTranscript> {
  const cfg = env();
  const whisperUrl = opts.whisperUrl ?? cfg.WHISPER_URL;
  if (whisperUrl?.trim()) {
    try {
      const w = await transcribeWithWhisper(audio, { url: whisperUrl });
      const speakers = [{ id: 'S1', label: 'Speaker 1', role: 'unknown' }];
      const segments = w.segments.map((s) => ({ speakerId: 'S1', text: s.text, ...(s.start !== undefined ? { start: s.start } : {}), ...(s.end !== undefined ? { end: s.end } : {}) }));
      return {
        language: normalizeLanguageCode(w.language),
        segments,
        speakers,
        timestampsAvailable: segments.some((s) => s.start !== undefined),
        fullText: segments.map((s) => `Speaker 1: ${s.text}`).join('\n'),
        model: w.model,
        mock: false,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    } catch (err) {
      const allowFallback = opts.fallbackToGemini ?? cfg.WHISPER_FALLBACK_TO_GEMINI;
      if (!allowFallback) throw err;
      logger.warn({ err: (err as Error).message }, 'Whisper transcription failed, falling back to Gemini');
    }
  }
  const provider = aiProvider();
  if (typeof provider.generateText === 'function') {
    const p = prompts.transcribeVerbatim();
    const r = await provider.generateText({ task: 'transcribe', system: p.system, prompt: p.prompt, audio });
    return { ...parseVerbatimTranscript(r.data), model: r.model, mock: r.mock, usage: r.usage };
  }
  const p = prompts.transcribe();
  const r = await provider.generateJson({ task: 'transcribe', system: p.system, prompt: p.prompt, schema: TranscriptionSchema, audio });
  return { ...fromStructuredResult(r.data), model: r.model, mock: r.mock, usage: r.usage };
}

/** Formats segments with compact speaker IDs (S1:, S2:) to reduce prompt token bloat during analysis. */
export function formatCompactTranscript(
  segments: { start?: number | null; speakerId?: string | null; text: string }[],
  fallbackText = '',
): string {
  return (
    segments
      .map((s) => `${s.start !== undefined && s.start !== null ? `[${Math.round(s.start)}s] ` : ''}${s.speakerId ?? 'S1'}: ${s.text}`)
      .join('\n') || fallbackText
  );
}
