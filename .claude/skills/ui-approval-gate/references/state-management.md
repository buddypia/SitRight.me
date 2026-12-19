# UI Approval Gate — State Management

> SKILL.md Tier 2 reference. Phase 5 result processing + CONTEXT.json schema extensions + feature-pilot state machine integration + transition rules.

## Phase 5: Result Processing

### On Approval

```markdown
1. Record the verdict (feature-map.mjs record, packet item verdict "ok")
   - ui_approval.status → "approved", approved_at → now
   - ui_approval.evidence.tier → "T1" (policy auto-approved) | "T2" (person approved)
   - ui_approval.evidence.note → T1 reasons, or the builder's note

2. Finalize wireframe storage
   - docs/wireframes/feature-<id>-wireframe.md

3. Proceed to next stage
   - Return Go signal to feature-pilot
```

### On Revision Request

```markdown
1. Check revision count
   - revision_count < 3 → Return to Phase 3
   - revision_count >= 3 → Enforce hard decision (see review-templates.md)

2. Collect feedback
   - Solicit specific changes
   - Record them: packet item verdict "fix" with the feedback as note (revision_count +1)

3. Regenerate wireframes
   - Apply feedback
   - Re-run Phase 4
```

### On Rejection

```markdown
1. Record rationale
   - Collect rejection reason
   - Record in CONTEXT.json

2. Record and block
   - Packet item verdict "fix", note "reject: {reason}" → status "rejected", rejected_reason
   - feature-pilot sets current_state → "Blocked" (pipeline state, not part of the record)

3. Halt pipeline
   - Return No-Go signal to feature-pilot
   - Guide next actions: SPEC review or requirements re-scoping
```

## CONTEXT.json Schema Extension

`ui_approval` is written only by `node .claude/scripts/feature-map.mjs record` (`.claude/scripts/lib/feature-map/record.mjs`); its schema SSOT is `docs/_templates/context_schema.json#properties.ui_approval`. A recorded approval:

```json
{
  "ui_approval": {
    "status": "approved",
    "approved_ui_hash": null,
    "approved_screens": null,
    "approved_nav_hash": null,
    "approved_at": "2026-02-14T10:00:00.000Z",
    "rejected_reason": null,
    "revision_count": 1,
    "last_updated_at": "2026-02-14T10:00:00.000Z",
    "evidence": { "recorded_by": "feature-map record", "note": "auto: in-structure change", "tier": "T1" }
  }
}
```

Deprecated wireframe-era keys (`wireframe_path`, `svg_paths`, `work_type`, `revisions`, `approved_by`, `risk_tier`, `tier_reasons`) stay readable in old records and are never written.

### State Definitions

| State       | Description                                                 |
| :---------- | :---------------------------------------------------------- |
| `pending`   | UI approval stage not yet reached                           |
| `in_review` | Wireframe generated; awaiting user review                   |
| `approved`  | Approved — by the user (T2) or automatically (T1, `evidence.tier: "T1"`) |
| `rejected`  | User rejected; SPEC revision or re-scoping required         |

## feature-pilot State Machine Integration

Adds the `UiApproval` state into the feature-pilot state machine:

```
                          +--------------+
                          | SpecDrafting |
                          +------+-------+
                                 | spec_done
                                 v
                          +--------------+
                          | UiApproval   |  (Mandatory)
                          +------+-------+
                                 | ui_approved
                                 v
                          +--------------+
                          | Implementing |
                          +--------------+
```

### Transition Rules

| Current State  | Trigger             | Next State     | Condition                         |
| :------------- | :------------------ | :------------- | :-------------------------------- |
| SpecDrafting   | SPEC Completed      | **UiApproval** | SPEC.md, screens/*.md exist       |
| SpecUpdating   | SPEC Update Done    | **UiApproval** | SPEC diff present                 |
| **UiApproval** | UI Approved         | Implementing   | Readiness Gate Go                 |
| **UiApproval** | UI Rejected         | Blocked        | Rejection reason logged           |
| Blocked        | Questions Resolved  | UiApproval     | Restart after re-scoping/review   |

## Wireframe File Naming Conventions

```
docs/wireframes/
├── feature-{id}-wireframe.md        # Wireframe document
├── feature-{id}-flow.svg            # User flow SVG
└── feature-{id}-pipeline.svg        # Pipeline progress SVG
```
