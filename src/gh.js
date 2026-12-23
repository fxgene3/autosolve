import { withRetry, isTransient, isRetryable } from "./retry.js";
import { sh, as, currentAccount, checkAccount } from "./exec.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Read-only gh commands get automatic retry on network flakes. Under a 5% flake rate, 16 of 60
// stress-test solves failed because only clone/fork/push/PR-create retried. Writes (issue edit,
// fork, PR create/merge, clone) keep their own explicit retry + idempotency handling instead,
// so nothing is retried twice or blindly.
const READ_ONLY = new Set(["api", "issue view", "repo view", "search issues", "pr list", "pr view", "auth status", "auth token"]);
const isReadOnly = (args) => READ_ONLY.has(args[0]) || READ_ONLY.has(`${args[0]} ${args[1]}`);

const run = (args, { cwd } = {}) => {
  const once = () => sh("gh", args, cwd);
  if (!isReadOnly(args) || args.includes("--method") || args.includes("-X")) return once();
  return withRetry(once, { attempts: 4, label: `gh ${args.slice(0, 2).join(" ")}`, retryIf: isRetryable });
};
const git = (args, cwd) => sh("git", args, cwd);

export { as };

export async function whoami() {
  return currentAccount() ?? run(["api", "user", "--jq", ".login"]);
}

export async function assignees(repo, number) {
  const out = await run(["issue", "view", String(number), "--repo", repo, "--json", "assignees", "--jq", ".assignees[].login"]);
  return out.split("\n").filter(Boolean);
}

// Add or remove ONE assignee via REST (POST/DELETE /issues/{n}/assignees). Unlike
// `gh issue edit`, which sends a full replacement list (current + new) and so can overwrite a
// change made in between, this only touches `login`. Returns the issue's assignees afterwards,
// straight from GitHub's response: no separate read-back needed.
export async function changeAssignee(repo, number, login, { remove = false, onWait } = {}) {
  const out = await withRetry(
    () => run(["api", `repos/${repo}/issues/${number}/assignees`, "-X", remove ? "DELETE" : "POST", "-f", `assignees[]=${login}`, "--jq", "[.assignees[].login]"]),
    { attempts: 5, label: `${remove ? "unassign" : "assign"} ${repo}#${number}`, retryIf: isRetryable, onWait }
  );
  return JSON.parse(out || "[]");
}

// One issue with everything needed to decide on it. `url` tells PRs apart: gh issue view
// happily accepts PR numbers.
export async function viewForAssign(repo, number) {
  const out = await run(["issue", "view", String(number), "--repo", repo, "--json", "number,title,state,assignees,comments,url,labels"]);
  const i = JSON.parse(out);
  return { ...i, assignees: (i.assignees || []).map((a) => a.login), labels: (i.labels || []).map((l) => l.name), isPR: /\/pull\/\d+$/.test(i.url || "") };
}

// Issue numbers `login` commented on since `sinceIso`, from the repo-wide comment list (REST,
// no search index, so no lag). Covers the window where search hasn't indexed new comments yet.
export async function issuesCommentedSince(repo, login, sinceIso) {
  const out = await run([
    "api", `repos/${repo}/issues/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`, "--paginate",
    "--jq", ".[] | [(.issue_url | split(\"/\") | last | tonumber), .user.login] | @tsv",
  ]);
  const nums = new Set();
  for (const line of out.split("\n").filter(Boolean)) {
    const [n, who] = line.split("\t");
    if (who?.toLowerCase() === login.toLowerCase()) nums.add(Number(n));
  }
  return [...nums];
}

// Every (issue, commenter, time) in a repo, from the REST comment list: one paginated pass,
// no search index. Used to plan a whole list of contributors at once.
export async function repoComments(repo, sinceIso = "1970-01-01T00:00:00Z") {
  const out = await run([
    "api", `repos/${repo}/issues/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`, "--paginate",
    "--jq", ".[] | [(.issue_url | split(\"/\") | last | tonumber), .user.login, .created_at] | @tsv",
  ]);
  return out.split("\n").filter(Boolean).map((l) => { const [n, login, at] = l.split("\t"); return { number: Number(n), login, at }; });
}

