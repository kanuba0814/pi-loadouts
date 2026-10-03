# Writing `--task` prompts for GPT-6 (luna / sol)

Source: OpenAI, "A model guide for the GPT-6 family", "Rethinking skills and prompts for GPT-6 Astra" (2026-09-11), and the "Using GPT-6" API guide (developers.openai.com/api/docs/guides/latest-model). Their guidance targets GPT-6 Astra; pl runs gpt-6-luna and gpt-6.1-sol, so treat it as a starting point and keep what measurably helps.

## What changed vs. older models

- GPT-6 follows instructions closely and reads everything it is given as binding. Unclear, repeated, or conflicting guidance makes it pause or stop early. Old "always ask", "do not mutate", or "read X before every edit" lines now cost progress.
- It already tests and checks its own work. Generic "remember to run tests" invites over-testing; state the checks the change needs instead.
- It may stop after a first implementation and report back. Define "done" up front if you want it to keep going.
- Leaner prompts score better: OpenAI measured roughly 10–15% higher eval scores with 41–66% fewer tokens after removing repeated instructions, examples, and tool text.
- It defaults to detailed, heavily formatted output. Specify the shape of the reply you want.

## Build the task in this order

1. **Assignment**: the outcome, who consumes it (here: Claude, which then merges/decides), relevant context, and what counts as done.
2. **Decision boundaries**: which choices it makes alone (naming, internal structure, which files to read, test selection) and which need escalation (scope expansion, public API/schema changes, a conflict with a Binding decision). Write each rule once. Avoid blanket "ask before anything".
3. **Persistence/done**: e.g. "Done means: implemented, the verify commands pass, you inspected the actual output, and you fixed failures caused by this change. Do not stop at a first draft or a plan." For scouts: "Done means every question below is answered with path:line or marked not found."
4. **Authorized safe workflow**: name the local actions it may repeat without pausing, e.g. "Local tests use disposable fixtures with no production access. Run them, fix failures caused by the requested change, and rerun affected tests."
5. **Verification calibration**: "Run checks appropriate to the change. Once they pass, only broaden testing when new changes or failures justify it. Do not add tests that just mirror the implementation." pl's `--verify` is the gate, so name the same commands in the task.
6. **Context pointers, conditional**: "Use docs/schema.md if you touch the DB layer", not "read all docs first". Give exact paths, symbols, and known facts so it does not re-derive them; omit context the task does not need.
7. **Output contract**: what the summary must contain (what changed, what was checked with results, what remains open), in plain prose or short lists, no tables unless asked, no restating the task.

## Wording rules

- State each instruction once; delete duplicates between the task and the loadout's APPEND_SYSTEM.md.
- Phrase requests as instructions to act ("Implement…", "Find…"), not "can you…".
- Prefer guidance and invariants over step-by-step recipes; give a recipe only where order really matters (e.g. migrations).
- When the task carries a falsifiable risk, give one concrete counterexample or failing input rather than more explanation.
- If a loadout rule might make it pause, add: "If a loaded instruction makes you stop or ask, quote it and say why it applies." This surfaces conflicting guidance in the summary.
- Mid-run corrections (re-runs after `reported_partial`, follow-up tasks) say what changes and what stays the same.

## Model and effort choice

- luna: focused, clearly-scoped work (lookups, extraction, structured summaries). sol: judgment, multi-file changes, research synthesis, review.
- Effort: low for routine extraction or small edits; medium for planning or comparing options; high for hard debugging or careful review. Try higher levels only when high falls short on a representative task.

## Example: worker task skeleton

```
Outcome: `pl run` prints a `cost:` line with total USD for gpt-team runs.
Binding decisions: prices come from config/providers.json `pricing` (added in this task); never call a network API.
Current scope: summary output only. Record schema unchanged.
Targets and authority: src/run.mjs, config/providers.json, test/core.test.mjs. You decide function names and structure.
Acceptance:
  - run with known token counts prints the expected USD to 4 decimals
  - missing pricing entry prints `cost: unknown`, does not throw
  - existing summary fields unchanged (regression)
Done means: implemented, `npm test` passes, you ran one fixture run and read its printed summary, and fixed failures caused by this change. Local tests use disposable fixtures; run and rerun them freely.
Stop and report if: the record schema must change, or pricing data cannot live in providers.json.
Summary: what changed, each acceptance item with how it was checked, anything still open.
```
