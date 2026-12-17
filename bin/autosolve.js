#!/usr/bin/env node
import { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import * as gh from "../src/gh.js";
import * as store from "../src/store.js";
import { solveIssue } from "../src/solve.js";
import { startChat } from "../src/chat.js";
import { validate, issuesCommentedBy, issuesAssignedTo, bulkSetAssignee } from "../src/assign.js";
import { connectedRepos, checkAllMergeStatus, resolveAllConflicts } from "../src/conflicts.js";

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
  .option("--model <model>", "model for the solve: a Claude model (claude-sonnet-5-5) or provider/model to run via opencode (opencode/deepseek-v4.1-flash-free)")
  .action(async (ref, opts) => {
    console.log(`Solving ${ref}...`);
    const result = await solveIssue(ref, { model: opts.model });
    console.log(`Done. Run ${result.id}: ${result.prUrl}`);
  });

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

program
  .command("solve-all")
  .description("Sync open issues assigned to you across every synced GitHub account and solve each one")
  .option("--model <model>", "model for each solve: a Claude model, or provider/model to run via opencode")
  .option("--concurrency <n>", "parallel solves per account (same account = no auth-switch race)", "4")
  .option("--dry-run", "list what would be solved without actually running anything")
  .action(async (opts) => {
    const rows = await gh.listAssignedIssuesAllAccounts();
    const errors = rows.filter((r) => r.error);
    for (const e of errors) console.log(`[${e.account}] skipping — ${e.error}`);

    const done = new Set(store.listRuns().filter((r) => r.status === "done").map((r) => r.issue));
    const targets = rows
      .filter((r) => !r.error)
      .map((r) => ({ account: r.account, ref: `${r.repository.nameWithOwner}#${r.number}` }))
      .filter((t) => !done.has(t.ref));

    if (!targets.length) {
      console.log("Nothing to solve — every synced, assigned issue is already done.");
      return;
    }

    const byAccount = new Map();
    for (const t of targets) {
      if (!byAccount.has(t.account)) byAccount.set(t.account, []);
      byAccount.get(t.account).push(t.ref);
    }

    console.log(`${targets.length} issue(s) across ${byAccount.size} account(s):`);
    for (const [account, refs] of byAccount) console.log(`  [${account}] ${refs.length}: ${refs.join(", ")}`);
    if (opts.dryRun) return;

    const concurrency = Math.max(1, Number(opts.concurrency) || 1);
    const originalAccount = await gh.whoami();

    // Across accounts: strictly sequential (shared global `gh` active-account state).
    // Within one account: parallel — no account-switch race once everyone in the
    // batch is already running as that account, so solveIssue's own per-call switch is a no-op.
    // Stop the batch when claude itself can't run (usage limit, dead login): every later solve
    // would fail identically. Fallback for wording we don't recognise: 3 bare claude crashes in
    // a row. Other failures (push, PR) are per-issue/per-account and don't stop the batch.
    let stopReason = null;
    let crashStreak = 0;
    let attempted = 0;
    for (const [account, refs] of byAccount) {
      if (stopReason) break;
      console.log(`\n=== account ${account}: ${refs.length} issue(s), concurrency ${concurrency} ===`);
      await gh.switchAccount(account);
      await pMap(refs, concurrency, async (ref) => {
        if (stopReason) return;
        attempted++;
        console.log(`--- solving ${ref} (${account}) ---`);
        try {
          const result = await solveIssue(ref, { model: opts.model, account });
          crashStreak = 0;
          console.log(`done ${ref}: ${result.prUrl}`);
        } catch (err) {
          console.log(`${err.blocked ? "blocked" : "failed"} ${ref}: ${err.message}`);
          if (err.blocked) stopReason ??= err.message;
          else if (/^(claude|opencode) exited with code/.test(err.message) && ++crashStreak >= 3) {
            stopReason ??= "the agent crashed 3 times in a row — check `autosolve log <id>` on the latest runs";
          } else if (!/^(claude|opencode) exited/.test(err.message)) crashStreak = 0;
        }
      });
    }
    if (stopReason) {
      await gh.switchAccount(originalAccount).catch(() => {});
      console.log(`\nsolve-all STOPPED: ${stopReason}\n${targets.length - attempted} issue(s) not started; re-run solve-all to continue.`);
      process.exitCode = 1;
      return;
    }
    await gh.switchAccount(originalAccount).catch(() => {});
    console.log("\nsolve-all finished.");
  });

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

async function assignAction(remove, repo, assignee, numbers, opts) {
  const err = validate(repo, assignee, numbers);
  if (err) return console.log(err);
  let picked = numbers.map(Number);
  const auto = remove ? opts.all : opts.fromComments;
  if (auto) {
    const found = remove ? await issuesAssignedTo(repo, assignee) : await issuesCommentedBy(repo, assignee);
    for (const i of found) {
      const others = i.assignees.map((a) => a.login).filter((l) => l.toLowerCase() !== assignee.toLowerCase());
      console.log(`  #${i.number}  ${i.title}${others.length ? `  (also assigned: ${others.join(", ")})` : ""}`);
    }
    picked.push(...found.map((i) => i.number));
  }
  picked = [...new Set(picked)];
  if (!picked.length) {
    return console.log(auto ? `No matching open issues for ${assignee} in ${repo}.` : `Give issue numbers${remove ? " or --all" : " or --from-comments"}.`);
  }
  const verb = remove ? "unassign" : "assign";
  if (!opts.yes) {
    return console.log(`Would ${verb} ${assignee} ${remove ? "from" : "to"} ${picked.length} issue(s) in ${repo}: ${picked.join(", ")}\nRe-run with --yes to do it.`);
  }
  const out = await bulkSetAssignee(repo, assignee, picked, {
    remove,
    onResult: (r) => console.log(`#${r.number}  ${r.msg}`),
  });
  if (!out) return console.log(`None of your synced accounts have rights on ${repo} — can't ${verb}.`);
  const ok = out.results.filter((r) => r.ok).length;
  console.log(`\n${ok}/${picked.length} ${verb}ed for ${assignee} (acting as ${out.maintainer}).`);
}

program
  .command("assign <repo> <assignee> [numbers...]")
  .description("Bulk-assign issues to one user, acting as whichever synced account has rights on the repo, e.g. assign owner/repo alice 12 15 {20..29}")
  .option("--from-comments", "also pick every open issue where the assignee commented asking to work on it")
  .option("--yes", "confirm (assignees get notified)")
  .action((repo, assignee, numbers, opts) => assignAction(false, repo, assignee, numbers, opts));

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
  .command("chat")
  .description("Chat-style REPL: list issues, start solves, check runs, list/merge PRs")
  .action(async () => {
    await startChat();
  });

program.parseAsync(process.argv);
