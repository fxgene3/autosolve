// Transient-failure retry with exponential backoff. Used for anything that talks to GitHub
// over the network (git clone/fetch/push, gh api calls) where a single connection reset
// shouldn't fail the whole issue.
export async function withRetry(fn, { attempts = 4, baseMs = 2000, label = "operation" } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1) break;
      const delay = baseMs * 2 ** i;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${lastErr.message}`);
}
