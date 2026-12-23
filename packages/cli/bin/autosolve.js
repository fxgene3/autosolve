#!/usr/bin/env node
import { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import * as gh from "@autosolve/core/gh";
import * as store from "@autosolve/core/store";
import { solveIssue } from "@autosolve/agents/solve";
import { startChat } from "../src/chat.js";
import { startMenu } from "../src/menu.js";
import { validate, planAssignments, applyPlan, planMany, waveCap } from "../src/assign.js";
import * as wave from "@autosolve/core/wave";
import { listForMerge, parseSelection, mergePicked } from "@autosolve/agents/merge";
import { createInterface } from "node:readline/promises";
import { connectedRepos, checkAllMergeStatus, resolveAllConflicts } from "@autosolve/agents/conflicts";
import { installSignalHandlers, isStopping } from "@autosolve/core/lifecycle";

installSignalHandlers();

// Clones from solves that were killed hard (no chance to clean up). Cheap to check every start.
function sweepDeadClones() {
  const dead = store.deadClones();
  for (const path of dead) {
    try { store.removeDir(path); } catch {}
  }
  if (dead.length) console.log(`(removed ${dead.length} clone(s) left by interrupted runs)`);
}

const program = new Command();
program.name("autosolve").description("Assigned issues -> pull requests you approve.");

program
  .command("issues")
  .description("List GitHub issues assigned to you that are still open (\"ready\" to solve)")
  .option("--all-accounts", "sync and list across every GitHub account gh has stored locally")
  .action(async (opts) => {
    if (opts.allAccounts) {
      const rows = await gh.listAssignedIssuesAllAccounts();
      const errors = rows.filter((r) => r.error);
      const issues = rows.filter((r) => !r.error);
      if (!issues.length && !errors.length) {
        console.log("No open issues assigned to you on any synced account.");
      }
      for (const i of issues) {
        console.log(`[${i.account}]  ${i.repository.nameWithOwner}#${i.number}  ${i.title}`);
      }
      for (const e of errors) {
        console.log(`[${e.account}]  error: ${e.error}`);
      }
      return;
    }
    const issues = await gh.listAssignedIssues();
    if (!issues.length) {
      console.log("No open issues assigned to you.");
      return;
    }
    for (const i of issues) {
      console.log(`${i.repository.nameWithOwner}#${i.number}  ${i.title}`);
    }
  });

program
  .command("solve <ref>")
  .description('Solve an issue, e.g. "owner/repo#123" — opens a PR when done')
  .option("--model <model>", "model for the solve: a Claude model (claude-sonnet-5-5) or provider/model to run via opencode (opencode/deepseek-v4.1-flash-free); default $AUTOSOLVE_MODEL")
  .action(solveOne);

async function solveOne(ref, opts) {
  sweepDeadClones();
  console.log(`Solving ${ref}...`);
  const result = await solveIssue(ref, { model: opts.model ?? process.env.AUTOSOLVE_MODEL });
  console.log(`${result.reused ? "PR already open" : "Done"}. Run ${result.id}: ${result.prUrl}`);
}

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

const positiveInt = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number >= 1, got "${v}"`);
  return n;
};

async function solveAll(opts) {
  const concurrency = positiveInt(opts.concurrency, "concurrency");
  const accountLanes = positiveInt(opts.accounts, "accounts");
  const model = opts.model ?? process.env.AUTOSOLVE_MODEL;

  const rows = await gh.listAssignedIssuesAllAccounts();
  for (const e of rows.filter((r) => r.error)) console.log(`[${e.account}] skipping — ${e.error}`);

  // Skip issues already solved, or being solved right now by another autosolve process.
  const runs = store.listRuns();
  const skip = new Set(runs.filter((r) => r.status === "done" || r.status === "running").map((r) => r.issue));
  const byAccount = new Map();
  let total = 0;
  for (const r of rows) {
    if (r.error) continue;
    const ref = `${r.repository.nameWithOwner}#${r.number}`;
    if (skip.has(ref)) continue;
    skip.add(ref); // assigned to two of your accounts: solve it once
    if (!byAccount.has(r.account)) byAccount.set(r.account, []);
    byAccount.get(r.account).push(ref);
    total++;
  }

  if (!total) {
    console.log("Nothing to solve — every synced, assigned issue is already done or in progress.");
    return;
  }
  console.log(`${total} issue(s) across ${byAccount.size} account(s):`);
  for (const [account, refs] of byAccount) console.log(`  [${account}] ${refs.length}: ${refs.join(", ")}`);
  if (opts.dryRun) return;
  sweepDeadClones();

  // Stop everything when the agent itself can't run (usage limit, no credits, dead login):
  // every later solve would fail identically. Fallback for wording we don't recognise:
  // 3 bare agent crashes in a row. Other failures (push, PR) are per-issue and don't stop it.
  let stopReason = null;
  let crashStreak = 0;
  let attempted = 0;
  const counts = { done: 0, failed: 0, blocked: 0, interrupted: 0, skipped: 0 };
  const halted = () => stopReason || isStopping();
  await pMap([...byAccount], accountLanes, async ([account, refs]) => {
    if (halted()) return;
    console.log(`\n=== account ${account}: ${refs.length} issue(s), concurrency ${concurrency} ===`);
    await pMap(refs, concurrency, async (ref) => {
      if (halted()) return;
      attempted++;
      console.log(`--- solving ${ref} (${account}) ---`);
      try {
        const result = await solveIssue(ref, { model, account });
        crashStreak = 0;
        counts.done++;
        console.log(`${result.reused ? "already open" : "done"} ${ref}: ${result.prUrl}`);
      } catch (err) {
        const kind = err.blocked ? "blocked" : err.interrupted ? "interrupted" : err.skipped ? "skipped" : "failed";
        counts[kind]++;
        console.log(`${kind} ${ref}: ${err.message}`);
        if (err.interrupted || err.skipped) return;
        if (err.blocked) stopReason ??= err.message;
        else if (/^(claude|opencode) exited with code/.test(err.message)) {
          if (++crashStreak >= 3) stopReason ??= "the agent crashed 3 times in a row — check `autosolve log <id>` on the latest runs";
        } else crashStreak = 0;
      }
    });
  });
  const summary = Object.entries(counts).filter(([k, v]) => v || ["done", "failed"].includes(k)).map(([k, v]) => `${v} ${k}`).join(", ");
  if (isStopping()) {
    console.log(`\nsolve-all interrupted: ${summary}; ${total - attempted} issue(s) not started — re-run solve-all to continue.`);
    return;
  }
  if (stopReason) {
    console.log(`\nsolve-all STOPPED: ${stopReason}\n${summary}; ${total - attempted} issue(s) not started — re-run solve-all to continue.`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nsolve-all finished: ${summary}.`);
}

// `run agents` is the everyday entry point: same as solve-all, with the parallelism people
// actually use as the default (3 accounts x 4 solves = up to 12 agents at once).
const RUN_DEFAULTS = { accounts: "3", concurrency: "4" };
const solveAllOptions = (cmd, defaults) => cmd
  .option("--model <model>", "model for each solve: a Claude model, or provider/model to run via opencode; default $AUTOSOLVE_MODEL")
  .option("--concurrency <n>", "parallel solves per account", defaults.concurrency)
  .option("--accounts <n>", "accounts solved in parallel (each uses its own token, so this is safe)", defaults.accounts)
  .option("--dry-run", "list what would be solved without actually running anything")
  .action(solveAll);

const run = program.command("run").description("Start agents: `run agents` solves every assigned issue on every account; `run issue <ref>` solves one");
solveAllOptions(run.command("agents").description(`Solve every open issue assigned to any synced account (default ${RUN_DEFAULTS.accounts} accounts x ${RUN_DEFAULTS.concurrency} solves in parallel)`), RUN_DEFAULTS);
run
  .command("issue <ref>")
  .description('Solve one issue, e.g. "owner/repo#123"')
  .option("--model <model>", "a Claude model or provider/model via opencode; default $AUTOSOLVE_MODEL")
  .action(solveOne);
solveAllOptions(program.command("solve-all").description("Sync open issues assigned to you across every synced GitHub account and solve each one (same as `run agents`, 1 account at a time by default)"), { accounts: "1", concurrency: "4" });

program
  .command("runs")
  .description("List solve runs and their status")
  .action(async () => {
    const runs = store.listRuns();
    if (!runs.length) {
      console.log("No runs yet.");
      return;
    }
    for (const r of runs) {
      const err = (r.error || "").split("\n")[0].slice(0, 120);
      console.log(`${r.id}  ${r.status.padEnd(8)}  ${r.issue}  ${r.prUrl || err}`);
    }
  });

program
  .command("log <runId>")
  .description("Print the full log of a solve run (see ids in `autosolve runs`)")
  .action((runId) => {
    const run = store.getRun(runId);
    if (!run) return console.log(`No run ${runId}. See \`autosolve runs\`.`);
    if (!run.logPath || !existsSync(run.logPath)) return console.log(`Run ${runId} has no log file (${run.logPath || "none recorded"}).`);
    process.stdout.write(readFileSync(run.logPath, "utf8"));
  });

