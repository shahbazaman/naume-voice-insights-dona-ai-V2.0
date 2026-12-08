import { AiError } from './provider.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function classifyError(e: unknown): AiError {
  if (e instanceof AiError) return e;
  const err = e as {
    status?: number;
    statusCode?: number;
    code?: string | number;
    message?: string;
    name?: string;
    error?: { code?: number; status?: string; message?: string };
    cause?: { code?: string; message?: string; name?: string };
    $metadata?: { httpStatusCode?: number };
  };
  let status = err?.status ?? err?.statusCode ?? (typeof err?.code === 'number' ? err.code : undefined) ?? err?.error?.code;
  if (!status && typeof err?.message === 'string' && err.message.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(err.message) as { error?: { code?: number } };
      if (typeof parsed?.error?.code === 'number') status = parsed.error.code;
    } catch { /* ignore non-JSON message */ }
  }
  if (status === 429) return new AiError('AI rate limit or quota reached', true, 'rate_limited');
  if (status === 404) return new AiError('Configured AI model is unavailable. Check GEMINI_MODEL.', false, 'model_unavailable');
  if (status === 401 || status === 403) return new AiError('AI credentials were rejected. Check GEMINI_API_KEY.', false, 'auth');
  if (status && status >= 500) return new AiError('AI service temporarily unavailable', true, 'upstream');
  if (status && status >= 400) return new AiError('AI request was rejected', false, 'bad_request');

  const s3Status = err?.$metadata?.httpStatusCode;
  if (s3Status) {
    const transient = s3Status === 429 || s3Status >= 500;
    return new AiError(`Storage error (${err?.name || `HTTP ${s3Status}`})`, transient, 'storage_error');
  }

  const netCode = typeof err?.code === 'string' ? err.code : err?.cause?.code;
  if (netCode && /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNABORTED|UND_ERR_/.test(netCode)) {
    return new AiError('Network error talking to AI service', true, 'network');
  }
  const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''} ${err?.error?.message ?? ''}`;
  if (/UNAVAILABLE|overloaded|try again later/i.test(msg)) {
    return new AiError('AI service temporarily unavailable', true, 'upstream');
  }
  if (err?.name === 'AbortError' || /timeout|fetch failed|socket hang up|terminated/i.test(msg)) {
    return new AiError('AI request timed out', true, 'timeout');
  }
  return new AiError('Unexpected AI error', false, 'unknown');
}

export async function withRetry<T>(fn: () => Promise<T>, opts = { attempts: 4, baseMs: 1000, maxMs: 20_000 }): Promise<T> {
  let last: AiError | undefined;
  for (let i = 0; i < opts.attempts; i++) {
    try { return await fn(); } catch (e) {
      last = classifyError(e);
      if (!last.transient || i === opts.attempts - 1) throw last;
      const delay = Math.min(opts.maxMs, opts.baseMs * 2 ** i) * (0.5 + Math.random() / 2); // exponential backoff + jitter
      await sleep(process.env.NODE_ENV === 'test' ? 1 : delay);
    }
  }
  throw last!;
}
