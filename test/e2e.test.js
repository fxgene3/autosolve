// End-to-end: the real CLI against a fake GitHub (see test/e2e/world.js). ~20 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeWorld, waitFor } from "./e2e/world.js";

const issuesFor = (n, repo, accounts, tag = () => "") =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${repo}#${i + 1}`, { title: `Issue ${i + 1}${tag(i + 1)}`, assignees: [accounts[i % accounts.length]] }]));
const dupPrs = (w) => { const s = w.state(); return s.prs.length - new Set(s.prs.map((p) => `${p.repo}|${p.headOwner}|${p.branch}`)).size; };

test("fork path, direct-push path, and re-running an issue reuses its open PR", async (t) => {
  const w = makeWorld({ logins: ["acctA", "maint"], repos: { "up/alpha": { push: ["maint"] }, "up/beta": { push: ["acctA", "maint"] } },
    issues: { "up/alpha#1": { title: "Fork me", assignees: ["acctA"] }, "up/beta#2": { title: "Push me", assignees: ["acctA"] } } });
  t.after(() => w.cleanup());
  assert.match((await w.cli(["solve", "up/alpha#1"])).out, /Done\. .*up\/alpha\/pull\/1/);
  assert.match((await w.cli(["solve", "up/beta#2"])).out, /Done\. .*up\/beta\/pull\/2/);
  assert.match((await w.cli(["solve", "up/alpha#1"])).out, /PR already open/);
  const prs = w.state().prs;
  assert.deepEqual(prs.map((p) => [p.headOwner, p.author]), [["acctA", "acctA"], ["up", "acctA"]]);
  for (const a of w.agentCalls()) assert.deepEqual([a.viaStdin, a.cwdOk, a.ghToken], [true, true, false]);
  assert.equal(w.agentCalls().length, 2);
  assert.deepEqual(w.clones(), []);
});

