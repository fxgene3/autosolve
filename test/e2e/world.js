// Builds an isolated fake GitHub "world" for end-to-end tests: bare git repos, a fake `gh` and
// fake `claude` on PATH, and git configured to rewrite https://github.com/ to local file:// repos.
// Nothing in a test can reach the real GitHub.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";

const BIN = new URL("./bin", import.meta.url).pathname;
export const CLI = new URL("../../packages/cli/bin/autosolve.js", import.meta.url).pathname;

export function makeWorld({ logins, repos, issues }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "autosolve-e2e-")));
  fs.mkdirSync(path.join(dir, "git"));
  const gitconfig = path.join(dir, "gitconfig");
  fs.writeFileSync(gitconfig, `[user]\n\tname = e2e\n\temail = e2e@example.invalid\n[url "file://${dir}/git/"]\n\tinsteadOf = https://github.com/\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n`);
  // gh's account list comes from hosts.yml; never let tests see the real one.
  const ghConfig = path.join(dir, "ghconfig");
  fs.mkdirSync(ghConfig);
  fs.writeFileSync(path.join(ghConfig, "hosts.yml"), `github.com:\n    git_protocol: https\n    users:\n${logins.map((l) => `        ${l}:\n`).join("")}    user: ${logins[0]}\n`);
  const env = {
    GH_CONFIG_DIR: ghConfig,
    PATH: `${BIN}:${process.env.PATH}`,
    HOME: process.env.HOME,
    FAKE: dir,
    FAKEGH_LOGINS: logins.join(","),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    AUTOSOLVE_HOME: path.join(dir, "home"),
    AUTOSOLVE_RETRY_BASE_MS: "20",
  };
  const state = { repos: {}, issues: {}, prs: [] };
  let id = 1000;
  for (const [full, r] of Object.entries(repos)) {
    const work = path.join(dir, "seed", full);
    fs.mkdirSync(work, { recursive: true });
    const git = (...a) => execFileSync("git", a, { cwd: work, env: { ...process.env, ...env } });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(work, "README.md"), "hi\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    fs.mkdirSync(path.dirname(path.join(dir, "git", full)), { recursive: true });
    execFileSync("git", ["clone", "-q", "--bare", work, path.join(dir, "git", `${full}.git`)]);
    state.repos[full] = { id: id++, push: r.push || [], parent: null };
  }
  for (const [ref, i] of Object.entries(issues)) state.issues[ref] = { state: "OPEN", body: "", comments: [], ...i };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));

  const world = {
    dir,
    env,
    state: () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")),
    patchState: (fn) => { const s = world.state(); fn(s); fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(s)); },
    agentCalls: () => (fs.existsSync(path.join(dir, "agent.log")) ? fs.readFileSync(path.join(dir, "agent.log"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []),
    runs: () => {
      const d = path.join(dir, "home", "runs");
      return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), "utf8"))) : [];
    },
    clones: () => { const d = path.join(dir, "home", "work"); return fs.existsSync(d) ? fs.readdirSync(d) : []; },
    liveAgents: () => {
      const d = path.join(dir, "pids");
      if (!fs.existsSync(d)) return [];
      return fs.readdirSync(d).map(Number).filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    },
    // Start the CLI; resolves with { code, out } when it exits.
    start(args, extraEnv = {}) {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
      return child;
    },
    cli(args, extraEnv) { return world.start(args, extraEnv).done; },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return world;
}

export const waitFor = async (cond, ms = 15000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};