program
  .command("clean")
  .description("Delete clone dirs in ~/.autosolve/work for finished runs (and orphans) untouched for N days")
  .option("--days <n>", "only clones older than this many days", "7")
  .option("--yes", "actually delete (otherwise just shows what would go)")
  .action((opts) => {
    const days = Number(opts.days);
    if (!Number.isFinite(days) || days < 0) return console.log(`--days must be a number >= 0, got "${opts.days}"`);
    const stale = store.staleClones(days);
    if (!stale.length) return console.log(`Nothing to clean (no finished-run clones older than ${days} day(s)).`);
    const counts = {};
    for (const c of stale) counts[c.status] = (counts[c.status] || 0) + 1;
    const gb = (store.diskKb(stale.map((c) => c.path)) / 1024 / 1024).toFixed(1);
    const summary = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ");
    if (!opts.yes) {
      return console.log(`Would delete ${stale.length} clone(s) (${summary}), ${gb} GB, older than ${days} day(s).\nRe-run with --yes to delete.`);
    }
    let removed = 0;
    for (const c of stale) {
      try {
        store.removeDir(c.path);
        removed++;
      } catch (err) {
        console.log(`could not remove ${c.name}: ${err.message}`);
      }
    }
    console.log(`Deleted ${removed}/${stale.length} clone(s), ~${gb} GB freed.`);
  });

