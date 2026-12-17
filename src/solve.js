import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, writeFileSync, chmodSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import * as gh from "./gh.js";
import * as store from "./store.js";
import { withRetry } from "./retry.js";

function sh(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 1024 * 1024 * 32 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

// Fast by default: most of these issues are small, well-specified bugs, not architecture work.
// Callers can still override with an explicit model for anything that looks gnarlier.
const DEFAULT_MODEL = "claude-haiku-5-5";
// If the fast pass makes no changes at all, escalate once to a stronger model with a looser
// prompt instead of just giving up — "no changes" is usually the fast model declining to
// explore an abstract/EPIC issue, not proof there's nothing to do.
const ESCALATION_MODEL = "claude-sonnet-5-5";

// Claude Code prints these when it can't run at all (usage cap or dead login). Every further
// solve would fail the same way until the reset, so callers stop the batch instead of burning it.
const BLOCKED_RE = /hit your (?:session |weekly |usage |5-hour |daily )?limit[^\n]*|usage limit reached[^\n]*|Failed to authenticate[^\n]*|OAuth session expired[^\n]*|Please run \/login[^\n]*/i;

export class ClaudeBlockedError extends Error {
  constructor(detail) {
    super(`claude unavailable: ${detail.trim()}`);
    this.blocked = true;
  }
}

// Same shell allowlist for every agent. (npm/node can still run arbitrary code — that's the
// existing trust level for claude, not a new one.)
const ALLOWED_CMDS = ["git", "npm", "yarn", "pnpm", "node", "jest", "pytest"];

// `--model provider/model` (has a slash) runs through opencode, which reaches any provider it
// has configured; anything else is a Claude model run through Claude Code.
export function agentFor(model) {
  return model.includes("/") ? "opencode" : "claude";
}

function agentCommand(model, prompt) {
  if (agentFor(model) === "opencode") {
    return { cmd: "opencode", args: ["run", "--model", model, "--auto", "--archived", prompt] };
  }
  return {
    cmd: "claude",
    args: [
      "-p", prompt,
      "--permission-mode", "acceptEdits",
      "--allowedTools", ALLOWED_CMDS.map((c) => `Bash(${c} *)`).join(" "),
      "--output-format", "text",
      "--model", model,
    ],
  };
}

// opencode v2.2.7 only enforces permissions from opencode.json in the working dir
// (OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT are ignored — verified by a bash-only probe), and
// `--auto` approves everything not denied. So write the allowlist into the clone, read-only,
// and keep it out of the commit.
async function prepareOpencode(cloneDir) {
  const file = join(cloneDir, "opencode.json");
  const tracked = (await sh("git", ["ls-files", "opencode.json"], cloneDir)).trim();
  if (tracked) await sh("git", ["update-index", "--skip-worktree", "opencode.json"], cloneDir);
  else appendFileSync(join(cloneDir, ".git", "info", "exclude"), "\nopencode.json\n");
  const bash = { "*": "deny" };
  for (const c of ALLOWED_CMDS) bash[`${c} *`] = "allow";
  if (existsSync(file)) chmodSync(file, 0o644);
  writeFileSync(file, JSON.stringify({ permission: { edit: "allow", bash, webfetch: "deny", websearch: "deny", external_directory: "deny" } }, null, 2));
  chmodSync(file, 0o444);
}

export function parseIssueRef(ref) {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  if (!m) throw new Error(`expected "<owner>/<repo>#<number>", got "${ref}"`);
  return { repo: m[1], number: Number(m[2]) };
}

// Bounty-program application threads (Drips Stellar Wave etc.) are pure noise for solving the
// bug — they're boilerplate "please assign me" comments with zero technical content. Dropping
// them shrinks the prompt and removes turns the agent would otherwise spend reading past them.
function isNoiseComment(c) {
  const body = c.body || "";
  return (
    /wave:application-id/.test(body) ||
    /Stellar Wave Program/.test(body) ||
    /drips-wave/.test(c.author?.login || "") ||
    /Repo Maintainers.*review their application/i.test(body)
  );
}

// Issue bodies in this tracker routinely cite the exact file (sometimes file:line) that needs
// changing. Surfacing those up front lets the agent open them directly instead of spending
// turns on ls/grep to rediscover what the report already says.
function extractFileHints(text) {
  const re = /`?((?:[\w-]+\/)+[\w.-]+\.[a-zA-Z]{1,6})(?::(\d+))?`?/g;
  const seen = new Set();
  const hints = [];
  for (const m of text.matchAll(re)) {
    const key = m[1] + (m[2] ? `:${m[2]}` : "");
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(key);
  }
  return hints;
}

function buildPrompt(issue, repo, number, { escalate = false } = {}) {
  const body = issue.body || "";
  const hints = extractFileHints(body);
  const comments = (issue.comments || []).filter((c) => !isNoiseComment(c));

  const explorationInstruction = hints.length
    ? "- Go straight to the files listed above first. Only broaden your search if they don't actually cover the issue."
    : "- The report doesn't name specific files — find the relevant code yourself (grep/ls as needed) before concluding there's nothing to change.";

  return [
    `You are solving GitHub issue ${repo}#${number} in the repository checked out at the current directory.`,
    `Issue title: ${issue.title}`,
    hints.length ? `Files the report already points to:\n${hints.map((h) => `- ${h}`).join("\n")}` : "",
    `Issue body:\n${body || "(no description)"}`,
    comments.length
      ? `Existing comments (technical only; application-queue noise removed):\n${comments.map((c) => `- ${c.author?.login ?? "someone"}: ${c.body}`).join("\n")}`
      : "",
    "",
    "Instructions:",
    explorationInstruction,
    "- Make the smallest correct change that resolves this issue. Even a process/doc issue (e.g. \"add a CONTRIBUTING.md\", \"add CODEOWNERS\") wants an actual file created with real, reasonable content — produce it rather than deciding it's out of scope.",
    "- Follow the existing code style and conventions in this repo.",
    "- Do not run the test suite and do not add tests — ship the fix itself, not verification around it.",
    "- When you are done, stage and commit your changes with `git add -A && git commit -m \"<concise message>\"`. Do not push.",
    "- Do not modify files unrelated to this issue.",
    escalate
      ? "- A faster pass at this issue already gave up without making any changes. Do not give up again — if the issue is abstract, make a reasonable, concrete judgment call about what it's asking for and implement that."
      : "",
  ].filter(Boolean).join("\n\n");
}

// `account` pins the GitHub identity for this solve. solve-all already switched to that account
// for the whole batch, and re-deriving the identity from the assignee here is unsafe at
// concurrency > 1: an issue with a *different* single assignee would switch the shared `gh`
// active account mid-batch, making sibling lanes push as the wrong user.
export async function solveIssue(ref, { model, account } = {}) {
  const { repo, number } = parseIssueRef(ref);
  const issue = await gh.viewIssue(repo, number);
  if (issue.state !== "OPEN") {
    throw new Error(`issue ${ref} is ${issue.state.toLowerCase()}, not open`);
  }

  const branch = `autosolve/issue-${number}`;
  const run = store.createRun({ repo, issue: ref, branch });
  mkdirSync(store.logDir(), { recursive: true });
  const log = createWriteStream(run.logPath, { flags: "a" });

  // Act as whichever GitHub account the issue is actually assigned to, not whoever `gh` defaults to.
  const prevAccount = await gh.whoami();
  let actingAccount = account || prevAccount;
  if (account) {
    log.write(`[account] pinned to ${account} by caller\n`);
  } else {
    try {
      const assigned = await gh.assignees(repo, number);
      if (assigned.length === 1) {
        const authed = await gh.listAuthedLogins();
        if (authed.includes(assigned[0])) {
          actingAccount = assigned[0];
          if (actingAccount !== prevAccount) {
            log.write(`[account] issue assigned to ${actingAccount}; switching from ${prevAccount}\n`);
            await gh.switchAccount(actingAccount);
          }
        } else {
          log.write(`[account] issue assigned to ${assigned[0]}, but no local gh credentials for that account — staying as ${prevAccount}\n`);
        }
      } else if (assigned.length > 1) {
        log.write(`[account] issue has multiple assignees (${assigned.join(", ")}) — staying as ${prevAccount}\n`);
      }
    } catch (err) {
      log.write(`[account] could not resolve assignee, staying as ${prevAccount}: ${err.message}\n`);
    }
  }

  let cloneDir = null;
  try {
    const base = await gh.defaultBranch(repo);
    const canPush = await gh.hasPushAccess(repo);
    let pushRepo = repo; // the repo we `git push` branches to
    let prHead = branch; // the --head argument passed to `gh pr create`

    if (!canPush) {
      log.write(`[fork] no push access to ${repo}, forking under authenticated user\n`);
      pushRepo = await gh.ensureFork(repo);
      const login = pushRepo.split("/")[0];
      prHead = `${login}:${branch}`;
      log.write(`[fork] using ${pushRepo}\n`);
    }

    cloneDir = join(store.workDir(), `${repo.replace("/", "__")}-${run.id}`);
    log.write(`[clone] ${pushRepo} -> ${cloneDir}\n`);
    await gh.cloneRepo(pushRepo, cloneDir);
    if (!canPush) {
      // `gh repo clone` already wires an `upstream` remote when the cloned repo is a fork.
      await sh("git", ["remote", "add", "upstream", `https://github.com/${repo}.git`], cloneDir).catch(() => {});
      await withRetry(() => sh("git", ["fetch", "--depth=1", "upstream", base], cloneDir), { label: "fetch upstream" });
      await sh("git", ["checkout", "-b", branch, `upstream/${base}`], cloneDir);
    } else {
      await sh("git", ["checkout", "-b", branch], cloneDir);
    }

    const diffBaseRef = canPush ? base : `upstream/${base}`;
    async function runAgentPass(prompt, passModel) {
      const { cmd, args } = agentCommand(passModel, prompt);
      if (cmd === "opencode") await prepareOpencode(cloneDir);
      await new Promise((resolve, reject) => {
        // PWD too, not just cwd: opencode takes its project dir from $PWD, so with only `cwd` it
        // edited and committed in whatever dir autosolve was launched from (seen in testing).
        const child = spawn(cmd, args, { cwd: cloneDir, env: { ...process.env, PWD: cloneDir } });
        let tail = ""; // last few KB of output, to tell "blocked" apart from a real crash
        const keep = (chunk) => { tail = (tail + chunk).slice(-4096); };
        child.stdout.on("data", keep);
        child.stderr.on("data", keep);
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) return resolve();
          const blocked = BLOCKED_RE.exec(tail);
          reject(blocked ? new ClaudeBlockedError(blocked[0]) : new Error(`${cmd} exited with code ${code}`));
        });
      });

      // Don't depend on the agent remembering to commit: stage and commit anything left dirty.
      // Non-fatal: pre-existing unrelated dirty files (e.g. case-colliding paths on a
      // case-insensitive filesystem) can make this fail even though the agent's own commit
      // already has the real fix. If so, the diffStat check below still finds it.
      const dirty = await sh("git", ["status", "--porcelain"], cloneDir);
      if (dirty.trim()) {
        log.write(`\n[harness] committing changes the agent left uncommitted\n`);
        await sh("git", ["add", "-A"], cloneDir);
        try {
          await sh("git", ["commit", "-m", `Fix: ${issue.title}\n\nResolves ${repo}#${number}.`], cloneDir);
        } catch (err) {
          log.write(`\n[harness] fallback commit failed, continuing (agent's own commit may already cover this): ${err.message}\n`);
        }
      }
      const diffStat = await sh("git", ["diff", "--stat", `${diffBaseRef}..HEAD`], cloneDir).catch(() => "");
      return diffStat.trim();
    }

    const fastPrompt = buildPrompt(issue, repo, number);
    log.write(`[prompt: fast pass, ${model || DEFAULT_MODEL}]\n${fastPrompt}\n\n[claude output]\n`);
    let usedModel = model || DEFAULT_MODEL;
    let diffStat = await runAgentPass(fastPrompt, usedModel);

    if (!diffStat && !model) {
      log.write(`\n[escalate] fast pass made no changes — retrying with ${ESCALATION_MODEL}\n`);
      const escalatedPrompt = buildPrompt(issue, repo, number, { escalate: true });
      log.write(`[prompt: escalation pass, ${ESCALATION_MODEL}]\n${escalatedPrompt}\n\n[claude output]\n`);
      usedModel = ESCALATION_MODEL;
      diffStat = await runAgentPass(escalatedPrompt, ESCALATION_MODEL);
    }

    if (!diffStat) {
      throw new Error("agent made no changes — nothing to open a PR for");
    }
    log.write(`\n[diff]\n${diffStat}\n`);

    // Force: `branch` is a deterministic, autosolve-owned name (autosolve/issue-<n>). A retried
    // solve-all for an issue that previously failed partway through can collide with a stale
    // remote branch left by that earlier attempt — safe to overwrite since nothing else pushes here.
    await withRetry(() => sh("git", ["push", "-f", "-u", "origin", branch], cloneDir), { label: "push branch" });
    if (!canPush) {
      // pushRepo is a fork we just created/pushed to for the first time — give GitHub's API
      // a moment to catch up before asking it to diff across the fork boundary.
      await gh.waitForBranch(pushRepo, branch);
    }
    const prUrl = await gh.createPr({
      repo,
      cwd: cloneDir,
      head: prHead,
      base,
      title: `Fix: ${issue.title}`,
      body: `Resolves ${repo}#${number}.\n\nOpened automatically by autosolve-cli (model: \`${usedModel}\`).\n\nCloses #${number}`,
    });

    store.updateRun(run.id, { status: "done", prUrl, model: usedModel, actingAccount, finishedAt: new Date().toISOString() });
    log.write(`\n[pr] ${prUrl}\n`);
    log.end();
    return { ...run, status: "done", prUrl };
  } catch (err) {
    // "blocked" isn't a verdict on the issue: solve-all retries it, and it stays out of failure stats.
    store.updateRun(run.id, { status: err.blocked ? "blocked" : "failed", error: err.message, actingAccount, finishedAt: new Date().toISOString() });
    log.write(`\n[error] ${err.message}\n`);
    log.end();
    throw err;
  } finally {
    // Always drop the clone: the log keeps the prompt, agent output and diffstat, and
    // resolve-conflicts re-clones (full depth) if it needs a working tree.
    // shortcut: rm errors are ignored; `autosolve clean` sweeps anything left behind.
    if (cloneDir) {
      try { store.removeDir(cloneDir); } catch {}
    }
    if (actingAccount !== prevAccount) {
      await gh.switchAccount(prevAccount).catch(() => {});
    }
  }
}
