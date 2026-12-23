// Network-flake signatures from gh/git (seen in real runs: TLS handshake timeouts, i/o timeouts,
// "error connecting to api.github.com", DNS hiccups) plus GitHub 5xx. Deliberately excludes
// 4xx/"not found"/validation errors: retrying those only delays an answer that won't change.
export const TRANSIENT_RE =
  /error connecting to|TLS handshake timeout|i\/o timeout|timed out|timeout awaiting|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|connection reset|Could not resolve host|unexpected EOF|HTTP 5\d\d|50[234] (Bad Gateway|Service Unavailable|Gateway Time)|early EOF|RPC failed/i;

export const isTransient = (err) => TRANSIENT_RE.test(err?.message || "");

// GitHub primary/secondary rate limits. Retryable, but only after a real wait: retrying within
// seconds just burns attempts (a 3-attempt/2 s retry lost 13 of 24 assignments in testing).
export const RATE_LIMIT_RE = /secondary rate limit|rate limit exceeded|abuse detection|HTTP 429|too many requests/i;
export const isRateLimited = (err) => RATE_LIMIT_RE.test(err?.message || "");
export const isRetryable = (err) => isTransient(err) || isRateLimited(err);

// Tests shrink the delays; production keeps seconds-scale backoff (minutes for rate limits).
const BASE_MS = Number(process.env.AUTOSOLVE_RETRY_BASE_MS) || 2000;
const RATE_BASE_MS = Number(process.env.AUTOSOLVE_RATE_LIMIT_BASE_MS) || 60_000;

// Retry with exponential backoff + jitter (so parallel lanes that failed together don't retry
// in lockstep). `retryIf` limits which errors are retried; default is any error, for callers
// that already handle idempotency themselves (fork, PR create, push).
export async function withRetry(fn, { attempts = 4, baseMs = BASE_MS, rateLimitBaseMs = RATE_BASE_MS, label = "operation", retryIf = () => true, onWait } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !retryIf(err)) break;
      const base = isRateLimited(err) ? rateLimitBaseMs : baseMs;
      const delay = base * 2 ** i * (0.75 + Math.random() * 0.5);
      onWait?.(delay, err);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  if (!retryIf(lastErr)) throw lastErr; // not a flake: surface the original error unchanged
  throw new Error(`${label} failed after ${attempts} attempts: ${lastErr.message}`);
}
