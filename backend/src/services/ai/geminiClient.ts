import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { GoogleGenAI, ThinkingLevel, createPartFromBase64, createPartFromUri, FileState, type Part, type ThinkingConfig } from '@google/genai';
import { env } from '../../config/env.js';
import { AiError, type AiProvider, type AiTask, type GenerateArgs, type GenerateResult } from './provider.js';
import { classifyError, withRetry } from './retry.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const STRIP_KEYS = new Set(['$schema', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum']);

function stripConstraints(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripConstraints);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (!STRIP_KEYS.has(k)) out[k] = stripConstraints(v);
    }
    return out;
  }
  return node;
}

export function toJsonSchema(schema: z.ZodType): unknown {
  // Gemini's structured-output compiler rejects large array/number bounds (e.g. maxItems: 5000); Zod still validates bounds after parsing.
  return stripConstraints(z.toJSONSchema(schema));
}

/** Selects Gemini 3+ `thinkingLevel` vs Gemini 2.x `thinkingBudget` based on model name and task. */
export function buildThinkingConfig(model: string, budget: number, task?: AiTask): ThinkingConfig | undefined {
  if (/gemini-[3-9]/i.test(model)) {
    if (task === 'transcribe') {
      // Audio transcription needs MEDIUM thinking effort on Gemini 3+ to avoid skipping words or syllables.
      return budget === 0 ? { thinkingLevel: ThinkingLevel.MEDIUM } : undefined;
    }
    return budget === 0 ? { thinkingLevel: ThinkingLevel.MINIMAL } : undefined;
  }
  if (task === 'transcribe' && budget === 0) return undefined;
  return { thinkingBudget: budget };
}

/** Direct Gemini integration (no MCP). Runs only in the backend/worker; the key never reaches a browser or the APK. */
export class GeminiProvider implements AiProvider {
  readonly name = 'gemini';
  private ai = new GoogleGenAI({ apiKey: env().GEMINI_API_KEY!, httpOptions: { timeout: 180_000 } });
  private model = env().GEMINI_MODEL;
  private transcribeModel = env().GEMINI_TRANSCRIBE_MODEL || env().GEMINI_MODEL;
  private thinkingUnsupported = new Set<string>();
  private audioTimestampUnsupported = new Set<string>();

  async verifyModel() {
    try {
      await this.ai.models.get({ model: this.model });
      if (this.transcribeModel !== this.model) {
        await this.ai.models.get({ model: this.transcribeModel });
      }
    } catch (e) {
      throw classifyError(e);
    }
  }

  async generateJson<T>(args: GenerateArgs<T>): Promise<GenerateResult<T>> {
    let fileName: string | undefined;
    try {
      const parts: Array<string | Part> = [];
      if (args.audio) {
        const st = await stat(args.audio.path);
        if (st.size <= 8 * 1024 * 1024) {
          // Send smaller audio inline to avoid Files API upload/poll/delete round-trips.
          const buf = await readFile(args.audio.path);
          parts.push(createPartFromBase64(buf.toString('base64'), args.audio.mimeType));
        } else {
          // Files API is required for larger audio; uploaded files are temporary and are deleted in `finally`.
          const f = await withRetry(() => this.ai.files.upload({ file: args.audio!.path, config: { mimeType: args.audio!.mimeType } }));
          fileName = f.name;
          let state = f.state; const started = Date.now();
          while (state === FileState.PROCESSING) {
            if (Date.now() - started > 300_000) throw new AiError('Audio processing timed out at the AI provider', true, 'timeout');
            await sleep(2000);
            state = (await this.ai.files.get({ name: f.name! })).state;
          }
          if (state === FileState.FAILED || !f.uri) throw new AiError('The AI provider could not read this audio file', false, 'bad_audio');
          parts.push(createPartFromUri(f.uri, f.mimeType ?? args.audio.mimeType));
        }
      }
      parts.push(args.prompt);
      const jsonSchema = toJsonSchema(args.schema);

      const targetModel = args.task === 'transcribe' ? this.transcribeModel : this.model;
      const call = async (extra = ''): Promise<GenerateResult<T>> => {
        const resp = await withRetry(async () => {
          const baseConfig = {
            systemInstruction: args.system,
            responseMimeType: 'application/json',
            responseJsonSchema: jsonSchema,
            temperature: args.task === 'transcribe' ? 0 : 0.2,
            ...(args.task === 'transcribe' ? { maxOutputTokens: 65536 } : {}),
          };
          const thinking = this.thinkingUnsupported.has(targetModel)
            ? undefined
            : buildThinkingConfig(targetModel, env().GEMINI_THINKING_BUDGET, args.task);
          const useAudioTs = args.task === 'transcribe' && !this.audioTimestampUnsupported.has(targetModel);
          const contents = extra ? [...parts, extra] : parts;
          try {
            return await this.ai.models.generateContent({
              model: targetModel,
              contents,
              config: {
                ...baseConfig,
                ...(thinking ? { thinkingConfig: thinking } : {}),
                ...(useAudioTs ? { audioTimestamp: true } : {}),
              },
            });
          } catch (err) {
            const e = err as { status?: number };
            if ((thinking || useAudioTs) && e?.status === 400) {
              if (useAudioTs) {
                this.audioTimestampUnsupported.add(targetModel);
                try {
                  return await this.ai.models.generateContent({
                    model: targetModel,
                    contents,
                    config: {
                      ...baseConfig,
                      ...(thinking ? { thinkingConfig: thinking } : {}),
                    },
                  });
                } catch (err2) {
                  const e2 = err2 as { status?: number };
                  if (thinking && e2?.status === 400) {
                    this.thinkingUnsupported.add(targetModel);
                    return await this.ai.models.generateContent({ model: targetModel, contents, config: baseConfig });
                  }
                  throw err2;
                }
              }
              this.thinkingUnsupported.add(targetModel);
              return await this.ai.models.generateContent({ model: targetModel, contents, config: baseConfig });
            }
            throw err;
          }
        });
        const text = (resp.text ?? '').replace(/^```json\s*|```$/g, '').trim();
        const parsed = args.schema.safeParse(safeJson(text));
        if (!parsed.success) throw new AiError('AI returned output that failed schema validation', false, 'invalid_output');
        const meta = resp.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } | undefined;
        return {
          data: parsed.data, model: targetModel, mock: false,
          usage: {
            inputTokens: meta?.promptTokenCount,
            outputTokens: meta?.candidatesTokenCount != null ? meta.candidatesTokenCount + (meta.thoughtsTokenCount ?? 0) : undefined,
          },
        };
      };
      try { return await call(); } catch (e) {
        // One bounded retry for invalid JSON only; every other error type is handled by withRetry/classify.
        if (e instanceof AiError && e.code === 'invalid_output') return await call('Return ONLY valid JSON that matches the schema exactly.');
        throw e;
      }
    } catch (e) {
      throw classifyError(e);
    } finally {
      if (fileName) await this.ai.files.delete({ name: fileName }).catch(() => undefined);
    }
  }
}
function safeJson(s: string): unknown { try { return JSON.parse(s); } catch { return undefined; } }
