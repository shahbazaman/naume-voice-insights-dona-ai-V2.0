import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { GoogleGenAI, ThinkingLevel, createPartFromBase64, createPartFromUri, FileState, type Part, type ThinkingConfig } from '@google/genai';
import { env } from '../../config/env.js';
import { AiError, type AiProvider, type AiTask, type GenerateArgs, type GenerateResult, type GenerateTextArgs } from './provider.js';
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
      // Audio transcription needs HIGH thinking effort on Gemini 3+ so words and short turns are not skipped.
      return budget === 0 ? { thinkingLevel: ThinkingLevel.HIGH } : undefined;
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

  private async prepareParts(prompt: string, audio?: { path: string; mimeType: string }) {
    const parts: Array<string | Part> = [];
    let fileName: string | undefined;
    if (audio) {
      const st = await stat(audio.path);
      if (st.size <= 8 * 1024 * 1024) {
        // Send smaller audio inline to avoid Files API upload/poll/delete round-trips.
        const buf = await readFile(audio.path);
        parts.push(createPartFromBase64(buf.toString('base64'), audio.mimeType));
      } else {
        // Files API is required for larger audio; uploaded files are temporary and are deleted in `finally`.
        const f = await withRetry(() => this.ai.files.upload({ file: audio.path, config: { mimeType: audio.mimeType } }));
        fileName = f.name;
        let state = f.state; const started = Date.now();
        while (state === FileState.PROCESSING) {
          if (Date.now() - started > 300_000) throw new AiError('Audio processing timed out at the AI provider', true, 'timeout');
          await sleep(2000);
          state = (await this.ai.files.get({ name: f.name! })).state;
        }
        if (state === FileState.FAILED || !f.uri) throw new AiError('The AI provider could not read this audio file', false, 'bad_audio');
        parts.push(createPartFromUri(f.uri, f.mimeType ?? audio.mimeType));
      }
    }
    parts.push(prompt);
    return { parts, fileName };
  }

  private async invokeWithThinkingFallback(targetModel: string, contents: Array<string | Part>, baseConfig: Record<string, unknown>, task: AiTask) {
    return withRetry(async () => {
      const thinking = this.thinkingUnsupported.has(targetModel)
        ? undefined
        : buildThinkingConfig(targetModel, env().GEMINI_THINKING_BUDGET, task);
      try {
        return await this.ai.models.generateContent({
          model: targetModel,
          contents,
          config: { ...baseConfig, ...(thinking ? { thinkingConfig: thinking } : {}) },
        });
      } catch (err) {
        const e = err as { status?: number };
        if (thinking && e?.status === 400) {
          if (thinking.thinkingLevel === ThinkingLevel.HIGH) {
            try {
              return await this.ai.models.generateContent({
                model: targetModel,
                contents,
                config: { ...baseConfig, thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } },
              });
            } catch (err2) {
              if ((err2 as { status?: number })?.status !== 400) throw err2;
            }
          }
          this.thinkingUnsupported.add(targetModel);
          return await this.ai.models.generateContent({ model: targetModel, contents, config: baseConfig });
        }
        throw err;
      }
    });
  }

  private extractUsage(resp: { usageMetadata?: unknown }) {
    const meta = resp.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } | undefined;
    return {
      inputTokens: meta?.promptTokenCount,
      outputTokens: meta?.candidatesTokenCount != null ? meta.candidatesTokenCount + (meta.thoughtsTokenCount ?? 0) : undefined,
    };
  }

  async generateText(args: GenerateTextArgs): Promise<GenerateResult<string>> {
    let fileName: string | undefined;
    try {
      const prep = await this.prepareParts(args.prompt, args.audio);
      fileName = prep.fileName;
      const targetModel = args.task === 'transcribe' ? this.transcribeModel : this.model;
      const run = async (extra = ''): Promise<GenerateResult<string>> => {
        const resp = await this.invokeWithThinkingFallback(
          targetModel,
          extra ? [...prep.parts, extra] : prep.parts,
          { systemInstruction: args.system, responseMimeType: 'text/plain', temperature: 0, maxOutputTokens: 65536 },
          args.task,
        );
        const text = (resp.text ?? '').trim();
        if (!text) throw new AiError('AI returned an empty response', false, 'invalid_output');
        return { data: text, model: targetModel, mock: false, usage: this.extractUsage(resp) };
      };
      try { return await run(); } catch (e) {
        if (e instanceof AiError && e.code === 'invalid_output') return await run('Transcribe the entire audio verbatim now.');
        throw e;
      }
    } catch (e) {
      throw classifyError(e);
    } finally {
      if (fileName) await this.ai.files.delete({ name: fileName }).catch(() => undefined);
    }
  }

  async generateJson<T>(args: GenerateArgs<T>): Promise<GenerateResult<T>> {
    let fileName: string | undefined;
    try {
      const prep = await this.prepareParts(args.prompt, args.audio);
      fileName = prep.fileName;
      const jsonSchema = toJsonSchema(args.schema);
      const targetModel = args.task === 'transcribe' ? this.transcribeModel : this.model;
      const call = async (extra = ''): Promise<GenerateResult<T>> => {
        const resp = await this.invokeWithThinkingFallback(
          targetModel,
          extra ? [...prep.parts, extra] : prep.parts,
          {
            systemInstruction: args.system,
            responseMimeType: 'application/json',
            responseJsonSchema: jsonSchema,
            temperature: args.task === 'transcribe' ? 0 : 0.2,
            ...(args.task === 'transcribe' ? { maxOutputTokens: 65536 } : {}),
          },
          args.task,
        );
        const text = (resp.text ?? '').replace(/^```json\s*|```$/g, '').trim();
        const parsed = args.schema.safeParse(safeJson(text));
        if (!parsed.success) throw new AiError('AI returned output that failed schema validation', false, 'invalid_output');
        return { data: parsed.data, model: targetModel, mock: false, usage: this.extractUsage(resp) };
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
