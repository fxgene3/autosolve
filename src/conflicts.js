import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import * as gh from "./gh.js";
import * as store from "./store.js";
import { withRetry } from "./retry.js";

function sh(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 1024 * 1024 * 32 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

// Conflict resolution gets the stronger model unconditionally — a wrong resolution silently
// reintroduces a bug or breaks someone else's unrelated change, which is worse than being slow.
const CONFLICT_MODEL = "claude-sonnet-5-5";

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

async function resolveOne(run, { attemptMerge }) {
  const repo = run.repo;
  const number = parsePrNumber(run.prUrl);
  const log = createWriteStream(join(store.logDir(), `conflicts-${run.id}.log`), { flags: "a" });

  return gh.withActingAccount(repo, number, async (actingAccount) => {
    const status = await gh.prMergeStatus(repo, number);
    if (status.state !== "OPEN") {
      log.write(`[skip] PR is ${status.state}\n`);
      log.end();
      return { ref: run.issue, outcome: "skipped", reason: status.state.toLowerCase() };
    }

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
        log.end();
        return { ref: run.issue, outcome: merged ? "merged" : "clean-not-maintainer" };
      }
      log.end();
      return { ref: run.issue, outcome: "clean" };
    }

    if (mergeable !== "CONFLICTING") {
      log.write(`[skip] mergeable state is ${mergeable}, not actionable\n`);
      log.end();
      return { ref: run.issue, outcome: "skipped", reason: mergeable };
    }

    log.write(`[conflict] resolving ${repo}#${number} as ${actingAccount}\n`);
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
          ["-p", prompt, "--permission-mode", "acceptEdits", "--allowedTools", "Bash(git *)", "--output-format", "text", "--model", CONFLICT_MODEL],
          { cwd: cloneDir, env: { ...process.env, PWD: cloneDir } } // agents may trust $PWD over cwd
        );
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`claude exited with code ${code}`))));
      });

      const stillConflicted = await sh("git", ["diff", "--name-only", "--diff-filter=U"], cloneDir);
      if (stillConflicted.trim()) {
        log.end();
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
      log.end();
      return { ref: run.issue, outcome: merged ? "resolved-and-merged" : "resolved-not-maintainer" };
    }
    log.end();
    return { ref: run.issue, outcome: "resolved" };
  });
}

// Every repo this tool has ever opened a PR in, per the local run store.
export function connectedRepos() {
  const repos = new Set();
  for (const r of store.listRuns()) {
    if (r.status === "done" && r.prUrl) repos.add(r.repo);
  }
  return [...repos];
}

export async function checkAllMergeStatus() {
  const runs = store.listRuns().filter((r) => r.status === "done" && r.prUrl);
  const results = [];
  for (const run of runs) {
    try {
      const status = await gh.withActingAccount(run.repo, parsePrNumber(run.prUrl), () => gh.prMergeStatus(run.repo, parsePrNumber(run.prUrl)));
      results.push({ ref: run.issue, pr: run.prUrl, state: status.state, mergeable: status.mergeable });
    } catch (err) {
      results.push({ ref: run.issue, pr: run.prUrl, error: err.message });
    }
  }
  return results;
}

export async function resolveAllConflicts({ attemptMerge = false } = {}) {
  const runs = store.listRuns().filter((r) => r.status === "done" && r.prUrl);
  const results = [];
  for (const run of runs) {
    try {
      results.push(await resolveOne(run, { attemptMerge }));
    } catch (err) {
      results.push({ ref: run.issue, outcome: "failed", reason: err.message });
    }
  }
  return results;
}
