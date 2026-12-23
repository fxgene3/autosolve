import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, writeFileSync, chmodSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import * as gh from "@autosolve/core/gh";
import * as store from "@autosolve/core/store";
import { withRetry } from "@autosolve/core/retry";
import { sh, as, withoutGithubTokens } from "@autosolve/core/exec";
import { checkpoint, isStopping, track, killTree, InterruptedError } from "@autosolve/core/lifecycle";

// Fast by default: most of these issues are small, well-specified bugs, not architecture work.
// Callers can still override with an explicit model for anything that looks gnarlier.
const DEFAULT_MODEL = "claude-haiku-5-5";
// If the fast pass makes no changes at all, escalate once to a stronger model with a looser
// prompt instead of just giving up — "no changes" is usually the fast model declining to
// explore an abstract/EPIC issue, not proof there's nothing to do.
const ESCALATION_MODEL = "claude-sonnet-5-5";

// The agent prints these when it can't run at all (usage cap, no credits, dead login). Every
// further solve would fail the same way until it's fixed, so callers stop the batch instead of
// burning it. opencode's "Insufficient balance" was 79 of 80 historical opencode crashes.
const BLOCKED_RE = /hit your (?:session |weekly |usage |5-hour |daily )?limit[^\n]*|usage limit reached[^\n]*|Failed to authenticate[^\n]*|OAuth session expired[^\n]*|Please run \/login[^\n]*|Insufficient balance[^\n]*/i;

// Only checked on a non-zero exit, and only against the end of the output, so an issue that
// merely talks about "usage limits" doesn't stop a batch.
export function detectBlocked(tail) {
  return BLOCKED_RE.exec(tail.slice(-1500))?.[0] ?? null;
}

// Last non-empty output line, ANSI-stripped, for an error message you can act on without
// opening the log ("opencode exited with code 1" alone told you nothing).
export function lastLine(tail) {
  const lines = tail.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) || "").slice(0, 200);
}

export class ClaudeBlockedError extends Error {
  constructor(detail) {
    super(`claude unavailable: ${detail.trim()}`);
    this.blocked = true;
  }
}

// The agent's prompt is built from issue text anyone on GitHub can write, so its shell is
// limited to git subcommands that read or commit. npm/node/test runners were allowed before,
// which let a hostile issue (or a repo's postinstall) run code on a machine that holds every
// gh token — and the prompt already forbids running tests, so they bought nothing.
// Bare `git` is not allowed: `git -c ...`, aliases and `git config` can run arbitrary commands.
export const ALLOWED_GIT = ["add", "commit", "status", "diff", "log", "show", "ls-files", "grep", "rm", "mv"];
const claudeAllow = (subs) => subs.flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`]).join(" ");

// `--model provider/model` (has a slash) runs through opencode, which reaches any provider it
// has configured; anything else is a Claude model run through Claude Code.
export function agentFor(model) {
  return model.includes("/") ? "opencode" : "claude";
}

// Claude Code gets the prompt on stdin: argv has an OS size limit (a long thread failed with
// spawn E2BIG). opencode's stdin support is unverified, so it keeps argv; buildPrompt caps the
// prompt well under Linux's 128 KB per-argument limit.
function agentCommand(model, prompt) {
  if (agentFor(model) === "opencode") {
    return { cmd: "opencode", args: ["run", "--model", model, "--auto", "--archived", prompt] };
  }
  return {
    cmd: "claude",
    stdin: prompt,
    args: [
      "-p",
      "--permission-mode", "acceptEdits",
      "--allowedTools", claudeAllow(ALLOWED_GIT),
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
  for (const c of ALLOWED_GIT) {
    bash[`git ${c}`] = "allow";
    bash[`git ${c} *`] = "allow";
  }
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
export function extractFileHints(text) {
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

// Size caps. Real prompts peak around 15 KB; these only bite on pathological threads, and keep
// the newest comments (usually the current state of the discussion).
const MAX_BODY = 40_000;
const MAX_COMMENT = 8_000;
const MAX_COMMENTS_TOTAL = 40_000;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n[... truncated ${text.length - max} chars]` : text);

