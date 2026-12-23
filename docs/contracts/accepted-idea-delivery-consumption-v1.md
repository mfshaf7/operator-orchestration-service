# Accepted Idea Delivery Consumption v1

## Purpose

Define the broker-owned internal workflow contract for consuming an already
accepted proposal from `Workspace Proposals` into the separate OpenProject
delivery ART project.

The broker route now exists as an internal endpoint. The surrounding
`accepted-idea-delivery` persistent workbench plus the disposable
`accepted-idea-delivery-mutation-smoke` companion profile provide the
local-k3s rehearsal path for this handoff before any governed stage delivery
surface is treated as ready.

## Design Position

The broker continues to treat `Workspace Proposals` as the proposal plane.

Once Delivery explicitly accepts the submitted idea in Intake, the workflow should:

- create a linked delivery record in the ART project
- preserve the source proposal as the proposal-of-record
- preserve explicit backlinks in both directions

The target delivery model is defined in:

- `platform-engineering/products/openproject/delivery-art-contract.md`

## Preconditions

The source proposal must already:

- exist in `Workspace Proposals`
- have status `accepted`
- preserve captured body, triage summary, and operator decision notes

Recommended but not mandatory metadata for first consumption:

- suspected owner
- affected scope
- trust boundary areas
- confidence
- AI assist lane
- notes

## Consumption Result

Acceptance creates or reuses one top-level delivery initiative in the ART project.

Recommended target type:

- `Epic`

That record becomes the delivery-of-record for the accepted idea.

## Field Mapping

Minimum fields copied from source proposal:

- title
- captured body
- triage summary
- operator decision notes
- evaluation metadata
- source proposal reference

Minimum fields created on the delivery record:

- `Origin Idea Ref`
- `PM² Phase`
- `Target PI`
- `Owner Repo` when the operator already knows the durable owner at consume time

## Link Contract

Source proposal should store:

- `delivery_ref`

Delivery record should store:

- `origin_idea_ref`

These references must remain durable and human-readable.

## Lifecycle Rules

The consume step must not:

- overwrite the source proposal in place
- replace proposal lifecycle with delivery execution status
- silently mark the source proposal `implemented`

Expected behavior:

- source proposal stays `accepted` while delivery is active
- source proposal moves to `implemented` only after delivery closes with a real
  outcome
- that terminal transition is handled by the separate closeout workflow, not by
  consume

## Operator Surface

Use [Delivery Intake](../operations/delivery-workflow-operator-surface.md#review-incoming-work-in-delivery-intake).
For an older accepted idea without a routed handoff, the bound operator may
submit `POST /v1/ideas/{idea_id}/consume`. This returns a request (202).
An omitted, null or blank `input.target_pi` leaves work uncommitted. A supplied
`input.owner_repo` must pass readiness. A routed Proposal must use its normal
prepared handoff. Only explicit acceptance may create or link an Epic. Recheck
the source and target backlinks before reporting a completed transfer.

## Deferred In v1

- automatic bidirectional synchronization
- direct Telegram execution management
- multiple ART routing
- solution-train coordination

## Related Contract

Delivery closeout is defined separately in:

- `accepted-idea-delivery-closeout-v1.md`
