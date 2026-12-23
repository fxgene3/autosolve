// Maintainer bulk merge: list every open PR with what stands between it and a merge, let the
// maintainer pick, then (one at a time) bring each picked PR up to date with its base — having
// an agent resolve conflicts on a fresh clone when needed — and merge it pinned to the exact
// head commit that was listed or that we pushed.
import { createWriteStream, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import * as gh from "@autosolve/core/gh";
import * as store from "@autosolve/core/store";
import { sh, as } from "@autosolve/core/exec";
import { withRetry, isTransient } from "@autosolve/core/retry";
import { runAgent } from "./solve.js";
import { isStopping } from "@autosolve/core/lifecycle";

const CONFLICT_MODEL = "claude-sonnet-5-5";
const CONFLICT_ALLOW = ["add", "commit", "status", "diff", "log", "show", "ls-files"]
  .flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`])
  .join(" ");
const UNKNOWN_POLLS = Number(process.env.AUTOSOLVE_MERGE_UNKNOWN_POLLS ?? 5);
const POLL_MS = Number(process.env.AUTOSOLVE_MERGE_POLL_MS ?? 3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// ---- CI ----------------------------------------------------------------------------------------
const FAIL = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
export function ciState(rollup = []) {
  if (!rollup?.length) return "none";
  if (rollup.some((c) => FAIL.has(c.conclusion) || FAIL.has(c.state))) return "failing";
  if (rollup.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING" || c.state === "EXPECTED")) return "pending";
  return "passing";
}

// ---- Who can push to the PR's branch (needed to bring it up to date / resolve conflicts) ------
// The PR's author if it's one of our synced accounts (their fork); otherwise a maintainer
// account when the branch lives in the base repo, or the author allowed maintainer edits.
function pushPlan(pr, repo, logins, maintainer) {
  if (pr.isCrossRepository && !pr.headRepositoryOwner?.login) return null; // the fork was deleted
  const headRepo = `${pr.headRepositoryOwner?.login}/${pr.headRepository?.name || repo.split("/")[1]}`;
  const own = logins.find((l) => same(l, pr.headRepositoryOwner?.login));
  if (own) return { account: own, headRepo };
  if (!maintainer) return null;
  if (!pr.isCrossRepository || same(headRepo, repo)) return { account: maintainer, headRepo: repo };
  if (pr.maintainerCanModify) return { account: maintainer, headRepo };
  return null;
}

// ---- Classifying one PR --------------------------------------------------------------------------
// status: ready | ci-failing | ci-pending | conflict | behind | unknown | draft | blocked | no-push
// `selectable` = merge-many may act on it (CI states need --include-failing-ci at apply time).
export function classify(pr, ctx) {
  const ci = ciState(pr.statusCheckRollup);
  const base = { number: pr.number, title: pr.title, author: pr.author?.login || "?", sha: pr.headRefOid, ci, yours: ctx.logins.some((l) => same(l, pr.author?.login)) };
  const push = pushPlan(pr, ctx.repo, ctx.logins, ctx.maintainer);
  if (pr.isDraft) return { ...base, status: "draft", selectable: false, reason: "draft" };
  // Anything GitHub won't merge anyway comes first: we must never rewrite a contributor's branch
  // (resolve conflicts, update it) for a PR that will be refused at the end.
  if (pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === "CHANGES_REQUESTED") {
    return { ...base, status: "blocked", selectable: false, reason: pr.reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : "needs an approving review (branch protection)" };
  }
  if (pr.mergeStateStatus === "BLOCKED") return { ...base, status: "blocked", selectable: false, reason: "blocked by branch protection (required review or required checks)" };
  if (pr.isCrossRepository && !pr.headRepositoryOwner?.login) return { ...base, status: "no-push", selectable: false, reason: "the PR's fork was deleted — can't update or merge it from here" };
  const redCi = ci === "failing" ? "; CI failing (--include-failing-ci to touch it)" : "";
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    return push
      ? { ...base, status: "conflict", selectable: true, reason: `conflicts with ${pr.baseRefName} — will resolve on a fresh clone (push as ${push.account})${redCi}` }
      : { ...base, status: "no-push", selectable: false, reason: `conflicts with ${pr.baseRefName}; can't push to ${pr.headRepositoryOwner?.login}'s branch (maintainer edits off) — author must rebase` };
  }
  if (pr.mergeStateStatus === "BEHIND") {
    return push
      ? { ...base, status: "behind", selectable: true, reason: `behind ${pr.baseRefName} (repo requires up to date) — will update the branch${redCi}` }
      : { ...base, status: "no-push", selectable: false, reason: `behind ${pr.baseRefName}; can't push to the author's branch — author must update` };
  }
  if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") return { ...base, status: "unknown", selectable: true, reason: "GitHub is still computing mergeability — re-checked at merge time" };
  if (ci === "failing") return { ...base, status: "ci-failing", selectable: true, reason: "CI failing" };
  if (ci === "pending") return { ...base, status: "ci-pending", selectable: true, reason: "CI still running" };
  return { ...base, status: "ready", selectable: true, reason: ci === "none" ? "ready (no CI checks on this PR)" : "ready (CI passing)" };
}

export async function listForMerge(repo) {
  const [prs, logins] = await Promise.all([gh.listOpenPrs(repo), gh.listAuthedLogins()]);
  const maintainer = await gh.withMaintainerAccount(repo, async (m) => m);
  const ctx = { repo, logins, maintainer };
  return { maintainer, logins, rows: prs.map((p) => classify(p, ctx)).sort((a, b) => a.number - b.number) };
}

// ---- Selection syntax: "1 3 5-8", "ready", "all" ---------------------------------------------
export function parseSelection(input, rows) {
  const picked = new Set();
  const bad = [];
  for (const raw of String(input).split(/[\s,]+/).filter(Boolean)) {
    const tok = raw.toLowerCase();
    if (/^0+$/.test(tok) || /^\d+-\d+$/.test(tok) && Number(tok.split("-")[0]) > Number(tok.split("-")[1])) { bad.push(raw); continue; }
    if (tok === "ready") rows.filter((r) => r.status === "ready").forEach((r) => picked.add(r.number));
    else if (tok === "all") rows.filter((r) => r.selectable).forEach((r) => picked.add(r.number));
    else if (/^\d+-\d+$/.test(tok)) { const [a, b] = tok.split("-").map(Number); for (const r of rows) if (r.number >= a && r.number <= b) picked.add(r.number); }
    else if (/^\d+$/.test(tok)) picked.add(Number(tok));
    else bad.push(raw);
  }
  return { numbers: [...picked].sort((a, b) => a - b), bad };
}

// ---- Bringing a branch up to date (merge base in; agent resolves conflicts) -------------------
const MARKER_RE = /^(<{7}|>{7}|={7})( |$)/m;

const markerLines = (text) => text.split("\n").filter((l) => MARKER_RE.test(l.replace(/\r$/, ""))).length;
const show = (dir, rev, f) => sh("git", ["show", `${rev}:${f}`], dir).catch(() => null);

// The agent is trusted with nothing: before anything is pushed, its result must be exactly one
// merge commit of the PR head and the base, identical to git's own merge everywhere except the
// conflicted files, with no new conflict markers anywhere. Returns a reason to refuse, or null.
export async function checkResolution(dir, head, baseSha, conflicted) {
  const now = (await sh("git", ["rev-parse", "HEAD"], dir)).trim();
  if (now === head) return "agent didn't complete the merge (aborted or made no commit)";
  const parents = (await sh("git", ["rev-list", "--parents", "-n", "1", "HEAD"], dir)).trim().split(" ").slice(1);
  if (parents.length !== 2 || parents[0] !== head || parents[1] !== baseSha) {
    return parents.length === 2 ? "the merge isn't of this PR's head and the base" : "agent added commits beyond the merge";
  }
  // git's own merge of the same two commits: conflicted files hold markers, every other file is
  // what the merge must contain. (exit 1 = conflicts, still prints the tree)
  const auto = await sh("git", ["merge-tree", "--write-tree", "--no-messages", head, baseSha], dir).catch((e) => e.message);
  const autoTree = /^[0-9a-f]{40,64}/.exec(auto.trim())?.[0];
  if (!autoTree) return "couldn't recompute git's merge to check the resolution";
  const changed = (await sh("git", ["diff", "--name-status", "--no-renames", autoTree, "HEAD"], dir)).trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  const outside = changed.filter(([, f]) => !conflicted.includes(f)).map(([, f]) => f);
  if (outside.length) return `agent changed files outside the conflict: ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` (+${outside.length - 5})` : ""}`;
  // Conflicted files are always scanned: committing git's marker version unchanged is the
  // laziest "resolution" and shows no difference from the automatic merge.
  const scan = [...changed, ...conflicted.filter((f) => !changed.some(([, g]) => g === f)).map((f) => ["M", f])];
  const withMarkers = [];
  for (const [st, f] of scan) {
    const body = await show(dir, "HEAD", f);
    if (body == null) {
      // Deleting a conflicted file is only a resolution when one side already deleted it.
      if (st === "D" && (await show(dir, head, f)) != null && (await show(dir, baseSha, f)) != null) return `agent deleted ${f}, which both sides still have`;
      continue;
    }
    const before = Math.max(markerLines((await show(dir, head, f)) || ""), markerLines((await show(dir, baseSha, f)) || ""));
    if (markerLines(body) > before) withMarkers.push(f);
  }
  if (withMarkers.length) return `agent committed conflict markers in ${withMarkers.join(", ")}`;
  return null;
}

async function updateBranch(repo, pr, push, log) {
  const dir = join(store.workDir(), `merge-${repo.replace("/", "__")}-${pr.number}-${randomUUID().slice(0, 6)}`);
  try {
    return await as(push.account, async () => {
      // Fresh clone every attempt: nothing a crashed earlier attempt left behind can wedge it.
      await gh.cloneRepo(push.headRepo, dir, { shallow: false });
      await withRetry(() => sh("git", ["fetch", "origin", pr.headRefName], dir), { label: "fetch PR branch" });
      await sh("git", ["checkout", "-B", pr.headRefName, `origin/${pr.headRefName}`], dir);
      const head = (await sh("git", ["rev-parse", "HEAD"], dir)).trim();
      if (head !== pr.headRefOid) return { ok: false, msg: `branch moved since listing (${pr.headRefOid.slice(0, 7)} → ${head.slice(0, 7)}) — not touched` };
      await sh("git", ["remote", "add", "upstream", `https://github.com/${repo}.git`], dir).catch(() => {});
      await withRetry(() => sh("git", ["fetch", "upstream", pr.baseRefName], dir), { label: "fetch base" });
      const conflicted = await sh("git", ["merge", `upstream/${pr.baseRefName}`, "-m", `Merge ${pr.baseRefName} into ${pr.headRefName}`], dir).then(() => null, async () => (await sh("git", ["diff", "--name-only", "--diff-filter=U"], dir)).trim());
      if (conflicted) {
        log.write(`[conflict] ${conflicted.replace(/\n/g, ", ")}\n`);
        const prompt = [
          `A git merge of ${pr.baseRefName} into the branch "${pr.headRefName}" (PR #${pr.number}: ${pr.title}) has conflicts.`,
          `Conflicted files:\n${conflicted}`,
          "Resolve every conflict marker. Keep this PR's intended change and the genuinely needed upstream changes — don't pick one side blindly.",
          "When every conflict is resolved: `git add -A && git commit --no-edit` to complete the merge. Don't touch files that aren't part of the conflict.",
        ].join("\n\n");
        const baseSha = (await sh("git", ["rev-parse", `upstream/${pr.baseRefName}`], dir)).trim();
        await runAgent("claude", ["-p", "--permission-mode", "acceptEdits", "--allowedTools", CONFLICT_ALLOW, "--output-format", "text", "--model", CONFLICT_MODEL], dir, log, { stdin: prompt });
        const still = (await sh("git", ["diff", "--name-only", "--diff-filter=U"], dir)).trim();
        if (still) return { ok: false, msg: `agent left conflicts unresolved: ${still.replace(/\n/g, ", ")} — nothing pushed` };
        if (existsSync(join(dir, ".git", "MERGE_HEAD"))) await sh("git", ["commit", "--no-edit"], dir);
        const problem = await checkResolution(dir, head, baseSha, conflicted.split("\n").filter(Boolean));
        if (problem) { log.write(`[refused] ${problem}\n`); return { ok: false, msg: `${problem} — nothing pushed` }; }
      }
      // Only network flakes are retried: a rejected push means the author pushed meanwhile.
      await withRetry(() => sh("git", ["push", "origin", `HEAD:${pr.headRefName}`], dir), { label: "push updated branch", retryIf: isTransient });
      const sha = (await sh("git", ["rev-parse", "HEAD"], dir)).trim();
      log.write(`[push] ${sha}\n`);
      return { ok: true, sha, msg: conflicted ? "conflicts resolved and pushed" : `updated with ${pr.baseRefName} and pushed` };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- Merging the picked PRs -----------------------------------------------------------------
