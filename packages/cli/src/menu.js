// The menu: every command as a numbered choice. It asks for the inputs a command needs, runs the
// real CLI command (so previews, saved plans and --yes rules stay exactly the same), and for
// anything that changes GitHub it shows the preview first and applies only on an explicit "y".
// It prints the command it runs, so people learn the short form as they go.
import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import * as store from "@autosolve/core/store";

const CLI = new URL("../bin/autosolve.js", import.meta.url).pathname;

// ---- inputs ---------------------------------------------------------------------------------
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;

// "12 15 20-24" -> ["12","15","20",...,"24"]; null if malformed or a range is huge/backwards.
export function expandNumbers(text) {
  const out = [];
  for (const part of text.trim().split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    if (a < 1 || b < a || b - a > 500) return null;
    for (let n = a; n <= b; n++) out.push(String(n));
  }
  return out;
}

const input = {
  repo: { prompt: "Repo (owner/name)", remember: "repo", check: (v) => REPO_RE.test(v) || "write it as owner/name" },
  repoOptional: { prompt: "Repo (owner/name, empty = all)", optional: true, check: (v) => REPO_RE.test(v) || "write it as owner/name" },
  user: { prompt: "Contributor's GitHub login", check: (v) => LOGIN_RE.test(v) || "a GitHub login: letters, digits, dashes" },
  names: { prompt: "Contributors (space-separated logins or names)", check: (v) => v.split(/\s+/).every((n) => LOGIN_RE.test(n)) || "letters, digits, dashes; separate with spaces" },
  numbers: { prompt: "Issue numbers (e.g. 12 15 20-24)", check: (v) => !!expandNumbers(v)?.length || "numbers and ranges like 20-24" },
  numbersOptional: { prompt: "Issue numbers (empty = every issue assigned to them)", optional: true, check: (v) => !!expandNumbers(v)?.length || "numbers and ranges like 20-24" },
  ref: { prompt: "Issue (owner/repo#123)", check: (v) => /^[\w.-]+\/[\w.-]+#\d+$/.test(v) || "write it as owner/repo#123" },
  runId: { prompt: "Run id (from Run status)", check: (v) => /^[0-9a-f]{8}$/.test(v) || "8 hex characters" },
  batch: { prompt: "Batch id (from Assignment history)", check: (v) => /^[\w-]{4,64}$/.test(v) || "the id shown after an assign" },
};

const ask = (key, name = key) => ({ name, ...input[key] });
const nums = (v) => (v ? expandNumbers(v) : []);

// ---- the menu ---------------------------------------------------------------------------------
// run:     run this command and come back.
// preview: run it, then (if it printed something to apply) ask, then run `apply`.
export const MENU = [
  { section: "Solve" },
  {
    label: "Run agents on every assigned issue (all accounts)",
    preview: () => ["run", "agents", "--dry-run"],
    applyWhen: /issue\(s\) across/,
    apply: () => ["run", "agents"],
    confirm: "Start the agents?",
  },
  { label: "Solve one issue", asks: [ask("ref")], run: (a) => ["run", "issue", a.ref] },
  { label: "Show assigned issues (all accounts)", run: () => ["issues", "--all-accounts"] },

  { section: "Runs" },
  { label: "Run status", run: () => ["runs"] },
  { label: "Show a run's log", asks: [ask("runId")], run: (a) => ["log", a.runId] },
  { label: "Success stats (merged PRs by model and account)", run: () => ["stats"] },
  { label: "Clean up old clones", preview: () => ["clean"], apply: () => ["clean", "--yes"], confirm: "Delete them?" },

  { section: "Contributors" },
  {
    label: "Assign a contributor to the issues they applied for",
    asks: [ask("repo"), ask("user")],
    preview: (a) => ["assign", a.repo, a.user, "--from-comments"],
    apply: (a) => ["assign", a.repo, a.user, "--from-comments", "--yes"],
  },
  {
    label: "Assign specific issues to a contributor",
    asks: [ask("repo"), ask("user"), ask("numbers")],
    preview: (a) => ["assign", a.repo, a.user, ...nums(a.numbers)],
    apply: (a) => ["assign", a.repo, a.user, ...nums(a.numbers), "--yes"],
  },
  {
    label: "Assign many contributors at once",
    asks: [ask("repo"), ask("names")],
    preview: (a) => ["assign-many", a.repo, ...a.names.split(/\s+/)],
    apply: (a) => ["assign-many", a.repo, ...a.names.split(/\s+/), "--yes"],
  },
  {
    label: "Unassign a contributor",
    asks: [ask("repo"), ask("user"), ask("numbersOptional", "numbers")],
    preview: (a) => ["unassign", a.repo, a.user, ...(a.numbers ? nums(a.numbers) : ["--all"])],
    apply: (a) => ["unassign", a.repo, a.user, ...(a.numbers ? nums(a.numbers) : ["--all"]), "--yes"],
  },
  { label: "Assignment history", asks: [ask("repoOptional", "repo")], run: (a) => ["assign-log", ...(a.repo ? ["--repo", a.repo] : [])] },
  {
    label: "Undo an assignment batch",
    asks: [ask("batch")],
    preview: (a) => ["assign-undo", a.batch],
    apply: (a) => ["assign-undo", a.batch, "--yes"],
  },
  { label: "Wave deadlines in a repo", asks: [ask("repo")], run: (a) => ["wave-due", a.repo] },

  { section: "Pull requests" },
  // merge-many has its own picker and confirmations; it runs attached to the terminal.
  { label: "Merge PRs (pick from a list; resolves conflicts)", asks: [ask("repo")], run: (a) => ["merge-many", a.repo] },
  { label: "List autosolve's PRs in a repo", asks: [ask("repo")], run: (a) => ["prs", a.repo] },
  { label: "Check merge status of autosolve's PRs", run: () => ["pr-status"] },
  { label: "Resolve conflicts on autosolve's PRs", run: () => ["resolve-conflicts"] },

  { section: "Other" },
  { label: "Chat", run: () => ["chat"] },
];

export const choices = () => MENU.filter((m) => !m.section);

export function render() {
  const lines = [];
  let n = 0;
  for (const m of MENU) {
    if (m.section) lines.push(`\n ${m.section}`);
    else lines.push(`  ${String(++n).padStart(2)}  ${m.label}`);
  }
  lines.push("\n   q  quit");
  return lines.join("\n");
}

// ---- running commands -------------------------------------------------------------------------
const shown = (argv) => `autosolve ${argv.map((a) => (/^[\w./#:@=-]+$/.test(a) ? a : JSON.stringify(a))).join(" ")}`;

// Attached: the child owns the terminal (pickers, Ctrl-C). Captured: output is also kept, so the
// menu can tell whether a preview found anything to apply.
export function runCli(argv, { capture = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...argv], { stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit" });
    let out = "";
    if (capture) child.stdout.on("data", (d) => { out += d; process.stdout.write(d); });
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (err) => resolve({ code: 1, out: `error: ${err.message}` }));
  });
}

