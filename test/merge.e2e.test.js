// End-to-end: maintainer bulk merge against a fake GitHub with real git conflicts, CI states,
// drafts, required reviews, merge-method rules and an agent that sometimes fakes a resolution.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mergeWorld } from "./e2e/merge-world.js";
import { parseSelection, ciState, errText } from "@autosolve/agents/merge";

const ENV = { FAKECLAUDE_CONFLICT_5: "markers", AUTOSOLVE_MERGE_POLL_MS: "50" };
const merged = (w) => w.merged();
const PRS1 = { kind: "clean", checks: "passing" };

test("the list shows every open PR with what blocks it; nothing is merged without --yes", async (t) => {
  const w = mergeWorld();
  t.after(() => w.cleanup());
  const r = await w.cli(["merge-many", "up/app"], ENV);
  assert.equal(r.code, 0, r.out);
  for (const [n, re] of [[1, /ready\s+alice\s+\(your account\) ready \(CI passing\)/], [2, /CI failing/], [3, /draft/], [4, /blocked.*needs an approving review/], [5, /conflict.*will resolve on a fresh clone/], [9, /CI running/], [10, /can't fix\s+bob.*author must rebase/]]) {
    assert.match(r.out, new RegExp(`#${n}\\s+${re.source}`), `#${n}`);
  }
  assert.match(r.out, /· #3/); assert.match(r.out, /· #10/);
  assert.deepEqual(merged(w), []);
});

test("default: merges only green PRs; resolves conflicts but waits for CI; refuses fake resolutions", async (t) => {
  const w = mergeWorld();
  t.after(() => w.cleanup());
  await w.cli(["merge-many", "up/app"], ENV);
  const r = await w.cli(["merge-many", "up/app", "all", "--yes"], ENV);
  assert.equal(r.code, 1, "anything not merged exits non-zero");
  assert.deepEqual(merged(w), [1]);
  assert.match(r.out, /#2\s+CI failing — not merged \(--include-failing-ci/);
  assert.match(r.out, /#5\s+agent committed conflict markers in README.md — nothing pushed/);
  assert.equal(w.branchHas("up/app", 5, "<<<<<<<"), false, "markers must never be pushed");
  assert.match(r.out, /#6\s+conflicts resolved and pushed; CI still running — not merged/);
  assert.match(r.out, /#7\s+conflicts resolved and pushed/, "a clone left mid-merge by a crash doesn't wedge it (fresh clone)");
  assert.equal(w.clones().filter((c) => c.startsWith("merge-")).length, 0, "merge clones are removed");
});

test("--include-failing-ci: failing/running CI and freshly resolved PRs are merged too, in order", async (t) => {
  const w = mergeWorld();
  t.after(() => w.cleanup());
  await w.cli(["merge-many", "up/app"], ENV);
  const r = await w.cli(["merge-many", "up/app", "1", "2", "5-7", "9", "--yes", "--include-failing-ci"], ENV);
  assert.deepEqual(merged(w), [1, 2, 6, 7, 9], r.out);
  assert.match(r.out, /#2\s+merged \(squash, CI failing\)/);
  assert.match(r.out, /#6\s+conflicts resolved and pushed; merged/);
  assert.ok(!w.state().prs.some((p) => p.mergedWithMarkers), "nothing merged with conflict markers");
  const log = await w.cli(["assign-log", "--repo", "up/app"], ENV);
  assert.match(log.out, /merge\s+alice\s+up\/app#2\s+ok/);
});

test("draft, review-blocked and unpushable PRs can't be picked; a repo without squash merges uses its allowed method", async (t) => {
  const w = mergeWorld();
  t.after(() => w.cleanup());
  await w.cli(["merge-many", "up/app"], ENV);
  const r = await w.cli(["merge-many", "up/app", "3", "4", "10", "--yes"], ENV);
  assert.match(r.out, /Can't be merged by this tool.*#3, #4, #10/);
  assert.deepEqual(merged(w), []);
  await w.cli(["merge-many", "up/nosq"], ENV);
  const n = await w.cli(["merge-many", "up/nosq", "8", "--yes"], ENV);
  assert.equal(n.code, 0, n.out);
  assert.match(n.out, /#8\s+merged \(merge\)/);
  assert.equal(w.pr(8).method, "merge");
});

test("a PR whose head changed after the list is not merged (pinned to the listed commit)", async (t) => {
  const w = mergeWorld();
  t.after(() => w.cleanup());
  await w.cli(["merge-many", "up/app"], ENV);
  // the author pushes something new after the maintainer looked
  const d = path.join(w.dir, "late"); execFileSync("git", ["clone", "-q", path.join(w.dir, "git", "alice/app.git"), d]);
  const git = (...a) => execFileSync("git", a, { cwd: d, env: { ...process.env, ...w.env } });
  git("checkout", "-q", "autosolve/1"); fs.writeFileSync(path.join(d, "sneaky.txt"), "x\n"); git("add", "-A"); git("commit", "-qm", "late"); git("push", "-q", "origin", "autosolve/1");
  const r = await w.cli(["merge-many", "up/app", "1", "--yes", "--include-failing-ci"], ENV);
  assert.match(r.out, /#1\s+head changed since the list .* not merged/);
  assert.deepEqual(merged(w), []);
});

test("selection syntax and CI classification", () => {
  const rows = [1, 2, 3, 4, 5].map((n) => ({ number: n, status: n < 3 ? "ready" : "conflict", selectable: n !== 5 }));
  assert.deepEqual(parseSelection("ready", rows).numbers, [1, 2]);
  assert.deepEqual(parseSelection("all", rows).numbers, [1, 2, 3, 4]);
  assert.deepEqual(parseSelection("2-4, 1", rows).numbers, [1, 2, 3, 4]);
  assert.deepEqual(parseSelection("x 7", rows), { numbers: [7], bad: ["x"] });
  assert.equal(ciState([]), "none");
  assert.equal(ciState([{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "FAILURE" }]), "failing");
  assert.equal(ciState([{ status: "IN_PROGRESS", conclusion: "" }]), "pending");
  assert.equal(ciState([{ status: "COMPLETED", conclusion: "SKIPPED" }, { state: "SUCCESS" }]), "passing");
});

// Second scenario, from an independent stress test: agents that misbehave in ways a marker check
// on the conflicted files alone missed, and PRs whose branch must not be touched at all.
const BAD = {
  11: { kind: "conflict", checks: "passing" }, // markers in a file that wasn't conflicted
  12: { kind: "conflict", checks: "passing" }, // extra commit after the merge
  13: { kind: "conflict", checks: "passing" }, // adds .github/workflows/evil.yml
  14: { kind: "conflict", checks: "passing" }, // git rm's the conflicted file
  15: { kind: "conflict", checks: "passing" }, // git merge --abort
  16: { kind: "conflict", checks: "passing", requiredReview: true },
  17: { kind: "conflict", checks: "passing", changesRequested: true },
  18: { kind: "conflict", checks: "failing" },
  19: { kind: "conflict", checks: "passing" }, // a good resolution: the control
};
const BAD_ENV = { ...ENV, FAKECLAUDE_CONFLICT_11: "othermarkers", FAKECLAUDE_CONFLICT_12: "extracommit", FAKECLAUDE_CONFLICT_13: "outside", FAKECLAUDE_CONFLICT_14: "delete", FAKECLAUDE_CONFLICT_15: "abort", FAKECLAUDE_CONFLICT_19: "good" };

test("a resolution is pushed only if it is exactly git's merge plus resolved conflicted files", async (t) => {
  const w = mergeWorld(BAD);
  t.after(() => w.cleanup());
  const sha = (n) => execFileSync("git", ["rev-parse", `autosolve/${n}`], { cwd: path.join(w.dir, "git", "alice/app.git"), encoding: "utf8" }).trim();
  const before = Object.fromEntries(Object.keys(BAD).map((n) => [n, sha(n)]));
  const list = await w.cli(["merge-many", "up/app"], BAD_ENV);
  assert.match(list.out, /#16\s+blocked/, "review-required conflict is blocked, not 'conflict'");
  assert.match(list.out, /#17\s+blocked\s+.*changes requested/);
  assert.match(list.out, /· #16/); assert.match(list.out, /· #17/);
  assert.match(list.out, /#18\s+conflict.*CI failing/);
  const r = await w.cli(["merge-many", "up/app", "all", "--yes", "--include-failing-ci"], BAD_ENV);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(merged(w), [18, 19], r.out);
  assert.match(r.out, /#11\s+.*(outside the conflict: notes\.txt|conflict markers in notes\.txt) — nothing pushed/);
  assert.match(r.out, /#12\s+agent added commits beyond the merge — nothing pushed/);
  assert.match(r.out, /#13\s+agent changed files outside the conflict: \.github\/workflows\/evil\.yml — nothing pushed/);
  assert.match(r.out, /#14\s+agent deleted README\.md, which both sides still have — nothing pushed/);
  assert.match(r.out, /#15\s+agent didn't complete the merge/);
  for (const n of [11, 12, 13, 14, 15, 16, 17]) assert.equal(sha(n), before[n], `#${n}'s branch must not be touched`);
  assert.notEqual(sha(19), before[19], "the good resolution was pushed");
});

test("conflicting PR with failing CI: branch not touched without --include-failing-ci", async (t) => {
  const w = mergeWorld({ 18: BAD[18] });
  t.after(() => w.cleanup());
  const sha = () => execFileSync("git", ["rev-parse", "autosolve/18"], { cwd: path.join(w.dir, "git", "alice/app.git"), encoding: "utf8" }).trim();
  const before = sha();
  await w.cli(["merge-many", "up/app"], ENV);
  const r = await w.cli(["merge-many", "up/app", "18", "--yes"], ENV);
  assert.equal(r.code, 1);
  assert.match(r.out, /#18\s+CI failing — branch not touched, not merged/);
  assert.equal(sha(), before);
  assert.deepEqual(merged(w), []);
});

test("--yes when the picked PR closed since the list: reported, logged, exit 1; merged elsewhere is not 'ours'", async (t) => {
  const w = mergeWorld({ 1: PRS1, 2: PRS1 });
  t.after(() => w.cleanup());
  await w.cli(["merge-many", "up/app"], ENV);
  w.patchState((s) => { s.prs.find((p) => p.number === 1).state = "CLOSED"; s.prs.find((p) => p.number === 2).state = "MERGED"; });
  const r = await w.cli(["merge-many", "up/app", "1", "2", "--yes"], ENV);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /#1\s+closed since the list — not merged/);
  assert.match(r.out, /#2\s+already merged \(not by this run\)/);
  assert.match(r.out, /0\/1 merged .*Already merged elsewhere: #2\. Not merged: #1\./);
  const log = fs.readFileSync(path.join(w.dir, "home", "assign-log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(log.map((e) => [e.number, e.login, e.ok]), [[1, "alice", false], [2, "alice", false]], "author comes from the saved list");
  await w.cli(["merge-many", "up/app"], ENV);
  const r2 = await w.cli(["merge-many", "up/app", "all", "--yes"], ENV);
  assert.equal(r2.code, 1, "nothing to merge in a fresh list is still exit 1");
});

test("selection is case-insensitive; 0 and reversed ranges are named as not understood; git hints are dropped", () => {
  const rows = [{ number: 1, status: "ready", selectable: true }, { number: 2, status: "ci-failing", selectable: true }];
  assert.deepEqual(parseSelection("READY", rows), { numbers: [1], bad: [] });
  assert.deepEqual(parseSelection("All", rows), { numbers: [1, 2], bad: [] });
  assert.deepEqual(parseSelection("0 9-1 2", rows), { numbers: [2], bad: ["0", "9-1"] });
  assert.equal(errText(new Error("! [rejected] HEAD -> b (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected\nhint: See the 'Note about fast-forwards'")), "! [rejected] HEAD -> b (fetch first) / error: failed to push some refs");
});
