# Proposal Workflow Operator Surface

## Existing Delivery links

The optional read-only `delivery_ref` in the Proposal projection preserves the
canonical link created by older consumption workflows. It is available from
the same record/snapshot read, without another backend request. Its presence
does not invent modern route fields, a handoff receipt or implementation status.
Clients may inspect the linked initiative through the existing Delivery read
boundary. A retired initiative is not implementation evidence. Completed source
closeout still uses the existing eligibility and reciprocal-link checks.

## Purpose

This is the primary operating procedure for the live versioned Proposal
workflow routes. Workspace Proposals in OpenProject remains canonical. OOS is
the only admitted mutation adapter. A Console or other client reads and submits
commands; it does not write Proposal state directly.

## Required Configuration

The route family requires the normal Workspace Proposals OpenProject settings
plus:

- `OPENPROJECT_CUSTOM_FIELD_PROPOSAL_WORKFLOW_STATE_ID`
- caller authentication that binds each request to one admitted caller ID

If the machine-state field is absent, the Proposal route family returns
`proposal_workflow_not_configured` with HTTP `503`. Other OOS route families
remain available.

## Register, selected source and scope

`GET /v1/proposals/register` is the authenticated read-only summary route.
Optional `query`, `status`, `ingress` and opaque `cursor` select one bounded
page. It returns at most 25 matches after scanning at most four native 25-record
collection pages. Status/source predicates and text search apply over source
pages, so a sparse search may return an empty page with `next_cursor`; continue
until that cursor is null. This is a bounded source scan, not an indexed query.
`source_total` is the whole source backlog count, not the filtered-match total.

The selector-bound cursor rejects another search or filter. Changed totals or
continuation anchors return a conflict requiring a first-page refresh. No fixed
inventory ceiling silently removes older records. Linked Delivery status uses
only exact candidate-page IDs and existing project/type/root constraints;
unavailable metadata stays explicit, and denied metadata access fails closed.
The register never opens every Proposal journal or expands Delivery child trees.
When filtering by source, the service checks the recorded ingress first.
Only the selected sources need linked Delivery and repository confirmation
reads. Search can still match the resulting status and original body. An
incomplete source page fails the read. Retry it before relying on counts.

The Review filter includes captured, triaged and ready-to-route. Waiting
includes waiting-on-repository and waiting-on-source. The non-retired filter
excludes the same retired records omitted from the Proposal total.
`view=summary` returns status counts and no rows for the current search and
ingress. Continue with the same selection until the cursor is null, then add
the counts across windows. Each count window reads up to 100 ideas in one
collection request. It checks linked outcomes and repository confirmation
events when they can change a count. A large backlog still requires multiple
windows. The summary uses the same recorded status
classification as the register. A failed linked Delivery read leaves the
count unavailable when retirement cannot be confirmed. **All states** keeps
the recorded link visible as **Needs Source**. A filter or search that depends
on the missing outcome returns `proposal_register_status_unavailable`.
Retry the same selection or choose **All states** and clear any search for
the missing outcome. A recorded implementation stays complete. A repository
awaiting its confirmation event stays in Waiting until the event is verified.

Search checks the full source before the register sends short excerpts of
the body, triage summary and decision notes. **Confirm repo** means the
repository is already linked and its confirmation is pending. Open Handoff,
then the existing request in Repositories to finish confirmation.

Records have `summaryOnly: true` and an empty history placeholder. This means
history is unloaded, not that it has no events. Open the exact selected source
with `GET /v1/proposals/{proposal_id}/projection?include_history=true` before
review or submission. Its optional `created_at` is the real source creation
stamp; consumers must not invent one from the last update. Summary polling is
not write authority. All exact reads prove the configured Proposal project and
Idea type before reading events or reaching mutation logic; foreign work
packages return not found.

The route reuses caller authentication, current source envelopes and read-only
source-revision/cursor binding. Its audit records counts, caller and correlation,
not raw search text or Proposal contents. No new role, credential or mutation
route is introduced.

## Read Before Write

1. Read `GET /v1/proposals/{proposal_id}/projection`.
2. Build the command from the returned `record_ref`, `record_version`,
   `projection_state`, and `status`.
3. Set `operator.id` to the authenticated caller ID.
4. Submit the command to `POST /v1/proposals/{proposal_id}/commands`.
5. Retain the returned owner receipt and event reference.

Do not cache a Projection as write authority. A stale `record_version` is a
normal optimistic-concurrency conflict: refresh the Projection, review the new
canonical state, and construct a new command if the operator still wants the
change.

## Command Semantics

- `triage` records the operator summary and moves `captured` to `triaged`.
- `disposition` records `accepted`, `parked`, or `rejected`. An accepted
  disposition includes a route and source custody. For Prototype use Studio,
  an existing repository, or a new repository request. Delivery also supports
  work that needs no repository.
- `handoff` prepares the recorded route. If a repository request is pending,
  confirm the repository before recording Handoff as ready. Refresh and review
  the current decision after a route conflict. Target application and downstream
  completion have their own receipt and status.

Each logical submission needs a stable `command_id`. Replaying the same ID and
same command returns HTTP `200` with `replayed: true`. First acceptance returns
HTTP `201`. Reusing an ID for different content is rejected.

## Resolve A Pending Repository Gate

Repository Control reads the current canonical Proposal and retained successful
Repository custody requests created or explicitly attached for this exact
requirement. Existing work repository reuse belongs to the earlier Disposition
choice; a manually created repository for new work may be attached from the
request. The operator reviews the matching successful create or link result and
reviews its exact provider identity and receipt before submitting
`POST /v1/proposals/{proposal_id}/repository-resolution`. Only the authenticated
Console caller is admitted; caller/operator binding and the current accepted
source version are required. OOS derives owner/ref from retained owner evidence,
not browser-provided repository claims. No new repository or inventory action is
performed by resolution.

