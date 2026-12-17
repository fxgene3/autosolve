import { spawn } from "node:child_process";
import { existsSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import * as gh from "./gh.js";
import * as store from "./store.js";
import { withRetry } from "./retry.js";
import { sh, as, withoutGithubTokens } from "./exec.js";
import { detectBlocked, lastLine, ClaudeBlockedError } from "./solve.js";

// Conflict resolution gets the stronger model unconditionally — a wrong resolution silently
// reintroduces a bug or breaks someone else's unrelated change, which is worse than being slow.
const CONFLICT_MODEL = "claude-sonnet-5-5";
// Merging only needs to read, stage and commit. Bare `git *` let the agent run `git -c`/aliases,
// i.e. arbitrary commands, on prompts that quote untrusted upstream code.
const CONFLICT_ALLOW = ["add", "commit", "status", "diff", "log", "show", "ls-files"]
  .flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`])
  .join(" ");

function parsePrNumber(url) {
  const m = /\/pull\/(\d+)/.exec(url || "");
  if (!m) throw new Error(`can't parse a PR number out of "${url}"`);
  return Number(m[1]);
}

async function ensureClone(repo, run, headOwner) {
  const cloneDir = join(store.workDir(), `${repo.replace("/", "__")}-${run.id}`);
  const forkRepo = `${headOwner}/${repo.split("/")[1]}`;
  if (!existsSync(cloneDir)) {
    await gh.cloneRepo(forkRepo, cloneDir, { shallow: false }); // need real history to merge
  }
  await sh("git", ["remote", "set-url", "origin", `https://github.com/${forkRepo}.git`], cloneDir).catch(() => {});
  await withRetry(() => sh("git", ["fetch", "origin", run.branch], cloneDir), { label: "fetch PR branch" });
  await sh("git", ["checkout", "-B", run.branch, `origin/${run.branch}`], cloneDir);
  return cloneDir;
}

// The account that opened the PR, which owns the fork its branch lives in. The old code looked
// up the *PR's* assignees (almost always none) and fell back to whatever account was active,
// so pushes to the fork failed. Runs before `actingAccount` was recorded fall back to the fork
// owner when we hold credentials for it.
async function prAccount(run, headOwner) {
  if (run.actingAccount) return run.actingAccount;
  if (headOwner && (await gh.listAuthedLogins()).includes(headOwner)) return headOwner;
  return null; // default account
}

async function resolveOne(run, { attemptMerge }) {
  const repo = run.repo;
  const number = parsePrNumber(run.prUrl);
  const log = createWriteStream(join(store.logDir(), `conflicts-${run.id}.log`), { flags: "a" });
  try {
    return await resolveOneLogged(run, repo, number, log, { attemptMerge });
  } finally {
    log.end();
  }
}

