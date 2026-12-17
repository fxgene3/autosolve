import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import * as gh from "./gh.js";
import * as store from "./store.js";
import { solveIssue } from "./solve.js";
import * as assign from "./assign.js";

const TOOLS = [
  {
    name: "list_issues",
    description: "List open GitHub issues assigned to the current user, across every repo they can see.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "start_solve",
    description: 'Start solving a GitHub issue, opening a PR when done. ref must look like "owner/repo#123".',
    input_schema: {
      type: "object",
      properties: { ref: { type: "string", description: "owner/repo#number" } },
      required: ["ref"],
    },
  },
  {
    name: "check_runs",
    description: "List solve runs started by this session and their status.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "list_prs",
    description: "List open PRs this tool has opened in a given repo.",
    input_schema: {
      type: "object",
      properties: { repo: { type: "string", description: "owner/repo" } },
      required: ["repo"],
    },
  },
  {
    name: "merge_pr",
    description: "Merge a PR by number in a repo. Always confirm with the human before calling this.",
    input_schema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        number: { type: "number" },
        confirmed: { type: "boolean", description: "must be true; only set after the human explicitly said yes" },
      },
      required: ["repo", "number", "confirmed"],
    },
  },
  {
    name: "set_assignee",
    description:
      "Bulk assign (or with remove=true, unassign) a GitHub user on issues in a repo, acting as whichever synced account has rights. " +
      "Issues come from `numbers`, plus (assign) every open issue the user commented on when from_comments=true, or (unassign) every open issue assigned to them when all=true. " +
      "Call with confirmed=false first to get a preview, show it to the human, and only call again with confirmed=true after they explicitly say yes.",
    input_schema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/repo" },
        assignee: { type: "string", description: "GitHub login" },
        numbers: { type: "array", items: { type: "number" } },
        remove: { type: "boolean" },
        from_comments: { type: "boolean" },
        all: { type: "boolean" },
        confirmed: { type: "boolean", description: "must be true to act; only set after the human explicitly said yes to the preview" },
      },
      required: ["repo", "assignee", "confirmed"],
    },
  },
];

async function runTool(name, input) {
  switch (name) {
    case "list_issues": {
      const issues = await gh.listAssignedIssues();
      return issues.map((i) => `${i.repository.nameWithOwner}#${i.number}: ${i.title}`).join("\n") || "none";
    }
    case "start_solve": {
      const r = await solveIssue(input.ref);
      return `run ${r.id} done -> ${r.prUrl}`;
    }
    case "check_runs": {
      const runs = store.listRuns();
      return runs.map((r) => `${r.id} ${r.status} ${r.issue} ${r.prUrl || r.error || ""}`).join("\n") || "no runs";
    }
    case "list_prs": {
      const prs = await gh.listOpenPrsByHeadPrefix(input.repo, "autosolve/");
      return prs.map((p) => `#${p.number} ${p.title} ${p.url}`).join("\n") || "none";
    }
    case "merge_pr": {
      if (!input.confirmed) return "not merged: confirmation missing";
      return await gh.mergePr(input.repo, input.number);
    }
    case "set_assignee": {
      const { repo, assignee, remove = false } = input;
      const numbers = input.numbers || [];
      const err = assign.validate(repo, assignee, numbers);
      if (err) return err;
      const found = remove
        ? input.all ? await assign.issuesAssignedTo(repo, assignee) : []
        : input.from_comments ? await assign.issuesCommentedBy(repo, assignee) : [];
      const picked = [...new Set([...numbers.map(Number), ...found.map((i) => i.number)])];
      if (!picked.length) return "no matching issues";
      const listing = found.map((i) => `#${i.number} ${i.title}`).join("\n");
      if (!input.confirmed) {
        return `PREVIEW (nothing changed): ${remove ? "unassign" : "assign"} ${assignee} on ${repo} issues ${picked.join(", ")}\n${listing}`;
      }
      const out = await assign.bulkSetAssignee(repo, assignee, picked, { remove });
      if (!out) return `none of the synced accounts have rights on ${repo}`;
      return out.results.map((r) => `#${r.number} ${r.msg}`).join("\n") + `\n(acting as ${out.maintainer})`;
    }
    default:
      return `unknown tool ${name}`;
  }
}

