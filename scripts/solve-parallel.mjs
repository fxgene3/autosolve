// Sweep every locally-authenticated GitHub account, collect its assigned open issues (deduped
// against already-done runs and across accounts), then solve all of them in PARALLEL — one child
// process per account, each pinned to its own token via GH_TOKEN.
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import * as gh from "../src/gh.js";
import * as store from "../src/store.js";

const exec = promisify(execFile);
const sh = (cmd, args) =>
  exec(cmd, args, { maxBuffer: 1024 * 1024 * 32 }).then((r) => r.stdout.trim());

const MODEL = process.env.AUTOSOLVE_MODEL || "opencode-go/deepseek-v4-pro";
const CONCURRENCY = Math.max(1, Number(process.env.AUTOSOLVE_CONCURRENCY) || 4);

const done = new Set(store.listRuns().filter((r) => r.status === "done").map((r) => r.issue));
const logins = await gh.listAuthedLogins();

// Sequential token + issue sweep (safe: nothing else is running yet).
const plan = [];
const seen = new Set();
for (const login of logins) {
  await gh.switchAccount(login);
  let token = null;
  try { token = await sh("gh", ["auth", "token"]); } catch { /* no usable token */ }
  const issues = await gh.listAssignedIssues().catch(() => []);
  const refs = [];
  for (const i of issues) {
    const ref = `${i.repository.nameWithOwner}#${i.number}`;
    if (done.has(ref) || seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  if (token && refs.length) plan.push({ account: login, token, refs });
}

if (!plan.length) {
  console.log("Nothing to solve.");
  process.exit(0);
}

console.log(`${seen.size} unique issue(s) across ${plan.length} account(s):`);
for (const p of plan) console.log(`  [${p.account}] ${p.refs.length}`);
console.log("");

const children = plan.map(
  (p) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["scripts/account-batch.mjs", ...p.refs], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          GH_TOKEN: p.token,
          AUTOSOLVE_ACCOUNT: p.account,
          AUTOSOLVE_MODEL: MODEL,
          AUTOSOLVE_CONCURRENCY: String(CONCURRENCY),
        },
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.on("close", (code) => resolve({ account: p.account, code }));
    })
);

const results = await Promise.all(children);
console.log("\n=== parallel solve finished ===");
for (const r of results) console.log(`  [${r.account}] exit ${r.code}`);
