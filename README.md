# autosolve-cli

Assigned GitHub issues → pull requests. Each solve clones the repo (forking if you can't push), runs a coding agent (Claude Code, or any model via opencode), commits, pushes and opens a PR.

## Requirements

- Node ≥ 20, `git`, and [`gh`](https://cli.github.com) logged in (`gh auth login`, once per account) with `gh auth setup-git` so git pushes use gh's credentials
- `claude` (Claude Code) and/or `opencode` on `PATH`
- `npm install`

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
| `autosolve assign` / `unassign owner/repo user [N...] [--yes]` | bulk (un)assign; preview without `--yes` |
| `autosolve clean [--days N] [--yes]` | delete stale clone dirs |
| `autosolve chat` | REPL over the above; with `ANTHROPIC_API_KEY`, plain English. Never merges or assigns itself: it prints the command for you to run |

Models: `--model claude-sonnet-5-5` runs Claude Code; anything with a slash (`opencode-go/deepseek-v4-pro`) runs opencode. Default: `$AUTOSOLVE_MODEL`, else `claude-haiku-5-5` with one escalation to `claude-sonnet-5-5` if it makes no changes.

## How accounts work

Every `gh`/`git` call carries the acting account's token (`GH_TOKEN`, read from `gh auth token -u <login>`). `gh`'s active account is never switched, so parallel solves for different accounts can't push as each other. Each token is checked once per process: if `gh`'s keyring holds a token for `alice` that actually logs in as `bob`, autosolve refuses to act as `alice` and tells you how to re-login.

## Security model

The agent's prompt includes issue text that anyone on GitHub can write. So the agent:

- may only run `git add/commit/status/diff/log/show/ls-files/grep/rm/mv`. It can't run `npm`, `node`, test runners, `git -c` or `git config`, all of which can execute arbitrary code
- gets no GitHub token in its environment. The harness does all pushing and PR creation.

Known limit: the agent still runs on your machine as you and can *read* files there. Full isolation needs a container without credentials (not built).

## State

`~/.autosolve/` (override with `AUTOSOLVE_HOME`): `runs/<id>.json` (one file per run, written atomically), `logs/<id>.log`, `work/` (temporary clones). A legacy `runs.json` is migrated automatically and kept as `runs.json.migrated`.

## Tests

`npm test`: chat routing, blocked-agent detection, account isolation, parallel-process run store, case-colliding checkouts, CLI smoke test.
