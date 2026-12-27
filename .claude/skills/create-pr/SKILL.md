---
name: create-pr
model: sonnet
effort: low
description: "Worktree-isolated GitHub Flow (3 commands, v2 response contract). Ships a worktree branch as a PR after its PLAN.md check, squash-merges it, cleans up and syncs the base branch. Uncommitted work is never discarded without --force."
argument-hint: "[additional instructions (optional)]"
---

## `/create-pr` — Worktree-Isolated GitHub Flow

Automates the process of turning parallel AI modifications into Feature PRs and synchronizing them into the configured base branch (`base_branch` in `.claude/skills/create-pr/config.json`, default `main`; "base" below always means this branch). Executes autonomously without unnecessary questioning.

> **Advisory (Non-blocking)**: Before shipping, pick a quality check by change size with [references/quality-tool-choice.md](references/quality-tool-choice.md) (`/code-review --fix` in Claude Code, `code-standards-aligner` in other CLIs, `final-review` from 4 files or 100 lines up).

### Core Invariants + Prohibitions

**Invariant**: Unstaged and untracked files remain strictly identical before and after execution.
- The branch is made and committed in its own worktree → the base checkout's `HEAD` stays unchanged until the final sync.
- A dirty base branch checkout is never auto-stashed. Uncommitted edits that the incoming commits do not touch ride through the fast-forward; when an incoming commit changes a dirty path (or the checkout is dirty on another branch) synchronization halts before touching anything (`sync_status: local_changes`, the overlapping paths are named), prompting a manual commit/stash before retrying.

**Worktree Commit Requirement**: `ship-worktree` will not deploy a dirty worktree.
- Before PR creation / merge, `git status --porcelain --untracked-files=all` must be clean.
- If uncommitted tracked/untracked changes or an unconcluded merge exist, execution fails with `code: "commit_required"`.
- The AI stages/commits only its authored changes before re-running `ship-worktree`.
- If the user explicitly requested WIP retention or prohibited commits, report worktree status and halt instead of running `ship-worktree`.

**Prohibitions**: Modifying original working tree directly · `git reset --hard` · `git checkout .` · `git restore .` · `git clean -f` · `git stash clear` (R-CM-008 Rule 7 — `clear` is blocked; standard `stash` permitted) · `--force` push · Deleting the base branch · Automated conflict resolution without human inspection.

### v2 Response Contract (Common Across All Commands)

```jsonc
{
  "ok": true | false,
  "mode": "worktree" | null,    // AI branch indicator
  "command": "verify-plan" | "ship-worktree" ...,
  "sync_status"?: "synced" | "fetch_failed" | "local_changes" | "ff_failed",
  "changed_files"?: ["a.md", "b/c.mjs"],   // Returned upon a successful ship-worktree merge
  "changed_files_tree"?: "└── ...",         // Human-readable markdown box-drawing tree
  "completion_report_markdown"?: "# Post-Approval Completion Report\n...", // User report template after ship-worktree
  "warnings"?: ["..."],
  "error"?: "...",     // When ok: false
  "hint"?: "..."       // Recovery guidance when ok: false
}
```

**Fail-Loud Semantics** (Aligned with R-CM-010): Failures in `cleanup-worktree` (fetch, local_changes, ff failure) return `ok: false` + `sync_status`. They are never treated as silent warnings. A base branch checkout whose uncommitted edits overlap the incoming commits halts with `sync_status: local_changes` without modifying the working tree; unrelated edits are kept and the sync completes.

**Post-Merge Tree Reporting Obligation (`changed_files_tree`)**: When `ship-worktree` returns `merged: true`, it includes `changed_files` (path array) and `changed_files_tree` (markdown box-drawing tree). The AI must print the `changed_files_tree` directly to the user.

**Approval Source + Escape Warnings (Perspective 1)**: The approval before `ship-worktree` is a human's for T2 one-way doors and automatic for independently reviewed T0/T1 diffs (R-CM-030 Rule 13.1); the ledger records which. An `approval escape(s) detected` entry in `warnings[]` means an earlier auto-approved ship needed a fix — relay it verbatim, without a conclusion of your own: a line saying `need human approval` keeps those areas on human approval until a prevention guard is registered, while one saying `already prevented by a guard` adds no demotion and only counts toward the escape rate (`approval-trust.mjs status` lists the areas still demoted).

