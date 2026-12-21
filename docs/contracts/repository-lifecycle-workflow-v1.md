# Repository Lifecycle Workflow V1

## Purpose

OOS verifies the WGCF decision, checkpoints the approved change before
execution, verifies GitHub state and retains the result and receipt.

## Supported Actions

The Console can request `archive-provider` and `unarchive-provider` when
enabled. Historical `transfer-workspace-custody`, `retire-workspace-record`
and `restore-workspace-record` events remain readable. The command endpoint
rejects new requests for these actions. Workspace Registry owns registration
changes.

Provider ownership transfer and hard deletion are not supported. Impact
assessment never rewrites downstream consumers; every receipt records
`downstream_mutation: none`.

## API

- `GET /v1/repository-lifecycle/reviews/github/{repository_id}/{action}`
- `POST /v1/repository-lifecycle/requests`
- `GET /v1/repository-lifecycle/requests/{request_id}`
- `GET /v1/repository-lifecycle/repositories/{provider}/{provider_repository_id}`

All routes require the authenticated Console caller. The Console calls OOS;
the browser does not call WGCF or GitHub directly.

## State And Recovery

The store serializes lifecycle work by immutable provider repository identity.
One request ID is permanently bound to one canonical digest. Provider commands
persist a pre-mutation checkpoint. On retry, OOS reads fresh provider truth: a
completed target is reconciled without repeating the mutation, unchanged truth
permits one retry, and conflicting truth fails closed.

A later receipt blocks recovery of a superseded failure. Every
terminal attempt adds an immutable history entry and receipt. Reversals are new
requests linked to the earlier receipt; history is never rewritten.

## Activation

Source and sandbox conformance under ART `#1051` do not authorize writes.
The manifest pins the 21 December 2026 Security review for archive and
restore in `dev-integration` only. The Platform must also verify the composed
release, the matching control fabric review and the dedicated connection.
The operator decides each action in the Console. The service stays off by
default. See the [operating procedure](../operations/repository-lifecycle-workflow.md).
