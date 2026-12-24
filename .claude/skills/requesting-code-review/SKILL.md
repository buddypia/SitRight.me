---
name: requesting-code-review
description: Use when requesting a code review (finished tasks, major features, before merging), and when acting on review feedback before you implement any of it
---

# Requesting Code Review

## In This Repository

- Before shipping, run the repository's final pre-ship review (Go / Conditional Go / No-Go) when `AGENTS.md` lists one among its review or ship skills. Consolidate routine review into one final whole-branch pass; use mid-flight per-task reviews selectively for high-risk or complex tasks.
- `REVIEW.md` at the repository root is the review policy reviewers must read.

Dispatch a code reviewer subagent on finished deliverables (or high-risk milestones) to get a fresh evaluation without polluting your working context. It returns executable claims (`empirical`, `mutations`, `formal`) and their run results, not opinions; a suspicion it cannot reproduce is reported separately and stays out of the verdict.

**Core principle:** Consolidate review into a thorough final verification of finished artifacts; escalate to mid-flight reviews only when risk justifies the extra context pass.

## When to Request Review

**Recommended (high value):**
- After completing a feature or multi-task plan (one consolidated whole-branch review)
- Before merge to main
- On high-risk intermediate tasks (security boundaries, migrations, public contracts) where early drift is costly

**Optional:**
- When stuck and a fresh perspective would unblock root-cause analysis
- After fixing a subtle or complex bug

## How to Request

**1. Get git SHAs:**
```bash
BASE_SHA=$(git rev-parse HEAD~1)  # or: git merge-base origin/main HEAD
HEAD_SHA=$(git rev-parse HEAD)
```

**2. Dispatch code reviewer subagent:**

Dispatch a `general-purpose` subagent, filling the template at [references/code-reviewer.md](references/code-reviewer.md)

**Placeholders:**
- `{DESCRIPTION}` - Brief summary of what you built
- `{PLAN_OR_REQUIREMENTS}` - What it should do
- `{BASE_SHA}` - Starting commit
- `{HEAD_SHA}` - Ending commit

**3. Act on feedback:** read [references/receiving-feedback.md](references/receiving-feedback.md) first — it covers unclear items, outside reviewers, pushing back and GitHub thread replies.
- A finding is a failed claim: re-run its command (or surviving mutant) to see it fail before you fix it, and re-run it to see it pass afterwards
- Fix Critical issues immediately
- Fix Important issues before proceeding
- Note Minor issues for later
- "Could not reproduce" items are not findings and are not in the verdict; decide whether any deserves a follow-up
- Push back if a claim is wrong (with a run that shows it passing)

## Example

```
[Just completed Task 2: Add verification function]

You: Let me request code review before proceeding.

BASE_SHA=$(git log --oneline | grep "Task 1" | head -1 | cut -d' ' -f1)
HEAD_SHA=$(git rev-parse HEAD)

[Dispatch code reviewer subagent]
  DESCRIPTION: Added verifyIndex() and repairIndex() with 4 issue types
  PLAN_OR_REQUIREMENTS: Task 2 from docs/plans/deployment-plan.md
  BASE_SHA: a7981ec
  HEAD_SHA: 3df7661

[Subagent returns]:
  Verification:
    [empirical] verifyIndex() flags all 4 issue types -> PASS
    [mutations] drop the repair guard in repairIndex() -> a test fails -> PASS
    [empirical] `index --progress` prints "X of Y" -> exit 0, no counter -> FAIL
  Findings:
    Important: no progress counter (failing claim above)
  Could not reproduce: suspected race under parallel runs (20 runs, same output)
  Assessment: With fixes

You: [Fix progress indicator, re-run the failing claim until it passes]
[Continue to Task 3]
```

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'll just review the diff myself instead of dispatching a reviewer" | You're the coordinator — reviewing the diff inline burns the context window you need to keep driving the work. Dispatch a reviewer subagent: the diff and the evaluation live in its context, and only the findings come back to you. |
| "The reviewer needs my whole session history to understand the change" | Hand it precisely crafted context, never your session's history. That keeps the reviewer on the work product, not your thought process. |

## Red Flags

Avoid:
- Skipping the final whole-branch review on substantive changes
- Leaving Critical or Important verified findings unaddressed
- Pushing back without running the failing claim or citing concrete code/tests

**If reviewer wrong:**
- Push back with technical reasoning
- Show code/tests that prove it works
- Request clarification

See template at: [references/code-reviewer.md](references/code-reviewer.md)
