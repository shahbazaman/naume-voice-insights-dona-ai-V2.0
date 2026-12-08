import type { ZodType } from 'zod';

export type AiTask = 'transcribe' | 'translate' | 'analyze' | 'summarize' | 'insights' | 'performance';
export interface Usage { inputTokens?: number; outputTokens?: number }
export interface GenerateArgs<T> {
  task: AiTask; system: string; prompt: string; schema: ZodType<T>;
  audio?: { path: string; mimeType: string };
}
export interface GenerateTextArgs {
  task: AiTask; system: string; prompt: string;
  audio?: { path: string; mimeType: string };
}
export interface GenerateResult<T> { data: T; usage: Usage; model: string; mock: boolean }
export interface AiProvider {
  readonly name: string;
  generateJson<T>(args: GenerateArgs<T>): Promise<GenerateResult<T>>;
  generateText?(args: GenerateTextArgs): Promise<GenerateResult<string>>;
  verifyModel?(): Promise<void>;
}
/** `transient` errors are retried by the queue; permanent ones fail the recording immediately. */
export class AiError extends Error {
  constructor(message: string, public transient: boolean, public code = 'ai_error', cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AiError';
  }
}
