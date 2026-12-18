// End-to-end: assignment precision against a fake GitHub with GitHub's assignment rules, search
// lag and rate limits (test/e2e/assign-world.js holds the scenario and its ground truth).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignWorld, EXPECTED_ASSIGNED, assignedTo } from "./e2e/assign-world.js";

const ENV = { FAKEGH_VIEW_RATELIMIT: "26", FAKEGH_EDIT_RATE: "8", FAKEGH_EDIT_WINDOW_MS: "2000", AUTOSOLVE_RATE_LIMIT_BASE_MS: "1000", AUTOSOLVE_VERIFY_DELAY_MS: "100" };

test("--from-comments assigns exactly the issues asked for, under search lag and rate limits", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  const preview = await w.cli(["assign", "up/app", "alice", "--from-comments"], ENV);
  assert.equal(preview.code, 0, preview.out);
  assert.deepEqual(assignedTo(w, "alice"), [31], "preview must not change anything");
  for (const [n, why] of [[19, /no request/], [20, /no request/], [21, /no request/], [22, /assigned to bob/], [23, /10 assignees/]]) {
    assert.match(preview.out, new RegExp(`#${n}\\s+skip\\s+.*${why.source}`), `#${n}`);
  }
  const applied = await w.cli(["assign", "up/app", "alice", "--from-comments", "--yes"], ENV);
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /rate limited, waiting/);
  assert.deepEqual(assignedTo(w, "alice"), EXPECTED_ASSIGNED);
  assert.deepEqual(w.state().issues["up/app#22"].assignees, ["bob"]);
});

test("--yes applies only what the preview showed; changes since are reported, not applied", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  await w.cli(["assign", "up/app", "alice", "--from-comments"], ENV);
  w.patchState((s) => {
    s.issues["up/app#40"] = { title: "New", state: "OPEN", assignees: [], comments: [{ author: { login: "alice" }, body: "<!-- wave:application-id:x -->", fresh: true }] };
    s.issues["up/app#5"].assignees = ["bob"]; // someone else took it after the preview
  });
  const applied = await w.cli(["assign", "up/app", "alice", "--from-comments", "--yes"], ENV);
  assert.match(applied.out, /Not in your preview, so NOT applied.*#40/);
  assert.ok(!assignedTo(w, "alice").includes(40));
  assert.deepEqual(w.state().issues["up/app#5"].assignees, ["bob"]);
});

test("explicit numbers are validated: closed, PR, missing, and no-access are reported, the rest assigned", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  const preview = await w.cli(["assign", "up/app", "alice", "1", "24", "25", "32", "999"], ENV);
  assert.match(preview.out, /#24\s+skip\s+issue is closed/);
  assert.match(preview.out, /#25\s+skip\s+is a pull request/);
  assert.match(preview.out, /#32\s+skip\s+.*never commented here and has no repo access/);
  assert.match(preview.out, /#999\s+ERROR\s+could not read issue/);
  assert.equal(preview.code, 1);
  const applied = await w.cli(["assign", "up/app", "alice", "1", "24", "25", "32", "999", "--yes"], ENV);
  assert.deepEqual(assignedTo(w, "alice"), [1, 31]);
  assert.equal(applied.code, 1, "an unreadable issue must make the run exit non-zero");
});

test("unassign --all finds every assignment, including ones search hasn't indexed", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  w.patchState((s) => { s.issues["up/app#2"].assignees = ["alice"]; s.issues["up/app#2"].freshAssign = true; });
  await w.cli(["unassign", "up/app", "alice", "--all"], ENV);
  const applied = await w.cli(["unassign", "up/app", "alice", "--all", "--yes"], ENV);
  assert.equal(applied.code, 0, applied.out);
  assert.deepEqual(assignedTo(w, "alice"), []);
});

test("an assignment a bot reverts right after (Drips: one assignee per Wave issue) is reported, not counted as done", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  const env = { ...ENV, FAKEGH_EDIT_RATE: "0", FAKEGH_SINGLE_ASSIGNEE: "1", AUTOSOLVE_VERIFY_DELAY_MS: "200" };
  await w.cli(["assign", "up/app", "alice", "22", "1", "--include-assigned"], env);
  const applied = await w.cli(["assign", "up/app", "alice", "22", "1", "--include-assigned", "--yes"], env);
  assert.match(applied.out, /#22\s+REVERTED — removed again by drips-wave\[bot\].*one assignee per issue/);
  assert.match(applied.out, /1\/2 assigned/);
  assert.equal(applied.code, 1);
  assert.deepEqual(w.state().issues["up/app#22"].assignees, ["bob"]);
  assert.ok(w.state().issues["up/app#1"].assignees.includes("alice"));
});
