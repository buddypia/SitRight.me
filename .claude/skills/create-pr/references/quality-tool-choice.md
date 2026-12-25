# Choosing a Quality Check Before Shipping

Advisory, never blocking: the user may skip it. Read it when the commits are done and a PR comes next, before the
Pre-Ship Human Review Panel (R-CM-030).

Measure the change with `git diff --stat origin/<base>..HEAD` (plus `git diff --stat HEAD` for uncommitted work).

| Change | In Claude Code | In other CLIs |
|---|---|---|
| Documentation, comments or whitespace only, ≤3 files and ≤50 lines | Nothing needed | Nothing needed |
| ≤3 files and ≤100 lines | `/code-review --fix` | `code-standards-aligner` |
| 4–10 files or 100–500 lines | `/code-review --fix` → `final-review` | `code-standards-aligner` → `final-review` |
| >10 files or >500 lines | `/code-review high --fix` → `final-review` | `code-standards-aligner` → `final-review` |

- `/code-review` exists only in Claude Code (`CLAUDECODE` is set). `/code-review high` without `--fix` gives a second
  verdict without edits.
- `final-review` is the read-only GO / NO-GO check that runs the tests; `pre-quality-gate` runs `make q.check`.
- From 4 files or 100 lines up, ask the user once: run it, skip it, or show a manual checklist. State what was run
  or skipped in the panel.

The thresholds are heuristics.
