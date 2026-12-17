# Workflow Activity Operator Surface

## Purpose

`GET /v1/workflow-activity` gives the Governance Operations Console one
bounded, read-only chronology across canonical OOS workflow owners. The first
admitted sources are Lifecycle Transition and durable orchestration.

This surface removes the need for the Console to reconstruct chronology from
browser-local receipts. OOS composes owner projections at read time and does
not create a second activity database.

## Read Contract

The caller may filter by `source_id`, `category`, `outcome`, or exact
`subject_ref`. `limit` defaults to 50 and cannot exceed 100. `next_cursor` is
opaque and bound to the complete filter set; changing a filter invalidates the
cursor. Ordering is newest first with event identity as the deterministic tie
breaker, so newly arriving events do not shift an existing continuation page.

Use UTC `start` (inclusive) and `end` (exclusive) to constrain event times.
`window=true` returns the cursor after each event so the Console can merge
independent timelines. Request `summary=true` for the recent list and use
exact `event_id` and the known `source_id` for one full record. Summaries
omit evidence, receipt, causation and correlation references. Every request
uses the same caller checks.

Lifecycle activity reads the entire validated journal when its revision changes,
including events outside the ordinary transition detail window. The adapter can
reuse a sorted prefix of up to 25,000 events and one exact query result while
the journal is unchanged. A deeper match can still require reading the journal.
Equivalent pending reads can share work. The orchestration adapter refreshes
visible run membership and running results. It reuses compact activity fields
from closed runs by workflow and run ID within a 16 MiB serialized data budget.
The activity reader checks visibility in batches of up to 100 runs. The
ordinary run register keeps its 25-run limit. Membership checks continue
across later pages because an older run can finish more recently. Up to
three results are read concurrently. For completed runs, skip a result only
when its execution time bounds rule out a match in the requested window or
prove it older than the extra event retained for pagination. Resolve ties
by event identity. Missing or unreliable timing cannot justify skipping a
result. A sparse search can still require every result.

For full history windows, `X-Activity-Contains` can carry a necessary lowercase
ASCII word or number, 3 to 128 characters. The reader checks normalized public
event fields, including references. The caller still matches the original
phrase. Use this only with `window=true` and full events. Each request examines
up to four times the requested number of ordered events, returns at most the
requested number and keeps one lookahead. Dense selections stop fetching older
results as soon as the page and lookahead are proven. Always follow `next_cursor`
after an exhausted window, including empty windows. A per-event position is for
partially consumed windows. A different search term invalidates the cursor.
Requests recheck access, current membership and active runs. Repeated searches
can reuse the retained immutable results. No request depends on prior searches.

The reader checks its six-second budget between pages and groups of results.
A call already in progress can take longer. Inspect at most 10,000 runs or
400 visibility pages in one read. Uninspected runs or a continuation at
the limit mean incomplete coverage. Preserve that warning even on an empty
page. No separate activity database is required.

Full events retain the following fields.


- canonical source owner, source record, and revision
- correlation and causation identifiers when the owner records them
- actor, action, subject, outcome, and timestamp
- exact receipt and evidence references without embedding raw artifacts
- currently available owner action coordinates

## Partial And Failure Posture

The page is `current` only when every selected source is available and its
bounded owner window is complete. An unavailable, stale, malformed, or
truncated source makes the page explicitly `partial`. The source status names
the safe error code but does not expose upstream exception text, logs, request
payloads, or secrets.

Authentication and authorization failures fail the whole request. Conflicting
payloads for one event identity also fail closed. Retries and replay deduplicate
identical event identities and cannot create synthetic freshness.

## Ownership

- OOS owns the aggregate read contract and source adapters.
- Lifecycle Transition and durable orchestration remain owners of their
  records, state, receipts, and exact next actions.
- WGCF remains readiness and validation authority; its receipts are referenced,
  not copied or reinterpreted.
- The Console is a projection consumer. It does not persist or mutate this
  chronology.

## Validation

Run:

```bash
node --test test/workflow-activity-service.test.js test/workflow-activity-http.test.js
npm run validate:workflow-activity-openapi
npm run validate:api-docs
```

## Rollback

Remove the aggregate route, runtime composition, source adapters, contract,
OpenAPI projection, tests, and this operator surface together. Owner workflow
records and their existing read routes remain unchanged.
