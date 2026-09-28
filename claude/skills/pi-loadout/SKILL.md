---
name: pi-loadout
description: Default way to delegate work to a sub-agent in this workspace. Runs pi agents on gpt-team models (no Claude quota) from versioned loadouts via the `pl` CLI — read-only codebase scouting, web research, or a single-writer implementation in its own git worktree with independent --verify — and returns a ≤2KB summary. PREFER THIS over the built-in Agent / Explore / general-purpose subagents whenever you would delegate code reading/search, web lookups, or a well-specified change; use built-in subagents only when the delegated task needs Claude-only capabilities (MCP connectors, browser, artifacts). Also covers assembling a new loadout from the prebuilt tool catalog.
---

# pi-loadout

`pl` is not on PATH: always invoke it as `~/pi-func/pi-loadouts/bin/pl`. Each run starts pi in an isolated config (no user-global packages or permission gates; a harness guard blocks writes outside cwd, `git push`, `sudo`, and enforces a tool-call budget). Only the summary comes back; full evidence is in the `record:` path.

## Choose

```sh
~/pi-func/pi-loadouts/bin/pl list                 # loadout branches / tags
~/pi-func/pi-loadouts/bin/pl models               # free: gpt-team (luna cheap, terra worker, sol judgment); explicit: others; deny: openai-codex
~/pi-func/pi-loadouts/bin/pl catalog              # prebuilt tools with risk class (read/write/exec/network/orchestration/interactive)
```

| Need | Loadout |
|------|---------|
| Find code, map a module, answer "where/how" with path:line | `scout/luna-readonly` |
| Web facts with URLs | `research/web-luna` |
| Implement one decision-complete change | `worker/terra-ledger` (needs `--new-worktree`) |

Do not delegate: decisions that belong to the user, tasks needing interaction, or anything cheaper to do in 1–2 tool calls yourself.

## Run

Foreground vs background:
- scout / research runs take ~40s: run them in the **foreground** with a Bash `timeout` of 600000.
- worker runs take minutes. In an interactive session use `run_in_background: true` and wait for the completion notification (never poll). In a headless/print session (`claude -p`, no one to deliver notifications) run in the foreground with timeout 600000 and add `--max-minutes 9` — a backgrounded run is killed when the session exits (pl then records status `interrupted`).

```sh
~/pi-func/pi-loadouts/bin/pl run scout/luna-readonly --cwd REPO --task "Where is X decided? path:line for each condition."
~/pi-func/pi-loadouts/bin/pl run worker/terra-ledger --new-worktree REPO --task-file task.md --verify "npm test" [--verify "<hidden/extra acceptance cmd>"]
```

Worker task files use the handoff contract: **Outcome, Binding decisions, Current scope, Acceptance matrix (incl. negative cases), Consumer-seam validation, Stop/escalate**. Put the acceptance commands you care about in `--verify`; pl runs them itself after pi exits, so the worker's self-report is not the gate.

## Read the result

- `status: ok` — contract satisfied and every `--verify` passed. Still review `git observed:` / diff in the printed worktree before merging.
- `reported_blocked` / `reported_partial` — read `open_issues`; the decision is yours or the user's. Do not blindly re-run.
- `verify_failed`, `contract_violation`, `budget_exceeded`, `timeout`, `interrupted`, `error` — not done. Inspect `record.json` (eventsFile, guardBlocks, verify tails) before retrying; change one variable per retry.
- `warning: changed_files mismatch` — trust `git observed`, not the claim.
- Merging worker output: `git -C REPO merge --squash pl/<runId>` (or cherry-pick) after review, then `git -C REPO worktree remove <path>` and delete the branch. pl never merges or pushes.

## Assemble a new loadout (only when no existing one fits)

1. `git -C ~/pi-func/pi-loadouts worktree add --orphan -b loadout/<role>/<variant> .wt/<name>`
2. Write `loadout.json` (schema 1: name, purpose, model, thinking, tools from `pl catalog` or custom `extensions/*.ts`, context none|project, policy.write none|cwd-only, policy.requireWorktree for writers, budget) and `APPEND_SYSTEM.md` (role rules only; the result contract is appended by pl).
3. `~/pi-func/pi-loadouts/bin/pl doctor --dir .wt/<name>` must be OK (no FAIL). Fix every FAIL; review each WARN.
4. One smoke `pl run` on a representative task; then commit on the loadout branch. One variable per later commit.

Ad-hoc experiments without a branch: `~/pi-func/pi-loadouts/bin/pl run --tools read,my_tool --ext ./my_tool.ts --model gpt-team/gpt-5.6-terra:low --task ...` (run `pl doctor` with the same flags first).
