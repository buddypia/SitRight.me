---
name: verification-before-completion
description: Use when about to claim work is complete, fixed, or passing, before committing or creating PRs - requires running verification commands and confirming output before making any success claims; evidence before assertions always
---

# Verification Before Completion

## In This Repository

- For large changes, use the multi-phase verification loop when `AGENTS.md` lists one among its review or ship skills.
- Gates: the project's quality gate (`project-config.json#commands.quality_gate`, or the gate `AGENTS.md` names when that file is absent) and any pre-push hook the repository runs. Run them in the worktree cwd and quote their output.

## Overview

**Core principle:** Ground completion claims in fresh command output from the finished artifact, not assumptions. Verify once after completing the change and report concrete failures directly rather than running redundant double-check rituals.

## Completion Contract

Before claiming work is complete, fixed, or passing:

1. Identify the command that proves the claim (test suite, linter, build, repro script).
2. Run it against the current finished state and inspect the exit code and failure count.
3. Report the claim with the command and observed output; if anything fails, report the specific failing items instead of declaring success.

## Common Failures

| Claim | Requires | Not Sufficient |
|-------|----------|----------------|
| Tests pass | Test command output: 0 failures | Previous run, "should pass" |
| Linter clean | Linter output: 0 errors | Partial check, extrapolation |
| Build succeeds | Build command: exit 0 | Linter passing, logs look good |
| Bug fixed | Test original symptom: passes | Code changed, assumed fixed |
| Regression test works | Red-green cycle verified | Test passes once |
| Agent completed | VCS diff shows changes | Agent reports "success" |
| Requirements met | Line-by-line checklist | Tests passing |

## Red Flags - STOP

- Using "should", "probably", "seems to"
- Expressing satisfaction before verification ("Great!", "Perfect!", "Done!", etc.)
- About to commit/push/PR without verification
- Trusting agent success reports
- Relying on partial verification
- Thinking "just this once"
- Tired and wanting work over
- **ANY wording implying success without having run verification**

## Rationalization Prevention

| Excuse | Reality |
|--------|---------|
| "Should work now" | RUN the verification |
| "I'm confident" | Confidence ≠ evidence |
| "Just this once" | Run the command on the finished state |
| "Linter passed" | Linter ≠ compiler |
| "Agent said success" | Check the diff and test output |
| "I'm tired" | Exhaustion ≠ excuse |
| "Partial check is enough" | Partial proves only the subset you ran |
| "Different words so rule doesn't apply" | Applies to any completion claim |

## Key Patterns

**Tests:**
```
✅ [Run test command] [See: 34/34 pass] "All tests pass"
❌ "Should pass now" / "Looks correct"
```

**Regression tests (TDD Red-Green):**
```
✅ Write → Run (pass) → Revert fix → Run (MUST FAIL) → Restore → Run (pass)
❌ "I've written a regression test" (without red-green verification)
```

**Build:**
```
✅ [Run build] [See: exit 0] "Build passes"
❌ "Linter passed" (linter doesn't check compilation)
```

**Requirements:**
```
✅ Re-read plan → Create checklist → Verify each → Report gaps or completion
❌ "Tests pass, phase complete"
```

**Agent delegation:**
```
✅ Agent reports success → Check VCS diff → Verify changes → Report actual state
❌ Trust agent report
```

## When To Apply

Apply before:
- Claiming tests pass, a bug is fixed, or a build/gate succeeded
- Committing, creating a PR, or handing off finished work

Skip redundant re-runs when no files changed since the last full passing run on the same HEAD.
