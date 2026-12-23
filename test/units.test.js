import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.AUTOSOLVE_HOME = mkdtempSync(join(tmpdir(), "autosolve-test-"));
const { route, runTool } = await import("@autosolve/cli/chat");
const { detectBlocked, lastLine, ALLOWED_GIT, extractFileHints, parseIssueRef } = await import("@autosolve/agents/solve");
const { as, currentAccount, withoutGithubTokens } = await import("@autosolve/core/exec");
const { validate } = await import("@autosolve/cli/assign");

test("chat parser routes by first word (old one misrouted these)", () => {
  assert.deepEqual(route("solve acme/issue-tracker#3"), ["start_solve", { ref: "acme/issue-tracker#3" }]);
  assert.deepEqual(route("merge x/status-page 4"), ["merge_pr", { repo: "x/status-page", number: 4 }]);
  assert.deepEqual(route("prs acme/run-tools"), ["list_prs", { repo: "acme/run-tools" }]);
  assert.deepEqual(route("list my issues"), ["list_issues", {}]);
  assert.deepEqual(route("runs"), ["check_runs", {}]);
  assert.equal(route("what is the status of my life"), null);
  assert.equal(route("assign o/r alice 3 4")[1].numbers.length, 2);
});

test("chat never merges: merge_pr only returns the CLI command", async () => {
  const out = await runTool("merge_pr", { repo: "o/r", number: 7, confirmed: true });
  assert.match(out, /^Not merged/);
  assert.match(out, /autosolve merge o\/r 7 --yes/);
  assert.match(await runTool("merge_pr", { repo: "o/r; rm -rf /", number: 7 }), /invalid/);
});

test("chat start_solve returns immediately and validates the ref", async () => {
  let started;
  const out = await runTool("start_solve", { ref: "o/r#5" }, { startSolve: (ref) => { started = ref; return new Promise(() => {}); } });
  assert.match(out, /started o\/r#5/);
  assert.equal(started, "o/r#5");
  await assert.rejects(runTool("start_solve", { ref: "nope" }), /expected/);
});

test("opencode's out-of-credits message counts as blocked", () => {
  assert.match(detectBlocked("> build\nError: Insufficient balance. Top up at https://x"), /Insufficient balance/);
  assert.match(detectBlocked("You've hit your weekly limit · resets 5pm"), /hit your weekly limit/);
  assert.equal(detectBlocked("Error: something else"), null);
  // only the tail counts: an issue that merely mentions limits early in the output doesn't block
  assert.equal(detectBlocked("usage limit reached in the API docs\n" + "x".repeat(2000) + "\nError: boom"), null);
  assert.equal(lastLine("a\n\x1b[31mError: boom\x1b[0m\n\n"), "Error: boom");
});

test("agent shell allowlist is git-only, no code runners", () => {
  for (const bad of ["npm", "node", "yarn", "pnpm", "jest", "pytest", "config", "-c"]) assert.ok(!ALLOWED_GIT.includes(bad), bad);
});

test("per-call account context is isolated across concurrent chains", async () => {
  const seen = await Promise.all(["a", "b", "c"].map((l) => as(l, async () => { await new Promise((r) => setTimeout(r, 5)); return currentAccount(); })));
  assert.deepEqual(seen, ["a", "b", "c"]);
  assert.equal(currentAccount(), null);
  assert.equal(await as(null, () => currentAccount()), null);
  const env = withoutGithubTokens({ GH_TOKEN: "x", GITHUB_TOKEN: "y", PATH: "/bin" });
  assert.deepEqual(env, { PATH: "/bin" });
});

test("parsers and validators", () => {
  assert.deepEqual(parseIssueRef("o/r.js#12"), { repo: "o/r.js", number: 12 });
  assert.throws(() => parseIssueRef("o/r#x"));
  assert.equal(validate("o/r", "alice", [1, 2]), null);
  assert.match(validate("o/r", "bad login!", []), /invalid/);
  assert.deepEqual(extractFileHints("see `src/a.js:10` and src/a.js:10 and lib/b.ts"), ["src/a.js:10", "lib/b.ts"]);
});

test("request detection: real phrasings in, look-alikes out", async () => {
  const { classifyComment } = await import("@autosolve/cli/assign");
  const yes = [
    "I would be happy to handle this issue.", "Hi! I'd love to take on this issue.", "Can I take this one?",
    "Let me work on this please", "I'm interested in this, could you assign me?", "please assign", "/assign",
    "I'd like to work on this", "Could I pick this up?", "I'm available to work on this.", "May I be assigned?",
    "Hi, I’d like to take this issue", "I am interested in working on this", "I'll take this",
  ];
  const no = [
    "The bug is in the assignment of `x` in parser.js, line 40.", "You can apply this patch to fix it.",
    "Thanks for assigning this to bob!", "I'll take a look at the logs", "Who is assigned here?",
    "> I'd like to work on this\nSame question as above", "This works on it's own", "```\nassign me\n```",
  ];
  for (const t of yes) assert.ok(classifyComment(t), `should match: ${t}`);
  for (const t of no) assert.equal(classifyComment(t), null, `should not match: ${t}`);
  assert.equal(classifyComment("<!-- wave:application-id:abc -->").kind, "wave");
});

test("resolveNames: exact, tight, prefix, ambiguous, too short", async () => {
  const { resolveNames } = await import("@autosolve/cli/assign");
  const commenters = ["dev-kiki0", "anthoniamomodu52-hash", "johnsaviour56-ship-it", "johnsmith", "samuelisi", "samuelisiguzor-x", "smartdev-stack-1", "smartdevteam99"];
  const r = Object.fromEntries(resolveNames(["Dev-kiki", "Anthoniamomodu", "johnsaviour", "john", "samuelisi", "smartdev", "nobody"], commenters).map((x) => [x.name, x]));
  assert.equal(r["Dev-kiki"].login, "dev-kiki0");
  assert.match(r["Dev-kiki"].note, /closest match/);
  assert.equal(r.Anthoniamomodu.login, "anthoniamomodu52-hash");
  assert.match(r.Anthoniamomodu.note, /prefix match .* check/);
  assert.equal(r.johnsaviour.login, "johnsaviour56-ship-it");
  assert.equal(r.john.login, null); // under 6 chars: no loose match
  assert.equal(r.samuelisi.login, "samuelisi"); // exact wins over longer prefix matches
  assert.equal(r.smartdev.login, null);
  assert.match(r.smartdev.note, /ambiguous: smartdev-stack-1, smartdevteam99/);
  assert.equal(r.nobody.login, null);
});

test("parseHostsUsers: github.com users only, nested keys ignored, legacy format gives none", async () => {
  const { parseHostsUsers } = await import("@autosolve/core/gh");
  const yml = [
    "github.com:", "    git_protocol: https", "    users:", "        alice:", "            oauth_token: x", "        Bob-2:", "    user: alice",
    "ghe.corp.com:", "    users:", "        carol:",
  ].join("\n");
  assert.deepEqual(parseHostsUsers(yml), ["alice", "Bob-2"]);
  assert.deepEqual(parseHostsUsers("github.com:\n    oauth_token: x\n    user: solo\n"), []);
  assert.deepEqual(parseHostsUsers(""), []);
});