async function callClaude(apiKey, model, messages) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system:
        "You are the chat interface for autosolve, a tool that turns assigned GitHub issues into pull requests the human reviews. Use the tools to answer. Never merge a PR, or assign/unassign anyone, without the human explicitly confirming in this conversation.",
      tools: TOOLS,
      messages,
    }),
  });
  if (!res.ok) throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
  return res.json();
}

async function agentTurn(apiKey, model, messages) {
  for (;;) {
    const resp = await callClaude(apiKey, model, messages);
    messages.push({ role: "assistant", content: resp.content });
    const toolUses = resp.content.filter((b) => b.type === "tool_use");
    if (!toolUses.length) {
      return resp.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    }
    const toolResults = [];
    for (const tu of toolUses) {
      let result;
      try {
        result = await runTool(tu.name, tu.input);
      } catch (err) {
        result = `error: ${err.message}`;
      }
      toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: String(result) });
    }
    messages.push({ role: "user", content: toolResults });
  }
}

// Fallback parser used when no ANTHROPIC_API_KEY is set, so the tool still works out of the box.
async function fallbackTurn(line) {
  const t = line.trim().toLowerCase();
  const m = /^(un)?assign\s+(\S+)\s+(\S+)((?:\s+\d+)*)\s*(--from-comments|--all)?$/i.exec(line.trim());
  if (m) {
    const remove = !!m[1];
    const out = await runTool("set_assignee", {
      repo: m[2], assignee: m[3], remove, confirmed: false,
      numbers: m[4].trim() ? m[4].trim().split(/\s+/).map(Number) : [],
      from_comments: m[5] === "--from-comments", all: m[5] === "--all",
    });
    return out.startsWith("PREVIEW") ? `${out}\n(to apply: autosolve ${remove ? "un" : ""}assign ... --yes)` : out;
  }
  if (/issue/.test(t)) return runTool("list_issues", {});
  if (/^solve\s+/i.test(line.trim())) return runTool("start_solve", { ref: line.trim().replace(/^solve\s+/i, "") });
  if (/run|status/.test(t)) return runTool("check_runs", {});
  if (/^prs?\s+/i.test(line.trim())) return runTool("list_prs", { repo: line.trim().split(/\s+/)[1] });
  if (/^merge\s+/i.test(line.trim())) {
    const [, repo, number] = line.trim().split(/\s+/);
    return runTool("merge_pr", { repo, number: Number(number), confirmed: false }) +
      "\n(run again as: merge <repo> <number> --yes via `autosolve merge`, chat merge always needs explicit confirm)";
  }
  return [
    'Commands: "list my issues", "solve <owner/repo>#<number>", "check runs", "prs <owner/repo>", "merge <owner/repo> <number>", "assign|unassign <owner/repo> <user> [numbers] [--from-comments|--all]".',
    "Set ANTHROPIC_API_KEY to talk to this in plain English instead.",
  ].join("\n");
}

export async function startChat() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  const rl = createInterface({ input: stdin, output: stdout });
  console.log(
    apiKey
      ? `autosolve chat (model: ${model}). Type naturally, e.g. "show my ready issues". Ctrl+D to exit.`
      : "autosolve chat (no ANTHROPIC_API_KEY set — using simple command parser). Ctrl+D to exit."
  );
  const messages = [];
  for (;;) {
    const line = await rl.question("> ");
    if (line == null) break;
    try {
      const out = apiKey
        ? await (async () => {
            messages.push({ role: "user", content: line });
            return agentTurn(apiKey, model, messages);
          })()
        : await fallbackTurn(line);
      console.log(out);
    } catch (err) {
      console.log(`error: ${err.message}`);
    }
  }
  rl.close();
}