program
  .command("prs <repo>")
  .description("List open PRs opened by autosolve in a repo")
  .action(async (repo) => {
    const prs = await gh.listOpenPrsByHeadPrefix(repo, "autosolve/");
    if (!prs.length) {
      console.log("No open autosolve PRs.");
      return;
    }
    for (const p of prs) {
      console.log(`#${p.number}  ${p.title}  ${p.url}`);
    }
  });

program
  .command("merge <repo> <number>")
  .description("Merge a PR, auto-selecting whichever of your synced accounts actually has merge rights on that repo (requires --yes)")
  .option("--yes", "confirm the merge")
  .action(async (repo, number, opts) => {
    if (!opts.yes) {
      console.log(`Refusing to merge ${repo}#${number} without --yes (this is a real, visible action).`);
      return;
    }
    const result = await gh.withMaintainerAccount(repo, async (maintainer) => {
      if (!maintainer) return { ok: false };
      const out = await gh.mergePr(repo, number);
      return { ok: true, maintainer, out };
    });
    if (!result.ok) {
      console.log(`None of your synced accounts have merge rights on ${repo} — can't merge.`);
      return;
    }
    console.log(`Merged as ${result.maintainer}: ${result.out}`);
  });

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const ICON = { assign: "assign", unassign: "unassign", already: "already", skip: "skip", error: "ERROR" };

function printPlan(plan, { withLogin = false } = {}) {
  for (const i of plan) {
    const who = withLogin ? `${i.login.padEnd(16)} ` : "";
    console.log(`  ${who}#${String(i.number).padEnd(6)} ${ICON[i.action].padEnd(9)} ${i.wave ? "[Wave] " : ""}${i.reason}${i.title ? `  — ${i.title.slice(0, 60)}` : ""}`);
  }
}

// Every change goes to ~/.autosolve/assign-log.jsonl, grouped by batch for `assign-undo`.
function logResults(batch, repo, verb, maintainer, results) {
  store.appendAssignLog(results.filter((r) => r.number != null).map((r) => ({
    at: new Date().toISOString(), batch, repo, number: r.number, login: r.login, action: verb, by: maintainer, ok: !!r.ok, result: r.msg, due: r.due || null,
  })));
}

