import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../packages/cli/bin/autosolve.js", import.meta.url).pathname;
const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
  encoding: "utf8",
  env: { ...process.env, AUTOSOLVE_HOME: mkdtempSync(join(tmpdir(), "autosolve-cli-")) },
});

test("CLI loads and lists every command", () => {
  const help = run("--help");
  for (const c of ["issues", "solve", "run", "menu", "solve-all", "runs", "log", "clean", "prs", "merge", "assign", "unassign", "pr-status", "resolve-conflicts", "stats", "chat"]) {
    assert.match(help, new RegExp(`\\n  ${c}\\b`), c);
  }
});

test("run agents defaults to 3 accounts x 4 solves; solve-all keeps 1 x 4; plain autosolve without a terminal prints help", () => {
  const agents = run("run", "agents", "--help");
  assert.match(agents, /--concurrency <n>.*\(default: "4"\)/);
  assert.match(agents, /--accounts <n>[^]*?\(default: "3"\)/);
  assert.match(run("solve-all", "--help"), /--accounts <n>[^]*?\(default: "1"\)/);
  assert.match(run("run", "--help"), /agents.*\n.*issue <ref>/s);
  let out = "";
  try { run(); } catch (e) { out = e.stdout + e.stderr; }
  assert.match(out, /Start here:\s+autosolve\s+open the menu/);
});

test("offline commands work on an empty store", () => {
  assert.match(run("runs"), /No runs yet/);
  assert.match(run("stats"), /runs: 0/);
  assert.match(run("merge", "o/r", "1"), /Refusing to merge/);
});