export function capComments(comments) {
  const out = [];
  let total = 0;
  for (const c of [...comments].reverse()) {
    const body = clip(c.body || "", MAX_COMMENT);
    if (total + body.length > MAX_COMMENTS_TOTAL) break;
    total += body.length;
    out.unshift({ ...c, body });
  }
  return { kept: out, dropped: comments.length - out.length };
}

export function buildPrompt(issue, repo, number, { escalate = false } = {}) {
  const body = clip(issue.body || "", MAX_BODY);
  const hints = extractFileHints(body);
  const { kept: comments, dropped } = capComments((issue.comments || []).filter((c) => !isNoiseComment(c)));

  const explorationInstruction = hints.length
    ? "- Go straight to the files listed above first. Only broaden your search if they don't actually cover the issue."
    : "- The report doesn't name specific files — find the relevant code yourself (grep/ls as needed) before concluding there's nothing to change.";

  return [
    `You are solving GitHub issue ${repo}#${number} in the repository checked out at the current directory.`,
    `Issue title: ${issue.title}`,
    hints.length ? `Files the report already points to:\n${hints.map((h) => `- ${h}`).join("\n")}` : "",
    `Issue body:\n${body || "(no description)"}`,
    comments.length
      ? `Existing comments (technical only; application-queue noise removed${dropped ? `; ${dropped} older comment(s) omitted for length` : ""}):\n${comments.map((c) => `- ${c.author?.login ?? "someone"}: ${c.body}`).join("\n")}`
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

// Case-insensitive filesystems (default macOS) can't hold two tracked paths differing only in
// case; a fresh checkout then shows one of them as modified (all 32 historical "would be
// overwritten by checkout" failures). Mark those paths skip-worktree so the checkout proceeds
// and neither the agent's nor the harness's `git add -A` commits the phantom change.
async function hideCaseCollisions(cloneDir, log) {
  // Clean checkout = case-sensitive disk or no collisions: leave every path editable.
  if (!(await sh("git", ["status", "--porcelain"], cloneDir)).trim()) return;
  // Every member of a colliding group, not just the one `status` flags: once one is hidden, git
  // reads its twin's bytes from disk and flags the other instead.
  const groups = new Map();
  for (const p of (await sh("git", ["ls-files", "-z"], cloneDir)).split("\0").filter(Boolean)) {
    const k = p.toLowerCase();
    groups.set(k, [...(groups.get(k) || []), p]);
  }
  const paths = [...groups.values()].filter((g) => g.length > 1).flat();
  if (!paths.length) return;
  log.write(`[checkout] ignoring ${paths.length} case-colliding path(s): ${paths.join(", ")}\n`);
  await sh("git", ["update-index", "--skip-worktree", "--", ...paths], cloneDir);
}

export async function checkoutBranch(cloneDir, branch, startPoint, log) {
  const args = ["checkout", "-f", "-B", branch, ...(startPoint ? [startPoint] : [])];
  await sh("git", args, cloneDir); // -f: fresh clone, nothing local to lose
  await hideCaseCollisions(cloneDir, log);
}

// Which local account should act for this issue: the caller's pin, else its single assignee
// if we hold credentials for them, else the default account.
async function pickAccount(repo, number, account, log) {
  if (account) {
    log.write(`[account] pinned to ${account} by caller\n`);
    return account;
  }
  const fallback = await gh.whoami();
  try {
    const assigned = await gh.assignees(repo, number);
    if (assigned.length === 1) {
      const authed = await gh.listAuthedLogins();
      if (authed.includes(assigned[0])) {
        log.write(`[account] acting as assignee ${assigned[0]}\n`);
        return assigned[0];
      }
      log.write(`[account] issue assigned to ${assigned[0]}, but no local gh credentials for that account — acting as ${fallback}\n`);
    } else if (assigned.length > 1) {
      log.write(`[account] issue has multiple assignees (${assigned.join(", ")}) — acting as ${fallback}\n`);
    }
  } catch (err) {
    log.write(`[account] could not resolve assignee, acting as ${fallback}: ${err.message}\n`);
  }
  return fallback;
}

// A hung agent used to block its lane forever (nothing timed it out). Default 30 min per pass.
export function agentTimeoutMs() {
  const min = Number(process.env.AUTOSOLVE_AGENT_TIMEOUT_MIN);
  return (Number.isFinite(min) && min > 0 ? min : 30) * 60_000;
}

// Runs one agent process. Own process group (detached) so a timeout or Ctrl-C kills the agent's
// subprocesses too; registered with lifecycle so Ctrl-C reaches it.
export function runAgent(cmd, args, cloneDir, log, { stdin, timeoutMs = agentTimeoutMs() } = {}) {
  checkpoint();
  return new Promise((resolve, reject) => {
    // PWD too, not just cwd: opencode takes its project dir from $PWD, so with only `cwd` it
    // edited and committed in whatever dir autosolve was launched from (seen in testing).
    // No GitHub tokens in the agent's env: it never needs them (the harness pushes).
    const child = spawn(cmd, args, {
      cwd: cloneDir,
      env: { ...withoutGithubTokens(), PWD: cloneDir },
      detached: true,
      stdio: [stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    track(child);
    if (stdin != null) {
      child.stdin.on("error", () => {}); // agent exiting early must not crash us with EPIPE
      child.stdin.end(stdin);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log.write(`\n[harness] agent exceeded ${Math.round(timeoutMs / 1000)}s — killing it\n`);
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
    }, timeoutMs);
    let tail = ""; // last few KB of output, to tell "blocked" apart from a real crash
    const keep = (chunk) => { tail = (tail + chunk).slice(-4096); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 60_000)} min`));
      if (isStopping()) return reject(new InterruptedError());
      if (code === 0) return resolve();
      const blocked = detectBlocked(tail);
      const last = lastLine(tail);
      reject(blocked ? new ClaudeBlockedError(blocked) : new Error(`${cmd} exited with code ${code ?? signal}${last ? `: ${last}` : ""}`));
    });
  });
}

// `account` pins the GitHub identity for this solve (solve-all passes it per account). All gh
// and git calls below carry that account's token via as(); nothing touches gh's global
// active account, so parallel solves for different accounts can't push as each other.
export async function solveIssue(ref, { model, account } = {}) {
  const { repo, number } = parseIssueRef(ref);
  checkpoint();
  // One solver per issue across all autosolve processes on this machine. Two concurrent
  // solve-alls could otherwise both run an agent and race to push the same branch.
  const release = store.claimIssue(ref); // throws err.skipped if a live process holds it

  const branch = `autosolve/issue-${number}`;
  let run, log;
  try {
    // Record the run before any network call: a failed issue fetch used to leave no trace in
    // `runs`/`stats` (60 stress-test attempts produced 59 runs).
    run = store.createRun({ repo, issue: ref, branch });
    mkdirSync(store.logDir(), { recursive: true });
    log = createWriteStream(run.logPath, { flags: "a" });
  } catch (err) {
    release();
    throw err;
  }

  let actingAccount = account ?? null;
  let cloneDir = null;
  try {
    const issue = await as(account, () => gh.viewIssue(repo, number));
    if (issue.state !== "OPEN") {
      throw new Error(`issue ${ref} is ${issue.state.toLowerCase()}, not open`);
    }
    actingAccount = await pickAccount(repo, number, account, log);
    return await as(actingAccount, async () => {
      const base = await gh.defaultBranch(repo);
      const canPush = await gh.hasPushAccess(repo);
      let pushRepo = repo; // the repo we `git push` branches to
      let prHead = branch; // the --head argument passed to `gh pr create`

      if (!canPush) {
        log.write(`[fork] no push access to ${repo}, forking under ${actingAccount}\n`);
        pushRepo = await gh.ensureFork(repo);
        prHead = `${pushRepo.split("/")[0]}:${branch}`;
        log.write(`[fork] using ${pushRepo}\n`);
      }

      // Idempotency: a PR for this issue from this account is already open (e.g. an earlier run
      // was interrupted after opening it). Reuse it instead of re-solving and force-pushing over it.
      const existing = await gh.findOpenPr(repo, branch, pushRepo.split("/")[0]);
      if (existing) {
        log.write(`[pr] already open, reusing: ${existing}\n`);
        store.updateRun(run.id, { status: "done", prUrl: existing, reused: true, actingAccount, finishedAt: new Date().toISOString() });
        return { ...run, status: "done", prUrl: existing, reused: true };
      }

      checkpoint();
      cloneDir = join(store.workDir(), `${repo.replace("/", "__")}-${run.id}`);
      log.write(`[clone] ${pushRepo} -> ${cloneDir}\n`);
      await gh.cloneRepo(pushRepo, cloneDir);
      if (!canPush) {
        // `gh repo clone` already wires an `upstream` remote when the cloned repo is a fork.
        await sh("git", ["remote", "add", "upstream", `https://github.com/${repo}.git`], cloneDir).catch(() => {});
        await withRetry(() => sh("git", ["fetch", "--depth=1", "upstream", base], cloneDir), { label: "fetch upstream" });
        await checkoutBranch(cloneDir, branch, `upstream/${base}`, log);
      } else {
        await checkoutBranch(cloneDir, branch, null, log);
      }

      const diffBaseRef = canPush ? base : `upstream/${base}`;
      async function runAgentPass(prompt, passModel) {
        const { cmd, args, stdin } = agentCommand(passModel, prompt);
        if (cmd === "opencode") await prepareOpencode(cloneDir);
        await runAgent(cmd, args, cloneDir, log, { stdin });

        // Don't depend on the agent remembering to commit: stage and commit anything left dirty.
        // Non-fatal: if it fails, the agent's own commit may already hold the fix; diffStat decides.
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
      let usedModel = model || DEFAULT_MODEL;
      log.write(`[prompt: fast pass, ${usedModel}]\n${fastPrompt}\n\n[agent output]\n`);
      let diffStat = await runAgentPass(fastPrompt, usedModel);

      if (!diffStat && !model) {
        log.write(`\n[escalate] fast pass made no changes — retrying with ${ESCALATION_MODEL}\n`);
        const escalatedPrompt = buildPrompt(issue, repo, number, { escalate: true });
        log.write(`[prompt: escalation pass, ${ESCALATION_MODEL}]\n${escalatedPrompt}\n\n[agent output]\n`);
        usedModel = ESCALATION_MODEL;
        diffStat = await runAgentPass(escalatedPrompt, ESCALATION_MODEL);
      }

      if (!diffStat) {
        throw new Error("agent made no changes — nothing to open a PR for");
      }
      log.write(`\n[diff]\n${diffStat}\n`);

      // Force is safe here: we checked above that no open PR uses this branch, so whatever is on
      // it is a leftover from an earlier failed attempt.
      await withRetry(() => sh("git", ["push", "-f", "-u", "origin", branch], cloneDir), { label: "push branch" });
      if (!canPush) {
        // pushRepo may be a fork we just created — give GitHub's API a moment to see the branch.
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
      return { ...run, status: "done", prUrl };
    });
  } catch (err) {
    // "blocked" and "interrupted" aren't verdicts on the issue: solve-all retries them, and they
    // stay out of failure stats.
    const status = err.blocked ? "blocked" : err.interrupted ? "interrupted" : "failed";
    store.updateRun(run.id, { status, error: err.message, actingAccount, finishedAt: new Date().toISOString() });
    log.write(`\n[error] ${err.message}\n`);
    throw err;
  } finally {
    log.end();
    // Always drop the clone: the log keeps the prompt, agent output and diffstat, and
    // resolve-conflicts re-clones (full depth) if it needs a working tree.
    // shortcut: rm errors are ignored; `autosolve clean` sweeps anything left behind.
    if (cloneDir) {
      try { store.removeDir(cloneDir); } catch {}
    }
    release();
  }
}