// ---- the loop ---------------------------------------------------------------------------------
// io is injectable for tests: { question(text) -> string|null, print(text), exec(argv, opts) }.
export async function startMenu(io = null) {
  let rl = null;
  const own = !io;
  if (own) {
    // While a command runs it owns Ctrl-C; at the menu prompt Ctrl-C leaves.
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
    let busy = false;
    const onSig = () => { if (!busy) { console.log(""); process.exit(130); } };
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);
    // A fresh readline per prompt, closed before a command runs, so the child gets stdin alone.
    const question = async (text) => {
      rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on("SIGINT", () => { rl.close(); console.log(""); process.exit(130); });
      try { return await rl.question(text); } catch { return null; } finally { rl.close(); rl = null; }
    };
    const exec = async (argv, opts) => { busy = true; try { return await runCli(argv, opts); } finally { busy = false; } };
    io = { question, print: (t) => console.log(t), exec };
  }

  const prefs = store.loadPrefs();
  const items = choices();
  io.print("autosolve — pick a number. Anything that changes GitHub is previewed first.");
  for (;;) {
    io.print(render());
    const pick = (await io.question("\n> "))?.trim().toLowerCase();
    if (pick == null || pick === "q" || pick === "quit" || pick === "exit") return;
    if (pick === "") continue;
    const item = items[Number(pick) - 1];
    if (!/^\d+$/.test(pick) || !item) { io.print(`No option "${pick}". Type a number from the list, or q.`); continue; }

    const answers = await collect(item, io, prefs);
    if (!answers) { io.print("(back to the menu)"); continue; }
    store.savePrefs(prefs);

    if (item.run) {
      const argv = item.run(answers);
      io.print(`\n$ ${shown(argv)}`);
      await io.exec(argv, {});
    } else {
      const argv = item.preview(answers);
      io.print(`\n$ ${shown(argv)}`);
      const { out } = await io.exec(argv, { capture: true });
      if (!(item.applyWhen || /Re-run with --yes/).test(out)) {
        io.print("\nNothing to apply.");
      } else {
        const yes = (await io.question(`\n${item.confirm || "Apply exactly this?"} [y/N] `))?.trim().toLowerCase();
        if (yes === "y" || yes === "yes") {
          const apply = item.apply(answers);
          io.print(`\n$ ${shown(apply)}`);
          await io.exec(apply, {});
        } else {
          io.print("Not applied.");
        }
      }
    }
    const back = await io.question("\nEnter for the menu, q to quit: ");
    if (back == null || ["q", "quit", "exit"].includes(back.trim().toLowerCase())) return;
  }
}

// Ask each input; Enter takes the remembered value, "b" goes back. Returns null on back/EOF.
async function collect(item, io, prefs) {
  const answers = {};
  for (const a of item.asks || []) {
    const remembered = a.remember ? prefs[a.remember] : undefined;
    for (;;) {
      const hint = remembered ? ` [${remembered}]` : "";
      let v = await io.question(`${a.prompt}${hint} (b = back): `);
      if (v == null) return null;
      v = v.trim();
      if (v.toLowerCase() === "b") return null;
      if (!v && remembered) v = remembered;
      if (!v && a.optional) { answers[a.name] = ""; break; }
      const ok = v ? a.check(v) : "required";
      if (ok === true) {
        answers[a.name] = v;
        if (a.remember) prefs[a.remember] = v;
        break;
      }
      io.print(`  ${ok}`);
    }
  }
  return answers;
}
