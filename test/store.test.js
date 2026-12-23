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

test("a dead running run is reaped to interrupted (not counted as a failure)", () => {
  const r = store.createRun({ repo: "o/r", issue: "o/r#9", branch: "b" });
  store.updateRun(r.id, { pid: 2 ** 22 + 12345 }); // no such pid
  assert.equal(store.getRun(r.id).status, "interrupted");
});

test("issue lock: a live holder blocks a second claim; a dead holder's lock is taken over", async () => {
  const { spawn } = await import("node:child_process");
  const url = JSON.stringify(new URL("../src/store.js", import.meta.url).href);
  // Child takes the lock and holds it until killed.
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const s = await import(${url}); s.claimIssue("o/r#77"); console.log("held"); setInterval(() => {}, 1000);`],
    { env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => holder.stdout.once("data", r));
  assert.throws(() => store.claimIssue("o/r#77"), (e) => e.skipped && /already being solved by process/.test(e.message));
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));
  const release = store.claimIssue("o/r#77"); // dead owner: taken over
  assert.throws(() => store.claimIssue("o/r#77"), (e) => e.skipped && /in this process/.test(e.message));
  release();
  store.claimIssue("o/r#77")(); // released: claimable again
});

test("issue lock under contention: never two holders at once (12 processes racing)", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, appendFileSync, readFileSync } = await import("node:fs");
  const url = JSON.stringify(new URL("../src/store.js", import.meta.url).href);
  const logf = join(mkdtempSync(join(tmpdir(), "lockrace-")), "log");
  const child = `const s = await import(${url}); const fs = await import("node:fs");
    for (let i = 0; i < 30; i++) {
      let rel; try { rel = s.claimIssue("o/r#race"); } catch (e) { if (!e.skipped) throw e; continue; }
      fs.appendFileSync(${JSON.stringify(logf)}, "+" + process.pid + "\\n");
      const t = Date.now() + 3; while (Date.now() < t) {}
      fs.appendFileSync(${JSON.stringify(logf)}, "-" + process.pid + "\\n");
      rel();
    }`;
  await Promise.all(Array.from({ length: 12 }, () => new Promise((res, rej) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", child], { env: { ...process.env }, stdio: ["ignore", "ignore", "inherit"] });
    c.on("close", (code) => (code === 0 ? res() : rej(new Error(`child exit ${code}`))));
  })));
  let holders = 0, max = 0, acquisitions = 0;
  for (const line of readFileSync(logf, "utf8").split("\n").filter(Boolean)) {
    if (line[0] === "+") { holders++; acquisitions++; max = Math.max(max, holders); } else holders--;
  }
  assert.ok(acquisitions > 0);
  assert.equal(max, 1, `two processes held the lock at once (${acquisitions} acquisitions)`);
});
