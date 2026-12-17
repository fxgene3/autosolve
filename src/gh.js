import { execFile } from "node:child_process";
import { withRetry } from "./retry.js";

function run(args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { maxBuffer: 1024 * 1024 * 32, ...options }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 1024 * 1024 * 32 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export async function whoami() {
  const out = await run(["api", "user", "--jq", ".login"]);
  return out;
}

export async function assignees(repo, number) {
  const out = await run(["issue", "view", String(number), "--repo", repo, "--json", "assignees", "--jq", ".assignees[].login"]);
  return out.split("\n").filter(Boolean);
}

export async function editAssignee(repo, number, login, { remove = false } = {}) {
  const flag = remove ? "--remove-assignee" : "--add-assignee";
  await withRetry(() => run(["issue", "edit", String(number), "--repo", repo, flag, login]), {
    label: `${remove ? "unassign" : "assign"} ${repo}#${number}`,
    attempts: 3,
  });
}

// Open issues (not PRs) in one repo matching extra `gh search issues` filters.
// shortcut: search index lags a few seconds behind new comments and caps at 1000 results; fine for contributor-sized batches.
export async function searchIssues(repo, filters) {
  const out = await run([
    "search", "issues", "--repo", repo, "--state", "open", ...filters,
    "--limit", "1000", "--json", "number,title,assignees",
  ]);
  return JSON.parse(out || "[]");
}

export async function listAuthedLogins() {
  // `gh auth status` prints human text; parse the account lines (only the ones with a valid keyring token).
  const out = await run(["auth", "status"]).catch((e) => e.message); // exits non-zero if any account is broken, but still prints to stdout/stderr
  const logins = [];
  for (const line of out.split("\n")) {
    const m = /Logged in to [\w.]+ account ([\w-]+) /.exec(line);
    if (m && !line.includes("Failed")) logins.push(m[1]);
  }
  return logins;
}

export async function switchAccount(login) {
  await run(["auth", "switch", "-u", login]);
}

// Issues assigned to the authenticated user, open, across every repo gh can see.
export async function listAssignedIssues() {
  const out = await run([
    "search",
    "issues",
    "--assignee",
    "@me",
    "--state",
    "open",
    "--json",
    "repository,number,title,url,updatedAt,labels",
  ]);
  return JSON.parse(out || "[]");
}

// Issues assigned to one specific locally-authenticated account, without touching whichever
// account is currently active (switches, queries, switches back — serialized by the caller).
export async function listAssignedIssuesFor(login) {
  const current = await whoami();
  if (current !== login) await switchAccount(login);
  try {
    return await listAssignedIssues();
  } finally {
    if (current !== login) await switchAccount(current);
  }
}

// Open issues assigned to you across every GitHub account `gh` has stored locally.
export async function listAssignedIssuesAllAccounts() {
  const logins = await listAuthedLogins();
  const results = [];
  for (const login of logins) {
    const issues = await listAssignedIssuesFor(login).catch((err) => {
      results.push({ account: login, error: err.message });
      return [];
    });
    for (const i of issues) results.push({ account: login, ...i });
  }
  return results;
}

export async function viewIssue(repo, number) {
  const out = await run([
    "issue",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "title,body,comments,url,state",
  ]);
  return JSON.parse(out);
}

export async function defaultBranch(repo) {
  const out = await run(["repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
  return out || "main";
}

export async function hasPushAccess(repo) {
  const out = await run(["api", `repos/${repo}`, "--jq", ".permissions.push"]);
  return out === "true";
}

// Concurrent solves for different issues in the *same* repo (same account) would otherwise all
// call `gh repo fork` at once; GitHub 403s every call after the first with "already being
// forked" because fork creation isn't instantaneous. Dedup by (login, repo) so only one fork
// request is ever in flight at a time, and everyone else awaits that same result.
const forkInFlight = new Map();

async function parentIdOf(fullName) {
  return run(["api", `repos/${fullName}`, "--jq", ".parent.id // \"\""]).catch(() => "");
}

// Ensures a fork of `repo` exists under the authenticated user and returns its full name.
export async function ensureFork(repo) {
  const login = await whoami();
  const key = `${login}:${repo}`;
  if (forkInFlight.has(key)) return forkInFlight.get(key);

  const task = (async () => {
    const [owner, shortName] = repo.split("/");
    const targetId = await run(["api", `repos/${repo}`, "--jq", ".id"]);

    // Don't assume a same-named repo under our account is actually a fork of `repo`: bot
    // accounts fork lots of repos, short names collide across unrelated orgs, and a stale
    // leftover fork of a *different* upstream will make every later PR fail with
    // "no commits between" since the two histories are genuinely unrelated. Verify by parent id.
    const defaultForkName = `${login}/${shortName}`;
    if ((await parentIdOf(defaultForkName)) === targetId) return defaultForkName;

    const forkName = `${shortName}--${owner}`;
    const forkFullName = `${login}/${forkName}`;
    if ((await parentIdOf(forkFullName)) === targetId) return forkFullName;

    await withRetry(() => run(["repo", "fork", repo, "--fork-name", forkName, "--clone=false"]), {
      label: `fork ${repo}`,
      attempts: 5,
      baseMs: 3000,
    }).catch((err) => {
      // A fork that already exists (ours, from a prior run) also surfaces as a 403/422 here —
      // treat "it already exists under our name" as success rather than a failure. (We already
      // verified above that if it exists, it's a fork of the right repo.)
      if (!/already.*fork|name already exists/i.test(err.message)) throw err;
    });
    await withRetry(() => run(["repo", "view", forkFullName, "--json", "name"]), { label: `verify fork ${forkFullName}` });
    return forkFullName;
  })();

  forkInFlight.set(key, task);
  try {
    return await task;
  } finally {
    // Keep the resolved entry cached (idempotent re-checks are cheap and avoid re-racing),
    // but drop failed attempts so a later retry of the whole run can try again.
    task.catch(() => forkInFlight.delete(key));
  }
}

// After pushing to a *freshly forked* repo, GitHub's own API/GraphQL layer can lag a few
// seconds behind the raw git push before it recognizes the new ref — `gh pr create` then fails
// cross-repo with "Head sha can't be blank" / "No commits between X and Y" even though the push
// itself succeeded. Poll the branch via the API until GitHub actually sees it before opening a PR.
export async function waitForBranch(repo, branch, { attempts = 8, baseMs = 2000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    const sha = await run(["api", `repos/${repo}/branches/${branch}`, "--jq", ".commit.sha"]).catch(() => "");
    if (sha) return sha;
    await new Promise((r) => setTimeout(r, baseMs * 2 ** Math.min(i, 3)));
  }
  throw new Error(`branch ${branch} never became visible on ${repo} via the GitHub API`);
}

export async function cloneRepo(repo, destDir, { shallow = true } = {}) {
  const args = ["repo", "clone", repo, destDir];
  if (shallow) args.push("--", "--depth=1");
  await withRetry(() => run(args), { label: `clone ${repo}` });
  // `gh repo clone` can wire the remote over SSH, and this machine has one SSH key — so every
  // push would authenticate as whichever account owns that key, no matter which `gh` account is
  // active ("Permission ... denied to <other-account>"). HTTPS goes through gh's credential
  // helper, which does read the active account, so force it here (local to this clone only).
  await git(["remote", "set-url", "origin", `https://github.com/${repo}.git`], destDir);
}

export async function createPr({ repo, cwd, head, base, title, body }) {
  const out = await withRetry(
    () => run(["pr", "create", "--repo", repo, "--head", head, "--base", base, "--title", title, "--body", body], { cwd }),
    { label: `open PR for ${repo}`, attempts: 3 }
  );
  // gh pr create prints the PR URL as the last line
  const lines = out.split("\n").filter(Boolean);
  return lines[lines.length - 1];
}

export async function listOpenPrsByHeadPrefix(repo, prefix) {
  const out = await run([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,title,url,headRefName,isDraft,createdAt",
  ]);
  const prs = JSON.parse(out || "[]");
  return prs.filter((p) => p.headRefName?.startsWith(prefix));
}

export async function mergePr(repo, number, { squash = true } = {}) {
  const args = ["pr", "merge", String(number), "--repo", repo, squash ? "--squash" : "--merge"];
  return run(args);
}

export async function prStatus(repo, number) {
  const out = await run(["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt,url,title"]);
  return JSON.parse(out);
}

// GitHub computes mergeability asynchronously; "UNKNOWN" means ask again shortly.
export async function prMergeStatus(repo, number) {
  const out = await run([
    "pr",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "state,mergeable,mergeStateStatus,url,baseRefName,headRefName,headRepositoryOwner",
  ]);
  return JSON.parse(out);
}

// Scans every locally-authenticated account for one with real push/maintainer rights on `repo`
// (the assignee account used to solve/open the PR almost never has this), and runs `fn` as that
// account. `fn` receives the maintainer login, or null if none of your accounts qualify.
export async function withMaintainerAccount(repo, fn) {
  const prevAccount = await whoami();
  // One try/finally around scan + fn: a network error mid-scan used to leave gh switched to
  // whichever account was being probed.
  try {
    const logins = await listAuthedLogins();
    let found = null;
    for (const login of logins) {
      if (login !== prevAccount) await switchAccount(login).catch(() => {});
      if (await hasPushAccess(repo).catch(() => false)) {
        found = login;
        break;
      }
    }
    return await fn(found);
  } finally {
    // Switch unconditionally: asking whoami() first is itself a network call that can fail.
    await switchAccount(prevAccount).catch(() => {});
  }
}

export async function withActingAccount(repo, number, fn) {
  const prevAccount = await whoami();
  let actingAccount = prevAccount;
  try {
    const assigned = await assignees(repo, number);
    if (assigned.length === 1) {
      const authed = await listAuthedLogins();
      if (authed.includes(assigned[0])) {
        actingAccount = assigned[0];
        if (actingAccount !== prevAccount) await switchAccount(actingAccount);
      }
    }
  } catch {
    // fall through acting as whoever was already active
  }
  try {
    return await fn(actingAccount);
  } finally {
    if (actingAccount !== prevAccount) await switchAccount(prevAccount).catch(() => {});
  }
}
