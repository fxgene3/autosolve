// End-to-end: maintainer bulk merge against a fake GitHub with real git conflicts, CI states,
// drafts, required reviews, merge-method rules and an agent that sometimes fakes a resolution.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mergeWorld } from "./e2e/merge-world.js";
import { parseSelection, ciState } from "@autosolve/agents/merge";

const ENV = { FAKECLAUDE_CONFLICT_5: "markers", AUTOSOLVE_MERGE_POLL_MS: "50" };
const merged = (w) => w.merged();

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
