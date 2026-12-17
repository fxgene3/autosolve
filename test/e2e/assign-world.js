// The assignment scenario: every way "assign alice to the issues she asked for" can go wrong.
// EXPECTED_* is the ground truth a correct tool must reproduce.
import { makeWorld } from "./world.js";

const wave = (login) => `@${login} has applied to work on this issue as part of the **Stellar Wave Program**'s 12th wave.\n\n<!-- wave:application-id:00000000-0000-0000-0000-000000000000 -->\n<!-- wave:app-text-start -->\n> I'd like to take this.\n<!-- wave:app-text-end -->`;
const c = (login, body, extra = {}) => ({ author: { login }, body, ...extra });
const others = Array.from({ length: 10 }, (_, i) => `m${i}`);

export function assignWorld() {
  const issues = {};
  const add = (n, spec) => (issues[`up/app#${n}`] = { title: `Issue ${n}`, assignees: [], comments: [], ...spec });
  for (let n = 1; n <= 10; n++) add(n, { comments: [c("alice", wave("alice"))] });
  for (let n = 11; n <= 13; n++) add(n, { comments: [c("alice", wave("alice"), { fresh: true })] }); // search hasn't indexed yet
  add(14, { comments: [c("alice", "I would be happy to handle this issue.")] });
  add(15, { comments: [c("alice", "Can I take this one?")] });
  add(16, { comments: [c("alice", "Hi! I'd love to take on this issue.")] });
  add(17, { comments: [c("alice", "Let me work on this please")] });
  add(18, { comments: [c("alice", "I'm interested in this, could you assign me?")] });
  add(19, { comments: [c("alice", "The bug is in the assignment of `x` in parser.js, line 40.")] });
  add(20, { comments: [c("alice", "You can apply this patch to fix it.")] });
  add(21, { comments: [c("alice", "Thanks for assigning this to bob!")] });
  add(22, { assignees: ["bob"], comments: [c("bob", wave("bob")), c("alice", wave("alice"))] });
  add(23, { assignees: others, comments: [...others.map((m) => c(m, "+1")), c("alice", wave("alice"))] });
  add(24, { state: "CLOSED", comments: [c("alice", wave("alice"))] });
  add(25, { isPR: true, comments: [c("alice", "Can I take this?")] });
  add(26, { comments: [c("alice", wave("alice"))] }); // first reads hit a rate limit
  for (let n = 27; n <= 30; n++) add(n, { comments: [c("alice", wave("alice"))] });
  add(31, { assignees: ["alice"], comments: [c("alice", wave("alice"))] });
  add(32, { comments: [c("bob", wave("bob"))] });
  return makeWorld({ logins: ["maint"], repos: { "up/app": { push: ["maint"] } }, issues });
}

export const EXPECTED_ASSIGNED = [...Array.from({ length: 18 }, (_, i) => i + 1), 26, 27, 28, 29, 30, 31].sort((a, b) => a - b);
export const EXPECTED_SKIPPED = { 19: "no request", 20: "no request", 21: "no request", 22: "assigned to someone else", 23: "10 assignees", 24: "closed", 25: "pull request" };
export const assignedTo = (w, login) =>
  Object.entries(w.state().issues).filter(([, i]) => i.assignees.includes(login)).map(([k]) => Number(k.split("#")[1])).sort((a, b) => a - b);
