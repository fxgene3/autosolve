// Solves an explicit list of issue refs under a single account, with its own concurrency.
// Runs as a child process with GH_TOKEN + AUTOSOLVE_ACCOUNT set in the environment, so every
// `gh`/git call inside solveIssue authenticates as that account without touching the shared
// `gh` active-account state (which would race across parallel account processes).
import { solveIssue } from "../src/solve.js";

const account = process.env.AUTOSOLVE_ACCOUNT || "?";
const model = process.env.AUTOSOLVE_MODEL || "opencode-go/deepseek-v4-pro";
const concurrency = Math.max(1, Number(process.env.AUTOSOLVE_CONCURRENCY) || 4);
const refs = process.argv.slice(2);

async function pMap(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

await pMap(refs, concurrency, async (ref) => {
  console.log(`[${account}] solving ${ref}`);
  try {
    const r = await solveIssue(ref, { model, account });
    console.log(`[${account}] done ${ref}: ${r.prUrl}`);
  } catch (err) {
    console.log(`[${account}] ${err.blocked ? "blocked" : "failed"} ${ref}: ${err.message}`);
  }
});

console.log(`[${account}] finished ${refs.length} issue(s)`);
