// Drips Wave, as it shows up on GitHub. Everything here was read off real issue histories
// (Arbiter-xyz/arbiter-backend): Drips labels its issues, treats a GitHub assignment as
// accepting the application, replies with a comment, and reverts assignments that break its
// rules (one assignee per issue; a per-organization cap per contributor per wave).

export const WAVE_LABEL_RE = /\bwave\b/i; // e.g. "Stellar Wave"
export const WAVE_APP_RE = /wave:application-id|has applied to work on this issue/i;
// REST spells bot logins "drips-wave[bot]"; `gh issue view` (GraphQL) spells the same bot "drips-wave".
export const isDripsBot = (login = "") => /^drips-wave(\[bot\])?$/i.test(login);

// Observed: "maximum of **4** accepted assignments per organization in the current wave".
export const DEFAULT_WAVE_CAP = Number(process.env.AUTOSOLVE_WAVE_CAP) || 4;

export function isWaveIssue(issue) {
  return (issue.labels || []).some((l) => WAVE_LABEL_RE.test(typeof l === "string" ? l : l.name || ""))
    || (issue.comments || []).some((c) => WAVE_APP_RE.test(c.body || "") || isDripsBot(c.author?.login));
}

const strip = (s) => s.replace(/[*_`]/g, "");

// One Drips bot comment -> what it means. Real examples:
//   "Congratulations, @joromi1! 🎉 Your application was accepted by the repo's maintainers, and
//    the issue is **due on December 23, 2026**."
//   "@maintainer `contributor` could not be assigned to this issue because they have
//    reached the maximum of **4** accepted assignments per organization in the current wave…"
//   "This issue is assigned to @terngunan via the **Stellar** Wave Program. Other assignees
//    have been removed."
//   "This issue has been completed by @vitalis200 as part of the …"
export function parseDripsComment(body = "") {
  const text = strip(body);
  let m;
  if ((m = /Congratulations, @([\w-]+)!.*?application was accepted.*?due on ([A-Z][a-z]+ \d{1,2}, \d{4})/s.exec(text))) {
    return { type: "accepted", login: m[1], due: m[2] };
  }
  if ((m = /([\w-]+) could not be assigned to this issue because (.*?)(?:\. The assignee has been removed|\.|$)/s.exec(text))) {
    const cap = /maximum of (\d+)/.exec(text);
    return { type: "rejected", login: m[1], reason: m[2].replace(/\s+/g, " ").trim(), cap: cap ? Number(cap[1]) : null };
  }
  if ((m = /This issue is assigned to @([\w-]+) via the .*?Other assignees have been removed/s.exec(text))) {
    return { type: "others-removed", keeper: m[1] };
  }
  if ((m = /This issue has been completed by @([\w-]+)/.exec(text))) return { type: "completed", login: m[1] };
  return null;
}

// Latest Drips due date for `login` on an issue, from its comments (null if none).
export function dueDateFor(issue, login) {
  let due = null;
  for (const c of issue.comments || []) {
    if (!isDripsBot(c.author?.login)) continue;
    const p = parseDripsComment(c.body);
    if (p?.type === "accepted" && p.login.toLowerCase() === login.toLowerCase()) due = p.due;
  }
  return due;
}

export const orgOf = (repo) => repo.split("/")[0];
