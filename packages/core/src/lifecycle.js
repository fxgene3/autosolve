// Graceful shutdown. First Ctrl-C (or SIGTERM): stop starting new work, kill every running agent
// (each runs in its own process group, so its subprocesses die too), and let in-flight solves
// unwind through their normal cleanup: run recorded as "interrupted", clone deleted. A second
// Ctrl-C exits immediately.
// Before this, Ctrl-C killed node mid-flight: runs were later reaped as "failed", clones stayed
// on disk, and agents could outlive the CLI.

const children = new Set();
let stopping = false;
let installed = false;

export class InterruptedError extends Error {
  constructor(msg = "interrupted: stopped by Ctrl-C/SIGTERM") {
    super(msg);
    this.interrupted = true;
  }
}

export const isStopping = () => stopping;

// Throw at safe points (before cloning, before each agent pass) so no new work starts.
export function checkpoint() {
  if (stopping) throw new InterruptedError();
}

export function killTree(child, signal = "SIGTERM") {
  try {
    process.kill(-child.pid, signal); // negative pid = the agent's whole process group
  } catch {
    try { child.kill(signal); } catch {}
  }
}

// Agents must be spawned with { detached: true } so they get their own process group.
export function track(child) {
  children.add(child);
  child.once("close", () => children.delete(child));
}

function onSignal(signal) {
  if (stopping) {
    console.error(`\n${signal} again — exiting now.`);
    for (const c of children) killTree(c, "SIGKILL");
    process.exit(130);
  }
  stopping = true;
  process.exitCode = 130;
  console.error(`\n${signal}: stopping — killing ${children.size} running agent(s), cleaning up (Ctrl-C again to force).`);
  for (const c of children) {
    killTree(c, "SIGTERM");
    setTimeout(() => children.has(c) && killTree(c, "SIGKILL"), 5000).unref();
  }
}

export function installSignalHandlers() {
  if (installed) return;
  installed = true;
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
}
