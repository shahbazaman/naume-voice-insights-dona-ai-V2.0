import { AiError } from './provider.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function scrubErrorText(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{10,}|AQ\.[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{6,}/g, '[redacted]')
    .replace(/([?&](?:key|X-Amz-Signature|X-Amz-Credential)=)[^&\s]+/gi, '$1[redacted]');
}

function extractStatus(err: { status?: number; statusCode?: number; code?: string | number; error?: { code?: number }; message?: string }): number | undefined {
  const direct = err?.status ?? err?.statusCode ?? (typeof err?.code === 'number' ? err.code : undefined) ?? err?.error?.code;
  if (direct) return direct;
  if (typeof err?.message !== 'string') return undefined;
  const jsonStart = err.message.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(err.message.slice(jsonStart)) as { code?: number; error?: { code?: number } };
      if (typeof parsed?.error?.code === 'number') return parsed.error.code;
      if (typeof parsed?.code === 'number') return parsed.code;
    } catch { /* ignore non-JSON message */ }
  }
  const m = err.message.match(/\bgot status:\s*(\d{3})\b/i);
  return m ? Number(m[1]) : undefined;
}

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
  const status = extractStatus(err);
  if (status === 429) return new AiError('AI rate limit or quota reached', true, 'rate_limited', e);
  if (status === 404) return new AiError('Configured AI model is unavailable. Check GEMINI_MODEL.', false, 'model_unavailable', e);
  if (status === 401 || status === 403) return new AiError('AI credentials were rejected. Check GEMINI_API_KEY.', false, 'auth', e);
  if (status && status >= 500) return new AiError('AI service temporarily unavailable', true, 'upstream', e);
  if (status && status >= 400) return new AiError('AI request was rejected', false, 'bad_request', e);

  const s3Status = err?.$metadata?.httpStatusCode;
  if (s3Status) {
    const transient = s3Status === 429 || s3Status >= 500;
    return new AiError(`Storage error (${err?.name || `HTTP ${s3Status}`})`, transient, 'storage_error', e);
  }

  const netCode = typeof err?.code === 'string' ? err.code : err?.cause?.code;
  if (netCode && /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNABORTED|EPIPE|EHOSTUNREACH|ENETUNREACH|ERR_SSL|ERR_TLS|ERR_HTTP|UND_ERR_/.test(netCode)) {
    return new AiError('Network error talking to AI service', true, 'network', e);
  }
  const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''} ${err?.error?.message ?? ''} ${err?.error?.status ?? ''}`;
  if (/RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
    return new AiError('AI rate limit or quota reached', true, 'rate_limited', e);
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(msg)) {
    return new AiError('AI credentials were rejected. Check GEMINI_API_KEY.', false, 'auth', e);
  }
  if (/UNAVAILABLE|overloaded|try again later|INTERNAL/i.test(msg)) {
    return new AiError('AI service temporarily unavailable', true, 'upstream', e);
  }
  if (err?.name === 'AbortError' || /DEADLINE_EXCEEDED|timeout|fetch failed|socket hang up|terminated/i.test(msg)) {
    return new AiError('AI request timed out', true, 'timeout', e);
  }
  return new AiError('Unexpected AI error', false, 'unknown', e);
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
