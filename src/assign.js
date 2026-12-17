import * as gh from "./gh.js";

export function validate(repo, login, numbers = []) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return `expected "<owner>/<repo>", got "${repo}"`;
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) return `invalid GitHub login "${login}"`;
  const bad = numbers.map(String).filter((n) => !/^[1-9]\d*$/.test(n));
  if (bad.length) return `not issue numbers: ${bad.join(", ")}`;
  return null;
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// A comment by this user that reads as a request to take the issue (incl. Drips Wave applications).
export const ASK_RE = /\bassign|\bwork on (this|it)\b|\btake (this|it)\b|\bpick (this|it) up\b|\bi'?d like to (work|help|tackle|fix)|\bcan i (work|help|tackle|fix|take)|wave:application-id|\bapply\b/i;

// Open issues the user asked to be assigned to and isn't yet. Search narrows to issues they
// commented on; then each one's comments are read so a maintainer's ordinary replies don't count.
export async function issuesCommentedBy(repo, login) {
  const candidates = (await gh.searchIssues(repo, ["--commenter", login])).filter(
    (i) => !i.assignees.some((a) => same(a.login, login))
  );
  const keep = [];
  for (let k = 0; k < candidates.length; k += 8) {
    const batch = candidates.slice(k, k + 8);
    const views = await Promise.all(batch.map((i) => gh.viewIssue(repo, i.number).catch(() => null)));
    batch.forEach((i, j) => {
      const asked = views[j]?.comments?.some((c) => same(c.author?.login || "", login) && ASK_RE.test(c.body || ""));
      if (asked) keep.push(i);
    });
  }
  return keep;
}

export async function issuesAssignedTo(repo, login) {
  return gh.searchIssues(repo, ["--assignee", login]);
}

// Runs as whichever synced account has rights on the repo. Returns null if none does.
export async function bulkSetAssignee(repo, login, numbers, { remove = false, onResult = () => {} } = {}) {
  const nums = [...new Set(numbers.map(Number))];
  return gh.withMaintainerAccount(repo, async (maintainer) => {
    if (!maintainer) return null;
    const results = [];
    for (const n of nums) {
      let r;
      try {
        await gh.editAssignee(repo, n, login, { remove });
        // GitHub can silently drop an assignee it won't accept (no repo access and never
        // commented), so read it back instead of trusting the exit code.
        const has = (await gh.assignees(repo, n)).some((l) => same(l, login));
        r = has === !remove
          ? { number: n, ok: true, msg: remove ? "unassigned" : "assigned" }
          : { number: n, ok: false, msg: remove ? "still assigned" : `NOT assigned — GitHub dropped ${login} (needs repo access or a comment on the issue)` };
      } catch (err) {
        r = { number: n, ok: false, msg: `failed: ${err.message}` };
      }
      results.push(r);
      onResult(r);
    }
    return { maintainer, results };
  });
}
