import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../bin/autosolve.js", import.meta.url).pathname;
const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
  encoding: "utf8",
  env: { ...process.env, AUTOSOLVE_HOME: mkdtempSync(join(tmpdir(), "autosolve-cli-")) },
});

test("CLI loads and lists every command", () => {
  const help = run("--help");
  for (const c of ["issues", "solve", "solve-all", "runs", "log", "clean", "prs", "merge", "assign", "unassign", "pr-status", "resolve-conflicts", "stats", "chat"]) {
    assert.match(help, new RegExp(`\\n  ${c}\\b`), c);
  }
});

test("offline commands work on an empty store", () => {
  assert.match(run("runs"), /No runs yet/);
  assert.match(run("stats"), /runs: 0/);
  assert.match(run("merge", "o/r", "1"), /Refusing to merge/);
});
