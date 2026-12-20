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
page. By default, a first page reads 25 ideas at a time and returns at most 25 matches
from at most 100 ideas. After an aligned window with no matches, the next
read can fetch all 100 at once. A partial result resumes at the last consumed
idea, even when the source window was larger. Status/source predicates and text search apply over source
pages, so a sparse search may return an empty page with `next_cursor`; continue
until that cursor is null. This is a bounded source scan, not an indexed query.
`source_total` is the whole source backlog count, not the filtered-match total.

For the unfiltered register, send `first=25`, `first=50` or `first=100`
alone. Request `X-Proposal-Counts: include` on entry and after a change.
The service counts the first 100 records or fewer and returns the chosen
page in the same response. A null `counts_next_cursor` completes the count.
Otherwise, use it as the cursor for `view=summary` and follow the subsequent
summary cursors to the end. The row cursor resumes after the chosen page
with no `first` parameter. Permission loss clears the protected view.
Discard incomplete totals on a changed source or `counts_unavailable`.
Keep verified rows usable and retry the counts from the start. Routine
row checks omit the count header and may receive an empty 204 response.

Pass the original search text on every page and count request. The limit is
200 UTF-16 units. An emoji can use two. The service trims the text and
converts it to lowercase for matching. A letter like İ can turn into two
characters. Keep the original text for the next request, even if the
returned selector is longer.

Use `view=search` for text or ingress filters in the Console. Each read
examines up to 100 proposals. It returns matching rows for the selected
status and counts for every status in the same search. When the visible
page is full, send `X-Proposal-Counts: only` on the remaining search
continuations to finish totals without transferring more rows. An
unavailable linked status can leave a certain text match visible with
`counts_unavailable`. Keep totals unavailable. A search whose membership
depends on the missing state cannot complete.

`view=digest` remains available for previous clients. It returns per-page
lifecycle counts, examples and action, repository and handoff source rows.
The primary Console uses the separate overview below. The ordinary
register still owns rich searches, including notes and linked outcomes.

Use the cursor only for the original caller, view, search and filters.
Every continuation retains its preceding source ID. At a gap in the
descending IDs, a one-record read verifies the preceding position. Changed totals or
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

Search checks the full title, body, triage summary and decision notes
before creating short excerpts. It includes the source, status labels,
route, record identifiers and repository details. Search ignores case and
repeated whitespace within a field. History remains a separate read.
Delivery reads can skip links that cannot match under any possible status.
A caller can send `X-Proposal-Version: check` and return the resulting
version on a later check. An unchanged response has HTTP status 204 and
requires a complete matching local result. Ordinary pages verify actual
rows including linked status and confirmation. Search and overview checks
use source changes and bypass reuse when confirmation is outstanding.
Only overlapping reads of the same selection and caller share work. Each
request keeps its own audit entry. After the response, the service retains
no register result. If any overview or count page reports
`recheck_required`, refresh the full selection on the next check. A
confirmation can appear in the journal without a change to the proposal.
 **Confirm repo** means the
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
- Send `X-Proposal-History: snapshot` when opening the record with history
  or starting history. Follow `next_cursor` on the history route. Each page
  includes up to 100 visible events, even if the provider returned all
  activities at once. The continuation identifies the caller, record,
  version and activity read. A fresh opening always rereads activity.
- The service rechecks the record on each continuation. It may retain one
  opened event list up to 2 MiB for 60 seconds in memory. On a miss it
  rereads activity and compares the result. HTTP 409 requires reopening
  from the first page. A numeric cursor from an older client continues
  using provider page boundaries on paged sources. No command uses the copy.
  The existing limit of 20 provider pages still applies to complete reads.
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

## New proposals

Use a short title of 1 to 120 characters after trimming outer whitespace.
Put the explanation in the description, up to 4,096 characters. The Console
requires both fields. Other clients may omit the description. The service
counts Unicode code points. It rejects an oversized field before writing
and limits the entire new capture request to 64 KiB before parsing JSON.
Keep the original details when checking a previous submission.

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

## Console Proposal overview

The Console calls `GET /v1/proposals/overview` with its own bound caller
credential. Each request checks the original project with the configured
OpenProject account. The service accepts only the dedicated Console caller.
The summary has no write or approval authority.

- `view=workspace` returns a revision, six lifecycle totals, three action
  totals, two route totals and up to two recent examples.
- `view=moves` uses that revision and returns at most 100 ordered matches.
  The Console supplies matching action labels. The service searches titles
  and proposal IDs literally. Short terms can scan the local index.
- `view=requests` pages 25 verified repository requests with a cursor
  bound to the revision and state. A changed list requires starting over.
  `view=attachments` checks a batch of up to 50 repository result IDs
  against confirmed uses. Always open the original before confirming.
- `view=handoffs` reads one destination, optionally matching the original
  500-record journal window by route and receipt. A revision conflict
  requires a fresh read. A native handoff is a source report. It does
  not prove independent target admission or replace the event journal.

The private summary uses the Node SQLite module and FTS5 in the service
process. With `OOS_ART_WORK_STATE_ROOT` configured, one API writer stores
`proposal-overview/summary.db` below that root. Without it the service
uses memory and cannot reuse the index after restart. Restrict the directory
to the service account. It holds titles, identifiers, versions, status,
times, route references and a digest of any associated custody request ID.
The scope digest includes the source configuration and Console credential.
Keep this file out of public artifacts. It is disposable. Never restore
business records from it.

On first use read typed proposals in pages of 100. Verify coverage and the
project change marker before replacing a saved revision. Reopening checks the
scope, permissions, table checksums and search index. A missing or invalid file
triggers a rebuild. A denied project probe blocks reads. A new grant in the
same running process requires rebuilding. On an unexpected read failure,
retry from the Console. Leave OpenProject and the workflow journal intact.

An unchanged read checks the project count and newest edit. A changed
marker scans edits back through the entire previous time boundary. On a
Proposal command the service rechecks the specific ID even after a lost
response. It rechecks pending confirmations independently of proposal edits.
An inventory shrink, unexplained membership mismatch, backward clock or
one hour since the last build can require a full reconciliation on access.
A project marker is a change hint. It cannot prove that unseen out-of-band
changes preserving both count and newest edit did not occur. Verify source
permissions and the selected original before any action. No user needs to
start a background job. The old register remains independently readable.
