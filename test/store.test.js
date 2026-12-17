import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const home = mkdtempSync(join(tmpdir(), "autosolve-test-"));
process.env.AUTOSOLVE_HOME = home;
const legacy = [{ id: "aaaaaaaa", repo: "o/r", issue: "o/r#1", status: "done", prUrl: "u", startedAt: "2026-01-01T00:00:00Z" }];
writeFileSync(join(home, "runs.json"), JSON.stringify(legacy));
const store = await import("../src/store.js");

test("migrates legacy runs.json into one file per run, keeping a backup", () => {
  assert.equal(store.getRun("aaaaaaaa").issue, "o/r#1");
  assert.ok(existsSync(join(home, "runs.json.migrated")));
  assert.ok(!existsSync(join(home, "runs.json")));
});

test("parallel processes don't lose each other's runs (old runs.json did)", async () => {
  const child = `const s = await import(${JSON.stringify(new URL("../src/store.js", import.meta.url).href)});
    for (let i = 0; i < 40; i++) { const r = s.createRun({ repo: "o/r", issue: "o/r#" + i, branch: "b" }); s.updateRun(r.id, { status: "done" }); }`;
  await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ["--input-type=module", "-e", child], { env: { ...process.env } })));
  const runs = store.listRuns();
  assert.equal(runs.length, 1 + 6 * 40);
  assert.ok(runs.every((r) => r.status === "done"));
  assert.deepEqual(readdirSync(join(home, "runs")).filter((f) => f.endsWith(".tmp")), []);
});

test("updateRun on a missing run throws; ids are validated", () => {
  assert.throws(() => store.updateRun("ffffffff", {}), /not found/);
  assert.throws(() => store.updateRun("../../x", {}), /invalid run id/);
  assert.equal(store.getRun("../etc"), undefined);
});

test("a dead running run is reaped to failed", () => {
  const r = store.createRun({ repo: "o/r", issue: "o/r#9", branch: "b" });
  store.updateRun(r.id, { pid: 2 ** 22 + 12345 }); // no such pid
  assert.equal(store.getRun(r.id).status, "failed");
});
