import { z } from 'zod';

export const TranscriptionSchema = z.object({
  language: z.string().min(2).max(10),
  timestamps_available: z.boolean(),
  speakers: z.array(z.object({ id: z.string().max(10), role: z.enum(['agent', 'customer', 'other', 'unknown']) })).max(20),
  segments: z.array(z.object({
    speaker: z.string().max(10), text: z.string().min(1),
    start_seconds: z.number().min(0).optional(), end_seconds: z.number().min(0).optional(),
  })).min(1).max(5000),
});
export type TranscriptionResult = z.infer<typeof TranscriptionSchema>;

export const TranslationSchema = z.object({
  segments: z.array(z.object({ index: z.number().int().min(0), text: z.string() })),
});
export type TranslationResult = z.infer<typeof TranslationSchema>;

export const SummarySchema = z.object({
  overview: z.string(), key_points: z.array(z.string()), customer_requirements: z.array(z.string()),
  decisions: z.array(z.string()), action_items: z.array(z.string()), follow_up_suggestions: z.array(z.string()),
  important_events: z.array(z.string()), outcome: z.string(), key_highlights: z.array(z.string()), keywords: z.array(z.string()),
});
export type SummaryResult = z.infer<typeof SummarySchema>;

export const InsightsSchema = z.object({
  call_type: z.enum(['personal', 'work', 'unknown']),
  sentiment: z.enum(['positive', 'neutral', 'negative']),
  customer_intent: z.string(), topics: z.array(z.string()), customer_concerns: z.array(z.string()),
  urgency: z.enum(['low', 'medium', 'high']), resolution_status: z.enum(['resolved', 'unresolved', 'follow_up_needed', 'unknown']),
  recommended_actions: z.array(z.string()), risk_indicators: z.array(z.string()),
});
export type InsightsResult = z.infer<typeof InsightsSchema>;

export const DIMENSIONS = [
  'communication_clarity', 'professionalism', 'empathy', 'active_listening', 'responsiveness',
  'product_knowledge', 'customer_handling', 'follow_up_quality', 'conversation_management',
] as const;
export const PerformanceSchema = z.object({
  dimensions: z.array(z.object({
    dimension: z.enum(DIMENSIONS),
    insufficient_evidence: z.boolean(),
    score: z.number().min(0).max(100).optional(),
    reason: z.string(),
    evidence: z.array(z.object({ quote: z.string(), at_seconds: z.number().min(0).optional() })).max(5),
  })),
  headline: z.object({ professional: z.number().min(0).max(100), happiness: z.number().min(0).max(100), service: z.number().min(0).max(100) }).optional(),
});
export type PerformanceResult = z.infer<typeof PerformanceSchema>;

export const CombinedAnalysisSchema = z.object({
  summary: SummarySchema,
  insights: InsightsSchema,
  performance: PerformanceSchema,
});
export type CombinedAnalysisResult = z.infer<typeof CombinedAnalysisSchema>;