**Post-Approval Completion Report Obligation (`completion_report_markdown`)**: `ship-worktree` includes `completion_report_markdown` after PR/cleanup. The AI must present this report to the user upon shipping after approval, detailing PR URL, merge commit, CI status, cleanup details, and remaining action items. Its headings and field labels (and the pre-ship panel's sections, approval choices and line budget) can be localized per project in `.claude/config/pre-ship-review-panel-sections.json`; without that file they are the built-in English.

### ops.mjs Usage

```
node .claude/scripts/create-pr/ops.mjs <command> [--key value ...]
```

Configuration: `.claude/skills/create-pr/config.json` — `github_account`, `base_branch` (the PR base and sync target; default `main`), `enforce_ssh_remote` (default false), `superset_check_local_branches` (default true; `false` drops the unpushed-local-branch superset warning), `superset_ignore_disjoint_paths` (regex list for hub files whose disjoint hunks do not raise superset warnings; defaults to `AGENTS.md`/`CLAUDE.md`/`README.md`/`CHANGELOG.md`/`.gitignore`, `[]` disables hunk filtering; warnings also appear pre-ship as non-blocking `[Superset Risk Warning]` lines in `pre-ship-steps.mjs`). Optional, off when absent: `merged_tree_gate` (the command that re-verifies the tree after a base merge in a project without `ci-local-status.mjs`), `card_prefix` (the board's key, `"ABC"` for ABC-120: lets '120 승인' answer for that card's branch) and `merge_notify` (a program called after a merge as `merged <card> <PR title> <PR URL>`; needs `card_prefix`, and its failure is only a warning). With `github_account` set, `ops.mjs` injects `GH_TOKEN` via `gh auth token -u`; without it, ops injects nothing and `gh` picks the account itself.

| Command | Mode | Arguments | Role |
|---|---|---|---|
| `verify-plan` | worktree | `--worktree <p> [--force]` | Validates uncompleted PLAN.md checkboxes (strips code blocks/HTML comments, recognizes cancelled markers) |
| `ship-worktree` | worktree | `--worktree <p> --title <t> [--body <b> \| --body-file <p>] [--force-plan] [--no-merge] [--no-cleanup]` | Validates PLAN.md + validates committed/clean worktree + stops on secret file names + push + idempotent PR + auto full cleanup (default: delegates to cleanup-worktree; keeps the worktree when it holds work the merged PR lacks) |
| `cleanup-worktree` | worktree | `--worktree <p> [--force]` | Removes worktree + deletes branch + drops auto-checkpoint stash + cleans CONTEXT.json + syncs the base branch (fail-loud). Refuses while the worktree holds work the removal would lose; `--force` discards it |

### AI Execution Sequence (feature-pilot Integration)

Work happens in `.worktrees/<branch>` (`make wt.new BR=<branch>`); these commands ship it and clean up. To ship a PR that a cloud session opened, bring its branch in with `make wt.new BR=claude/<name> REMOTE=1` and follow the same steps: `ship-worktree` pushes to that branch and merges that PR. Validates `PLAN.md` checkboxes before proceeding.

> **Handling Cancelled PLAN.md Items**: Unchecked boxes (`- [ ]`) marked with `(cancelled)`, `(dropped)`, or `~~strikethrough~~` are ignored and passed. Checklists inside code blocks (```` ``` ````) and HTML comments (`<!-- -->`) are automatically stripped to eliminate false positives. Bypassed via `--force` / `--force-plan`.

```bash
OPS="node .claude/scripts/create-pr/ops.mjs"
WT_PATH=".worktrees/feature/add-login"

# 1. Validate PLAN.md (optional; auto-validated within ship-worktree)
$OPS verify-plan --worktree "$WT_PATH"

# 2. Quality check and commit (mandatory: uncommitted changes trigger commit_required error)
#    Run $QUALITY_GATE_CMD in the worktree first, then commit in a command of its own, with the path written out:
# git -C .worktrees/feature/add-login add . && git -C .worktrees/feature/add-login commit -m "..."

# 3. Push and create PR (squash merge; reuses existing PR idempotently)
# Default: On merge success, delegates to cleanup-worktree to remove worktree/branch,
# drop auto-checkpoint stashes, clean CONTEXT.json, and sync the base branch.
$OPS ship-worktree --worktree "$WT_PATH" --title "$FT" --body "$FB"

# 4. (Only required if shipped with --no-cleanup; for a worktree ship kept, follow cleanup_hint instead)
#    Cleanup worktree, branch, stash, and sync the base branch
$OPS cleanup-worktree --worktree "$WT_PATH"
```

AI Decision Scope: BRANCH name (Conventional Commits, ≤30 characters), commit messages, PR title/body, evaluating cancelled PLAN.md items.

## Hook Integration (commit-guard / destructive-git-guard)

The guards apply during `/create-pr` as at any other time; no file or flag switches them off.
- **commit-guard**: allows `git commit` in a linked worktree and denies it on the trunk. Branches come from `make wt.new`.
- **destructive-git-guard**: denies destructive git commands such as `reset --hard`. In the brief2dev repository it also denies `git worktree add/remove` and a fast-forward merge of a work branch. Everywhere, leave merging and worktree removal to `ship-worktree` and `cleanup-worktree`.

## Branch Completion Options

When work on a worktree is complete and deciding whether to create a PR, keep, or discard the branch, follow the `finishing-a-development-branch` skill; its PR option is `ship-worktree`.

## Merge Conflict Resolution

If conflicts occur during base branch synchronization or worktree reconciliation, refer to `.claude/skills/create-pr/references/merge-conflict-resolution.md` for the 5-step non-aborting protocol.

## Not For / Boundaries

| Scenario | Handling |
|---|---|
| `gh` CLI unauthenticated | Error |
| ship-worktree `--worktree` that this repository does not link (another repo's worktree, the main checkout, a plain directory) | Error (`code: "not_linked_worktree"`, before the PLAN check, fetch or push). For a path under another repo's `.worktrees/` the hint says to re-run the command from that repo with `CLAUDE_PROJECT_DIR` |
| Incomplete PLAN.md on ship-worktree | Error (bypass via `--force-plan` or cancellation markers) |
| No pre-ship marker on ship-worktree, one older than 10 minutes, one without a valid quality label, or one made for another worktree with the same key | Error before any side effect; ops.mjs checks this itself, so it holds without the pre-ship-review-guard hook. Re-create it with `mark-pre-ship-confirmed.mjs`. Only `--force-quality-gate` passes it |
| Uncommitted changes or an unconcluded merge in worktree on ship-worktree | Error (`code: "commit_required"`; stage/commit own changes, or conclude or abort the merge, first). The unconcluded-merge check runs right before each base merge, the sync's too, so it can also stop ship after the PR opened |
| A commit on the branch adds or changes a file named like a key or credential (`*.env`, `.env.local`, `*.key`, `*.pem`, `*.p8`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_ed25519` and the like, `credentials.json`, `*service-account*.json`) | Error before the push (`code: "secret_files"`), even when a later commit deletes the file, because the push sends the earlier commit too. Rebuild the change on a fresh branch without it. Only names are checked, not contents, and there is no override flag |
| Ship cannot sync with `origin/<base>` — ship-worktree before its first push, or once GitHub reports the PR `BEHIND` / `DIRTY` / `BLOCKED` | Error; the failed sync pushes nothing. `code` names the step: `base_fetch_failed` · `merge_conflict_manual` with `conflicting_files` · `base_merge_failed` — git refused without a conflict, e.g. a stale `index.lock` or a rejecting hook · `base_merge_check_failed` — the check after an auto-resolved merge failed (the merge commit stays and the error names it). A merge that changed the approved diff or left the PROOF stale also stops before the push. After `merge_conflict_manual` and `base_merge_failed` ship runs `git merge --abort`; check `git status` before retrying |
| Any failure between opening the PR and merging it — GitHub cannot report its state, the sync or its push fails, a re-check stops it, or the merge request is refused ("Base branch was modified" is asked once more when neither the base nor the PR head has moved) | Error carrying `prNumber`/`prUrl`. The PR stays open on the branch as last pushed (the sync merge, when the sync pushed before the failure), and re-running ship reuses it |
| A commit reaches the PR branch after ship's checks — pushed from elsewhere, or committed in the worktree before ship's push starts, so the push carries it | Error: the merge request names the commit ship checked, so GitHub refuses it with HTTP 409 and merges nothing (`sha`: https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request). On ship-worktree with a PROOF, a worktree commit stops one step earlier, at the PROOF re-check in the next row. Inspect the branch on origin before re-running ship |
| A commit made in the worktree after ship's checks, or a `no_go` recorded meanwhile — ship-worktree with a PROOF | Error once GitHub has answered, whether ship would then merge or defer the PR (`PROOF is stale` / `verdict=no_go`), carrying `prNumber`/`prUrl`; nothing merges and the worktree keeps its commits. Not stopped, and left out of the merge since only the pushed commit merges (the cleanup after the merge keeps them, next row): a commit made after that read, one covered by a PROOF recorded again at the new HEAD, and — with no PROOF or with `--force-quality-gate` — any commit ship's last push did not carry (made during its pre-push hook or after it). Not stopped either: a commit made, or a `no_go` recorded, while ship re-verifies a base merge (`Re-verifying the merged tree`) — ship then rewrites the PROOF it read before the run, stamped with the HEAD of that moment, so the commit merges unmeasured and the `no_go` is overwritten. Uncommitted edits are left out and kept the same way, PROOF or not |
| Work the merge left out is in the worktree when ship-worktree's cleanup runs: uncommitted or untracked files, or commits past the head GitHub merged | Ship still returns `ok: true` (the PR merged) with `cleanedUp: false`: the worktree, branch, stashes and CONTEXT.json stay, and the base checkout is not synced. `warnings` lists the files and commits with their counts, and `cleanup_hint` gives the two ways on: commit and ship what should be kept, or discard everything with `cleanup-worktree --force`. Relay the list to the user, and run `--force` only on their choice. A cleanup that runs still removes what `git status` does not show (ignored files: run outputs are named in a warning, and `--preserve-run` keeps a copy) and commits only the reflog reaches |
| Flag not listed in the command's Arguments column | Error (`code: "unknown_flag"`, before any push/merge). Flags used to be discarded silently — `--body-file` shipped empty PR bodies that way |
| `--body` and `--body-file` both passed | Error (mutually exclusive) |
| ship-worktree without `--title`, or with a `--body-file` that does not exist | Error before the worktree is touched (no base merge, pre-push or push) |
| Re-running PR creation | Idempotent (reuses open PR + updates title/body) |
| PR still not mergeable after a successful sync (e.g. `BLOCKED` on CI or review), or `mergeStateStatus` never settles (`TIMEOUT`) | Returns `pending: true` (graceful non-error) once the PROOF re-check above passes |

## Pre-flight Checklist

| ID | Item | Required | Owner |
|---|---|:---:|---|
| PF-002 | ship-worktree: secret file name check (`secret_files`) | ✅ | ops.mjs |
| PF-003 | ship-worktree: PLAN.md validation + clean worktree check (`commit_required`) | ✅ | ops.mjs |

## Post-flight Checklist

| ID | Item | Required |
|---|---|:---:|
| POF-002 | ship-worktree completed (`merged === true` or graceful `pending === true`) | ✅ |
| POF-003 | cleanup-worktree completed (`sync_status === 'synced'` or intended fail-loud response) | ✅ |

## Maintenance

- **Boundary (R-CM-028)**: Boundary-uniform — applies identically across Perspective 1 (brief2dev repo modifications) and Perspective 2 (scaffolded target projects).
- **Sources**: R-CM-008 (git-workflow), R-CM-010 (verification-before-completion), R-CM-028 (two-perspective-boundary), `git-worktree(1)`, GitHub REST `PUT /repos/{owner}/{repo}/pulls/{n}/merge`.
- **Scripts**: `.claude/scripts/create-pr/ops.mjs`
- **Hooks**: `.cli/hooks/commit-guard.mjs`, `.cli/hooks/destructive-git-guard.mjs`
- **Tests**: `tests/unit/create-pr-ops.test.mjs`, `tests/unit/create-pr-spec.test.mjs`, `tests/unit/create-pr-ship-secret-files.test.mjs`
- **Last updated**: 2026-12-23
