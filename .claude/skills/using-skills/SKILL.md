---
name: using-skills
description: Use when starting a conversation - how to find the skill that fits a task and use it before acting on the task
---

<SUBAGENT-STOP>
If you were dispatched as a subagent to execute a specific task, ignore this skill.
</SUBAGENT-STOP>

## The Rule

When a skill fits the task, or the user names one, open it before starting the work it covers: a skill carries repository-specific steps (entry commands, gates, file locations) that general knowledge does not. If it turns out not to fit, set it aside. A task no skill covers needs none — answer or act directly.

## Skill Priority

When several skills apply, a process skill (brainstorming for an open-ended design, root-cause debugging for a bug) sets the approach before an implementation skill carries it out. A request that already states what to build and how skips the design step.

Skills change, so read the current version instead of recalling it.

## Platform Adaptation

If your harness appears here, read its reference file for special instructions:

- Claude Code: `references/claude-code-tools.md`
- Codex CLI: `references/codex-tools.md`
- Antigravity CLI: `references/antigravity-tools.md`

## Finding Skills in This Repository

- Every skill lives at `.agents/skills/<name>/SKILL.md` (`.agents` and `.claude` are the same directory), so Claude Code, Codex CLI and Antigravity CLI all discover the same set.
- When the root `AGENTS.md` has a `## Skill Triggers` section, it is the index of which skill handles which situation; check it before acting. Without one, match the task against each skill's `description`.
- Claude Code invokes a skill with the `Skill` tool. Codex CLI and Antigravity CLI list skills natively; when one is not listed, read its `SKILL.md` with the file-read tool and follow it.
- A pasted instruction whose last line is `run: <ref>` is the Console's CLI-neutral form: line 1 names the skill to load and that skill's entry reference says what the `run:` value means. Without a stated meaning, `new` starts a new run, `none` starts and resumes nothing, a run id is that run (read-only if archived), and no line is the active run.
- The repository's own entry points win over generic skill text: the worktree command, PLAN location, quality gates and ship command that `AGENTS.md` names (for example `make wt.new` and `.tmp/worktree-<safeBranch>/PLAN.md`). Guards that block a command are enforcing those rules, not malfunctioning.

## User Instructions

User instructions (CLAUDE.md, AGENTS.md, GEMINI.md, etc, direct requests) take precedence over skills, which in turn override default behavior. Only skip skill workflows or instructions when your human partner has explicitly told you to.
