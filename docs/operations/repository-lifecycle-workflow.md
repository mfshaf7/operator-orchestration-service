# Repository Lifecycle Workflow

## Current Posture

The 21 December 2026 Security review allows archive and restore on the
designated disposable repository in the local `dev-integration` installation.
The service defaults to off. Use the Platform complete runtime to check both
manifest pins, the final release approval and the dedicated single-repository
connection. Do not set the enable flag independently. Recheck access and the
repository identity before deciding. A restore requires the archive receipt.

## Runtime Inputs

- `WGCF_REPOSITORY_LIFECYCLE_BASE_URL`
- `WGCF_REPOSITORY_LIFECYCLE_CALLER_ID`
- `WGCF_REPOSITORY_LIFECYCLE_CALLER_SECRET`
- `OOS_REPOSITORY_LIFECYCLE_STATE_ROOT`
- `OOS_REPOSITORY_PROVIDER_API_BASE_URL`
- `OOS_REPOSITORY_CONNECTIONS_FILE` with the dedicated lifecycle grant
- `OOS_REPOSITORY_LIFECYCLE_HISTORY_ENABLED` for read-only access when writes are disabled

Platform supplies a dedicated GitHub App token for one selected repository
in the approved organization. Personal tokens, ambient `gh` credentials, redirects,
secret-bearing request references, and provider destinations other than GitHub
are rejected. Loopback HTTP is accepted only by an explicit sandbox client.

## Review and submit

The authenticated Console first opens
`GET /v1/repository-lifecycle/reviews/github/{repository_id}/{action}`.
Check the account grant, GitHub identity, version and the workspace link
counts before approval. New requests accept only `archive-provider` and
`unarchive-provider`. A reversal needs the last successful archive receipt
for this repository. Workspace Registry handles retirement and restoration.
Historical transfer and workspace events remain readable.

Read-only history requires the existing private state root. Missing storage
reports unavailable. A missing record in a valid store means no recorded
event for that repository. Neither case authorizes a write.

## Recovery

Keep the private lifecycle folder together across upgrades and rollback.
It contains requests, repository history, immutable receipts and locks in
`requests/`, `repositories/`, `receipts/` and `locks/`. The service saves a
receipt first, updates the repository history, then records the final request
result. If the last write is interrupted, replaying the same request lets the
service recover the result from the linked receipt.

- Replay a terminal request with the same ID and digest to read its result.
- Retry a retryable provider failure with the same request; OOS reconciles
  the current provider state before deciding whether a command is still required.
  A later receipt supersedes the earlier failed attempt. Review current history
  before making a new request. Never change the note, version or target on retry.
- Submit changed content under a new request ID after correction.
- Treat stale state/version, mismatched WGCF decisions, and corrupt evidence as
  stop conditions. Do not delete state to force completion.
- Use the repository audit endpoint for current state, latest impact, receipt,
  and complete immutable history.

## Validation

Run `node --test test/repository-lifecycle-*.test.js` and
`npm run validate:repository-lifecycle-openapi-schemas` for focused proof.
