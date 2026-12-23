import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, statSync, rmSync, renameSync, unlinkSync, linkSync } from "node:fs";
import { createHash } from "node:crypto";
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

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists, just not ours
  }
}

// Per-issue lock holding the owner pid. Created atomically with link(): the content is complete
// before the lock exists (the earlier "wx" write created an empty file first, and a racing
// process could read it empty, call it stale and take it — both then "held" the lock; seen as
// an intermittent double solve under load). A lock whose owner is dead is taken over by
// renaming it aside, so two processes can't both take over the same stale lock.
// Returns a release function; throws an error with .skipped = true if a live process holds it.
const LOCKS = join(DIR, "locks");
export function claimIssue(ref) {
  mkdirSync(LOCKS, { recursive: true });
  const file = join(LOCKS, `${createHash("sha256").update(ref).digest("hex").slice(0, 16)}.lock`);
  const me = JSON.stringify({ pid: process.pid, ref, nonce: randomUUID(), at: new Date().toISOString() });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, me);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        linkSync(tmp, file);
        return () => { try { if (readFileSync(file, "utf8") === me) unlinkSync(file); } catch {} };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      let raw = null;
      try { raw = readFileSync(file, "utf8"); } catch { continue; } // released meanwhile: retry
      let holder = null;
      try { holder = JSON.parse(raw); } catch {}
      if (holder?.pid === process.pid) {
        const e = new Error(`${ref} is already being solved in this process`);
        e.skipped = true;
        throw e;
      }
      if (holder?.pid && pidAlive(holder.pid)) {
        const e = new Error(`${ref} is already being solved by process ${holder.pid}`);
        e.skipped = true;
        throw e;
      }
      // Dead owner (or unreadable): move it aside atomically, and only proceed if what we moved
      // is the lock we judged stale — otherwise we grabbed someone's fresh lock: put it back.
      const aside = `${file}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
      try { renameSync(file, aside); } catch { continue; }
      let movedRaw = null;
      try { movedRaw = readFileSync(aside, "utf8"); } catch {}
      if (movedRaw === raw) unlinkSync(aside);
      else { try { linkSync(aside, file); } catch {} try { unlinkSync(aside); } catch {} }
    }
    throw new Error(`could not take the lock for ${ref}`);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

export function isAlive(run) {
  if (Date.now() - Date.parse(run.startedAt) > MAX_RUN_MS) return false;
  if (!run.pid) return Date.now() - Date.parse(run.startedAt) < 2 * 60 * 60 * 1000;
  return pidAlive(run.pid);
}

// Ctrl-C, SIGKILL, OOM or a sleeping laptop skip solveIssue's catch, leaving runs stuck at
// "running" forever. Reap them whenever runs are read.
export function listRuns() {
  const runs = loadAll();
  for (const r of runs) {
    if (r.status === "running" && !isAlive(r)) {
      Object.assign(r, { status: "interrupted", error: "interrupted: process exited before the run finished", finishedAt: new Date().toISOString() });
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

// Clones left by solves that died without cleanup (SIGKILL, crash). A solve always deletes its
// own clone, so a clone whose run is failed/interrupted/blocked (or has no run) is garbage at
// any age. Clones of "done" runs are kept: resolve-conflicts may be using them.
export function deadClones() {
  const runs = new Map(listRuns().map((r) => [r.id, r]));
  const out = [];
  for (const name of readdirSync(workDir())) {
    const run = runs.get(/-([0-9a-f]{8})$/.exec(name)?.[1]);
    if (run && (run.status === "running" || run.status === "done")) continue;
    out.push(join(workDir(), name));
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

// ---- Assignment previews ----------------------------------------------------------------------
// `assign ... ` (no --yes) saves its plan; `assign ... --yes` applies only what that preview
// showed, so nothing the human didn't see gets assigned (applications can arrive in between).
const PLANS = join(DIR, "plans");
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const planFile = (key) => join(PLANS, `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);

export function savePlan(key, items) {
  mkdirSync(PLANS, { recursive: true });
  writeAtomic(planFile(key), JSON.stringify({ key, savedAt: new Date().toISOString(), items }, null, 2));
}

export function loadPlan(key) {
  try {
    const p = JSON.parse(readFileSync(planFile(key), "utf8"));
    if (p.key !== key || Date.now() - Date.parse(p.savedAt) > PLAN_TTL_MS) return null;
    return p;
  } catch {
    return null;
  }
}

export function dropPlan(key) {
  try { unlinkSync(planFile(key)); } catch {}
}

// ---- Assignment log -----------------------------------------------------------------------------
// One JSON line per assign/unassign the tool made (or tried): who, where, acting as whom, the
// result and Drips' reply. Appends are single small writes with O_APPEND, so parallel runs
// don't interleave lines. `batch` groups one command's changes, for `assign-undo`.
const ASSIGN_LOG = join(DIR, "assign-log.jsonl");

export function newBatchId() {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

export function appendAssignLog(entries) {
  if (!entries.length) return;
  mkdirSync(DIR, { recursive: true });
  appendFileSync(ASSIGN_LOG, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

export function readAssignLog() {
  if (!existsSync(ASSIGN_LOG)) return [];
  return readFileSync(ASSIGN_LOG, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ---- Menu memory --------------------------------------------------------------------------------
// The menu remembers the last repo and inputs you typed so the next prompt can offer them.
const PREFS = join(DIR, "menu.json");

export function loadPrefs() {
  try { return JSON.parse(readFileSync(PREFS, "utf8")); } catch { return {}; }
}

export function savePrefs(prefs) {
  mkdirSync(DIR, { recursive: true });
  writeAtomic(PREFS, JSON.stringify(prefs, null, 2));
}
