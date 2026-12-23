// The menu: numbering, input checks, preview-then-apply, and that it never applies without "y".
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AUTOSOLVE_HOME = mkdtempSync(join(tmpdir(), "autosolve-menu-"));
const { startMenu, expandNumbers, choices, render } = await import("@autosolve/cli/menu");

// Scripted session: answers in order; exec records argv and returns canned output.
function session(answers, outputs = {}) {
  const asked = [], printed = [], ran = [];
  const io = {
    question: async (q) => { asked.push(q); return answers.length ? answers.shift() : null; },
    print: (t) => printed.push(t),
    exec: async (argv, opts) => { ran.push([argv.join(" "), !!opts.capture]); return { code: 0, out: outputs[argv[0]] ?? "" }; },
  };
  return { io, asked, printed, ran, text: () => printed.join("\n") };
}
const num = (label) => String(choices().findIndex((c) => c.label.startsWith(label)) + 1);

test("expandNumbers: lists and ranges; rejects junk, backwards and huge ranges", () => {
  assert.deepEqual(expandNumbers("12 15 20-22"), ["12", "15", "20", "21", "22"]);
  assert.deepEqual(expandNumbers("3,4"), ["3", "4"]);
  for (const bad of ["x", "5-3", "1-9999", "0", "#4"]) assert.equal(expandNumbers(bad), null, bad);
});

test("render numbers every command once, under its section", () => {
  const r = render();
  assert.equal(choices().length, (r.match(/^\s+\d+\s{2}/gm) || []).length);
  for (const s of ["Solve", "Runs", "Contributors", "Pull requests"]) assert.match(r, new RegExp(`^ ${s}$`, "m"));
});

test("run agents: dry run first, starts only on y", async () => {
  const out = { run: "12 issue(s) across 3 account(s):" };
  const yes = session([num("Run agents"), "y", "q"], out);
  await startMenu(yes.io);
  assert.deepEqual(yes.ran, [["run agents --dry-run", true], ["run agents", false]]);

  const no = session([num("Run agents"), "", "q"], out);
  await startMenu(no.io);
  assert.deepEqual(no.ran, [["run agents --dry-run", true]]);
  assert.match(no.text(), /Not applied/);
});

test("nothing to apply: never asks to confirm", async () => {
  const s = session([num("Run agents"), "q"], { run: "Nothing to solve — every synced, assigned issue is already done or in progress." });
  await startMenu(s.io);
  assert.equal(s.ran.length, 1);
  assert.match(s.text(), /Nothing to apply/);
  assert.ok(!s.asked.some((q) => /\[y\/N\]/.test(q)));
});

test("assign specific issues: bad input re-asks, ranges expand, preview then --yes; repo is remembered", async () => {
  const s = session([num("Assign specific"), "not a repo", "acme/app", "alice", "1-3 7", "y", "", num("Wave deadlines"), "", "q"],
    { assign: "\nRe-run with --yes to assign exactly these 4 issue(s)" });
  await startMenu(s.io);
  assert.match(s.text(), /write it as owner\/name/);
  assert.deepEqual(s.ran.map((r) => r[0]), ["assign acme/app alice 1 2 3 7", "assign acme/app alice 1 2 3 7 --yes", "wave-due acme/app"]);
  assert.ok(s.asked.some((q) => q.includes("[acme/app]")), "remembered repo offered as default");
});

test("b goes back without running anything; unknown choices are explained", async () => {
  const s = session(["99", "abc", num("Merge PRs"), "b", "q"]);
  await startMenu(s.io);
  assert.deepEqual(s.ran, []);
  assert.match(s.text(), /No option "99"/);
  assert.match(s.text(), /back to the menu/);
});

test("merge PRs runs merge-many attached to the terminal (its own picker confirms)", async () => {
  const s = session([num("Merge PRs"), "acme/app", "q"]);
  await startMenu(s.io);
  assert.deepEqual(s.ran, [["merge-many acme/app", false]]);
});

test("unassign with no numbers means --all, still previewed first", async () => {
  const s = session([num("Unassign"), "acme/app", "bob", "", "n", "q"], { unassign: "Re-run with --yes" });
  await startMenu(s.io);
  assert.deepEqual(s.ran.map((r) => r[0]), ["unassign acme/app bob --all"]);
});

test("end of input (Ctrl-D) leaves cleanly", async () => {
  const s = session([]);
  await startMenu(s.io);
  assert.deepEqual(s.ran, []);
});