async function settled(repo, number) {
  let pr = await gh.viewPr(repo, number);
  for (let i = 0; i < UNKNOWN_POLLS && (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN"); i++) {
    await sleep(POLL_MS);
    pr = await gh.viewPr(repo, number);
  }
  return pr;
}

// picks: [{ number, sha }] — sha is the head that was listed. Sequential: every merge moves the
// base, which can turn the next PR into a conflict, so each PR is re-read right before acting.
export async function mergePicked(repo, picks, { includeFailingCi = false, method: forced, onResult = () => {} } = {}) {
  return gh.withMaintainerAccount(repo, async (maintainer) => {
    if (!maintainer) return null;
    const logins = await gh.listAuthedLogins();
    const methods = await gh.mergeMethods(repo);
    const method = forced || methods[0];
    if (!method || (forced && !methods.includes(forced))) return { maintainer, error: `merge method ${forced || "(any)"} not allowed on ${repo} (allowed: ${methods.join(", ") || "none"})`, results: [] };
    const results = [];
    const deferred = [];
    const one = async (pick, lastTry) => {
      const r = { number: pick.number, ok: false };
      const log = createWriteStream(join(store.logDir(), `merge-${repo.replace("/", "__")}-${pick.number}.log`), { flags: "a" });
      try {
        let pr = await settled(repo, pick.number);
        if (pr.state !== "OPEN") return Object.assign(r, { already: pr.state === "MERGED", msg: pr.state === "MERGED" ? "already merged (not by this run)" : `${pr.state.toLowerCase()} since the list — not merged` });
        if (pick.sha && pr.headRefOid !== pick.sha) return Object.assign(r, { msg: `head changed since the list (${pick.sha.slice(0, 7)} → ${pr.headRefOid.slice(0, 7)}) — not merged; list again to review` });
        let c = classify(pr, { repo, logins, maintainer });
        if (c.status === "unknown") {
          if (!lastTry) { deferred.push(pick); return Object.assign(r, { deferred: true, msg: "GitHub still computing mergeability — retrying after the others" }); }
          return Object.assign(r, { msg: "GitHub never finished computing mergeability — not merged; try again shortly" });
        }
        if (!c.selectable) return Object.assign(r, { msg: `not mergeable: ${c.reason}` });
        let sha = pr.headRefOid;
        if (c.status === "conflict" || c.status === "behind") {
          if (c.ci === "failing" && !includeFailingCi) return Object.assign(r, { msg: `CI failing — branch not touched, not merged (--include-failing-ci to resolve and merge anyway)` });
          onResult({ number: pick.number, ok: null, msg: c.status === "conflict" ? "resolving conflicts…" : "updating branch…" });
          const u = await updateBranch(repo, pr, pushPlan(pr, repo, logins, maintainer), log);
          if (!u.ok) return Object.assign(r, { msg: u.msg });
          sha = u.sha;
          pr = await settled(repo, pick.number);
          if (pr.headRefOid !== sha) return Object.assign(r, { msg: `${u.msg}, but the head moved again before merging — not merged` });
          c = classify(pr, { repo, logins, maintainer });
          if (c.status === "conflict" || c.status === "unknown" || !c.selectable) return Object.assign(r, { msg: `${u.msg}; now: ${c.reason} — not merged` });
          r.updated = u.msg;
        }
        if ((c.ci === "failing" || c.ci === "pending") && !includeFailingCi) {
          return Object.assign(r, { msg: `${r.updated ? `${r.updated}; ` : ""}CI ${c.ci === "failing" ? "failing" : "still running"} — not merged (--include-failing-ci to merge anyway)` });
        }
        await gh.mergePrAt(repo, pick.number, { method, matchHead: sha });
        log.write(`[merge] ${method} at ${sha} as ${maintainer}\n`);
        return Object.assign(r, { ok: true, sha, msg: `${r.updated ? `${r.updated}; ` : ""}merged (${method}${c.ci !== "passing" && c.ci !== "none" ? `, CI ${c.ci}` : ""})` });
      } catch (err) {
        return Object.assign(r, { msg: `failed: ${errText(err)}`, interrupted: !!err.interrupted, blocked: !!err.blocked });
      } finally {
        log.end();
      }
    };
    for (const pick of picks) {
      if (isStopping()) break;
      const r = await one(pick, false);
      if (r.deferred) { onResult(r); continue; }
      results.push(r);
      onResult(r);
      if (r.interrupted || r.blocked) break;
    }
    for (const pick of deferred) {
      if (isStopping()) break;
      const r = await one(pick, true);
      results.push(r);
      onResult(r);
    }
    // Every pick gets a line, including the ones a Ctrl-C (or a blocked agent) never reached.
    for (const pick of picks) {
      if (!results.some((r) => r.number === pick.number)) results.push({ number: pick.number, ok: false, notStarted: true, msg: isStopping() ? "not started — interrupted" : "not started — stopped after the error above" });
    }
    return { maintainer, method, results, interrupted: isStopping() };
  });
}

// git/gh errors end in hints ("hint: See the 'Note about fast-forwards'…"); keep the real lines.
export function errText(err) {
  const lines = String(err?.message || err).split("\n").map((l) => l.trim()).filter((l) => l && !/^hint:/i.test(l));
  return (lines.slice(-3).join(" / ") || "unknown error").slice(0, 300);
}
