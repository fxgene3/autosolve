// Network-flake signatures from gh/git (seen in real runs: TLS handshake timeouts, i/o timeouts,
// "error connecting to api.github.com", DNS hiccups) plus GitHub 5xx. Deliberately excludes
// 4xx/"not found"/validation errors: retrying those only delays an answer that won't change.
export const TRANSIENT_RE =
  /error connecting to|TLS handshake timeout|i\/o timeout|timed out|timeout awaiting|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|connection reset|Could not resolve host|unexpected EOF|HTTP 5\d\d|50[234] (Bad Gateway|Service Unavailable|Gateway Time)|early EOF|RPC failed/i;

export const isTransient = (err) => TRANSIENT_RE.test(err?.message || "");

// Tests shrink the delays; production keeps seconds-scale backoff.
const BASE_MS = Number(process.env.AUTOSOLVE_RETRY_BASE_MS) || 2000;

// Retry with exponential backoff + jitter (so parallel lanes that failed together don't retry
// in lockstep). `retryIf` limits which errors are retried; default is any error, for callers
// that already handle idempotency themselves (fork, PR create, push).
export async function withRetry(fn, { attempts = 4, baseMs = BASE_MS, label = "operation", retryIf = () => true } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !retryIf(err)) break;
      const delay = baseMs * 2 ** i * (0.75 + Math.random() * 0.5);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  if (!retryIf(lastErr)) throw lastErr; // not a flake: surface the original error unchanged
  throw new Error(`${label} failed after ${attempts} attempts: ${lastErr.message}`);
}
