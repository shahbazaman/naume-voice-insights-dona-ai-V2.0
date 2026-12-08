import { aiProvider } from './index.js';
import { TranscriptionSchema } from './schemas.js';
import { prompts } from './promptTemplates.js';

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

export function normalizeLanguageCode(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (LANG_ALIASES[clean]) return LANG_ALIASES[clean];
  const primary = clean.split(/[-_]/)[0];
  if (LANG_ALIASES[primary]) return LANG_ALIASES[primary];
  return primary.slice(0, 10);
}

export async function transcribe(audio: { path: string; mimeType: string }): Promise<NormalizedTranscript> {
  const p = prompts.transcribe();
  const r = await aiProvider().generateJson({ task: 'transcribe', system: p.system, prompt: p.prompt, schema: TranscriptionSchema, audio });
  const d = r.data;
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
    language: normalizeLanguageCode(d.language), segments, speakers, model: r.model, mock: r.mock, usage: r.usage,
    timestampsAvailable: useTimes && segments.some((s) => s.start !== undefined),
    fullText: segments.map((s) => `${speakers.find((x) => x.id === s.speakerId)?.label}: ${s.text}`).join('\n'),
  };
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
