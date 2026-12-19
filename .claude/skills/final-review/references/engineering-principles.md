# Engineering Principles Map

Use during Axis 8 (Long-term Viability & Complexity ROI) and when a finding needs a named principle. Each row points at the asset that already owns the principle in this repository; read that asset, not this table, for the rule itself. Rows marked **here** have no other home and are stated in full below the table. In a generated project, owners that ship only with brief2dev (AGENTS.md Design Principles, R-CM-034, R-CM-036, R-CM-040, R-CM-042, `complexity-auditor`, `dead-code-finder`) are absent: apply the principle as the row names it.

| Principle | Owner |
|---|---|
| Attack the premise (two failed fixes on one premise → test the premise) | `brief2dev-orchestrator` → `references/evidence-first-idea-validation.md` (Repeated Re-entry); `systematic-debugging` |
| Boundary discipline (validate at the edges, pure core) | R-CM-005 Rule 4; R-TS-001 Rule 3 (Zod at the boundary) |
| Build the lever | **here** |
| Encode lessons in structure | R-CM-040 Rule 10 (an ignored rule becomes a hook block) |
| Exhaust the design space (2–3 competing options) | AGENTS.md Design Principle 4 (ATAM Lite); `architecture-selector` |
| Experience first | **here** |
| Explain the number | `assumption-tester` → `references/experiment-integrity.md` step 5 |
| Fix root causes | AGENTS.md Design Principle 1; `systematic-debugging` |
| Foundational thinking (data structures first) | `domain-modeler`; R-CM-029 Rule 1 |
| Guard the context window | R-CM-040 Rule 10; `dispatching-parallel-agents` |
| Laziness protocol (smallest change, bias to delete) | R-CM-029 Rules 3–4 |
| Make operations idempotent | **here** |
| Migrate callers, then delete the legacy API | `code-deprecator` |
| Minimize reader load | `complexity-auditor` |
| Model the domain | `domain-modeler` |
| Never block on the human (reversible work) | R-CM-031 Reversible default and Observable-Fact Fork |
| Outcome-oriented execution (no throwaway compatibility layers) | **here** |
| Prove it works | R-CM-010 (`verification-before-completion`); `references/proof-ladder.md` |
| Redesign from first principles | **here** |
| Separate before serializing shared state | R-CM-034 (one worktree per task); R-CM-036 (session ownership) |
| Sequence verifiable units | R-CM-029 Rule 2; R-CM-042 (item ledger) |
| Subtract before you add | `dead-code-finder`; R-CM-029 Rule 3 |
| Test behavior, not implementation | R-CM-011; `test-driven-development` |
| Type-system discipline | R-TS-001 / R-TS-003 (Zod-derived types) |

## Principles stated here

- **Build the lever.** When work repeats or needs proof (an edit across many files, a migration, an audit), write the tool that does or checks it (codemod, script, generator, test) and keep it. A hand-made change of 20 files is a finding when a 20-line script would have done it and proved it.
- **Experience first.** When scope, UX and implementation convenience pull apart, prefer what the end user feels. Fewer finished flows beat more rough ones; an internal shortcut that leaks into the user path is a finding.
- **Make operations idempotent.** Commands, lifecycle steps and loops that can crash, restart or retry must reach the same end state on a rerun. Check: what happens if this step runs twice, or stops halfway and runs again?
- **Outcome-oriented execution.** In a planned rewrite or migration, move to the target shape; do not keep smooth intermediate states alive with compatibility code that will be deleted later. A shim with no removal step is a finding.
- **Redesign from first principles.** When a new requirement lands on an old design, ask what the design would be if the requirement had been known from the start, then compare that against the patch. A patch that bends the old shape past its purpose is a finding.

## Maintenance

- **Sources**: the 24 `principle-*` skills of pstack (cursor/plugins plugin v0.15.36, commit 4dd1d05, MIT, Copyright (c) 2026 Lauren Tan, https://github.com/cursor/plugins/tree/main/pstack), mapped onto existing brief2dev rules and skills; only five have no existing owner and are restated here in brief2dev's own words.
- **Last updated**: 2026-10-30
- **Known limits**: an index, not an enforcement mechanism. When an owner asset changes or is retired, update its row.

## License

This file adapts material from pstack and is distributed under its license:

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
