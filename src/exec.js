import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { withRetry, isTransient } from "./retry.js";

// Which GitHub account the current async call chain acts as. Replaces `gh auth switch`, which
// mutated one machine-wide "active account" and let parallel lanes push as each other
// (49 historical runs failed with "Permission ... denied to <wrong account>").
const ctx = new AsyncLocalStorage();
const tokens = new Map(); // login -> token, per process

// Env vars that would override the per-call token, and that must never reach an agent.
export const GITHUB_TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

export function withoutGithubTokens(env = process.env) {
  const out = { ...env };
  for (const k of GITHUB_TOKEN_VARS) delete out[k];
  return out;
}

export function currentAccount() {
  return ctx.getStore()?.login ?? null;
}

function rawExec(cmd, args, { cwd, env, maxBuffer = 1024 * 1024 * 32 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env, maxBuffer }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

async function verifiedToken(login) {
  // Read from gh's own store for that user; without stripping env, an ambient GH_TOKEN would win.
  const token = await rawExec("gh", ["auth", "token", "--hostname", "github.com", "-u", login], { env: withoutGithubTokens() });
  // gh's keyring can hold the wrong token under a login (seen live: one account's entry
  // authenticated as another). Acting on it would push and comment as someone else, so check once.
  const actual = await rawExec("gh", ["api", "user", "--jq", ".login"], { env: { ...withoutGithubTokens(), GH_TOKEN: token } });
  if (actual.toLowerCase() !== login.toLowerCase()) {
    throw new Error(`gh's stored token for ${login} authenticates as ${actual} — fix with: gh auth logout -u ${login} && gh auth login`);
  }
  return token;
}

async function tokenFor(login) {
  if (!tokens.has(login)) {
    const p = withRetry(() => verifiedToken(login), { attempts: 4, label: `token for ${login}`, retryIf: isTransient });
    tokens.set(login, p);
    p.catch(() => tokens.delete(login));
  }
  return tokens.get(login);
}

// Run `fn` acting as `login` (null = whatever gh/env would use by default). Nests and is safe
// under concurrency: each async chain sees only its own account.
export function as(login, fn) {
  return ctx.run(login ? { login } : undefined, fn);
}

// Runs gh/git/etc. as the current account: GH_TOKEN covers gh, and git over HTTPS too, because
// gh's credential helper (configured via `gh auth setup-git`) hands GH_TOKEN to git.
export async function sh(cmd, args, cwd, opts = {}) {
  const login = currentAccount();
  const env = login ? { ...withoutGithubTokens(), GH_TOKEN: await tokenFor(login) } : process.env;
  return rawExec(cmd, args, { cwd, env, ...opts });
}