async function resolveOneLogged(run, repo, number, log, { attemptMerge }) {
  const actingAccount = run.actingAccount ?? null;
  return as(actingAccount, async () => {
    const status = await gh.prMergeStatus(repo, number);
    if (status.state !== "OPEN") {
      log.write(`[skip] PR is ${status.state}\n`);
      recordFinal(run, status, await gh.listAuthedLogins().catch(() => []));
      return { ref: run.issue, outcome: "skipped", reason: status.state.toLowerCase() };
    }
    const account = await prAccount(run, status.headRepositoryOwner?.login);
    if (account !== actingAccount) return resolveOneLogged({ ...run, actingAccount: account }, repo, number, log, { attemptMerge });

    let mergeable = status.mergeable;
    for (let i = 0; i < 6 && mergeable === "UNKNOWN"; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      mergeable = (await gh.prMergeStatus(repo, number)).mergeable;
    }

    if (mergeable === "MERGEABLE") {
      log.write(`[clean] no conflicts\n`);
      if (attemptMerge) {
        const merged = await gh.withMaintainerAccount(repo, async (maintainer) => {
          if (!maintainer) {
            log.write(`[merge] skipped — none of your synced accounts have merge rights on ${repo}\n`);
            return false;
          }
          await gh.mergePr(repo, number);
          log.write(`[merge] merged as ${maintainer}\n`);
          return true;
        });
        return { ref: run.issue, outcome: merged ? "merged" : "clean-not-maintainer" };
      }
      return { ref: run.issue, outcome: "clean" };
    }

    if (mergeable !== "CONFLICTING") {
      log.write(`[skip] mergeable state is ${mergeable}, not actionable\n`);
      return { ref: run.issue, outcome: "skipped", reason: mergeable };
    }

    log.write(`[conflict] resolving ${repo}#${number} as ${actingAccount ?? "default account"}\n`);
    const headOwner = status.headRepositoryOwner.login;
    const cloneDir = await ensureClone(repo, run, headOwner);
    const base = status.baseRefName;

    await sh("git", ["remote", "add", "upstream", `https://github.com/${repo}.git`], cloneDir).catch(() => {});
    await withRetry(() => sh("git", ["fetch", "upstream", base], cloneDir), { label: "fetch upstream base" });

    const mergeFailed = await sh("git", ["merge", `upstream/${base}`, "-m", `Merge ${base} to resolve conflicts`], cloneDir)
      .then(() => false)
      .catch(() => true);

    if (mergeFailed) {
      const conflicted = await sh("git", ["diff", "--name-only", "--diff-filter=U"], cloneDir);
      log.write(`[conflict] files: ${conflicted}\n`);
      const prompt = [
        `A git merge of ${base} into the branch "${run.branch}" (this PR's branch, in the repo checked out here) has conflicts.`,
        `Conflicted files:\n${conflicted}`,
        "",
        "Resolve every conflict marker. Preserve this PR's actual fix (the reason it was opened) and keep any genuinely-needed upstream changes — don't just pick one side blindly.",
        "When every conflict is resolved: `git add -A && git commit --no-edit` to complete the merge.",
        "Do not touch files that aren't part of the conflict.",
      ].join("\n\n");
      log.write(`[prompt]\n${prompt}\n\n[claude output]\n`);

      await new Promise((resolve, reject) => {
        const child = spawn(
          "claude",
          ["-p", prompt, "--permission-mode", "acceptEdits", "--allowedTools", CONFLICT_ALLOW, "--output-format", "text", "--model", CONFLICT_MODEL],
          // agents may trust $PWD over cwd; no GitHub tokens — the harness pushes, not the agent
          { cwd: cloneDir, env: { ...withoutGithubTokens(), PWD: cloneDir } }
        );
        let tail = "";
        const keep = (chunk) => { tail = (tail + chunk).slice(-4096); };
        child.stdout.on("data", keep);
        child.stderr.on("data", keep);
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) return resolve();
          const blocked = detectBlocked(tail);
          const last = lastLine(tail);
          reject(blocked ? new ClaudeBlockedError(blocked) : new Error(`claude exited with code ${code}${last ? `: ${last}` : ""}`));
        });
      });

      const stillConflicted = await sh("git", ["diff", "--name-only", "--diff-filter=U"], cloneDir);
      if (stillConflicted.trim()) {
        return { ref: run.issue, outcome: "failed", reason: `unresolved conflicts: ${stillConflicted}` };
      }
      // Agent may have committed itself; if not, the harness finishes the merge commit.
      const mergeInProgress = existsSync(join(cloneDir, ".git", "MERGE_HEAD"));
      if (mergeInProgress) {
        await sh("git", ["commit", "--no-edit"], cloneDir);
      }
    }

    await withRetry(() => sh("git", ["push", "origin", run.branch], cloneDir), { label: "push resolved branch" });
    log.write(`[push] conflict resolution pushed\n`);

    if (attemptMerge) {
      const merged = await gh.withMaintainerAccount(repo, async (maintainer) => {
        if (!maintainer) {
          log.write(`[merge] skipped — none of your synced accounts have merge rights on ${repo}\n`);
          return false;
        }
        await gh.mergePr(repo, number);
        log.write(`[merge] merged as ${maintainer} after conflict resolution\n`);
        return true;
      });
      return { ref: run.issue, outcome: merged ? "resolved-and-merged" : "resolved-not-maintainer" };
    }
    return { ref: run.issue, outcome: "resolved" };
  });
}

// PRs worth checking: done runs with a PR not already known to be merged/closed, one per PR.
function trackedRuns() {
  const byPr = new Map();
  for (const r of store.listRuns()) {
    if (r.status === "done" && r.prUrl && !r.prState) byPr.set(r.prUrl, r);
  }
  return [...byPr.values()];
}

// Every repo this tool has opened a still-tracked PR in, per the local run store.
export function connectedRepos() {
  return [...new Set(trackedRuns().map((r) => r.repo))];
}

async function pMap(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; results[i] = await worker(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

// Read-only, so a few in parallel is fine. Merged/closed PRs are recorded and skipped next time
// (previously every call re-checked all ~1,400 historical PRs one by one).
// Records the final state once a PR is merged/closed, plus whether one of *your* accounts merged
// it, so `stats` can tell maintainer acceptance apart from self-merges.
function recordFinal(run, status, logins) {
  if (status.state === "OPEN") return;
  const by = status.mergedBy?.login ?? null;
  store.updateRun(run.id, { prState: status.state, prMergedBy: by, prMergedBySelf: !!by && logins.includes(by) });
}

export async function checkAllMergeStatus({ concurrency = 8 } = {}) {
  const logins = await gh.listAuthedLogins().catch(() => []);
  return pMap(trackedRuns(), concurrency, async (run) => {
    try {
      const status = await as(run.actingAccount ?? null, () => gh.prMergeStatus(run.repo, parsePrNumber(run.prUrl)));
      recordFinal(run, status, logins);
      return { ref: run.issue, pr: run.prUrl, state: status.state, mergeable: status.mergeable };
    } catch (err) {
      // Deleted repo or suspended author: GitHub no longer shows the PR to anyone. Default account,
      // so it isn't masked by a broken token for the acting account.
      const gone = await gh.prMergeStatus(run.repo, parsePrNumber(run.prUrl)).then(() => false, (e) => /Could not resolve|Not Found/i.test(e.message));
      if (gone) {
        store.updateRun(run.id, { prState: "GONE" });
        return { ref: run.issue, pr: run.prUrl, state: "GONE", mergeable: "-" };
      }
      return { ref: run.issue, pr: run.prUrl, error: err.message };
    }
  });
}

// Sequential on purpose: each resolution may run an agent and push.
export async function resolveAllConflicts({ attemptMerge = false } = {}) {
  const results = [];
  for (const run of trackedRuns()) {
    try {
      results.push(await resolveOne(run, { attemptMerge }));
    } catch (err) {
      results.push({ ref: run.issue, outcome: "failed", reason: err.message });
      if (err.blocked) break; // the agent can't run at all; every later PR would fail the same way
    }
  }
  return results;
}
