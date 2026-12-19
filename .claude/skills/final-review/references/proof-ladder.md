# Proof Ladder and Blast Radius

Use when a change looks risky, a small diff is not trusted, or a finding must be shown to be real before it reaches the verdict. A review that reads well proves nothing: it sounds equally convincing whether it is right or wrong. Name the fact the change's safety rests on and push it as far down the ladder below as is cheap.

## The ladder

Report, for every fact the verdict depends on, the rung it reached.

| Rung | Evidence | Counts as |
|---|---|---|
| 1. Said | The reviewer states it | Nothing on its own |
| 2. Pointed | A real `file:line`, or the dependency's own source at the pinned version | Location, not behavior |
| 3. Walked | The failing case traced step by step and shown not to reach | Argument |
| 4. Ran | **Empirical**: a script or test that calls the real code and fails loudly if the claim is wrong. **Formal**: a checker that decides the property over every input it covers (typecheck, schema validation, an exhaustive table or invariant check) | Proof for the code path (empirical) or for the checked property (formal) |
| 5. Reproduced | The behavior observed in the running app (`create-verification-skill` builds the harness) | Proof for the user path |

Rung 4 is usually one short script that imports the library the app ships and calls the exact function in question. A fact left at rung 1–3 is written as **unproven** in the verdict, never as cleared.

## Blast radius: where grep stops

Listing callers is cheap and is not the review. Look for the breakage a symbol search will not show:

- **One fact first.** Most changes that look risky are safe because of a single fact ("this only drops cache entries that are already dead"). Find it before listing maybes; if it holds, most risks clear at once.
- **Below the call.** Read the dependency's source at its pinned version, including local patches.
- **Timing.** When does it run: microtasks, unmount and teardown, retries, process restart.
- **Across the boundary.** API response JSON, a database column, a wire or file format, another language reading the same bytes, a feature flag, code three hops downstream, a generated project that copies this file (Perspective 2).

A search that returns nothing is an answer: record the command. Never invent a caller or an API.

## Findings survive only when run

For adversarial or multi-model review (`references/santa-adversarial-review-protocol.md`, `references/cross-model-review-format.md`), each finding carries the command that shows the failure and the output the intent requires. Rerun the command before keeping the finding; drop what does not reproduce and say how many were dropped and why. A defect no command can reach yet (a race, a leak) is not dropped: keep it marked `unproven` with the rung its evidence reached, so a false Go cannot hide behind it. Style, naming and risks that need a future change to matter fall outside this rule: Axes 7–8 judge them by argument, not by rerun.

## Report block

Add to the review report when this reference was used:

- **What it does**: the change, including the part the diff does not spell out.
- **The one fact**: the fact safety rests on, the rung reached, and the proof (command and output), or `unproven`.
- **Risks**: how it breaks, `file:line`, likelihood and cost, how to check.
- **Cleared**: what was checked and why it is fine.
- **Before you merge**: the cheapest test or repro that catches the real bug, including any script written.

## Maintenance

- **Sources**: rewritten from the blast-radius and interrogate skills of pstack (cursor/plugins plugin v0.15.36, commit 4dd1d05, MIT, Copyright (c) 2026 Lauren Tan, https://github.com/cursor/plugins/tree/main/pstack).
- **Last updated**: 2026-11-04
- **Known limits**: prompt-level; nothing checks that a reported rung was reached. Rung 5 needs a project-local verification harness.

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