Keep `resolution_id`, source version, selected custody receipt, and notes stable
when retrying an interrupted submission. A successful canonical update followed
by a lost response or event-journal failure is recovered without applying the
source twice. Changed content under the same id is rejected. A stale source
requires refresh and a newly reviewed request, not an automatic overwrite.

The canonical Projection and History carry the immutable typed resolution.
Completed Disposition remains unchanged; refresh Proposal before preparing the
downstream handoff. Provisioning and gate resolution do not grant Workspace
Intake, inventory, Delivery Catalog, or product admission.

## Apply A Prepared Delivery Handoff

After a fresh Projection reports all of the following:

- lifecycle status `accepted`
- route target `delivery`
- handoff state `ready`
- repository gate `resolved` or `not-required`

submit `POST /v1/proposals/{proposal_id}/handoff/apply`. Bind the request to
the current `record_ref`, `record_version`, status, and `handoff.packet_ref`.
Use a stable `application_id` and set `operator.id` to the authenticated caller.

The first successful application returns HTTP `201`. OOS creates or reuses one
top-level Delivery Epic, persists its backlink and deterministic application
receipt on the Proposal, and records one immutable `handoff-applied` event. The
Proposal remains `accepted`; Delivery completion reconciliation is what may
later move it to `implemented`. The internal target call uses the neutral
Delivery ingress boundary; the Proposal request and receipt contract do not
change.

An exact replay returns HTTP `200` with `replayed: true`. Do not create a new
application ID merely because a response was interrupted. Retry the same
logical application so OOS can prove or repair partial success without
duplicating the Delivery target. When the Projection version changed, retain
the `application_id` and packet reference but bind the retry to the refreshed
source version.

## History And Recovery

- Read bounded event history from
  `GET /v1/proposals/{proposal_id}/history`.
- Read one event from
  `GET /v1/proposals/{proposal_id}/events/{event_id}`.
- Follow `next_cursor` using the same history route's `cursor` query. Pages
  remain bound to the exact Proposal ID and source version; a changed version
  requires refresh rather than combining inconsistent history.
- New `disposition-recorded` events optionally include `decision`, the exact
  accepted disposition command. Never replace an old event with current notes
  or route. Legacy events retain their original summary without fabricated
  decision detail. Repository confirmations, implementation reconciliation and
  failed applications are original events too.
- History includes only structured comments authored by the authenticated OOS
  OpenProject service user.
- If the state mutation succeeded but event journaling failed, retry the exact
  command. OOS repairs the missing event without applying the state twice.
- If Delivery creation, the source backlink, application state, or application
  event committed before a response failure, retry the same `application_id`.
  OOS refetches canonical truth and completes only the missing part.

Operator comments remain visible in OpenProject but do not become machine
workflow events.

## Fail-Closed Conditions

Do not retry blindly when OOS reports:

- stale record version: refresh and review canonical state
- caller/operator mismatch: correct authenticated caller binding
- wrong Proposal authority or project: route the request to Workspace Proposals
- unresolved repository custody: resolve the Repository gate first
- unsupported lifecycle transition: use the current workflow action
- backend unavailable: preserve the local draft and disable writes until a
  fresh Projection can be read

## Deferred Boundaries

Realtime push and further AI assistance remain separate governed work. Console
adapter wiring and Prototype target application have their own admitted contracts;
see the [Proposal target application surface](proposal-target-application-operator-surface.md).
Delivery application remains behind the authenticated OOS application route.

See [Proposal Workflow Contract V1](../contracts/proposal-workflow-v1.md) for
the machine contract and [OpenAPI](../api/openapi.json) for exact route shapes.

## Repository onboarding and use

Repository creation/linking verifies custody. Workspace Registry coordinates its
existing Intake decision, trusted source-control setup and active Inventory
promotion. A successful provider receipt alone cannot unlock project use.

Proposal repository resolution, repository-backed decisions/handoffs and Prototype
target preparation/publication recheck the existing current Inventory/WGCF
readiness authority. Unavailable, stale or incomplete onboarding blocks new use.
Original requests, historical receipts, cancellation and outcome recovery remain
available without replacement IDs or invented activation evidence.

Internal project sources additionally need exact current public provider readback
before the existing public Studio route can publish metadata. Private/internal,
archived, mismatched or unknown sources cannot use that publication route.
Private-capable Delivery retains its own approved source access and controls.
Repository onboarding does not grant private Studio import or model context export.

## Capture response recovery

Console capture reuses the existing `/v1/ideas/lookup` source-identity lookup.
Check the same integration, surface, native reference and context reference
before `/v1/ideas/capture`. Reuse an identical saved title/body; fail rather than
send a new capture when lookup is unavailable or the saved content conflicts.
After an interrupted response, keep the original details and request identity,
check the result, and offer an identical retry only after a not-found read.
This is original-intent recovery, not a new global exactly-once guarantee.

The Console shows pending, failure and recorded-result feedback without gaining
workflow authority. Its forms and advisor draft limits use the existing 2,000
character command bounds. Existing source-version, deterministic replay,
repository readiness, target review and approval checks remain authoritative.

## Refresh the Proposal register

A conditional overview read uses `X-Proposal-Version` for the same caller and
selection. The service checks access before returning 204 for an unchanged
source. Keep the version through the last page. A 409 means the source changed
during the read. Discard the mixed pages and restart. A 401 or 403 clears the
view. The Console can reuse a complete matching selection for up to five
minutes. Manual refresh requests the rows again. The source version is a
change hint based on project membership count and the latest item revision.
