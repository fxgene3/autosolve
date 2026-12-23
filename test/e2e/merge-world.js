// The bulk-merge / conflict-resolution scenario. Real git repos (upstream + fork), a fake GitHub
// that computes mergeability with `git merge-tree`, and per-PR CI / draft / review / merge-method
// rules. EXPECTED says what a correct maintainer tool must do with each PR.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeWorld } from "./world.js";

// spec per PR: kind = clean | conflict; plus GitHub-side facts.
export const PRS = {
  1: { kind: "clean", checks: "passing" },                       // merge
  2: { kind: "clean", checks: "failing" },                       // don't: CI red
  3: { kind: "clean", checks: "passing", draft: true },          // don't: draft
  4: { kind: "clean", checks: "passing", requiredReview: true }, // don't: needs review (GitHub refuses)
  5: { kind: "conflict", checks: "passing", agent: "markers" },  // agent commits conflict markers
  6: { kind: "conflict", checks: "passing", agent: "good" },     // resolved; CI must re-run before merge
  7: { kind: "conflict", checks: "passing", agent: "good", staleClone: true }, // clone left mid-merge by a crash
  8: { kind: "clean", checks: "passing", repo: "up/nosq" },      // repo only allows merge commits
  9: { kind: "clean", checks: "pending" },                       // don't: CI still running
  10: { kind: "conflict", checks: "passing", owner: "bob", noModify: true }, // can't push to bob's branch
};
export const EXPECTED_MERGED = [1, 8];

export function mergeWorld(prs = PRS) {
  const w = makeWorld({ logins: ["maint", "alice"], repos: { "up/app": { push: ["maint"] }, "up/nosq": { push: ["maint"] } }, issues: {} });
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, env: { ...process.env, ...w.env }, encoding: "utf8" });
  const bare = (full) => path.join(w.dir, "git", `${full}.git`);
  // forks
  for (const r of ["app", "nosq"]) execFileSync("git", ["clone", "-q", "--bare", bare(`up/${r}`), bare(`alice/${r}`)]);
  execFileSync("git", ["clone", "-q", "--bare", bare("up/app"), bare("bob/app")]);
  const seed = (full) => {
    const d = path.join(w.dir, "seedwork", full + "-" + Math.random().toString(36).slice(2, 7));
    execFileSync("git", ["clone", "-q", bare(full), d], { env: { ...process.env, ...w.env } });
    return d;
  };
  // PR branches in the fork
  for (const [n, p] of Object.entries(prs)) {
    const repo = p.repo || "up/app";
    const d = seed(`${p.owner || "alice"}/${repo.split("/")[1]}`);
    git(d, "checkout", "-qb", `autosolve/${n}`);
    if (p.kind === "conflict") fs.writeFileSync(path.join(d, "README.md"), `hi from PR ${n}\n`);
    else fs.writeFileSync(path.join(d, `fix-${n}.txt`), `fix ${n}\n`);
    git(d, "add", "-A"); git(d, "commit", "-qm", `fix #${n}`); git(d, "push", "-q", "origin", `autosolve/${n}`);
  }
  // upstream moves on, conflicting with the README PRs
  const up = seed("up/app");
  fs.writeFileSync(path.join(up, "README.md"), "hi, upstream changed this line\n");
  git(up, "commit", "-qam", "upstream change"); git(up, "push", "-q", "origin", "main");

  const runs = path.join(w.dir, "home", "runs");
  fs.mkdirSync(runs, { recursive: true });
  w.patchState((s) => {
    s.repos["alice/app"] = { id: 2001, push: ["alice"], parent: s.repos["up/app"].id };
    s.repos["alice/nosq"] = { id: 2002, push: ["alice"], parent: s.repos["up/nosq"].id };
    s.repos["bob/app"] = { id: 2003, push: ["bob"], parent: s.repos["up/app"].id };
    s.repos["up/nosq"].noSquash = true;
    for (const [n, p] of Object.entries(prs)) {
      const repo = p.repo || "up/app";
      const owner = p.owner || "alice";
      const sha = git(bare(`${owner}/${repo.split("/")[1]}`), "rev-parse", `autosolve/${n}`).trim();
      s.prs.push({ number: Number(n), repo, branch: `autosolve/${n}`, headOwner: owner, author: owner, maintainerCanModify: !p.noModify, title: `Fix #${n}`, url: `https://github.com/${repo}/pull/${n}`, state: "OPEN", sha, reviewedSha: sha, checks: p.checks, draft: !!p.draft, requiredReview: !!p.requiredReview, changesRequested: !!p.changesRequested });
      if (owner !== "alice") continue;
      const id = `0000000${n}`;
      fs.writeFileSync(path.join(runs, `${id}.json`), JSON.stringify({ id, repo, issue: `${repo}#${100 + Number(n)}`, branch: `autosolve/${n}`, status: "done", prUrl: `https://github.com/${repo}/pull/${n}`, actingAccount: "alice", startedAt: `2026-12-01T00:00:0${n}Z` }));
    }
  });
  if (prs[7]?.staleClone) {
    // PR 7: a clone left mid-merge by a crashed earlier attempt
    const work = path.join(w.dir, "home", "work", "up__app-00000007");
    execFileSync("git", ["clone", "-q", bare("alice/app"), work], { env: { ...process.env, ...w.env } });
    git(work, "checkout", "-q", "autosolve/7");
    git(work, "remote", "add", "upstream", bare("up/app"));
    git(work, "fetch", "-q", "upstream", "main");
    try { git(work, "merge", "upstream/main"); } catch {}
  }
  return Object.assign(w, {
    merged: () => w.state().prs.filter((p) => p.state === "MERGED").map((p) => p.number).sort((a, b) => a - b),
    pr: (n) => w.state().prs.find((p) => p.number === n),
    branchHas: (repo, n, text, owner = "alice") => { try { git(bare(`${owner}/${repo.split("/")[1]}`), "grep", "-q", text, `autosolve/${n}`); return true; } catch { return false; } },
  });
}
