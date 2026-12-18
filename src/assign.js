import * as gh from "./gh.js";

export function validate(repo, login, numbers = []) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return `expected "<owner>/<repo>", got "${repo}"`;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) return `invalid GitHub login "${login}"`;
  const bad = numbers.map(String).filter((n) => !/^[1-9]\d*$/.test(n));
  if (bad.length) return `not issue numbers: ${bad.join(", ")}`;
  return null;
}

const same = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
const MAX_ASSIGNEES = 10; // GitHub's per-issue limit
// Search can lag new comments; the REST comment list covers this window. Generous on purpose.
const LOOKBACK_HOURS = 72;

// ---- Is this comment a request to work on the issue? ----------------------------------------
// Drips Wave applications are posted under the applicant's own account and carry a marker:
// definitive. Free text is a heuristic: the matched words are shown in the preview so a human
// can check them. The old single regex matched bare "assign"/"apply" (so "the assignment of x"
// and "apply this patch" counted) and missed "I would be happy to handle this".
const WAVE_RE = /wave:application-id|has applied to work on this issue/i;
const REQUEST_RES = [
  /\bassign (?:it |this(?: issue| one)? )?(?:to )?me\b/,
  /\b(?:please|kindly|pls) assign\b/,
  /^\s*\/assign\b/m,
  /\b(?:can|could|may) i (?:please )?(?:be assigned|get assigned|take|work on|handle|tackle|pick|have|grab|claim|attempt|try|fix|solve|resolve|implement)\b/,
  /\bi(?:'d| would)? (?:like|love|want|wish|be (?:happy|glad|keen|eager|interested))\b[^.!?\n]{0,40}?\b(?:work|take|handle|tackle|fix|pick|implement|contribute|resolve|solve|be assigned|get assigned|attempt|claim)\b/,
  /\bi(?:'m| am) (?:happy|glad|keen|eager|ready|available|interested)\b[^.!?\n]{0,40}?\b(?:work|take|handle|tackle|fix|pick|implement|contribute|resolve|solve|be assigned|attempt)\b/,
  /\bi(?:'m| am) (?:interested in|available for) (?:this|it|working)\b/,
  /\b(?:let me|i(?:'ll| will| can)) (?:take|handle|tackle|pick up|work on|fix|grab|claim) (?:this|it|that)\b/,
  /\bwork on (?:this|it)\b/,
];

// Strip what the commenter didn't write themselves (quotes, code) before matching free text.
const clean = (body) =>
  body.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ").split("\n").filter((l) => !/^\s*>/.test(l)).join("\n").replace(/[‘’]/g, "'");

export function classifyComment(body = "") {
  if (WAVE_RE.test(body)) return { kind: "wave", why: "Wave application" };
  const text = clean(body).toLowerCase();
  for (const re of REQUEST_RES) {
    const m = re.exec(text);
    if (m) return { kind: "text", why: `"${m[0].trim().slice(0, 60)}"` };
  }
  return null;
}

// Back-compat for anything still importing it.
export const ASK_RE = { test: (body) => !!classifyComment(body) };

// ---- Planning ---------------------------------------------------------------------------------
// A plan item per issue: { number, title, action: "assign"|"unassign"|"already"|"skip"|"error",
// reason }. Nothing is dropped silently: every candidate ends up in the plan with a reason.

async function pMap(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; out[i] = await worker(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

// Candidate issues for --from-comments: search (fast, complete for older comments) UNION the
// REST comment list for the last few days (complete for comments search hasn't indexed yet).
async function commentCandidates(repo, login) {
  const since = new Date(Date.now() - LOOKBACK_HOURS * 3600_000).toISOString();
  const [searched, recent] = await Promise.all([
    gh.searchIssues(repo, ["--commenter", login]),
    gh.issuesCommentedSince(repo, login, since),
  ]);
  return [...new Set([...searched.map((i) => i.number), ...recent])];
}

function decide(issue, login, { explicit, includeAssigned, remove }) {
  const base = { number: issue.number, title: issue.title };
  if (issue.isPR) return { ...base, action: "skip", reason: "is a pull request, not an issue" };
  if (issue.state !== "OPEN") return { ...base, action: "skip", reason: `issue is ${String(issue.state).toLowerCase()}` };
  const has = issue.assignees.some((a) => same(a, login));
  if (remove) return has ? { ...base, action: "unassign", reason: "currently assigned" } : { ...base, action: "already", reason: "not assigned" };
  if (has) return { ...base, action: "already", reason: "already assigned" };

  const mine = (issue.comments || []).filter((c) => same(c.author?.login, login));
  const asked = mine.map((c) => classifyComment(c.body)).find(Boolean);
  if (!explicit && !asked) {
    return { ...base, action: "skip", reason: mine.length ? `commented, but no request to work on it (${mine.length} comment(s))` : "no comment by them" };
  }
  const others = issue.assignees.filter((a) => !same(a, login));
  if (others.length >= MAX_ASSIGNEES) return { ...base, action: "skip", reason: `already has ${others.length} assignees (GitHub max ${MAX_ASSIGNEES})` };
  if (others.length && !includeAssigned) return { ...base, action: "skip", reason: `already assigned to ${others.join(", ")} (--include-assigned to add anyway)` };
  const why = asked ? asked.why : "listed explicitly";
  return { ...base, action: "assign", reason: others.length ? `${why}; joins ${others.join(", ")}` : why, needsAccessCheck: !mine.length };
}

// Builds the plan. `numbers` are explicit picks; `auto` adds --from-comments (assign) or --all
// (unassign) discovery. Reads only.
export async function planAssignments(repo, login, numbers = [], { auto = false, remove = false, includeAssigned = false, concurrency = 4 } = {}) {
  const explicit = new Set(numbers.map(Number));
  let discovered = [];
  if (auto) {
    discovered = remove ? (await gh.openIssuesAssignedTo(repo, login)).map((i) => i.number) : await commentCandidates(repo, login);
  }
  const all = [...new Set([...explicit, ...discovered])].sort((a, b) => a - b);
  const items = await pMap(all, concurrency, async (n) => {
    try {
      const issue = await gh.viewForAssign(repo, n);
      return decide(issue, login, { explicit: explicit.has(n), includeAssigned, remove });
    } catch (err) {
      // Never silently drop: the old code's `.catch(() => null)` made rate-limited issues vanish.
      return { number: n, title: "", action: "error", reason: `could not read issue: ${err.message.split("\n")[0]}` };
    }
  });
  // GitHub silently ignores assignees who neither commented nor have repo access. Check access
  // up front for those, so the preview says so instead of the apply step "succeeding" quietly.
  const needCheck = items.filter((i) => i.action === "assign" && i.needsAccessCheck);
  if (needCheck.length) {
    const access = await gh.withMaintainerAccount(repo, (m) => (m ? gh.isCollaborator(repo, login) : null));
    for (const i of needCheck) {
      if (access === false) Object.assign(i, { action: "skip", reason: `${login} never commented here and has no repo access — GitHub would ignore the assignment` });
      else if (access === null) i.reason += " (couldn't verify repo access; GitHub ignores the assignment if they have none)";
    }
  }
  for (const i of items) delete i.needsAccessCheck;
  return items;
}

// ---- Applying ---------------------------------------------------------------------------------
// Applies only the "assign"/"unassign" items, as whichever synced account has rights. Each item
// is re-read right before the write, so anything that changed since planning (closed, taken by
// someone else, already done) is reported instead of applied blindly. The write response is the
// verification. Returns null if no synced account has rights.
export async function applyPlan(repo, login, plan, { remove = false, includeAssigned = false, onResult = () => {} } = {}) {
  const todo = plan.filter((i) => i.action === (remove ? "unassign" : "assign"));
  return gh.withMaintainerAccount(repo, async (maintainer) => {
    if (!maintainer) return null;
    const results = [];
    for (const item of todo) {
      let r;
      try {
        const fresh = await gh.viewForAssign(repo, item.number);
        const now = decide(fresh, login, { explicit: true, includeAssigned, remove });
        if (now.action !== item.action) {
          r = { number: item.number, ok: now.action === "already", msg: `changed since preview: ${now.reason} — not touched` };
        } else {
          const after = await gh.changeAssignee(repo, item.number, login, {
            remove,
            onWait: (ms, err) => onResult({ number: item.number, ok: null, msg: `rate limited, waiting ${Math.round(ms / 1000)}s (${err.message.split("\n")[0].slice(0, 80)})` }),
          });
          const has = after.some((a) => same(a, login));
          if (has === !remove) r = { number: item.number, ok: true, msg: remove ? "unassigned" : "assigned" };
          else if (!remove && after.length >= MAX_ASSIGNEES) r = { number: item.number, ok: false, msg: `NOT assigned — issue hit GitHub's ${MAX_ASSIGNEES}-assignee limit` };
          else r = { number: item.number, ok: false, msg: remove ? "still assigned after removal" : `NOT assigned — GitHub ignored ${login} (no repo access and no comment on the issue)` };
        }
      } catch (err) {
        r = { number: item.number, ok: false, msg: `failed: ${err.message.split("\n")[0]}` };
      }
      results.push(r);
      onResult(r);
    }
    await verifyStuck(repo, login, results, { remove, onResult });
    return { maintainer, results };
  });
}

// GitHub's write response can be right and still not final: bots react to assignment events.
// Seen live: drips-wave[bot] removed a second assignee from a Wave issue 2 s after the tool's
// POST, which had already reported "assigned". So re-read every success after a short wait and
// report any reversal, with who did it.
const VERIFY_DELAY_MS = Number(process.env.AUTOSOLVE_VERIFY_DELAY_MS ?? 10_000);

async function verifyStuck(repo, login, results, { remove, onResult }) {
  const done = results.filter((r) => r.ok && /^(un)?assigned$/.test(r.msg));
  if (!done.length || VERIFY_DELAY_MS <= 0) return;
  onResult({ number: null, ok: null, msg: `checking the ${done.length} change(s) stuck (waiting ${Math.round(VERIFY_DELAY_MS / 1000)}s for bots/automations)…` });
  await new Promise((r) => setTimeout(r, VERIFY_DELAY_MS));
  await pMap(done, 4, async (r) => {
    try {
      const now = await gh.viewForAssign(repo, r.number);
      const has = now.assignees.some((a) => same(a, login));
      if (has === !remove) return;
      const by = remove ? null : await gh.lastUnassignedBy(repo, r.number, login);
      Object.assign(r, { ok: false, msg: remove ? "re-assigned after removal by an automation" : `REVERTED — removed again${by ? ` by ${by}` : ""} right after assigning${/drips/i.test(by || "") ? " (Drips Wave allows one assignee per issue)" : ""}` });
      onResult(r);
    } catch (err) {
      Object.assign(r, { ok: false, msg: `assigned, but could not re-check: ${err.message.split("\n")[0]}` });
      onResult(r);
    }
  });
}

// Kept for callers of the old API (chat preview). Prefer planAssignments().
export async function issuesCommentedBy(repo, login) {
  const plan = await planAssignments(repo, login, [], { auto: true });
  return plan.filter((i) => i.action === "assign");
}

export async function issuesAssignedTo(repo, login) {
  return gh.openIssuesAssignedTo(repo, login);
}
