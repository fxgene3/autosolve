import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// AUTOSOLVE_HOME lets tests (or a second setup) use a separate state dir.
const DIR = process.env.AUTOSOLVE_HOME || join(homedir(), ".autosolve");
const RUNS = join(DIR, "runs");
const LEGACY = join(DIR, "runs.json");

// One JSON file per run, written via temp file + rename (atomic on one filesystem). The old
// single runs.json was read-modify-written by every process, so parallel processes lost each
// other's runs and a reader could see a half-written file.
function writeAtomic(path, data) {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function runPath(id) {
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Error(`invalid run id "${id}"`);
  return join(RUNS, `${id}.json`);
}

function saveRun(run) {
  writeAtomic(runPath(run.id), JSON.stringify(run, null, 2));
}

// One-time split of the legacy runs.json. Safe if two processes race: each file is
// written atomically, and losing the final rename to the other process is fine.
function migrate() {
  if (!existsSync(LEGACY)) return;
  mkdirSync(RUNS, { recursive: true });
  for (const run of JSON.parse(readFileSync(LEGACY, "utf8"))) {
    if (!existsSync(runPath(run.id))) saveRun(run);
  }
  try { renameSync(LEGACY, `${LEGACY}.migrated`); } catch (err) { if (err.code !== "ENOENT") throw err; }
}

function readRun(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // unreadable file: skip it rather than take the whole CLI down
  }
}

function loadAll() {
  migrate();
  if (!existsSync(RUNS)) return [];
  return readdirSync(RUNS)
    .filter((f) => /^[0-9a-f]{8}\.json$/.test(f))
    .map((f) => readRun(join(RUNS, f)))
    .filter(Boolean)
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}

export function createRun({ repo, issue, branch }) {
  migrate();
  mkdirSync(RUNS, { recursive: true });
  let id;
  do id = randomUUID().slice(0, 8); while (existsSync(runPath(id)));
  const run = {
    id,
    pid: process.pid,
    repo,
    issue,
    branch,
    status: "running",
    prUrl: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logPath: join(DIR, "logs", `${id}.log`),
  };
  saveRun(run);
  return run;
}

export function updateRun(id, patch) {
  const current = existsSync(runPath(id)) ? readRun(runPath(id)) : null;
  if (!current) throw new Error(`run ${id} not found`);
  const next = { ...current, ...patch };
  saveRun(next);
  return next;
}

// No single solve takes this long; past it a "running" run is treated as dead even if its pid
// was reused by an unrelated process, and pre-pid runs are judged on age alone.
const MAX_RUN_MS = 6 * 60 * 60 * 1000;

export function isAlive(run) {
  if (Date.now() - Date.parse(run.startedAt) > MAX_RUN_MS) return false;
  if (!run.pid) return Date.now() - Date.parse(run.startedAt) < 2 * 60 * 60 * 1000;
  try {
    process.kill(run.pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists, just not ours
  }
}

// Ctrl-C, SIGKILL, OOM or a sleeping laptop skip solveIssue's catch, leaving runs stuck at
// "running" forever. Reap them whenever runs are read.
export function listRuns() {
  const runs = loadAll();
  for (const r of runs) {
    if (r.status === "running" && !isAlive(r)) {
      Object.assign(r, { status: "failed", error: "interrupted: process exited before the run finished", finishedAt: new Date().toISOString() });
      saveRun(r);
    }
  }
  return runs;
}

export function getRun(id) {
  if (!/^[0-9a-f]{8}$/.test(id)) return undefined;
  return listRuns().find((r) => r.id === id);
}

// Clone dirs are "<owner>__<repo>-<runId>". Returns dirs safe to delete: not tied to a live run
// and untouched for `days`. Orphans with no matching run count too.
export function staleClones(days) {
  const dir = workDir();
  const runs = new Map(listRuns().map((r) => [r.id, r]));
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const run = runs.get(/-([0-9a-f]{8})$/.exec(name)?.[1]);
    if (run?.status === "running") continue;
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory() && st.mtimeMs < cutoff) out.push({ path, name, status: run?.status ?? "orphan" });
  }
  return out;
}

export function diskKb(paths) {
  if (!paths.length) return 0;
  // shortcut: shells out to du (macOS/Linux only); fine for a local CLI.
  const out = execFileSync("du", ["-sk", ...paths], { encoding: "utf8", maxBuffer: 1024 * 1024 * 16 });
  return out.split("\n").reduce((sum, l) => sum + (parseInt(l, 10) || 0), 0);
}

export function removeDir(path) {
  rmSync(path, { recursive: true, force: true });
}

export function logDir() {
  const dir = join(DIR, "logs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function workDir() {
  const dir = join(DIR, "work");
  mkdirSync(dir, { recursive: true });
  return dir;
}
