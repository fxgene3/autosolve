// End-to-end: assignment precision against a fake GitHub with GitHub's assignment rules, search
// lag and rate limits (test/e2e/assign-world.js holds the scenario and its ground truth).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignWorld, EXPECTED_ASSIGNED, assignedTo } from "./e2e/assign-world.js";

const ENV = { FAKEGH_VIEW_RATELIMIT: "26", FAKEGH_EDIT_RATE: "8", FAKEGH_EDIT_WINDOW_MS: "2000", AUTOSOLVE_RATE_LIMIT_BASE_MS: "1000", AUTOSOLVE_VERIFY_DELAY_MS: "100", AUTOSOLVE_WAVE_CAP: "0" };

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
  assert.match(preview.out, /#24\s+skip\s+(\[Wave\] )?issue is closed/);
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

const WAVE = ["Stellar Wave"];
const labelWave = (s, nums) => { for (const n of nums) s.issues[`up/app#${n}`].labels = WAVE; };

test("Wave issue with an assignee: skipped up front even with --include-assigned (Drips keeps one)", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  const preview = await w.cli(["assign", "up/app", "alice", "22", "--include-assigned"], ENV);
  assert.match(preview.out, /#22\s+skip\s+\[Wave\] already assigned to bob — Wave issue: Drips keeps one assignee/);
});

test("Drips' reply is the result: accepted with due date, or REJECTED at its cap (tool cap off)", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  w.patchState((s) => labelWave(s, [1, 2, 3, 4, 5, 6, 31])); // alice already holds #31
  const env = { ...ENV, FAKEGH_EDIT_RATE: "0", FAKEGH_DRIPS: "1" };
  await w.cli(["assign", "up/app", "alice", "1", "2", "3", "4", "5", "6"], env);
  const applied = await w.cli(["assign", "up/app", "alice", "1", "2", "3", "4", "5", "6", "--yes"], env);
  for (const n of [1, 2, 3]) assert.match(applied.out, new RegExp(`#${n}\\s+assigned · Drips accepted, due December 23, 2026`));
  for (const n of [4, 5, 6]) assert.match(applied.out, new RegExp(`#${n}\\s+REJECTED by Drips — they have reached the maximum of 4`));
  assert.match(applied.out, /3\/6 assigned/);
  assert.equal(applied.code, 1);
  assert.deepEqual(assignedTo(w, "alice").filter((n) => n <= 6), [1, 2, 3]);
});

test("Drips cap checked before writing: what would be rejected is skipped in the preview", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  w.patchState((s) => labelWave(s, [1, 2, 3, 4, 5, 6, 31]));
  const env = { ...ENV, FAKEGH_EDIT_RATE: "0", FAKEGH_DRIPS: "1", AUTOSOLVE_WAVE_CAP: "" };
  const preview = await w.cli(["assign", "up/app", "alice", "1", "2", "3", "4", "5", "6"], env);
  assert.match(preview.out, /3 assign, 3 skip/);
  assert.match(preview.out, /#4\s+skip\s+\[Wave\] Drips cap: alice already holds 4\/4 Wave assignments in up/);
  const applied = await w.cli(["assign", "up/app", "alice", "1", "2", "3", "4", "5", "6", "--yes"], env);
  assert.equal(applied.code, 0, applied.out);
  assert.doesNotMatch(applied.out, /REJECTED/);
  assert.deepEqual(assignedTo(w, "alice").filter((n) => n <= 6), [1, 2, 3]);
});

test("assign-many: names matched to commenters, earliest applicant wins, log + undo, wave-due", async (t) => {
  const w = assignWorld();
  t.after(() => w.cleanup());
  const app = (login, at) => ({ author: { login }, body: `<!-- wave:application-id:${login} -->`, at });
  w.patchState((s) => {
    s.issues["up/app#50"] = { title: "Fifty", state: "OPEN", labels: WAVE, assignees: [], comments: [app("zed", "2026-12-01T00:00:00Z"), app("dev-kiki0", "2026-12-01T01:00:00Z")] };
    s.issues["up/app#51"] = { title: "Fifty-one", state: "OPEN", labels: WAVE, assignees: [], comments: [app("bob", "2026-12-01T00:30:00Z"), app("dev-kiki0", "2026-12-01T01:00:00Z")] };
    s.issues["up/app#52"] = { title: "Fifty-two", state: "OPEN", labels: WAVE, assignees: [], comments: [app("bob", "2026-12-01T02:00:00Z")] };
    s.issues["up/app#53"] = { title: "Chat", state: "OPEN", labels: WAVE, assignees: [], comments: [{ author: { login: "dev-kiki0" }, body: "Nice idea!", at: "2026-12-01T03:00:00Z" }] };
  });
  const env = { ...ENV, FAKEGH_EDIT_RATE: "0", FAKEGH_DRIPS: "1", AUTOSOLVE_WAVE_CAP: "" };
  const preview = await w.cli(["assign-many", "up/app", "Dev-kiki", "BOB", "nobody"], env);
  assert.match(preview.out, /Dev-kiki → dev-kiki0 {2}\(closest match for "Dev-kiki"\)/);
  assert.match(preview.out, /nobody → NOT FOUND/);
  assert.match(preview.out, /dev-kiki0\s+#50\s+assign\s+\[Wave\] Wave application · also applied: zed/);
  assert.match(preview.out, /dev-kiki0\s+#51\s+skip\s+\[Wave\] bob applied first/);
  assert.match(preview.out, /bob\s+#51\s+assign/);
  assert.doesNotMatch(preview.out, /#53/, "a comment that isn't an application is not a candidate");
  assert.equal(preview.code, 1, "an unmatched name makes the run exit non-zero");
  const applied = await w.cli(["assign-many", "up/app", "Dev-kiki", "BOB", "nobody", "--yes"], env);
  assert.match(applied.out, /#50\s+assigned · Drips accepted, due December 23, 2026/);
  assert.deepEqual(w.state().issues["up/app#50"].assignees, ["dev-kiki0"]);
  assert.deepEqual(w.state().issues["up/app#51"].assignees, ["bob"]);
  assert.deepEqual(w.state().issues["up/app#52"].assignees, ["bob"]);
  const batch = /batch ([0-9a-f]{8})/.exec(applied.out)[1];

  const due = await w.cli(["wave-due", "up/app"], env);
  assert.match(due.out, /#50\s+dev-kiki0\s+due December 23, 2026/);

  const log = await w.cli(["assign-log", "--batch", batch], env);
  assert.match(log.out, /assign\s+dev-kiki0\s+up\/app#50\s+ok\s+assigned · Drips accepted/);
  await w.cli(["assign-undo", batch], env);
  assert.deepEqual(w.state().issues["up/app#50"].assignees, ["dev-kiki0"], "undo preview changes nothing");
  const undone = await w.cli(["assign-undo", batch, "--yes"], env);
  assert.equal(undone.code, 0, undone.out);
  for (const n of [50, 51, 52]) assert.deepEqual(w.state().issues[`up/app#${n}`].assignees, [], `#${n}`);
});