test("every gh call failing once with a network error: retries recover all solves, and every attempt is recorded", async (t) => {
  const w = makeWorld({ logins: ["acctA", "acctB", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(12, "up/r1", ["acctA", "acctB"]) });
  t.after(() => w.cleanup());
  const { code, out } = await w.cli(["solve-all", "--accounts", "2", "--concurrency", "3"], { FAKEGH_FAIL_FIRST: "1" });
  assert.equal(code, 0, out);
  assert.match(out, /12 done, 0 failed/);
  assert.equal(w.state().prs.length, 12);
  assert.ok(w.state().prs.every((p) => p.author === p.headOwner), "a PR was opened by the wrong account");
  assert.equal(dupPrs(w), 0);
  assert.equal(w.runs().length, 12);
});

test("run agents: solves every account's issues with the default 3 accounts x 4 in parallel", async (t) => {
  const w = makeWorld({ logins: ["acctA", "acctB", "acctC", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(9, "up/r1", ["acctA", "acctB", "acctC"]) });
  t.after(() => w.cleanup());
  const dry = await w.cli(["run", "agents", "--dry-run"]);
  assert.match(dry.out, /9 issue\(s\) across 3 account\(s\)/);
  assert.equal(w.state().prs.length, 0, "dry run changes nothing");
  const { code, out } = await w.cli(["run", "agents"]);
  assert.equal(code, 0, out);
  assert.match(out, /9 done, 0 failed/);
  assert.match(out, /concurrency 4/);
  assert.ok(w.state().prs.every((p) => p.author === p.headOwner));
  assert.equal(dupPrs(w), 0);
});

test("accounts come from hosts.yml: a hanging `gh auth status` is never called, a hanging account is skipped, the rest run", async (t) => {
  const w = makeWorld({ logins: ["acctA", "acctB", "acctC", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(6, "up/r1", ["acctA", "acctB", "acctC"]) });
  t.after(() => w.cleanup());
  const t0 = Date.now();
  const { code, out } = await w.cli(["run", "agents", "--dry-run"], { FAKEGH_HANG_AUTH_STATUS: "1", FAKEGH_HANG_USER: "acctC", AUTOSOLVE_TOKEN_TIMEOUT_MS: "1500" });
  assert.equal(code, 0, out);
  assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0}ms`);
  assert.match(out, /skipping account acctC: no answer within 2s/);
  assert.match(out, /4 issue\(s\) across 2 account\(s\)/);
  assert.doesNotMatch(out, /\[acctC\]/);
});

test("a fetch failure that never recovers still leaves a run record", async (t) => {
  const w = makeWorld({ logins: ["acctA"], repos: { "up/r1": {} }, issues: {} });
  t.after(() => w.cleanup());
  const { code } = await w.cli(["solve", "up/r1#404"]);
  assert.equal(code, 1);
  const runs = w.runs();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "failed");
  assert.match(runs[0].error, /Could not resolve/);
});

test("agent out of credits stops the batch", async (t) => {
  const w = makeWorld({ logins: ["acctA", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(10, "up/r1", ["acctA"], (n) => (n === 2 ? " [blocked]" : "")) });
  t.after(() => w.cleanup());
  const { code, out } = await w.cli(["solve-all", "--concurrency", "1"]);
  assert.equal(code, 1);
  assert.match(out, /STOPPED: claude unavailable: Insufficient balance/);
  assert.ok(w.agentCalls().length <= 3, `kept going after blocked: ${w.agentCalls().length} agent runs`);
});

test("a hung agent is killed at the time limit; run fails, clone removed, no orphan process", async (t) => {
  const w = makeWorld({ logins: ["acctA", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: { "up/r1#1": { title: "Hang [hang]", assignees: ["acctA"] } } });
  t.after(() => w.cleanup());
  const { code, out } = await w.cli(["solve", "up/r1#1"], { AUTOSOLVE_AGENT_TIMEOUT_MIN: "0.03" });
  assert.equal(code, 1);
  assert.match(out, /timed out/);
  assert.equal(w.runs()[0].status, "failed");
  assert.deepEqual(w.clones(), []);
  await waitFor(() => w.liveAgents().length === 0, 8000);
});

test("Ctrl-C mid-batch: agents killed, runs marked interrupted (not failed), clones removed; re-run finishes", async (t) => {
  const w = makeWorld({ logins: ["acctA", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(8, "up/r1", ["acctA"]) });
  t.after(() => w.cleanup());
  const child = w.start(["solve-all", "--concurrency", "3"], { FAKE_AGENT_MS: "60000" });
  await waitFor(() => w.agentCalls().length >= 3);
  child.kill("SIGINT");
  const { code, out } = await child.done;
  assert.equal(code, 130, out);
  assert.match(out, /interrupted/);
  const statuses = w.runs().map((r) => r.status);
  assert.equal(statuses.filter((s) => s === "interrupted").length, 3, statuses.join(","));
  assert.ok(!statuses.includes("failed") && !statuses.includes("running"), statuses.join(","));
  assert.deepEqual(w.clones(), []);
  await waitFor(() => w.liveAgents().length === 0, 8000);

  const again = await w.cli(["solve-all", "--concurrency", "3"]);
  assert.match(again.out, /8 done, 0 failed/);
  assert.equal(w.state().prs.length, 8);
  assert.equal(dupPrs(w), 0);
});

test("two solve-all processes at once: each issue is solved exactly once", async (t) => {
  const w = makeWorld({ logins: ["acctA", "acctB", "maint"], repos: { "up/r1": { push: ["maint"] } }, issues: issuesFor(10, "up/r1", ["acctA", "acctB"]) });
  t.after(() => w.cleanup());
  const env = { FAKE_AGENT_MS: "300" };
  const [a, b] = await Promise.all([w.cli(["solve-all", "--accounts", "2", "--concurrency", "3"], env), w.cli(["solve-all", "--accounts", "2", "--concurrency", "3"], env)]);
  assert.equal(a.code, 0, a.out);
  assert.equal(b.code, 0, b.out);
  assert.equal(w.agentCalls().length, 10, "an issue was solved twice");
  assert.equal(w.state().prs.length, 10);
  assert.equal(dupPrs(w), 0);
});

test("a huge issue thread is capped and sent on stdin (used to fail with spawn E2BIG)", async (t) => {
  const w = makeWorld({ logins: ["acctA", "maint"], repos: { "up/big": { push: ["maint"] } }, issues: { "up/big#1": { title: "Long thread", assignees: ["acctA"] } } });
  t.after(() => w.cleanup());
  w.patchState((s) => { s.issues["up/big#1"].comments = Array.from({ length: 120 }, (_, i) => ({ author: { login: `u${i}` }, body: "x".repeat(20000) })); });
  const { code, out } = await w.cli(["solve", "up/big#1"]);
  assert.equal(code, 0, out);
  const [call] = w.agentCalls();
  assert.ok(call.promptBytes < 100_000, `prompt ${call.promptBytes} bytes`);
});