// Comments on one issue since a time (REST): how Drips' replies are read after a write.
export async function issueCommentsSince(repo, number, sinceIso) {
  const out = await run([
    "api", `repos/${repo}/issues/${number}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`,
    "--jq", ".[] | {login: .user.login, body: .body, at: .created_at}",
  ]);
  return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// Open issues in an organization assigned to `login` that carry a label matching `labelRe`
// (Wave issues). Search, so it can lag by minutes; callers union it with the local log.
export async function orgIssuesAssigned(org, login) {
  const out = await run([
    "search", "issues", "--owner", org, "--assignee", login, "--state", "open",
    "--limit", "200", "--json", "number,repository,labels",
  ]);
  return JSON.parse(out || "[]").map((i) => ({ repo: i.repository.nameWithOwner, number: i.number, labels: (i.labels || []).map((l) => l.name) }));
}

// Open issues (not PRs) currently assigned to `login`, via REST list: consistent, unlike search.
export async function openIssuesAssignedTo(repo, login) {
  const out = await run([
    "api", `repos/${repo}/issues?state=open&assignee=${encodeURIComponent(login)}&per_page=100`, "--paginate",
    "--jq", ".[] | select(.pull_request == null) | [.number, .title] | @tsv",
  ]);
  return out.split("\n").filter(Boolean).map((l) => { const [n, ...t] = l.split("\t"); return { number: Number(n), title: t.join("\t") }; });
}

// Every open issue (not PR) in a repo that has any assignee, with labels. For `wave-due`.
export async function openAssignedIssues(repo) {
  const out = await run([
    "api", `repos/${repo}/issues?state=open&assignee=*&per_page=100`, "--paginate",
    "--jq", ".[] | select(.pull_request == null) | {number, title, assignees: [.assignees[].login], labels: [.labels[].name]}",
  ]);
  return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// Who last removed `login` from an issue (e.g. "drips-wave[bot]"), from the issue's events.
// On assignment events GitHub puts the assignee in `actor`; the one who acted is `assigner`.
export async function lastUnassignedBy(repo, number, login) {
  const out = await run([
    "api", `repos/${repo}/issues/${number}/events?per_page=100`, "--paginate",
    "--jq", `.[] | select(.event == "unassigned" and (.assignee.login | ascii_downcase) == "${login.toLowerCase()}") | (.assigner.login // .actor.login)`,
  ]).catch(() => "");
  return out.split("\n").filter(Boolean).at(-1) ?? null;
}

// true/false if `login` has access to `repo` (needs push rights to ask); null if unknown.
export async function isCollaborator(repo, login) {
  try {
    await run(["api", `repos/${repo}/collaborators/${login}`, "--silent"]);
    return true;
  } catch (err) {
    if (/HTTP 404|Not Found|is not a user/i.test(err.message)) return false;
    return null;
  }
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

// Logins gh has stored for github.com, read from its config file: local, instant, no network.
// `gh auth status` checks every account over the network one after another and was seen live
// taking 15 minutes, holding up every multi-account command. null if the file can't be read.
export function storedLogins() {
  const dir = process.env.GH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh");
  let text;
  try { text = readFileSync(join(dir, "hosts.yml"), "utf8"); } catch { return null; }
  return parseHostsUsers(text);
}

// The `users:` keys under `github.com:` in gh's hosts.yml (gh >= 2.40 multi-account format).
export function parseHostsUsers(text) {
  const logins = [];
  let host = null, usersIndent = -1, childIndent = -1;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const key = /^\s*([^:\s]+):/.exec(line)?.[1];
    if (indent === 0) { host = key; usersIndent = -1; continue; }
    if (host !== "github.com") continue;
    if (key === "users" && usersIndent < 0) { usersIndent = indent; childIndent = -1; continue; }
    if (usersIndent >= 0) {
      if (indent <= usersIndent) { usersIndent = -1; continue; }
      if (childIndent < 0) childIndent = indent;
      if (indent === childIndent && key && /^[A-Za-z0-9-]{1,39}$/.test(key)) logins.push(key);
    }
  }
  return [...new Set(logins)];
}

async function loginsFromAuthStatus() {
  // gh exits non-zero when any stored account is broken, but still prints the JSON.
  const out = await withRetry(
    () => sh("gh", ["auth", "status", "--json", "hosts"]).catch((e) => { if (isTransient(e)) throw e; return e.message; }),
    { attempts: 4, label: "gh auth status", retryIf: isTransient }
  );
  let hosts;
  try { hosts = JSON.parse(out).hosts; } catch { throw new Error(`can't read \`gh auth status\`: ${out.slice(0, 200)}`); }
  return (hosts["github.com"] || []).filter((a) => a.state === "success").map((a) => a.login);
}

// Accounts gh has stored for github.com whose token works and really is that account. Checked
// in parallel, each capped (AUTOSOLVE_TOKEN_TIMEOUT_MS); a broken or hanging account is left out
// with a one-line warning instead of stalling or failing the whole command. Once per process.
let authed = null;
export function listAuthedLogins() {
  authed ??= (async () => {
    const stored = storedLogins();
    if (!stored?.length) return loginsFromAuthStatus();
    const checked = await Promise.allSettled(stored.map((login) => checkAccount(login)));
    const ok = [];
    checked.forEach((r, i) => {
      if (r.status === "fulfilled") ok.push(stored[i]);
      else console.error(`(skipping account ${stored[i]}: ${r.reason.message.split("\n")[0].slice(0, 160)})`);
    });
    return ok;
  })();
  authed.catch(() => { authed = null; });
  return authed;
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

export function listAssignedIssuesFor(login) {
  return as(login, listAssignedIssues);
}

// Open issues assigned to you across every GitHub account `gh` has stored locally.
// Parallel is safe: each lookup carries its own token instead of switching gh's active account.
export async function listAssignedIssuesAllAccounts() {
  const logins = await listAuthedLogins();
  const perAccount = await Promise.all(
    logins.map((login) =>
      listAssignedIssuesFor(login).then(
        (issues) => issues.map((i) => ({ account: login, ...i })),
        (err) => [{ account: login, error: err.message }]
      )
    )
  );
  return perAccount.flat();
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

// The open PR (if any) whose head is `headOwner:branch` — lets a re-run reuse an existing PR
// instead of force-pushing over it and then failing on "a pull request already exists".
export async function findOpenPr(repo, branch, headOwner) {
  const out = await run([
    "pr", "list", "--repo", repo, "--head", branch, "--state", "open",
    "--json", "url,headRepositoryOwner",
  ]);
  const prs = JSON.parse(out || "[]");
  return prs.find((p) => !headOwner || p.headRepositoryOwner?.login?.toLowerCase() === headOwner.toLowerCase())?.url ?? null;
}

export async function createPr({ repo, cwd, head, base, title, body }) {
  let out;
  try {
    out = await withRetry(
      () => run(["pr", "create", "--repo", repo, "--head", head, "--base", base, "--title", title, "--body", body], { cwd }),
      { label: `open PR for ${repo}`, attempts: 3 }
    );
  } catch (err) {
    // A retry after a timed-out-but-successful create lands here; the PR is real, so return it.
    if (!/already exists/i.test(err.message)) throw err;
    const [owner, branch] = head.includes(":") ? head.split(":") : [null, head];
    const url = await findOpenPr(repo, branch, owner);
    if (!url) throw err;
    return url;
  }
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

// ---- Maintainer bulk merge -------------------------------------------------------------------
const PR_FIELDS = "number,title,author,state,url,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,maintainerCanModify,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";

export async function listOpenPrs(repo) {
  return JSON.parse((await run(["pr", "list", "--repo", repo, "--state", "open", "--limit", "500", "--json", PR_FIELDS])) || "[]");
}

export async function viewPr(repo, number) {
  return JSON.parse(await run(["pr", "view", String(number), "--repo", repo, "--json", PR_FIELDS]));
}

// Merge methods the repo allows, in our order of preference.
export async function mergeMethods(repo) {
  const r = JSON.parse(await run(["repo", "view", repo, "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]));
  return [r.squashMergeAllowed && "squash", r.mergeCommitAllowed && "merge", r.rebaseMergeAllowed && "rebase"].filter(Boolean);
}

// A write: never retried. `matchHead` makes GitHub refuse if the PR's head moved since it was
// reviewed, so what gets merged is exactly what was listed.
export async function mergePrAt(repo, number, { method = "squash", matchHead } = {}) {
  const args = ["pr", "merge", String(number), "--repo", repo, `--${method}`];
  if (matchHead) args.push("--match-head-commit", matchHead);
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
    "state,mergeable,mergeStateStatus,url,baseRefName,headRefName,headRepositoryOwner,mergedBy",
  ]);
  return JSON.parse(out);
}

// Finds a locally-authenticated account with push/maintainer rights on `repo` (the assignee
// account that opened the PR almost never has this) and runs `fn(login)` as it, or `fn(null)`
// if none qualifies. Checks the default account first, then the rest in parallel.
export async function withMaintainerAccount(repo, fn) {
  const [logins, current] = await Promise.all([listAuthedLogins(), whoami().catch(() => null)]);
  const ordered = [...new Set([current, ...logins].filter(Boolean))];
  const ok = await Promise.all(ordered.map((login) => as(login, () => hasPushAccess(repo)).catch(() => false)));
  const found = ordered[ok.indexOf(true)] ?? null;
  return as(found, () => fn(found));
}
