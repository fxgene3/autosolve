import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const DIR = join(homedir(), ".autosolve");
const FILE = join(DIR, "runs.json");

function load() {
  if (!existsSync(FILE)) return [];
  return JSON.parse(readFileSync(FILE, "utf8"));
}

function save(runs) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(FILE, JSON.stringify(runs, null, 2));
}

export function createRun({ repo, issue, branch }) {
  const runs = load();
  const id = randomUUID().slice(0, 8);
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
  runs.push(run);
  save(runs);
  return run;
}

export function updateRun(id, patch) {
  const runs = load();
  const idx = runs.findIndex((r) => r.id === id);
  if (idx === -1) throw new Error(`run ${id} not found`);
  runs[idx] = { ...runs[idx], ...patch };
  save(runs);
  return runs[idx];
}

// No single solve takes this long; past it a "running" run is treated as dead even if its pid
// was reused by an unrelated process, and pre-pid runs are judged on age alone.
const MAX_RUN_MS = 6 * 60 * 60 * 1000;

function isAlive(run) {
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
  const runs = load();
  let changed = false;
  for (const r of runs) {
    if (r.status === "running" && !isAlive(r)) {
      Object.assign(r, { status: "failed", error: "interrupted: process exited before the run finished", finishedAt: new Date().toISOString() });
      changed = true;
    }
  }
  if (changed) save(runs);
  return runs;
}

export function getRun(id) {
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
