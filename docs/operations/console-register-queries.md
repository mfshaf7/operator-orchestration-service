# Console register queries

Growing registers use bounded pages and independent original-record inspection.
Register pages are read projections, never workflow, approval or completion authority.
The existing authenticated caller and source-envelope boundaries remain unchanged.

- Orchestration: `GET /v1/orchestration/runs?view=register&limit=25` returns
  `runs` and `next_cursor`. Pass the opaque cursor with the same caller and
  selection to reach older Temporal executions. Only the selected page's run
  projections are read. The retained legacy bounded-list shape is unchanged.
  A disabled runtime returns no runs and no continuation; this does not activate it.
- Prototype: `GET /v1/prototypes?view=register` returns at most 25 project
  identities, their referenced immutable owner evidence and caller-scoped workflow
  progress. `page.next_cursor` binds the exact owner revision. A changed source
  requires restarting at the first page. `id=<studio-slug>` reads an exact original
  independently. Global file-count limits do not become project lifetime limits;
  file and byte budgets apply to the selected evidence. Landing and Maturity
  retain the newest progress per transition. Closure retains all qualifying owner
  outcomes for the selected projects; historical graduation confirmations are not
  collapsed into the newest action. Exact workflow request/history reads remain available.
- Delivery: `GET /v1/delivery-initiatives?view=register` reads a native root page,
  preserving closed/inactive packages and deriving phase from the actual scoped
  active child graph. `register_page.next_cursor` binds native total and the
  previous page's ordered identities. Source drift requires first-page refresh.
  `id=delivery-<number>` reads an exact root independently. Native scan totals may
  include filtered non-root records; they are not filtered business totals.
  The existing global Console overview/Execution Board remains a separate read.

- Delivery workspace entry uses `view=operating`. The native root read excludes
  done and retired packages. It retains the full current and parked package
  set, including dependency evidence for active Execution. Historical
  dependencies can still affect current work. Scope mismatch fails closed.
  Execution history uses the same compact register summaries as the other
  package registers and opens the original selected package independently.
  The global agent uses `view=operating-summary` for recorded counts by
  current package status. The Console uses the same count read for its
  summary header. `view=retained-summary` counts done and retired
  top-level packages for clients that need retained inventory. Both reads skip schema
  forms, original workflow receipts and child graphs. Owner paging
  validation applies before a count can be shown. These counts describe
  package lifecycle status. A receipt or workflow-stage total requires its
  own owner evidence.
- Execution's candidate PI read uses `GET /v1/delivery-initiatives?view=execution-pi&pi=PI-2026-04`.
  Choose a recorded PI or `unscheduled`. Native OpenProject applies
  membership and visibility before grouping a page of original Epics.
  Continue with `after=next_after` under the same PI. An exact
  `epic_id=<number>` read also returns that Epic's related PI counts.
  The first page may request `review_pi=<previous PI>` for the count of
  unfinished work still assigned to that prior PI. It provides a prompt for
  PI Planning review by the operator.
  Source facts distinguish current assignment from a historical exit and
  include the original activity reference. The HTTP read supplies no change
  authority or execution eligibility. Use the exact package workflow for
  current execution decisions.
- Delivery Intake reads recorded handoffs through native pages. Home reads
  the first bounded operating Intake page independently of workspace entry.
  This scoped activity is neither a global Delivery activity feed nor an
  inventory-wide count. Exact receipts stay linked to their native owners.

- Delivery Work Design and Refinement use `GET /v1/delivery-initiatives?view=register-summaries`
  for their **All packages** and package-status views. Optional `q` and `status`
  filter native package titles/IDs and lifecycle status before paging. The
  caller- and selector-bound cursor returns up to 25 rows with package ID,
  reference, title, and owner lifecycle status. These rows include no child
  graphs, stage receipts, or work eligibility. **Work in this stage** uses the
  canonical operational overview already read by the Delivery workspace. The
  exact package and original workflow are read when opened.
- Repository setup history: `GET /v1/repository-owner-bootstrap/requests?owner_repo=<repo>&view=register&limit=25`
  adds `next_cursor` to the existing list result. Keep the same authenticated
  caller, attributed operator, owner repository, limit and view for continuation.
  The pending original is returned independently of the visible page; older
  pages cannot authorize a competing request. The default response keeps its
  legacy closed shape. Register cursors do not accept another scope's marker.

Console Repository Requests scans the native Proposal register independently of
its bounded overview projection. Search and status filtering can continue through
sparse source windows; exact receipt inspection remains separate.

Console adapters can scan bounded successive owner pages for sparse searches.
An empty search window with continuation is not an empty collection. Counters,
boards and dependencies must describe global coverage or explicitly state their
page/partial scope. A source denial must never become an empty successful page.
Private source details do not gain automatic AI access from pagination.

These are source changes in a preview maintenance batch. Runtime operating proof
requires the matching reviewed owner and Console versions. Source tests and a
short-list compatibility read do not prove that an older deployed reader supports
new continuation. The owner dependency must be published before its Console consumer.

Console display windows offer 25/50/100 rows (default 25), independently of native
transport chunks. They compose/slice a bounded number of validated source pages,
retain native cursors unchanged and reject drift or source denial. Configuration
snapshots resize locally. They do not establish global board/count completeness.

The private Registry reader additionally accepts `limit=25|50|100` on
`GET /v1/workspace-inventory/instance-records` (omitted means 25). Its existing
indexed catalog already supports 100. The owner signs the actual requested page;
the Console must not combine smaller signed pages and reuse a digest for different
content. Search/scope/caller controls and canonical counts remain unchanged.
Publish this owner support before its Console consumer uses larger Registry pages.

## Prototype whole-workspace overview

Use GET `/v1/prototypes?view=overview` for compact whole-workspace counts. This
view forbids `cursor` and `id`; those remain register/exact-original options.
The response is `prototype-overview` with one Studio authority revision, complete
lifecycle totals, explicit current-phase blocked count and accepted-baseline
movement count. The usual caller authentication and source envelope apply.

The reader validates current registry and Proposal capture identity/digests,
then joins only caller-owned latest workflow metadata. Missing source or workflow
authority is unavailable, not a successful empty overview. Counts are not
readiness, approval, delivery acceptance or authority to mutate. Detailed
records, source references and full histories remain lazy page/original reads.

Immutable index facts are cached by source revision; current authority freshness
is checked on every read and mutable workflow metadata is not cached with that
index. Index/capture read budgets and the existing journal storage model remain
explicit installation limits. This extension is in the operator-review batch;
source tests do not establish live commissioning.
