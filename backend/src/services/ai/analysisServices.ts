import { aiProvider } from './index.js';
import { CombinedAnalysisSchema, InsightsSchema, PerformanceSchema, SummarySchema, type PerformanceResult } from './schemas.js';
import { prompts } from './promptTemplates.js';

export async function analyzeCall(transcript: string, enhancement?: string) {
  const p = prompts.analyze(transcript, enhancement);
  const r = await aiProvider().generateJson({ task: 'analyze', system: p.system, prompt: p.prompt, schema: CombinedAnalysisSchema });
  return { ...r, scores: verifyEvidence(r.data.performance, transcript) };
}

export async function summarize(transcript: string, enhancement?: string) {
  const p = prompts.summarize(transcript, enhancement);
  return aiProvider().generateJson({ task: 'summarize', system: p.system, prompt: p.prompt, schema: SummarySchema });
}
export async function extractInsights(transcript: string, enhancement?: string) {
  const p = prompts.insights(transcript, enhancement);
  return aiProvider().generateJson({ task: 'insights', system: p.system, prompt: p.prompt, schema: InsightsSchema });
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

/**
 * Anti-fabrication guard: a score is kept only when at least one quoted evidence snippet really occurs in the transcript.
 * Otherwise the dimension is downgraded to "insufficient evidence" (never to a low score).
 */
export function verifyEvidence(result: PerformanceResult, transcript: string) {
  const hay = norm(transcript);
  return result.dimensions.map((d) => {
    const evidence = d.evidence.filter((e) => e.quote.trim().length >= 4 && hay.includes(norm(e.quote)));
    const scored = !d.insufficient_evidence && d.score !== undefined;
    if (scored && evidence.length === 0) {
      return { dimension: d.dimension, score: null as number | null, reason: 'No verifiable transcript evidence was found for this dimension.', evidence: [] as typeof evidence };
    }
    return { dimension: d.dimension, score: scored ? (d.score as number) : null, reason: d.reason, evidence };
  });
}

export async function evaluatePerformance(transcript: string, enhancement?: string) {
  const p = prompts.performance(transcript, enhancement);
  const r = await aiProvider().generateJson({ task: 'performance', system: p.system, prompt: p.prompt, schema: PerformanceSchema });
  return { ...r, scores: verifyEvidence(r.data, transcript) };
}

const avg = (xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === 'number');
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : undefined;
};
/** Headline rings: use the model's headline only if at least one verified dimension supports it; else derive from verified dimensions. */
export function deriveHeadline(scores: { dimension: string; score: number | null }[], modelHeadline?: PerformanceResult['headline']) {
  const by = (names: string[]) => avg(scores.filter((s) => names.includes(s.dimension)).map((s) => s.score));
  const supported = scores.some((s) => s.score !== null);
  return {
    professional: supported ? modelHeadline?.professional ?? by(['professionalism', 'communication_clarity']) : undefined,
    happiness: supported ? modelHeadline?.happiness ?? by(['empathy', 'customer_handling', 'active_listening']) : undefined,
    service: supported ? modelHeadline?.service ?? by(['responsiveness', 'product_knowledge', 'follow_up_quality', 'conversation_management']) : undefined,
  };
}
