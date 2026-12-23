# autosolve

Assigned GitHub issues → pull requests. Each solve clones the repo (forking if you can't push), runs a coding agent (Claude Code, or any model via opencode), commits, pushes and opens a PR.

## Requirements

- Node ≥ 20, `git`, and [`gh`](https://cli.github.com) logged in (`gh auth login`, once per account) with `gh auth setup-git` so git pushes use gh's credentials
- `claude` (Claude Code) and/or `opencode` on `PATH`
- `npm install`, then `npm link` to put `autosolve` on your `PATH` (undo: `npm unlink -g autosolve`)

## Start here

- `autosolve`: opens a numbered menu of everything below. Anything that changes GitHub is previewed first and applied only after you type `y`.
- `autosolve run agents [--accounts N] [--concurrency N] [--dry-run]`: solves every assigned issue across all `gh` accounts (default 3 accounts × 4 solves in parallel).
- `autosolve run issue owner/repo#123`: solves one issue.

## Layout

One repo, three npm workspace packages. Each one depends only on the packages below it, and a test (`test/boundaries.test.js`) fails if that ever breaks.

| package | what it does | uses |
|---|---|---|
| `packages/core` (`@autosolve/core`) | GitHub access with per-call account tokens, accounts read from gh's `hosts.yml`, retries, local run storage, Ctrl-C handling, Drips Wave rules | — |
| `packages/agents` (`@autosolve/agents`) | the agent work: solve an issue into a PR, resolve conflicts, bulk merge | core |
| `packages/cli` (`@autosolve/cli`) | the `autosolve` command, the menu, chat, and assignment planning | core, agents |

Packages import each other by name, e.g. `import * as gh from "@autosolve/core/gh"`. Any file in a package's `src/` can be imported this way.

## Commands

| | |
|---|---|
| `autosolve issues [--all-accounts]` | open issues assigned to you |
| `autosolve solve owner/repo#123 [--model m]` | solve one issue → PR |
| `autosolve solve-all [--accounts N] [--concurrency N] [--dry-run]` | solve every assigned issue across all `gh` accounts; `--accounts` runs accounts in parallel |
| `autosolve runs` / `autosolve log <id>` | run history and full agent log |
| `autosolve stats [--refresh]` | **the success metric**: PRs merged / closed / gone, by model and account, incl. self-merges |
| `autosolve pr-status` | live state of every tracked PR |
| `autosolve resolve-conflicts [--merge]` | merge the base branch into conflicting PRs (agent resolves) |
| `autosolve merge owner/repo N --yes` | merge as whichever of your accounts has rights |
| `autosolve assign owner/repo user [N...] [--from-comments] [--include-assigned] [--yes]` | bulk assign; see below |
| `autosolve unassign owner/repo user [N...] [--all] [--yes]` | bulk unassign |
| `autosolve clean [--days N] [--yes]` | delete stale clone dirs |
| `autosolve chat` | REPL over the above; with `ANTHROPIC_API_KEY`, plain English. Never merges or assigns itself: it prints the command for you to run |

Models: `--model claude-sonnet-5-5` runs Claude Code; anything with a slash (`opencode-go/deepseek-v4-pro`) runs opencode. Default: `$AUTOSOLVE_MODEL`, else `claude-haiku-5-5` with one escalation to `claude-sonnet-5-5` if it makes no changes.

## Assigning contributors

`autosolve assign owner/repo alice --from-comments` previews a decision for every issue alice has commented on: `assign`, `already`, `skip` (with the reason) or `ERROR`. Re-run with `--yes` to apply **exactly the rows that preview showed**. Applications that arrived since are listed, not applied. Issues that changed (closed, or taken by someone else) are re-checked right before the write and left alone.

- **What counts as asking:** a Drips Wave application (definitive), or a comment matching request phrasing ("can I take this", "I'd love to work on this", "please assign me", `/assign`, …). The matched words show in the preview so you can check them. Quoted text and code don't count.
- **Skipped by default:** issues already assigned to someone else (`--include-assigned` to add anyway), issues with 10 assignees (GitHub's limit), closed issues, PRs, and people GitHub would silently refuse (never commented, no repo access).
- **Precision:** new comments are found through the REST comment list as well as search, because search lags. Unassign uses the REST issue list. A rate-limited read is retried or shown as `ERROR`, never dropped silently. Each write adds or removes one person (it doesn't replace the list) and is checked against GitHub's response. Rate limits are waited out (minutes, not seconds). After applying, the tool waits 10 s (`AUTOSOLVE_VERIFY_DELAY_MS`) and re-reads every issue it changed, because bots can undo assignments. Example: `drips-wave[bot]` removes any second assignee from a Wave issue about 2 s later. Reversals are reported as `REVERTED`, with who did it. Any failure or unreadable issue exits non-zero.
- **Drips Wave rules are checked before writing.** A Wave issue (labelled `… Wave` or carrying an application) keeps one assignee, so co-assigning is skipped even with `--include-assigned`. A contributor at Drips' cap is skipped too: 4 accepted assignments per organization per wave, counted from their open Wave issues in the org. Override with `--wave-cap <n>` or `AUTOSOLVE_WAVE_CAP`; `0` turns the check off. The count comes from search and can lag a few minutes.
- **Drips' reply is the result.** After applying, each Wave assignment shows what Drips said: `assigned · Drips accepted, due December 23, 2026`, `REJECTED by Drips — <reason>`, or `REVERTED by Drips`. Assigning on GitHub is what accepts the application in Drips.

### Many contributors at once

```
autosolve assign-many owner/repo alice Bob carol        # preview
autosolve assign-many owner/repo alice Bob carol --yes  # apply exactly that preview
```

One pass over the repo's comments; each issue is read once.
- **Names** are matched to real commenters, case-insensitively. A unique near match is used and shown ("Dev-kiki → dev-kiki0"). Failing that, a name of 6+ characters that begins exactly one commenter's login is used and flagged to check ("Anthoniamomodu → anthoniamomodu52-hash"). Unknown or ambiguous names are listed and make the run exit non-zero.
- **Contested issues:** when several listed people applied for the same issue, the earliest applicant gets it and the others are shown as skipped.
- **Other applicants** who aren't on the list are shown per issue, so the choice is visible.

### Merging many PRs

```
autosolve merge-many owner/repo                       # list every open PR; in a terminal, pick and confirm
autosolve merge-many owner/repo 12 15 20-24 --yes     # scripts: merge from the last list
autosolve merge-many owner/repo ready --yes           # every green PR ("all" = everything mergeable)
  --include-failing-ci                                # also merge picked PRs whose CI is failing or running
  --method squash|merge|rebase                        # default: the first one the repo allows
```

Every open PR is listed with what stands in its way: `ready`, `CI failing`, `CI running`, `conflict`, `behind`, `unknown`, `draft`, `blocked` (needs review) or `can't fix`. PRs marked `·` can't be merged by this tool. PRs opened by one of your synced accounts are marked `(your account)`. Picked PRs are merged one at a time, as whichever synced account has push access, and each PR is re-read right before acting:
- **Pinned to the listed commit.** If the author pushed after you looked, the PR is not merged; list again to review it.
- **Conflicts and out-of-date branches** are fixed on a fresh clone, by merging the base into the PR branch, with an agent resolving conflicts. The tool pushes as the PR's author if that's a synced account, or as the maintainer when the branch is in the repo or the author allowed maintainer edits. Otherwise the PR is listed as `can't fix`. Before anything is pushed, the agent's result is checked against git's own merge of the same two commits. It must be exactly one merge commit, identical to git's merge everywhere except the conflicted files, with no new conflict markers in any file and no file deleted that both sides still have. Otherwise nothing is pushed. PRs that need a review, have changes requested, are blocked by branch protection, or (without `--include-failing-ci`) have failing CI are never touched, because they wouldn't be merged at the end anyway. After a resolution CI reruns, so without `--include-failing-ci` the PR is pushed but not merged; run again once it's green.
- **GitHub's own rules stand.** Drafts and PRs blocked by required reviews aren't merged, and there's no admin override.

Every merge goes into the same log as assignments (`autosolve assign-log`). Anything not merged makes the command exit non-zero.

### Log, undo, deadlines

```
autosolve assign-log [--repo r] [--batch id] [--login l]   # every change the tool made, with Drips' reply
autosolve assign-undo <batch> [--yes]                     # remove what one batch assigned
autosolve wave-due owner/repo [--days 3]                  # assigned Wave issues by Drips due date; overdue first
```

The log is `~/.autosolve/assign-log.jsonl`. Every `assign`, `assign-many` and undo prints its batch id. Drips unassigns expired Wave issues on its own, so check `wave-due` before a deadline passes.

## How accounts work

Every `gh`/`git` call carries the acting account's token (`GH_TOKEN`, read from `gh auth token -u <login>`). `gh`'s active account is never switched, so parallel solves for different accounts can't push as each other. Each token is checked once per process: if `gh`'s keyring holds a token for `alice` that actually logs in as `bob`, autosolve refuses to act as `alice` and tells you how to re-login.

## Security model

The agent's prompt includes issue text that anyone on GitHub can write. So the agent:

- may only run `git add/commit/status/diff/log/show/ls-files/grep/rm/mv`. It can't run `npm`, `node`, test runners, `git -c` or `git config`, all of which can execute arbitrary code
- gets no GitHub token in its environment. The harness does all pushing and PR creation.

Known limit: the agent still runs on your machine as you and can *read* files there. Full isolation needs a container without credentials (not built).

## Reliability

- **Network flakes:** read-only `gh` calls retry automatically on network errors (TLS/timeouts/5xx). Writes (fork, clone, push, PR create) have their own retry plus idempotency: an already-open PR is reused, never duplicated.
- **Agent time limit:** each agent pass is killed after 30 min (`AUTOSOLVE_AGENT_TIMEOUT_MIN`), together with its subprocesses.
- **Ctrl-C:** the first press stops new work, kills running agents, deletes their clones and records the runs as `interrupted`, which `solve-all` retries. A second press exits immediately. Clones left by a hard kill are swept on the next `solve`/`solve-all`.
- **One solver per issue:** a lock in `~/.autosolve/locks/` stops two autosolve processes from solving the same issue. A crashed holder's lock is taken over.
- **Prompt size:** the prompt goes to Claude Code on stdin. Issue body and comments are capped, keeping the newest comments.

Run statuses: `running`, `done`, `failed`, `blocked` (agent can't run: usage limit, no credits, login), `interrupted` (Ctrl-C or the process died). Only `failed` counts against you.

## State

`~/.autosolve/` (override with `AUTOSOLVE_HOME`): `runs/<id>.json` (one file per run, written atomically), `logs/<id>.log`, `work/` (temporary clones). A legacy `runs.json` is migrated automatically and kept as `runs.json.migrated`.

## Tests

`npm test` (~35 s, runs every package's tests together): unit tests, plus end-to-end tests (`test/e2e.test.js`) that run the real CLI against a fake GitHub: a fake `gh` and `claude` on `PATH`, and local bare repos via git `insteadOf`, so nothing touches github.com. An assignment scenario (`test/e2e/assign-world.js`) covers 32 issues with known correct outcomes, including search lag, look-alike comments, taken/full/closed issues, PRs and rate limits. Solve scenarios: fork and direct-push solves, PR reuse, every gh call failing once, out of credits, a hung agent, Ctrl-C mid-batch, two concurrent `solve-all`s, and a huge issue thread.

## License

MIT, see [LICENSE](LICENSE).