async function assignAction(remove, repo, assignee, numbers, opts) {
  const err = validate(repo, assignee, numbers);
  if (err) return console.log(err);
  const auto = remove ? !!opts.all : !!opts.fromComments;
  if (!numbers.length && !auto) return console.log(`Give issue numbers${remove ? " or --all" : " or --from-comments"}.`);
  const verb = remove ? "unassign" : "assign";
  const includeAssigned = !!opts.includeAssigned;
  const key = JSON.stringify({ verb, repo: repo.toLowerCase(), assignee: assignee.toLowerCase(), numbers: [...new Set(numbers.map(Number))].sort((a, b) => a - b), auto, includeAssigned });

  const plan = await planAssignments(repo, assignee, numbers, { auto, remove, includeAssigned, waveCap: opts.waveCap });
  if (!plan.length) return console.log(`No matching issues for ${assignee} in ${repo}.`);
  const counts = {};
  for (const i of plan) counts[i.action] = (counts[i.action] || 0) + 1;
  console.log(`${verb} ${assignee} in ${repo}: ${plan.length} issue(s) checked — ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")}`);
  printPlan(plan);
  const errors = plan.filter((i) => i.action === "error");

  if (!opts.yes) {
    store.savePlan(key, plan);
    const n = counts[verb] || 0;
    console.log(n ? `\nRe-run with --yes to ${verb} exactly these ${n} issue(s) (anything new since this preview is listed, not applied).` : `\nNothing to ${verb}.`);
    if (errors.length) { console.log(`${errors.length} issue(s) could not be checked — re-run to retry them.`); process.exitCode = 1; }
    return;
  }

  // Apply only rows the human saw in the preview, if there was one.
  const previous = store.loadPlan(key);
  let toApply = plan;
  if (previous) {
    const approved = new Set(previous.items.filter((i) => i.action === verb).map((i) => i.number));
    const unseen = plan.filter((i) => i.action === verb && !approved.has(i.number));
    if (unseen.length) console.log(`\nNot in your preview, so NOT applied (run the preview again to include): ${unseen.map((i) => `#${i.number}`).join(", ")}`);
    toApply = plan.filter((i) => i.action !== verb || approved.has(i.number));
  } else {
    console.log("\n(no saved preview for this command — applying the plan above)");
  }
  if (!toApply.some((i) => i.action === verb)) {
    console.log(`Nothing to ${verb}.`);
    if (errors.length) process.exitCode = 1;
    return;
  }

  console.log("");
  const out = await applyPlan(repo, assignee, toApply, {
    remove,
    includeAssigned,
    onResult: (r) => console.log(r.number == null ? `  ${r.msg}` : `  #${r.number}  ${r.msg}`),
  });
  if (!out) {
    process.exitCode = 1;
    return console.log(`None of your synced accounts have rights on ${repo} — can't ${verb}.`);
  }
  store.dropPlan(key);
  const batch = opts.batch || store.newBatchId();
  logResults(batch, repo, verb, out.maintainer, out.results);
  const ok = out.results.filter((r) => r.ok).length;
  const failed = out.results.filter((r) => !r.ok);
  console.log(`\n${ok}/${out.results.length} ${verb}ed for ${assignee} (acting as ${out.maintainer}; batch ${batch}).${failed.length ? ` ${failed.length} not done: ${failed.map((r) => `#${r.number}`).join(", ")}.` : ""}${errors.length ? ` ${errors.length} could not be checked.` : ""}`);
  if (failed.length || errors.length) process.exitCode = 1;
}

program
  .command("assign <repo> <assignee> [numbers...]")
  .description("Bulk-assign issues to one user, acting as whichever synced account has rights on the repo, e.g. assign owner/repo alice 12 15 {20..29}")
  .option("--from-comments", "also pick every open issue where they asked to work on it (Wave application or a request comment)")
  .option("--include-assigned", "also assign issues that already have someone else assigned (never on Wave issues: Drips keeps one)")
  .option("--wave-cap <n>", "Drips' accepted-assignments cap per contributor per org (default 4; 0 = don't check)")
  .option("--yes", "apply what the last preview showed (assignees get notified)")
  .action((repo, assignee, numbers, opts) => assignAction(false, repo, assignee, numbers, opts));

program
  .command("assign-many <repo> <names...>")
  .description("Assign a list of contributors to the issues each applied for, in one preview: names are matched to real commenters, contested issues go to the earliest applicant, Drips' rules are checked")
  .option("--wave-cap <n>", "Drips' cap per contributor per org (default 4; 0 = don't check)")
  .option("--yes", "apply what the last preview showed")
  .action(async (repo, names, opts) => {
    const bad = [validate(repo, "x"), ...names.map((n) => (/^[A-Za-z0-9-]{1,39}$/.test(n) ? null : `invalid name "${n}"`))].filter(Boolean);
    if (bad.length) return console.log(bad.join("\n"));
    const key = JSON.stringify({ verb: "assign-many", repo: repo.toLowerCase(), names: names.map((n) => n.toLowerCase()).sort(), cap: waveCap(opts.waveCap) });
    const { resolved, rows } = await planMany(repo, names, { waveCap: opts.waveCap });
    for (const r of resolved) if (!r.login || r.note) console.log(`  ${r.name} → ${r.login || "NOT FOUND"}${r.note ? `  (${r.note})` : ""}`);
    const counts = {};
    for (const i of rows) counts[i.action] = (counts[i.action] || 0) + 1;
    const found = resolved.filter((r) => r.login).length;
    console.log(`assign-many in ${repo}: ${found}/${names.length} name(s) found, ${rows.length} application(s) — ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing"}`);
    printPlan(rows, { withLogin: true });
    const missing = resolved.filter((r) => !r.login).length;
    const errors = rows.filter((r) => r.action === "error").length;
    if (!opts.yes) {
      store.savePlan(key, rows);
      console.log(counts.assign ? `\nRe-run with --yes to assign exactly these ${counts.assign}.` : "\nNothing to assign.");
      if (missing || errors) process.exitCode = 1;
      return;
    }
    const previous = store.loadPlan(key);
    if (!previous) { process.exitCode = 1; return console.log("\nNo saved preview for this list (or it's over 24h old) — run without --yes first."); }
    const approved = new Set(previous.items.filter((i) => i.action === "assign").map((i) => `${i.login.toLowerCase()}#${i.number}`));
    const unseen = rows.filter((r) => r.action === "assign" && !approved.has(`${r.login.toLowerCase()}#${r.number}`));
    if (unseen.length) console.log(`\nNot in your preview, so NOT applied: ${unseen.map((r) => `${r.login}#${r.number}`).join(", ")}`);
    const batch = store.newBatchId();
    let ok = 0, total = 0, maintainer = null;
    const failed = [];
    for (const login of [...new Set(rows.map((r) => r.login))]) {
      const mine = rows.filter((r) => r.login === login && (r.action !== "assign" || approved.has(`${login.toLowerCase()}#${r.number}`)));
      if (!mine.some((r) => r.action === "assign")) continue;
      console.log(`\n${login}:`);
      const out = await applyPlan(repo, login, mine, { onResult: (r) => console.log(r.number == null ? `  ${r.msg}` : `  #${r.number}  ${r.msg}`) });
      if (!out) { process.exitCode = 1; return console.log(`None of your synced accounts have rights on ${repo}.`); }
      maintainer = out.maintainer;
      logResults(batch, repo, "assign", out.maintainer, out.results);
      total += out.results.length;
      ok += out.results.filter((r) => r.ok).length;
      failed.push(...out.results.filter((r) => !r.ok).map((r) => `${login}#${r.number}`));
    }
    store.dropPlan(key);
    console.log(`\n${ok}/${total} assigned (acting as ${maintainer ?? "-"}; batch ${batch}).${failed.length ? ` Not done: ${failed.join(", ")}.` : ""} Undo with: autosolve assign-undo ${batch}`);
    if (failed.length || missing || errors) process.exitCode = 1;
  });

const MERGE_LABEL = { ready: "ready", "ci-failing": "CI failing", "ci-pending": "CI running", conflict: "conflict", behind: "behind", unknown: "unknown", draft: "draft", blocked: "blocked", "no-push": "can't fix" };

function printMergeList(rows) {
  for (const r of rows) {
    const mark = r.selectable ? " " : "·";
    console.log(`${mark} #${String(r.number).padEnd(6)} ${MERGE_LABEL[r.status].padEnd(11)} ${r.author.padEnd(18)}${r.yours ? "(your account) " : ""}${r.reason}  — ${r.title.slice(0, 55)}`);
  }
}

program
  .command("merge-many <repo> [selection...]")
  .description("List every open PR with what blocks it, pick which to merge (numbers, ranges, \"ready\", \"all\"); conflicts are resolved on a fresh clone, each merge is pinned to the listed head commit")
  .option("--include-failing-ci", "also merge picked PRs whose CI is failing or still running")
  .option("--method <m>", "squash | merge | rebase (default: first the repo allows, in that order)")
  .option("--yes", "merge the selection from the last list without asking")
  .action(async (repo, selection, opts) => {
    const err = validate(repo, "x");
    if (err) return console.log(err);
    if (opts.method && !["squash", "merge", "rebase"].includes(opts.method)) return console.log(`--method must be squash, merge or rebase`);
    const key = JSON.stringify({ verb: "merge-many", repo: repo.toLowerCase() });
    const { maintainer, rows } = await listForMerge(repo);
    if (!maintainer) { process.exitCode = 1; return console.log(`None of your synced accounts can merge in ${repo}.`); }
    const counts = {};
    for (const r of rows) counts[MERGE_LABEL[r.status]] = (counts[MERGE_LABEL[r.status]] || 0) + 1;
    console.log(`${repo}: ${rows.length} open PR(s) — ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "none"} (merging as ${maintainer}; · = can't be merged by this tool)`);
    printMergeList(rows);
    // With --yes, carry on: every pick from the saved list still gets a result line and a log entry.
    if (!opts.yes && !rows.some((r) => r.selectable)) return console.log("\nNothing mergeable.");

    let picks;
    let listedRows = rows;
    let includeFailingCi = !!opts.includeFailingCi;
    if (opts.yes) {
      const saved = store.loadPlan(key);
      if (!saved) { process.exitCode = 1; return console.log("\nNo saved list for this repo (or it's over 24h old) — run without --yes first."); }
      const listed = saved.items;
      listedRows = listed;
      const { numbers, bad } = parseSelection(selection.join(" "), listed);
      if (bad.length || !numbers.length) { process.exitCode = 1; return console.log(`\nGive what to merge: PR numbers, ranges (3-9), "ready" or "all".${bad.length ? ` Not understood: ${bad.join(" ")}` : ""}`); }
      const missing = numbers.filter((n) => !listed.some((r) => r.number === n));
      const unselectable = numbers.filter((n) => listed.some((r) => r.number === n && !r.selectable));
      if (missing.length) console.log(`\nNot in your last list, so NOT merged: ${missing.map((n) => `#${n}`).join(", ")}`);
      if (unselectable.length) console.log(`Can't be merged by this tool (see the list): ${unselectable.map((n) => `#${n}`).join(", ")}`);
      picks = listed.filter((r) => numbers.includes(r.number) && r.selectable).map((r) => ({ number: r.number, sha: r.sha }));
      if (missing.length || unselectable.length) process.exitCode = 1;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = selection.length ? selection.join(" ") : await rl.question(`\nMerge which? (e.g. 12 15 20-24, "ready", "all"; empty to cancel): `);
        const { numbers, bad } = parseSelection(answer, rows);
        if (bad.length) return console.log(`Not understood: ${bad.join(" ")}`);
        picks = rows.filter((r) => numbers.includes(r.number) && r.selectable).map((r) => ({ number: r.number, sha: r.sha }));
        const skipped = numbers.filter((n) => !picks.some((p) => p.number === n));
        if (skipped.length) console.log(`Skipping (not mergeable or not open): ${skipped.map((n) => `#${n}`).join(", ")}`);
        if (!picks.length) return console.log("Nothing picked.");
        const red = picks.filter((p) => ["ci-failing", "ci-pending"].includes(rows.find((r) => r.number === p.number).status));
        if (red.length && !includeFailingCi) includeFailingCi = /^y/i.test(await rl.question(`${red.length} picked PR(s) have failing or running CI (${red.map((p) => `#${p.number}`).join(", ")}). Merge them anyway? [y/N] `));
        const conf = await rl.question(`Merge ${picks.length} PR(s) into ${repo} as ${maintainer}? [y/N] `);
        if (!/^y/i.test(conf)) return console.log("Cancelled.");
      } finally {
        rl.close();
      }
    } else {
      store.savePlan(key, rows);
      return console.log(`\nPick and merge: autosolve merge-many ${repo} <numbers | ranges | ready | all> --yes${includeFailingCi ? " --include-failing-ci" : " [--include-failing-ci]"}\n(only PRs in this list, at the commits shown, will be merged)`);
    }

    console.log("");
    const out = await mergePicked(repo, picks, { includeFailingCi, method: opts.method, onResult: (r) => console.log(`  #${r.number}  ${r.msg}`) });
    if (!out) { process.exitCode = 1; return console.log(`None of your synced accounts can merge in ${repo}.`); }
    if (out.error) { process.exitCode = 1; return console.log(out.error); }
    const batch = store.newBatchId();
    store.appendAssignLog(out.results.map((r) => ({ at: new Date().toISOString(), batch, repo, number: r.number, login: listedRows.find((x) => x.number === r.number)?.author || rows.find((x) => x.number === r.number)?.author || "?", action: "merge", by: out.maintainer, ok: !!r.ok, result: r.msg, sha: r.sha || null })));
    store.dropPlan(key);
    const ok = out.results.filter((r) => r.ok);
    const already = out.results.filter((r) => r.already);
    const notDone = out.results.filter((r) => !r.ok && !r.already);
    const counted = out.results.length - already.length;
    if (out.results.length) console.log(`\n${ok.length}/${counted} merged (as ${out.maintainer}, ${out.method}; batch ${batch}).${already.length ? ` Already merged elsewhere: ${already.map((r) => `#${r.number}`).join(", ")}.` : ""}${notDone.length ? ` Not merged: ${notDone.map((r) => `#${r.number}`).join(", ")}.` : ""}`);
    if (!picks.length && !already.length) console.log("Nothing from your selection could be merged.");
    if (out.interrupted) process.exitCode = 130;
    else if (notDone.length || (!ok.length && !already.length)) process.exitCode = 1;
  });

program
  .command("assign-log")
  .description("Show the assignments autosolve made (newest last), with Drips' reply")
  .option("--repo <repo>", "only this repo")
  .option("--batch <id>", "only this batch")
  .option("--login <login>", "only this contributor")
  .option("-n, --limit <n>", "how many lines", "50")
  .action((opts) => {
    const rows = store.readAssignLog().filter((e) => (!opts.repo || same(e.repo, opts.repo)) && (!opts.batch || e.batch === opts.batch) && (!opts.login || same(e.login, opts.login)));
    if (!rows.length) return console.log("No assignments logged.");
    for (const e of rows.slice(-Number(opts.limit))) console.log(`${e.at.slice(0, 16).replace("T", " ")}  ${e.batch}  ${e.action.padEnd(8)} ${e.login.padEnd(16)} ${e.repo}#${e.number}  ${e.ok ? "ok" : "NOT DONE"}  ${e.result}  (as ${e.by})`);
  });

program
  .command("assign-undo <batch>")
  .description("Remove the assignments one batch made (preview; --yes to apply)")
  .option("--yes", "apply")
  .action(async (batch, opts) => {
    const done = store.readAssignLog().filter((e) => e.batch === batch && e.action === "assign" && e.ok);
    if (!done.length) return console.log(`No successful assignments in batch ${batch}.`);
    const groups = new Map();
    for (const e of done) { const k = `${e.repo}\t${e.login}`; (groups.get(k) || groups.set(k, []).get(k)).push(e.number); }
    const undo = store.newBatchId();
    for (const [k, numbers] of groups) {
      const [repo, login] = k.split("\t");
      const plan = await planAssignments(repo, login, numbers, { remove: true });
      console.log(`${login} in ${repo}:`);
      printPlan(plan);
      if (!opts.yes) continue;
      const out = await applyPlan(repo, login, plan, { remove: true, onResult: (r) => r.number != null && console.log(`  #${r.number}  ${r.msg}`) });
      if (!out) { process.exitCode = 1; console.log(`  no synced account has rights on ${repo}`); continue; }
      logResults(undo, repo, "unassign", out.maintainer, out.results);
      if (out.results.some((r) => !r.ok)) process.exitCode = 1;
    }
    console.log(opts.yes ? `\nUndone (logged as batch ${undo}). Drips may need the same change in its dashboard.` : "\nRe-run with --yes to remove these.");
  });

program
  .command("wave-due <repo>")
  .description("Assigned Wave issues in a repo with Drips' due dates, soonest first (Drips unassigns when they expire)")
  .option("--days <n>", "only those due within n days (overdue always shown)")
  .action(async (repo, opts) => {
    const err = validate(repo, "x");
    if (err) return console.log(err);
    const open = (await gh.openAssignedIssues(repo)).filter((i) => i.labels.some((l) => wave.WAVE_LABEL_RE.test(l)));
    const rows = [];
    for (const i of open) {
      const full = await gh.viewForAssign(repo, i.number).catch(() => null);
      for (const login of i.assignees) {
        const due = full ? wave.dueDateFor(full, login) : null;
        const days = due ? Math.ceil((Date.parse(due) - Date.now()) / 864e5) : null;
        rows.push({ number: i.number, title: i.title, login, due, days });
      }
    }
    const lim = opts.days == null ? Infinity : Number(opts.days);
    const shown = rows.filter((r) => r.days == null || r.days <= lim).sort((a, b) => (a.days ?? 1e9) - (b.days ?? 1e9));
    if (!shown.length) return console.log(`No assigned Wave issues${opts.days != null ? ` due within ${opts.days} day(s)` : ""} in ${repo}.`);
    for (const r of shown) console.log(`  #${String(r.number).padEnd(6)} ${r.login.padEnd(16)} ${r.due ? `${r.days < 0 ? "OVERDUE " : ""}due ${r.due} (${r.days < 0 ? `${-r.days}d ago` : `in ${r.days}d`})` : "no Drips due date found"}  — ${r.title.slice(0, 60)}`);
    console.log(`\n${shown.length} assignment(s); ${shown.filter((r) => r.days != null && r.days < 0).length} overdue.`);
  });

program
  .command("unassign <repo> <assignee> [numbers...]")
  .description("Bulk-remove a user from issues, acting as whichever synced account has rights on the repo")
  .option("--all", "every open issue in the repo currently assigned to them")
  .option("--yes", "confirm")
  .action((repo, assignee, numbers, opts) => assignAction(true, repo, assignee, numbers, opts));

program
  .command("pr-status")
  .description("Check live mergeable status of every PR autosolve has opened, across every connected repo")
  .action(async () => {
    const repos = connectedRepos();
    console.log(`${repos.length} connected repo(s): ${repos.join(", ")}\n`);
    const results = await checkAllMergeStatus();
    for (const r of results) {
      if (r.error) console.log(`${r.ref}  error: ${r.error}`);
      else console.log(`${r.ref}  ${r.state}  mergeable=${r.mergeable}  ${r.pr}`);
    }
  });

program
  .command("resolve-conflicts")
  .description("For every PR autosolve has opened, resolve conflicts against the base branch so it stays mergeable")
  .option("--merge", "also merge any PR that's clean (or becomes clean) and that we actually have merge rights on")
  .action(async (opts) => {
    const results = await resolveAllConflicts({ attemptMerge: !!opts.merge });
    for (const r of results) {
      console.log(`${r.ref}  ${r.outcome}${r.reason ? `  (${r.reason})` : ""}`);
    }
  });

program
  .command("stats")
  .description("The success metric: how many autosolve PRs got merged, by model and account")
  .option("--refresh", "first re-check live state of every still-open PR (same as pr-status)")
  .action(async (opts) => {
    if (opts.refresh) await checkAllMergeStatus();
    const runs = store.listRuns();
    const byStatus = {};
    for (const r of runs) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    console.log(`runs: ${runs.length}  ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join("  ")}`);

    const prs = new Map(); // one row per PR, latest run wins
    for (const r of runs) if (r.status === "done" && r.prUrl) prs.set(r.prUrl, r);
    const table = (key) => {
      const rows = new Map();
      for (const r of prs.values()) {
        const k = r[key] || "(unknown)";
        const row = rows.get(k) || { prs: 0, merged: 0, closed: 0, gone: 0, open: 0, mergedBySelf: 0 };
        row.prs++;
        if (r.prState === "MERGED") row.merged++;
        else if (r.prState === "CLOSED") row.closed++;
        else if (r.prState === "GONE") row.gone++;
        else row.open++;
        if (r.prMergedBySelf) row.mergedBySelf++;
        rows.set(k, row);
      }
      console.log(`\nby ${key}:`);
      console.log(`  ${"".padEnd(34)} ${"PRs".padStart(5)} ${"merged".padStart(7)} ${"closed".padStart(7)} ${"gone".padStart(5)} ${"open".padStart(5)} ${"merge%".padStart(7)} ${"self-merged".padStart(12)}`);
      for (const [k, v] of [...rows].sort((a, b) => b[1].prs - a[1].prs)) {
        const decided = v.merged + v.closed;
        const pct = decided ? `${Math.round((100 * v.merged) / decided)}%` : "-";
        console.log(`  ${k.slice(0, 34).padEnd(34)} ${String(v.prs).padStart(5)} ${String(v.merged).padStart(7)} ${String(v.closed).padStart(7)} ${String(v.gone).padStart(5)} ${String(v.open).padStart(5)} ${pct.padStart(7)} ${String(v.mergedBySelf).padStart(12)}`);
      }
    };
    table("model");
    table("actingAccount");
    console.log("\nmerge% = merged / (merged + closed). \"gone\" = PR no longer visible (repo deleted or author suspended). \"open\" includes PRs not re-checked yet: use --refresh.");
  });

program
  .command("chat")
  .description("Chat-style REPL: list issues, start solves, check runs, list/merge PRs")
  .action(async () => {
    await startChat();
  });

program
  .command("menu")
  .description("Pick what to do from a numbered menu (also what plain `autosolve` opens)")
  .action(() => startMenu());

program.addHelpText("before", "Start here:  autosolve            open the menu\n             autosolve run agents solve every assigned issue on every account\n");

// Plain `autosolve` in a terminal opens the menu; piped or scripted, it prints help as before.
if (process.argv.length <= 2 && process.stdin.isTTY && process.stdout.isTTY) process.argv.push("menu");

program.parseAsync(process.argv).catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
