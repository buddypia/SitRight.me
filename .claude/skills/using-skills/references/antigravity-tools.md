# Antigravity CLI (`agy`) Tool Mapping

Skills speak in actions ("dispatch a subagent", "create a todo", "read a file"). On the Antigravity CLI (`agy`) these resolve to the tools below.

| Action skills request | Antigravity CLI equivalent |
|----------------------|----------------------|
| Dispatch a subagent (`Subagent (general-purpose):` template) | `invoke_subagent` with a built-in `TypeName` — `self` for full-capability work, `research` for read-only |
| Task tracking ("create a todo", "mark complete") | a **task artifact** — `write_to_file` with `IsArtifact: true` and `ArtifactType: "task"` (see [Task tracking](#task-tracking)). **Not** `manage_task`, which manages background processes. |

## Task tracking

Antigravity has **no todo tool** (`manage_task` manages background
processes — `list`/`kill`/`status`/`send_input` — it is *not* a checklist). When a
skill says to create a todo list or track tasks, maintain a **task artifact**: a
markdown checklist saved with `write_to_file` (`IsArtifact: true`,
`ArtifactMetadata.ArtifactType: "task"`), edited with `replace_file_content` /
`multi_replace_file_content` as you go.

At the start of any multi-step task, create the task artifact listing every step of
your plan. As you complete each step, edit the artifact to mark it done (`- [x]`).
If the plan changes, update the checklist. Keep it current — it is your source of
truth for what remains; once the conversation gets long, re-read it before starting
each step.

## Asking the user

`AskUserQuestion` is unavailable on Antigravity (UNVERIFIED: whether `agy` has any structured question tool was not measured). Ask ONE question in chat with lettered choices (A, B, C) and wait for the reply. Antigravity has no `UserPromptSubmit` hook, so a pasted answer block is never ingested automatically: apply it with `apply-block` below.

For a decision gate (stage review, build-or-not verdict) use the file fallback instead of a chat question: publish the decision packet, let the builder answer in the Console or paste the filled `brief2dev-answer v1` block back, then read or apply that answer. The exact commands are in the pipeline entry skill's entry reference ("Decision gate without a question tool"); they exist in the brief2dev repository only, so skip this where that skill is absent.
