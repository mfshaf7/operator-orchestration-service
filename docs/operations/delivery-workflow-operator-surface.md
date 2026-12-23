# Delivery Workflow Operator Surface

## Purpose

Define the supported execution plane for `Workspace Delivery ART`.

OOS is the canonical workflow-semantics and mutation boundary for delivery
reads and writes. The Governance Operations Console is the future primary
normal operator workplace over those APIs. The current broker CLI is the
supported local engineering surface during migration and remains a recovery
and diagnostic adapter afterward. Product-local OpenProject execution scripts
are retired.

## Boundary

Use `operator-orchestration-service` for:

- proposal-to-delivery consumption and closeout
- delivery initiative reads
- delivery planning and PI-objective reads
- delivery work-item reads and writes
- completion, review, and evidence recording

Do not implement workflow meaning only in the Console or CLI. Normal operator
actions, exact next-action projections, validation findings, and receipts must
remain available through bounded OOS APIs so every operator adapter observes
the same state machine.

Use `platform-engineering/products/openproject` only for:

- OpenProject runtime deploy, status, and access
- OpenProject bootstrap and schema provisioning
- roadmap-compatible `Target PI` to OpenProject `version` projection
- service identity provisioning
- board/view projection repair, quality wrappers, and one-time normalization
- clean-start, backup, restore, and uninstall controls

Do not add delivery execution scripts back into `platform-engineering`.

## Roadmap Projection

`Target PI` is the canonical ART planning field. The OpenProject roadmap page
is a derived compatibility surface that reads project `version`, not the ART
custom field directly.

That means:

- broker writes set and read `Target PI`
- broker writes that set `Target PI` also set the matching roadmap `version`
  only when the live OpenProject form marks `version` writable
- when OpenProject marks `version` read-only, broker writes keep the canonical
  `Target PI` change and return a roadmap projection report with
  `external_reconciler_required`
- platform-owned OpenProject controls project matching `version` values from
  `Target PI` for provisioning, backfill, and repair
- backlog or active work with blank `Target PI` still projects into the derived
  roadmap bucket `Not yet committed to a PI`
- retired blank-`Target PI` scope projects into the derived roadmap bucket
  `Retired scope`
- roadmap drift is a projection problem, not a second planning source

## Planning Workflow

In the Console, finish Work Design and record preparation in Refinement. Use
PI Planning for the reviewed objective and dated assignments. Execution reads
the saved assignments and still checks the exact selected work item before
starting work. The Refinement runtime documents the preparation boundary.

Broker planning-workflow metadata mirror:

- [delivery-planning-workflow.json](../../src/delivery-planning-workflow.json)

Broker initiative-review workflow mirror:

- [delivery-initiative-review-workflow.json](../../src/delivery-initiative-review-workflow.json)

Broker blocker workflow mirror:

- [delivery-blocker-workflow.json](../../src/delivery-blocker-workflow.json)

Primary blocker checklist:

- `platform-engineering/products/openproject/runbooks/manage-delivery-blockers.md`

That mirror must stay aligned to the canonical OpenProject owner contract in
`platform-engineering/products/openproject/delivery-art-planning-workflow.json`.

Use one planning path for newly accepted work:

Primary start-here decision surface:

- [platform-engineering OpenProject start-delivery-initiative](https://github.com/mfshaf7/platform-engineering/blob/main/products/openproject/runbooks/start-delivery-initiative.md)

1. In Delivery → Intake, review a request sent from Proposal or Prototype Studio.
   - An explicit acceptance creates or reuses one top-level Epic.
   - does not auto-create PI objectives, stories, or tasks
2. initiative framing on the `Epic`
   - keep backlog work at `Feature`, `Risk`, and explicit backlog `Defect`
     posture
3. PI planning
   - commit the near-term slice with `Target PI` plus non-backlog `Iteration`
   - create `PI Objective` and committed `Feature` work
   - select a new PI only for a new planning horizon, accepted carryover
     target, or closed/current-PI boundary; child item count alone is not a PI
     split trigger
4. rolling-wave elaboration
   - create `User story` work only for committed features
   - create `Task` work only under active `User story` or `Defect` items
5. execution
   - continue from the child story, defect, or task front instead of treating
     the umbrella `Feature` shell as the executable item
6. PI review and carryover
   - re-target true carryover and decommit work explicitly instead of leaving
     stale PI placement behind

Use the Console's current Refinement register for still-unprepared work. PI
Planning owns objectives, dates and iteration assignments. The broker checks
preparation for each assignment, including when another item in the same Epic
is running or blocked. A dependency can remain visible in Execution while its
package is being scheduled. Start eligibility still comes from the selected
work item's owner check.

Before resuming a new ART work period when the next front is not already known,
start from one broker bootstrap read:

- `GET /v1/delivery-session/bootstrap`
- preferred local entrypoint:
  - `npm run art -- bootstrap`

That route returns:

- caller identity
- derived runtime namespace and broker service context
- live assignable principals
- active fronts across current initiatives
- initiative-review backlog that is ready for `Closing`, final closeout, or
  retirement

Use it as the fast operator resume packet before dropping into initiative
planning or a specific work-item continuation read.

When the next question is whether the ART lane itself is healthy enough to
trust, use:

- `GET /v1/delivery-session/workflow-health`
- preferred local entrypoint:
  - `npm run art -- workflow-health`

That route returns:

- compatible OpenProject view truth for roadmap and PM²
- roadmap projection drift
- PM² projection drift
- portfolio-level readiness counts for `Closing`, final closeout, and
  retirement

Use it before falling back to platform quality debugging or board/view repair.

When the next question is whether one initiative is healthy, review-ready, or
just stale-open, use:

- `GET /v1/delivery-initiatives/{delivery_id}/review-pack`
- preferred local entrypoint:
  - `npm run art -- initiative review-pack <delivery-id>`

That route returns:

- initiative review readiness
- quality drift lists
- stale-open candidates
- one bounded summary for `Closing`, final closeout, and retirement posture

When the next question is "what should this session read first without burning
tokens on the whole tree", use:

- `GET /v1/delivery-initiatives/{delivery_id}/active-session-packet`
- preferred local entrypoint:
  - `npm run art -- initiative active-session <delivery-id>`

That route returns:

- active and next-ready front summaries
- compact front candidate lists
- quality drift counts
- stale-open candidates
- closeout readiness

When the next question is evidence posture rather than planning posture, use:

- `GET /v1/delivery-initiatives/{delivery_id}/evidence-packet`
- `GET /v1/delivery-work-items/{work_item_id}/evidence-packet`
- preferred local entrypoints:
  - `npm run art -- initiative evidence-packet <delivery-id>`
  - `npm run art -- item evidence-packet <work-item-id>`

Those routes return compact evidence state without raw OpenProject descriptions
or raw execution-tree content.

## WGCF ART Readiness Guard

The normal ART operator path uses Workspace Governance Control Fabric readiness
on meaningful ART paths. WGCF stays read-only and recommendation-only; OOS
remains the mutation authority.

Automatic behavior:

- `npm run art -- item continuation <work-item-id>` reads broker continuation
  context and then runs WGCF ART readiness against that context. The CLI output
  includes `wgcf_art_readiness` with the receipt id, outcome, findings, and
  recommendations.
- `npm run art -- item evidence-packet <work-item-id>` reuses the same
  continuation context root in the evidence packet and includes the same compact
  advisory `wgcf_art_readiness` receipt summary.
- `npm run art -- item complete <work-item-id> <payload.json>` first reads the
  broker continuation context, runs WGCF ART readiness with operation
  `complete`, and fails closed before dispatching the completion mutation when
  WGCF reports `mutation_allowed=false`.
- `npm run art -- item stale-open-close <work-item-id> <payload.json>` uses the
  same fail-closed WGCF readiness guard with operation `stale-open-close`.

Broker behavior:

- When `WGCF_ART_READINESS_MODE=required`, the OOS server reads broker
  continuation context, calls WGCF API `/v1/art/readiness`, and fails closed
  before OpenProject writes for `POST /v1/delivery-work-items/{id}/complete`
  and `POST /v1/delivery-work-items/{id}/stale-open-close`.
- The active `accepted-idea-delivery` dev-integration profile sets
  `WGCF_ART_READINESS_MODE=required` and points the broker to the
  `governance-control-fabric` dev-integration WGCF API service.
- A successful completion-style broker response includes `wgcf_art_readiness`
  when the server-side gate was active.

The blocker route is not wrapped by the same fail-closed guard because blocker
recording and clearing are the remediation path for WGCF readiness findings.
Use `npm run art -- item blocker <work-item-id> <payload.json>` to enter or
clear the blocker through OOS.

WGCF readiness must never mutate ART directly. If readiness blocks a mutation,
the operator must repair metadata, sync projection, record a blocker, route a
defect, or use the recommended OOS path shown in the `wgcf_art_readiness`
payload.

Broker guardrails now enforce that:

- `PI Objective`, `Task`, and `Milestone` work cannot exist without
  `Target PI`; `User story` work requires `Target PI` once executable, active,
  or PI-committed
- active `PI Objective` plan-apply items must include `PI Objective Type`,
  `Planned Business Value`, `Actual Business Value`, `Assignee`, and
  `Responsible` before the broker mutates OpenProject
- `Milestone` remains an `Epic`-level checkpoint only; it does not replace a
  `PI Objective` or a `Feature` leaf front
- PI-committed initiative scope must include at least one `PI Objective`
- PI-committed `Feature` work must keep at least one open `User story` or
  `Defect` child
- executable `User story` and `Task` creation or moves require a PI-committed
  parent
- backlog `Feature` work may keep `new` planned `User story` children only
  while they remain non-executable future decomposition
- active non-`Epic` work cannot stay uncommitted
- PI-committed non-`Epic` work must also carry non-backlog `Iteration`
- PI-committed work with `Target PI` must use an `Iteration` aligned to the
  same PI or an allowed `Program-wide / ...` label; stale prior-PI iteration
  labels are rejected before broker mutation
- generic create, update, and planning-repair paths do not set or clear
  `blocked`
- blocked status must be entered and cleared through the bounded blocker
  workflow
- clearing a blocker resumes only to `new`, `ready`, or `in-progress`

Broker PATCH-based ART writes now also use one bounded safe retry when
OpenProject rejects the request with a stale lock version. The broker refreshes
the live lock version once and replays the same PATCH intent once. If the
conflict persists, the broker still fails the request instead of hiding a
continuing race from the operator.

When that bounded replay touches ART closeout state, the broker also suppresses
identical duplicate write artifacts instead of appending them again. The normal
operator path should not create a second copy of the same system-demo entry,
inspect-and-adapt entry, or identical broker-authored work note just because a
safe retry or equivalent replay happened.

## Phase-To-Route And Gate Matrix

Use this as the broker-side view of the planning workflow:

| Phase | Main Broker Surface | Key Gates |
| --- | --- | --- |
| `consume` | `POST /v1/delivery-intake/decisions` (accept) | `consume-top-level-shell-only`, `consume-must-use-proposal-handoff` |
| `frame` | `POST /v1/delivery-work-items`, `POST /v1/delivery-work-items/{work_item_id}/update` | `backlog-feature-must-stay-umbrella-shaped`, `active-non-epic-must-not-stay-uncommitted` |
| `pi-plan` | `POST /v1/delivery-initiatives/{delivery_id}/governance`, `POST /v1/delivery-initiatives/{delivery_id}/plan/apply`, `POST /v1/delivery-work-items`, `POST /v1/delivery-work-items/{work_item_id}/update` | `pi-committed-initiative-must-have-pi-objective`, `target-pi-required-on-committed-leaf-types`, `committed-non-epic-must-carry-non-backlog-iteration`, `roadmap-version-must-match-target-pi-projection` |
| `elaborate` | `POST /v1/delivery-initiatives/{delivery_id}/plan/apply`, `POST /v1/delivery-work-items`, `POST /v1/delivery-work-items/{work_item_id}/move`, `POST /v1/delivery-work-items/bulk-update` | `story-and-task-parent-must-be-committed`, `target-pi-required-on-committed-leaf-types`, `committed-non-epic-must-carry-non-backlog-iteration`, `pi-committed-feature-must-have-open-leaf-child`, `backlog-feature-child-scope-must-stay-non-executable` |
| `execute` | `GET /v1/delivery-work-items/{work_item_id}/continuation-context`, `POST /v1/delivery-work-items/{work_item_id}/update` | `active-non-epic-must-not-stay-uncommitted`, `pi-committed-feature-must-have-open-leaf-child`, `execute-from-leaf-front` |
| `review-carryover` | `POST /v1/delivery-initiatives/{delivery_id}/pi-review`, `POST /v1/delivery-initiatives/{delivery_id}/plan/repair`, `POST /v1/delivery-initiatives/{delivery_id}/close`, `POST /v1/delivery-work-items/{work_item_id}/complete` | `pi-review-must-carry-review-outcome-and-actual-value`, `carryover-must-be-retargeted-or-decommitted` |

## Blocker Workflow

Use the bounded blocker workflow when the exact next committed ART step cannot
proceed.

- record the blocker on the affected work item:
  - `POST /v1/delivery-work-items/{work_item_id}/blocker`
  - `npm run art -- item blocker <work-item-id> <payload.json>`
- do not use generic create, update, or planning-repair to enter or clear
  `blocked`
- when the blocker is caused by a live system or workflow control bug, also
  open or update a real `Defect`
- when the exposure is broader than one blocked item, also open or update a
  `Risk`
- clear blockers only back to `new`, `ready`, or `in-progress`

When a new broker or ART-control defect is discovered during active work,
contain immediate drift first, then classify the defect before implementation:

- `immediate_blocker`: safe continuation is impossible because scoped quality
  remains unhealthy, the next mutation would corrupt state, evidence cannot be
  trusted, the broker/runtime path is down, or an open security/trust exposure
  exists.
- `deferred_defect`: containment restored safe continuation; record the defect
  or follow-up and continue the active committed front.
- `absorbed_same_slice_fix`: the defect shares the active slice's cause, owner,
  validation, review, and rollback boundary.
- `risk`: the exposure is broader than one work item or needs ROAM handling.

Do not turn every real broker defect into an immediate context switch after
containment. Fix immediately only for `immediate_blocker` cases or when the
operator explicitly approves absorbing the defect into the current Landing Unit.

Canonical gate ids:

- `blocked-status-must-use-blocker-workflow`
- `blocked-status-requires-bounded-blocker-record`
- `active-blocker-record-must-stay-on-blocked-item`
- `blocker-clear-must-use-active-resume-status`
- `exact-blocker-must-be-recorded-before-adjacent-mutation`

## PM² Initiative Review And Closing

Use one explicit initiative-review path for top-level `Epic` closeout:

1. primary Console adapter
   - `GET /v1/delivery-initiatives/{delivery_id}/closeout`
   - `POST /v1/delivery-initiatives/{delivery_id}/closeout/commands`
2. lower-level guided close path for recovery and contract verification
   - `GET /v1/delivery-initiatives/{delivery_id}/closeout-readiness`
   - `POST /v1/delivery-initiatives/{delivery_id}/close`
3. underlying primitive steps, when the guided workflow is the target under test
   - `POST /v1/delivery-initiatives/{delivery_id}/system-demo`
   - `POST /v1/delivery-initiatives/{delivery_id}/governance`
   - `POST /v1/delivery-initiatives/{delivery_id}/inspect-and-adapt`
   - `POST /v1/delivery-initiatives/{delivery_id}/governance`
4. retire the initiative only as a separate terminal path
   - `POST /v1/delivery-initiatives/{delivery_id}/governance`

Broker gates now enforce:

- `Closing` requires recorded system-demo evidence
- `Closing` requires a clean execution tree and clean descendant closeout state,
  including done-state narrative evidence
- unresolved dependency gates apply when the initiative or one of its
  descendants is the dependency target; an open downstream consumer that
  requires the initiative does not block the predecessor initiative from
  closing
- `done` requires `PM² Phase = Closing`
- `done` requires both system-demo and inspect-and-adapt evidence
- `done` requires final closeout readiness to stay clean
- `retired` is not a PM² phase
- `retired` is allowed only when all descendants are already `done` or `retired`
- the retirement transition clears the stored `PM² Phase` value

Use `GET /v1/delivery-initiatives/{delivery_id}/closeout-readiness` before the
final governance update. That read now distinguishes:

- initiative readiness to enter `Closing`
- final readiness to mark the initiative `done`
- terminal readiness to mark the initiative `retired`

The versioned closeout projection normalizes that readiness with the exact
Delivery package revision, prior OOS closeout events, and one next action. Its
command records operator acceptance and evidence before composing the guided
close. A typed downstream impact is only an outcome handoff; it does not claim
Workspace Intake, release, or Portfolio success.

For a new existing-product closeout, OOS reads the current Workspace Inventory
and requires one active product with the exact reviewed version and registered
responsible repository. An unavailable register stops acceptance; changed or
ambiguous registration requires a new review. Replaying an existing command
returns its retained outcome without rewriting history against newer records.
Workspace-entrant candidates must correlate to the exact closeout command ID;
the Console adapter supplies that correlation and candidate provenance from
the reviewed command, rather than asking users to invent references.

PI Objective continuation context includes
`target_item.pi_objective_review_outcome_options`, read from that objective's
native OpenProject form. Clients must use these configured choices and handle
an unavailable/empty list explicitly. The native PI review write remains the
authority and revalidates its allowed outcomes. Deploy this owner projection
before enabling the dependent Console selector.

## Supported API Families

### Preferred Local CLI

For normal local ART sessions on the active devint lane, prefer the broker CLI
instead of raw `kubectl exec ... node -e ...` commands:

- `npm run art -- bootstrap [--json]`
- `npm run art -- workflow-health [--json]`
- `npm run art -- initiative active-session <delivery-id> [--json]`
- `npm run art -- initiative evidence-packet <delivery-id> [--json]`
- `npm run art -- initiative review-pack <delivery-id> [--json]`
- `npm run art -- initiative execution-summary <delivery-id> [--json]`
- `npm run art -- initiative planning <delivery-id> [--json]`
- `npm run art -- initiative planning-repair <delivery-id> <payload.json>`
- `npm run art -- initiative closeout-readiness <delivery-id> [--json]`
- `npm run art -- initiative close <delivery-id> <payload.json>`
- `npm run art -- item continuation <work-item-id> [--json]`
- `npm run art -- item evidence-packet <work-item-id> [--json]`
- `npm run art -- item blocker <work-item-id> <payload.json>`
- `npm run art -- item complete <work-item-id> <payload.json>`
- `npm run art -- item stale-open-close <work-item-id> <payload.json>`
- `npm run art -- scaffold item-complete <work-item-id> <output.json> [repo-root...]`
- `npm run art -- scaffold initiative-close <delivery-id> <output.json> [repo-root...]`
- `npm run art -- draft operations`
- `npm run art -- draft create <operation> <target-id-or-dash> <output.json>`
- `npm run art -- draft show <draft.json>`
- `npm run art -- draft validate <draft.json>`
- `npm run art -- draft submit <draft.json>`
- `npm run art -- draft discard <draft.json> [reason]`
- `npm run art -- draft export <draft.json> <output.json>`
- `npm run art -- draft import <input.json> <output.json>`
- `npm run art -- wgcf draft <handshake.json> <output.json>`
- `npm run art -- review-packet draft <delivery-id> <output.json> <work-item-id...> [--repo-root <path>...]`
- `npm run art -- review-packet evidence-packet <packet.json>`
- `npm run art -- review-packet validate <packet.json>`
- `npm run art -- review-packet readiness <packet.json>`
- `npm run art -- review-packet finalize <packet.json>`
- `npm run art -- landing-unit status <packet.json>`
- `npm run art -- landing-unit dry-run <packet.json>`
- `npm run art -- landing-unit submit <packet.json>`
- `npm run art -- work preflight <work-item-id> [--decision <decision.json>]`
- `npm run art -- work start <work-item-id> [--decision <decision.json>]`
- `npm run art -- work status <work-item-id>`
- `npm run art -- work continue <work-item-id>`
- `npm run art -- work reconstruct <work-item-id>`
- `npm run art -- work recover <work-item-id> <recovery.json>`
- `npm run art -- work merge <work-item-id>`
- `npm run art -- work close <work-item-id>`
- `npm run art -- work --help`
- `npm run art -- projection status [--json]`
- `npm run art -- projection sync [--pi-names <names>] [--target-epic-id <id>] [--quality] [--force] [--dry-run]`
- `npm run art -- projection clear [reason]`
- `npm run art -- scratch status`
- `npm run art -- scratch cleanup [--archive-legacy] [--dry-run]`

The CLI keeps the operator surface broker-owned while hiding the pod-exec
mechanics that are still required by the active devint profile.

Read-heavy ART commands print compact operator summaries by default. Use
`--json` only when the complete broker response is needed. If a non-JSON
response is still large, the CLI writes the full response under `.art/outputs/`
and prints the path instead of pasting the whole payload.

### Resumable Source Delivery Lifecycle

For source-backed ART work, start from the work item rather than constructing a
lifecycle plan and rediscovering commands and paths:

1. Run `npm run art -- work preflight <work-item-id>`. This is non-mutating: it
   returns either `implementation-ready` or deterministic blockers without
   creating a session, branch, worktree, credential, or source resource.
2. Complete the generated Landing Unit decision and rerun the exact preflight
   command. Each blocker includes one authority, reason, and structured next
   action. The projection covers ART hierarchy, current architecture and
   supersession, Landing Unit, owner repo, base and branch, Agent identity and
   provider, validation and evidence expectations, human gates, context
   posture, and relevant repo cleanliness.
3. Run `npm run art -- work start <work-item-id> --decision <decision.json>`.
   Start uses the same evaluator and cannot create source resources when the
   configured path is blocked.
4. Run `npm run art -- work continue <work-item-id>` after each human-owned
   action. It performs only eligible mechanical reconciliation and stops at the
   next human gate. In an admitted Agent Gary profile, the same command prepares
   the exact Git author and publishes an eligible committed head to its bounded
   branch and pull request.
5. If status reports `architecture-reconstruction-required`, run the exact
   `work reconstruct` command. OOS proceeds only when source and evidence are
   pristine and retains a supersession receipt. If it reports
   `source-binding-reconstruction-required`, use the same command. OOS permits
   that repair only when the persisted base is unavailable in the current
   owner repo and no worktree, branch, pull request, or evidence activity
   exists; the durable command result records the previous and replacement
   owner/base binding. If it reports
   `architecture-recovery-required`, stop and reconcile the existing activity;
   the session cannot be rebound. Use the bounded recovery paths below only
   after proving the exact source state; recovery never claims completion.
   A producer Landing Unit attempt rename does not invalidate an active
   consumer when an unchanged applicable human gate still binds the same
   authority owner, authority work item, evidence contract, and blocked
   transition. Any change to those stable gate or handoff semantics still
   requires reconstruction or recovery.
6. Review the exact current PR head as the designated human reviewer. Status
   remains at `pull-request-review-required` when approval is missing, stale,
   dismissed, superseded by changes requested, or attached to another head.
   Only when the returned action is `source-merge-approval-required` run
   `npm run art -- work merge <work-item-id>`. The coordinator re-reads review
   history immediately before merge and merges only the exact approved open PR
   head already covered by its durable merge-ready Review Packet. The bounded
   merge uses the admitted human reviewer's repository-policy bypass so a
   single-human-reviewer ruleset cannot strand an otherwise eligible merge;
   Agent Gary never receives or exercises that bypass.
7. Use `npm run art -- work status <work-item-id>` for a non-mutating projection at
   any time, including after process restart or worktree relocation.
8. Run `npm run art -- work close <work-item-id>` only when finalized evidence
   exists and explicit ART closeout is intended.

Before accepting source work, inspect `configured_path.work_contract` in the
preflight result. `completion_narrative.blockers` names any ART description that
must be repaired before implementation, while `conformance.cases` is the
authoritative list of case ids and fidelity classes the Landing Unit must prove.
The same preflight reads the admitted evidence profile from the exact fetched
base and checks that it supplies the required source-evidence kinds and every
merge-ready architecture fidelity. A missing, invalid, mismatched, or incomplete
profile blocks before a session, worktree, branch, or source credential is
created; rerun preflight after the owner profile is repaired on the accepted
base.
The source executor resolves the repository location through the same current
admission reader used for source access. For pre-existing core repositories,
it supplies the exact provider coordinates from the reviewed identity
projection. Internally registered repositories use the current protected
source connection and private checkout. An admission failure blocks both routes.

For architecture v5 or v6, that configured-path request carries both merge-ready and
operating-ready conformance cases plus the required evidence kinds across the
authenticated source-executor boundary. The transport must preserve those
inputs; inspecting only the session would silently bypass the accepted-base
coverage gate and is therefore a protocol failure.
The same contract remains visible at top-level in active `work status` results,
so the Console and CLI do not need to reconstruct terminal obligations from
separate records.

When owner evidence reports `review-evidence-retry-required` or
`operating-evidence-retry-required`, repair the command's reported cause and
run `work continue` again. Each invocation performs at most one failed bounded
acquisition attempt and returns the retry action; it does not loop internally.
The next invocation reacquires the same source/profile identity. A passing
receipt remains replay-safe and immutable.

After the exact merge is recorded, **Verify Runtime Results** and the existing
Review Packet finalization actions use the authenticated work session and its
retained source evidence. An expired source write approval does not prevent
these actions. The Broker checks the exact merge and uses the existing
reviewed checkout. Each transition revalidates the current packet and next
action. Source preparation,
editing, and publication continue to require their approved source scope.

#### Merged-Session Recovery

Use `work recover` only after confirming that an open ART child has an active
session blocked by superseded architecture or invalid pre-merge source binding,
its exact PR is already merged, no durable or finalized Review Packet exists,
and no readiness receipt exists. The invalid-binding case may contain the
incomplete local-draft packet created before the out-of-order merge. Recovery
archives that draft with the session and still records pre-merge proof as
missing. This is not a substitute for the normal pre-merge review path.

1. Read `work status <work-item-id> --json` and retain its `session_id` and
   `session_revision`. Inspect the live PR URL, head commit, and merge commit
   from the source authority. Do not infer them from a work note.
2. Put the exact binding and a substantive reason in a local JSON file outside
   the tracked source worktree:

   ```json
   {
     "session_id": "work-session:delivery-892:example-unit",
     "session_revision": "2026-09-20T00:00:00.000Z",
     "reason": "Archive the merged session whose pre-merge review proof is missing.",
     "pull_request": {
       "url": "https://github.com/example/repo/pull/1",
       "head_commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
       "merge_commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
     }
   }
   ```

3. Run `npm run art -- work recover <work-item-id> <recovery.json>`. OOS
   rereads ART and the live PR, checks the exact session revision and caller,
   records a digest-bound recovery receipt, and archives the entire old session
   with its artifacts. A retry with the same decision returns that receipt.
4. Review the ART blocker separately. Recovery does not clear it, synthesize
   missing proof, close the child, or certify the historical merge. Before any
   successor session, classify the remaining work as exactly one of: a source
   change, a current operating-evidence refresh, superseded historical
   evidence, or ART-only completion. A source successor is allowed only when
   an exact source behavior and the files that must change are identified. If
   implementation is already merged and only current proof or ART completion
   remains, do not create a branch, worktree, credential, or pull request; use
   the existing evidence and completion routes instead. When a source change
   really remains, the fresh attempt follows normal work-start and pre-merge
   review controls, retains the same logical Landing Unit ID, uses a new branch
   and session generation, and retains the exact entries generated in
   `landing_unit.supersedes_recoveries`. The archived session generation and
   branch are terminal; the logical Landing Unit remains the stable delivery
   and rollback boundary.

#### Merged Session With Merge-Ready Evidence

Use the evidence-preserving form when `work status` reports
`architecture-superseded`, or when a reviewed source change is required to
repair operating evidence after the exact pull request is already merged. The
operating evidence may be explicitly invalid, or its acquisition may still be
required because an interrupted executor could not record a result. In both
cases the session must contain one durable `merge-ready` Review Packet bound to
that PR head, with no readiness receipt or finalized packet. An unchanged
operating-evidence profile does not require recovery: repair the reported live
or external cause and run `work continue` again. The bounded acquisition is
retried with the same source and profile identity. Its result may replace only
the prior failed rows for the exact operating-ready cases; merge-ready evidence
and already-passing operating evidence remain immutable, and only a fully
passing result can advance finalization. Evidence-preserving recovery remains
the path for a corrected architecture decision or a reviewed post-merge
verifier source repair without deleting, rewriting, or rebinding the earlier
merge-ready evidence.

1. Perform the same session-revision and live merged-PR checks as ordinary
   merged-session recovery.
2. Add `"mode": "archive-merged-evidence"` to the recovery JSON. Keep the
   exact `pull_request` binding and a substantive reason.
3. Run `npm run art -- work recover <work-item-id> <recovery.json>`. OOS verifies
   the packet's durable custody, content digest, covered scope, operator,
   branch, base, PR URL, and head commit before archiving the complete session.
   The recovery receipt records the preserved packet digest and custody URI.
4. Apply the remaining-work classification above before starting anything.
   Fresh operating proof can supersede stale historical evidence without a new
   source attempt. After that proof passes, stop and classify the remaining
   obligation again before any further source action. Only an identified source
   behavior and file delta permits a fresh attempt for the same logical Landing
   Unit under the current architecture. That attempt uses a new branch, a new
   session generation, and the complete `landing_unit.supersedes_recoveries`
   chain. The archived packet remains immutable audit evidence; it does not
   satisfy the replacement attempt or claim operating readiness. When source
   repair really is required, the successor branch must start from a reviewed
   base that contains the repair and its change record must cite the exact
   intervening maintenance PRs. The new attempt must repeat normal evidence,
   review, merge, and operating-readiness gates; recovery does not adopt
   unreviewed source.

The mode rejects draft or finalized packets, readiness receipts, custody or
digest mismatches, source-binding mismatches, and unmerged pull requests.

#### Verify an original merge with a separately reviewed verifier

When recorded verification fails, the Work Session can show the failed check
names and summaries for the exact source revision. Review these results before
running verification again. The existing evidence remains the authoritative
record for command details.

For an admitted pairing, the existing Work Session projects the original
merged pull request, the retained Review Packet digest, the reviewed verifier
revision, and the exact approved operating cases. Review these in the Console
and choose **Verify Runtime Results**. The command identifies the displayed
pairing by digest. The owner checks the current session and rejects a stale
pairing before requesting the executor.

The source executor verifies the retained PR head, original merged tree,
reviewed verifier bytes and the sealed rehearsal for the exact original merge.
Each approved case receives its own result, with the original source and the
reviewed evidence profile recorded separately. The merge-ready packet remains
available throughout acquisition. The existing finalization and closeout
procedure consumes the passing results. Missing or mismatched evidence blocks
the transition.

The initial reviewed pairing covers Broker PR #433 and verifier PR #435.
Other verification uses its existing reviewed source revision. Future pairings
require reviewed source and case bindings in the owner source.

#### Unmerged Architecture Recovery

Use this path only when `work status` reports `architecture-superseded`, the
old worktree is clean with a local commit, and live source inspection proves
there is no remote branch or PR. This archives coordination; it does not delete
the old worktree or branch, transfer its commits, or complete ART work.

1. Read `work status <work-item-id> --json`. Confirm pristine evidence, no
   readiness receipt or Review Packet, `source.changed_files: []`, equal
   non-null local branch and worktree heads, `remote_branch_head: null`, and
   `pull_request.state: missing`. Review the old local commit before recovery.
2. Put the exact session revision and local head in a JSON file outside the
   tracked worktree:

   ```json
   {
     "mode": "archive-unmerged",
     "session_id": "work-session:delivery-892:example-unit",
     "session_revision": "2026-09-20T00:00:00.000Z",
     "reason": "Archive the superseded local session while retaining its source for reconciliation.",
     "pull_request": null,
     "source": {
       "local_branch_head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
       "worktree_head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
     }
   }
   ```

3. Run `npm run art -- work recover <work-item-id> <recovery.json>`. OOS
   rechecks ART, current architecture, source cleanliness, the remote branch,
   and PR before archiving the old session with a digest-bound receipt. The
   old worktree remains in place. A repeat of the same decision returns the
   same receipt.
4. Review any ART blocker and start a fresh session with the current
   architecture, the **same logical Landing Unit ID**, a **new session
   generation**, and a **new branch**. Preserve the
   exact generated `landing_unit.supersedes_recoveries` entries in the accepted
   decision. OOS rejects reuse of the archived identity or branch and rejects a
   missing, partial, stale, or unrelated recovery binding. Reconcile needed
   source into the new branch deliberately; do not treat this recovery as
   source publication, readiness, review, or completion.

Every recovery archive is a terminal attempt boundary, not a reusable session
slot. `work start` derives the unsuperseded recovery heads for the covered ART
scope and places their receipt and session references into the next decision
draft. The operator keeps the logical Landing Unit ID and chooses a new branch;
OOS assigns the next session generation. `work status`, Review Packet
finalization, and `work close` fail closed when an attempt reuses a recovered
branch or omits the required supersession chain.

The persistent state is reconstructable coordination, not authority. It lives
under
`${XDG_STATE_HOME:-${HOME}/.local/state}/operator-orchestration-service/delivery-art/work`
unless `OOS_ART_WORK_STATE_ROOT` overrides it. State writes use atomic replace,
store no secrets or absolute worktree paths, and are keyed by Delivery
initiative plus Landing Unit with work-item aliases. ART, owner-repo Git, WGCF
artifacts, and Review Packets remain canonical.

`start` records one explicit Landing Unit decision, owner repo, branch plan,
base commit, rollback boundary, and architecture binding. For Architecture
Packet v3 through v6, applicable human gates are derived from the durable
packet on each status read and stop only the transition they declare. V1 and
v2 retain their existing Security merge-gate compatibility behavior. V3 start
prerequisites must close before source work begins, and close prerequisites
must close before ART closeout. Durable work-start is
evaluated before a source worktree is created. `continue` can reconstruct the
planned branch after a disposable worktree is removed. Every command returns
exactly one next action with a code, command, reason, and authority; ambiguity
blocks.

An unresolved ART dependency does not force a second source Landing Unit when
the current Architecture Packet proves that both items belong to the
same exact Landing Unit and declares their internal start order. Start still
fails before source preparation when the item has an explicit blocker, the
dependency points outside the covered unit, dependency identity is absent, or
ART and architecture ordering disagree.

Lifecycle gates read only the current status of each required Delivery work
item through a project-checked OpenProject read. The work-item evidence packet
remains a separate, fuller read for evidence inspection; it is not a status
polling path.

Architecture Packet validation and approval check declared work-item scope,
type, ownership, parentage, and dependency edges against the live ART projection even when the
captured ART digest matches. A digest match alone does not prove that a
hand-authored execution plan represents the ART graph. Later status or
description changes may change the digest without invalidating an otherwise
matching approved packet. Each work item retains its real parent when the
parent is covered by the plan. Items whose parent falls outside the covered
scope are roots in the plan.

An architecture-bound session is compared with the latest accepted
Architecture Packet projected on its Delivery Epic and resolved through WGCF.
An exact URI and digest match continues directly. When only the packet
reference changes, OOS compares a canonical projection of the active Landing
Unit: its exact scope and owner, execution plan, incoming evidence handoffs,
owner runtime boundary, conformance cases, and effective human gate. A gate's
authority and blocked transition remain binding, while changes to prerequisites
of that separate authority item do not invalidate unchanged source work. An
unrelated Landing Unit correction therefore does not strand valid work. OOS
projects `architecture-compatible-refresh-required`, and the normal
`work continue` transition serially replaces the session's packet and
work-start bindings with exact current durable evidence. The transition is
crash-resumable: a partial binding or stale Review Packet/readiness reference
projects the same refresh action on restart. Source state is preserved, while
the prior Review Packet and readiness projections are cleared so they must be
regenerated against the current binding. Any change to the active projection
stops in `architecture-superseded`.

OOS permits explicit reconstruction when Git, GitHub, evidence, Review
Packet, and readiness state show no source application or review activity.
Saved editor drafts are private retained source. OOS preserves older drafts
before retiring session resources, and blocks a rebuild while source apply or
recovery has an unresolved outcome. The successor is prepared with its exact
source and work-start evidence. One durable activation record switches the
covered work aliases to the successor. The original accepted rebuild command
can resume after an interruption before or after this switch. Architecture
bindings and retirement outcomes remain available after the old session is
removed. A changed active projection with source or review activity requires
an explicit recovery decision.

Before restoring a previous Broker or source-executor revision, finish pending
rebuilds. Prepared generations stay outside the previous revision's active
session view. Acknowledged drafts in active sessions remain in the common
on-disk format, so the previous revision can read them and newer code can
read any later saves when it returns. Retained predecessor drafts stay in
private custody across rollback and are available again under the newer
editor after its exact source revision is restored.

From the Console, choose **Resume Saved Rebuild** when the original pending
command is shown. After preparing the new source workspace, choose **Review
Previous Draft** in its editor. The private read binds the original caller,
operator, and covered work to the new session. **Check and Recover Files**
copies compatible text into local editor buffers. Saving requires the current
source baseline and normal owner validation. If a file has changed or the
repository differs, inspect the retained text and reconcile it against current
source. The old draft grants no authorization or acceptance for the successor.

Superseded Architecture Packets remain immutable evidence. Dependency reads
therefore recheck their schema, canonical content, digest, custody, reference
binding, and common artifact semantics without retroactively applying a later
architecture-only semantic rule. The current packet itself is always fully
validated. New work-start authoring and evaluation additionally require the
exact current ART-projected packet reference, so historical-read compatibility
cannot authorize new work from superseded design.

For the pre-merge evidence gate, `work continue` runs the owner repository's
admitted evidence profile through the authenticated source executor. The
profile comes from the owner repository's exact recorded base commit, not the
unreviewed candidate worktree. Commands use executable-plus-argument arrays
without a shell and run against the exact clean pushed base and head recorded
by the work session. Configured-path preflight checks that base profile against
the Landing Unit's merge-ready cases only. Operating-ready cases stay visible
in the work contract but are checked later against the reviewed and merged
source revision that is allowed to introduce its own verification-only
verifier.

If the exact base profile is missing, malformed, schema-invalid, or incomplete,
configured-path preflight may select only the nearest exact ancestor revision
whose reviewed profile satisfies the same merge-ready cases and evidence
kinds. The source executor records that ancestor revision and uses its bounded
commands for the repair attempt. Before any command runs, the candidate profile
must itself satisfy the current schema and coverage contract. This is a
profile-self-repair boundary, not a general fallback: it walks only Git
ancestors of the recorded base, never executes candidate commands, and never
applies to post-merge operating evidence. If no qualifying reviewed ancestor
exists, work start remains blocked.

A `matching-fidelity` command runs only when it binds at least one requested
conformance case. Capability-specific commands must declare exact
`conformance_case_ids`; an unrelated command with the same fidelity is neither
executed nor accepted as coverage. Commands with `conformance_binding: none`
remain unconditional repository checks. After the exact pull-request head has
passed review and merged through `work merge`, operating-evidence acquisition
may read the evidence profile from that accepted source revision so a newly
landed verifier can prove its own operating cases without a preparatory
maintenance landing or replacement ART child.

Owner profiles must also provide unconditional `tests` and `validations`
commands for source-backed work that does not require an Architecture Packet.
Matching-fidelity commands cannot satisfy that baseline when no conformance
case applies.

Ordinary source work may have no projected Architecture Packet. The composed
work-session reader maps only the native explicit absent-reference result to
that empty state. Missing records, denied access, unavailable dependencies and
invalid or unready current packets remain blockers. A required architecture
binding still needs its exact current durable packet; absence grants no waiver.

`runtime_and_live` commands are verification-only. The source executor marks
only those commands with `OOS_DELIVERY_ART_EVIDENCE_EXECUTION=true`, binds the
acquisition and command identifiers, sets
`OOS_DELIVERY_ART_EVIDENCE_MODE=verification-only`, and forces local Delivery
ART mutation admission off. Owner profiles must invoke explicit readback or
verification actions; commissioning, deployment, restart, activation,
rollback, cleanup, and other mutating actions are not evidence commands.
Generic `CI` state is not evidence-execution identity and must not select live
runtime behavior inside code shared with tests.

An owner repository's first evidence-profile landing is a controlled
bootstrap. It completes through the already-active reviewed evidence path; the
new automated path must not be activated for that repository until the profile
is present on its accepted base. A repository with no qualifying reviewed
base-or-ancestor profile fails closed and must not fall back to
candidate-worktree policy. Runtime activation therefore requires an explicit
inventory check that every admitted source-work owner has either a base-owned
profile or a recorded non-activation posture.

The executor returns a typed receipt with provider identity, start and finish
times, profile and source bindings, semantic result digests, and a receipt
digest. OOS verifies that receipt and projects `changed_surfaces`, `tests`,
`validations`, `acceptance_mapping`, `runtime_and_live`, and
`security_and_trust` into the schema-v2 Review Packet evidence shape. A retry
reuses the same deterministic acquisition identity. Failed, incomplete,
stale, unavailable, source-mutating, or conflicting results remain at one
resumable `work continue` action and cannot create merge-ready evidence.
Before replying, the host source executor stores each completed acquisition
result as an operator-private, digest-bound record. If the requesting OOS
controller is replaced after execution, the next session-bound retry replays
that exact result instead of rerunning the owner commands. Incomplete commands
have no replayable record and run again normally after recovery.

Do not hand-author machine test or validation results in the evidence file.
Operator-authored exceptions remain explicit judgments and must carry valid
authority and expiry data before reconciliation can continue. After source
merge, architecture v5 or v6 makes `work continue` acquire the exact Landing Unit's
owned `operating-ready` cases as a first-class transition before finalization.
The phase-scoped evidence projection preserves merge-ready rows unchanged and
appends separately identified operating evidence. V1 through v4 retain their
historical behavior. Finalization authoring extends the durable merge-ready
packet and fails if earlier evidence or acceptance mappings were removed or
rewritten.

`status` never mutates. `continue` is idempotent and may draft or persist an
already authorized artifact, evaluate readiness, or finalize durable evidence.
It stops for architecture decisions, source implementation, evidence repair,
pull-request creation or review, source merge, exception acceptance, and ART
closeout. Under architecture v5 or v6, deterministic post-merge operating-evidence
acquisition runs before the finalization draft. A v3 through v6 human gate
blocks implementation, source merge, runtime activation, or operating readiness
only when the packet assigns that exact transition to the current Landing Unit.
Runtime-activation and
operating-readiness gates additionally require an applicable
`operating-ready` conformance target; they do not hold a `merge-ready` source
Landing Unit open for a later system activation. `work merge` is the explicit
merge action after human approval: it rechecks the session revision, durable
merge-ready packet, Security gates, PR URL, base, head, designated reviewer,
latest decisive review state, and reviewed commit before invoking the finite
source-executor action. A direct GitHub merge is
a recovery or break-glass path; a resumed session reports the observed merged
state and does not claim that the normal ordered merge action ran.

### Agent Gary Source Identity

The admitted `accepted-idea-delivery` profile can consume a short-lived Agent
Gary GitHub App credential projected by Platform Engineering. OOS rereads the
credential under the Platform-owned projection lock for every provider action
and accepts it only when it matches the exact Agent identity, repository,
Landing Unit, branch, fetched base, human reviewer, and expiry recorded by the
work session.

The admitted set is exactly the eleven active governed owner repositories in
the pinned Workspace Governance inventory. It includes Context Governance
Gateway and the active OpenClaw owner repositories; proposed, retired,
external, and unclassified repositories remain excluded. Each work session
still receives only one repository token. The merged Platform definition,
exact inventory revision, provider repository ids, and Security scope decision
are pinned in
`contracts/delivery-art-work-session/agent-source-identity.json`; provider
installation scope alone does not authorize an OOS session.

Configured-path preflight validates that exact projection before reading the
owner checkout or creating a decision, branch, worktree, session, or source
resource. An unadmitted owner, stale or inactive inventory authority, changed
repository set, or unavailable projection returns one Platform-owned repair
action. `work continue` repeats the same owner-admission check before it may
reconstruct source state, so a previously valid session fails closed if the
projection changes.

`work status` exposes only a safe identity projection and one of
`credential-required`, `author-setup-required`, `ready`, `suspended`, or
`invalid`. It never exposes the token. `work continue` may configure the exact
Agent Git author, push the exact committed head without force, create or reuse
its bound pull request, and request review from `mfshaf7`. Agent Gary cannot
approve or merge. `work merge` verifies that the active GitHub CLI identity is
the admitted human reviewer and that this reviewer approved the exact current
head before invoking the existing exact-head merge boundary. Only then does the
executor use that human identity's configured repository-policy bypass; the
exact-head, approval, check, and durable Review Packet gates remain mandatory.

When a pull request must include a newer protected `main`, bring the current
owner history into the existing source branch with a Gary-authored merge
commit. Continue the same work session. The publisher verifies the exact
protected branch through the repository-scoped provider before excluding its
inherited commits from the Gary author check. The protected commit must
descend from the session's recorded base and be an ancestor of the new head.
The session base and source approval stay bound to the original work.
Run the required checks and review the updated pull-request head again
before merging.

Credentials, private keys, and provider authorization headers are excluded
from work-session state, logs, command results, and Review Packets. After a
restart, missing, expired, rotated, revoked, suspended, or mismatched projected
credentials fail closed. The normal Console source-authorization and recovery
procedure is owned by the [Platform Operation Adapter](platform-operation-adapter.md#source-authorization-through-the-console):
prepare canonical scope before a session exists, explicitly approve issue and
bounded renewal/terminal revocation, then pass `command.source_intent_ref` to
the real start. OOS retains that reference on the actual session and checks
the owner's rotation window and live approval before normal source effects.
The engineering-only Platform identity operator procedure remains recovery,
not a hidden prerequisite for completing the normal Console path. These new
controls still require exact-source Security acceptance and coherent activation;
their presence in source is not live Console qualification.

Owner-repo maintenance outside an accepted ART initiative uses the same source
identity adapter without inventing an ART item. After Platform projects the
exact Landing Unit credential, use `npm run source -- maintenance prepare ...`
before committing and `npm run source -- maintenance publish ...` after local
validation. Both commands derive the protected credential slot internally,
verify the exact repository, branch, base, provider scope, and Agent Gary
identity, and reject ambient human credential fallback. Operators must not
locate credential files or invoke `git push` or `gh pr create` manually.

Lifecycle source inspection reads the exact recorded
`refs/remotes/origin/<Landing Unit branch>` bookmark. The native Gary publisher
records it only after checking the actual provider head. This also supports
the trusted bootstrap's main-only clone, where Git's `@{u}` cannot map a later
review branch. Wrong, absent or stale branch refs remain unpushed; clean-tree,
recorded base/branch, provider PR head and exact human review checks remain.
Do not republish a successful source operation merely to repair its display,
or change an independent repository's fetch configuration as a workaround.
The command read can show the provider-confirmed pull request while owner
checks continue. If GitHub reports the branch is behind, the merge action
requires an updated branch and the checks and review for its new head.

During a Work Session rebuild, replace source access after the original Platform
operation confirms closure. The Broker projects the current scope and the
previous request from the rebuild journal. Approve replacement access in the
Console before preparing its workspace. A compatible plan refresh retains valid
same-session access. When that approval has expired, close it before preparing
replacement access for the current recorded plan.

For an already active promoted organization owner, use that same maintenance
path after Platform admits its current canonical Inventory/provider binding.
Supply the existing managed canonical record reader to each OOS maintenance
command using `OOS_RECORD_AUTHORITY_FRESHNESS_REQUIRED=true` and
`OOS_WORKSPACE_INVENTORY_AUTHORITY_ROOT=<managed-current-WG-record-root>`.
This must be the existing freshness-checked record authority, not a primary
checkout or caller-authored inventory. Missing, stale or ineligible authority
denies. The exact provider repository must match the Git origin, which is
checked again after preflight. A repository name or organization URL is not
admission. The two existing selected installations and token permissions stay
unchanged. Commissioning and immutable legacy recovery do not admit new owners.
This engineering maintenance repairs owner controls; normal app work still uses
the actual Console/OOS source intent and work session. Gary remains committer,
pusher and PR author; the delegated human reviews/merges and retires resources.

Workflow-file maintenance additionally requires the operator's separate Gary
Workflows grant and Platform `deliver --purpose workflow-maintenance
--approval-ref <operator-approval-ref>`. Pass the same two arguments on each
maintenance command. The private projection must match that exact purpose and
approval as well as the existing repository, Landing Unit, branch and base.
Ordinary work-session and realization consumers do not opt in and reject this
projection. Normal tokens keep their original permissions. Revoke the exact
maintenance credential after publication; do not repurpose it for app/model
work or use a human token to bypass a missing grant. The explicit purpose is an
engineering CI-edit boundary, not a universal requirement for every project.

Before operating-readiness issuance or immutable Review Packet finalization,
OOS generates and validates every covered work item's completion payload using
the same completion-evidence rules used by landing-unit status and submit. All
deterministic formatting issues are returned together while the packet remains
repairable.

The implemented work-session resource retirement capability uses the same
`work close` command to retire resources whose manifest proves they were
session-created. The Workspace Governance contract records the original ART
activation as historical evidence. Each installation uses the reviewed
capability manifest, so its work packages do not need those historical items. The controller verifies durable
ART closeout first, records explicit close intent, persists the cleanup plan,
and then processes the owned worktree, local branch, remote branch, and any
allowlisted managed session state in that order.

Landing Unit closeout does not imply that its PI Objective or initiative Epic
is complete. After bounded item and eligible parent closeout, OOS rereads every
ancestor, reports each as closed, ready for closeout, or retained, and then
reads initiative closeout readiness. The returned next action either identifies
remaining initiative work, directs the operator to satisfy closeout gates, or
starts the separate guided initiative closeout. Resource cleanup receipts stay
immutable; replay recomputes this follow-up from current ART truth.
When a session has a retained source intent, reopen that session to check its
original Platform operation. Only Platform can confirm that access ended.
A Git cleanup receipt alone gives no assurance about access closure.

Use `work status` to inspect a completed item. A single saved result appears as
`cleanup_receipt`. Multiple results appear as `cleanup_history` in timestamp
order, with each original session ID, work group, time and outcome. History
cannot supply a target for a command or grant access. Readable finalized
reviews remain visible when another review is unavailable. Treat a partial
review as incomplete. An invalid receipt index requires reconciliation.
Keep the receipt files, command records and original caller identity intact.

Before retirement planning, the OOS source adapter establishes a canonical
cleanup execution boundary. If `work close` was started inside its managed
linked worktree, the close process relocates to the canonical OOS checkout
before the unchanged current-process, ownership, path, head, dirty-state, and
merge guards evaluate deletion. A failed relocation enters `cleanup-blocked`
and remains retryable; the workflow never weakens the guard or requires a
second canonical-checkout command as its normal path.

Delivery reports pre-existing, ambiguous and policy or operator retained
resources as retained. A branch is eligible for removal on the remote only
when the publication result binds its creation to this session and pull
request. An empty remote lookup before work begins cannot prove creation.
Ignored files, dirty or locked worktrees, unsafe paths, failed inspection and
conflicting merge or ownership evidence block cleanup.

For a blocked session, check the reported resource and retry the original
`work close` after resolving the cause. The executor records a private attempt
before each removal in the existing owner evidence directory. The broker
does the same for managed state in the work state directory. Preserve those
records on recovery. A retry verifies absence, skips completed outcomes and
leaves a present resource with a previous attempt untouched, even if the
head still matches. Verify any such resource separately before trying to
finish the original cleanup. Never clear an attempt to force a retry.

If persistence stops after the last removal, retry close to finish saving
the original terminal evidence and retiring the session. A saved receipt
with active coordination still present needs this final step. Preserve
conflicting evidence and check its session, generation and digest.

Local branch cleanup accepts two landed-source proofs. An ancestry-preserving
merge keeps the direct `merge-base --is-ancestor` proof. A squash merge must
instead bind the exact reviewed PR head and a single-parent merge commit that
is present on the recorded base, then produce the exact same binary Git diff
as the reviewed branch change. Missing, additional, or rewritten landed
changes fail closed. The resource manifest refreshes its expected local-branch
head from reviewed PR truth before recording either eligibility or a blocker.

The terminal cleanup receipt is retained under the external work-session state
root before the active session and alias index are removed. An unambiguous
repeat returns the same receipt. Several saved sessions for the same item
require inspection and cannot be chosen by order. ART records, Git history, WGCF and
Security evidence, Review Packets, cleanup receipts, Docker resources, and
unrelated historical residue are outside the deletion boundary.

Before `work close` submits any ART mutation, landing-unit planning verifies
the target's machine-readable blocker state, required execution fields,
recursive descendant state, completion narrative, and live `done` transition.
Dry-run reports the concrete failed prerequisite before any OpenProject write.
Parent stale-open closure is planned only when that parent is itself covered by
the same finalized Review Packet and passes the same preflight except for the
covered descendants that the landing unit is about to close. An uncovered
parent remains open even when the covered child is its last open child.

Resource retirement remains human-gated by the capability contract's exact
activation reference. `work close` verifies that reference from authoritative
ART state before retirement; without it, closeout keeps the pre-retirement
behavior and must not be represented as cleanup evidence.

Git and GitHub are inspected as source truth. Until merge readiness becomes
durable, the local checkout must remain on the plan branch, clean, committed,
and pushed; an open non-draft PR must bind
the exact local head before merge-readiness can advance. The controller is
then bound to the durable merge-ready packet until its exact merge is proven;
later checkout changes do not rewrite that durable source truth. The controller
is adapter-independent so a future Temporal adapter can drive the same state
machine without changing these gates.

The plan-file commands remain recovery and contract-verification surfaces:

- `npm run art -- lifecycle status <plan.json>`
- `npm run art -- lifecycle reconcile <plan.json>`

They are not the normal operator path and must not be used to recreate
worktree-local canonical state.

### 90 Percent Optimization Surfaces

The #650 optimized read path is now part of the supported local CLI for compact
session and evidence reads. Operators should use the packet reads immediately
to avoid repeated full-tree and full-packet rereads.

The landing-unit closeout path is:

1. finalize the Review Packet after source evidence is real
2. inspect live coverage:
   - `npm run art -- landing-unit status .art/review-packets/<name>.json`
3. prove the mutation sequence without writing:
   - `npm run art -- landing-unit dry-run .art/review-packets/<name>.json`
4. submit the landing unit:
   - `npm run art -- landing-unit submit .art/review-packets/<name>.json`

The normal Console `Close Landing Unit` action invokes the same application
service through the selected work-item alias. The alias does not narrow the
scope: OOS closes every item named by the finalized Review Packet, reports the
full covered scope and per-item result, and retains the session for retry if any
completion fails. Resource cleanup is terminal-only and cannot start after a
partial Landing Unit closeout.

`submit` completes still-open covered children using payloads derived from the
finalized Review Packet, refreshes parent evidence after child completion, and
then closes eligible stale-open parent Features when the packet covers all open
child scope. If the packet also names that parent Feature, status and dry-run
show it as `parent_closeout_after_children` instead of planning a direct parent
completion. Nested parent closeouts run deepest-first. It returns child
completion receipts, parent closeout receipts, and the projection checkpoint
state so operators do not need to re-read every child and parent manually.

`status` and `dry-run` return `generated_payload_preflight`. This preflight is
the local contract check for the exact child-completion and parent-closeout
payloads that `submit` would send to the broker. If it is invalid,
`ready_to_submit=false`; fix the Review Packet evidence before retrying submit
instead of relying on the live broker mutation to discover formatting drift.

For oversized ART or validation output, the CLI defaults to CGG packet
projection. Operator-visible output keeps the `.art/outputs` artifact path and
adds `cgg_packet_ref` with packet, receipt, manifest, digest, and
admission-decision metadata. Oversized `--json` output is suppressed into the
artifact plus packet reference instead of raw-printing. Projection sync
subprocess stdout/stderr is captured into `.art/outputs` and packetized instead
of being streamed raw. Use
`ART_CGG_PACKETING=off` only for explicit local debugging, and use
`ART_CGG_PACKETING=required` when the command must fail closed if CGG projection
is unavailable.

### Lifecycle Context Projection

The Console and other admitted application callers request bounded work-session
context through:

`POST /v1/delivery-work-items/{work_item_id}/work-session/context`

Use `mode: packet` for the normal path. Supply a unique `request_id`, the
current execution identifier, the lifecycle operation being assisted, and a
token budget. OOS derives ART, repository, validation, and runtime inputs from
the active work session and sends them to the dedicated CGG lifecycle endpoint.
The caller must use the same authenticated caller and accountable operator
binding as the session.

If packet projection is unavailable or rejected, stop and repair the CGG path
or the source binding. OOS records the denial and does not downgrade. Use
`mode: raw-fallback` only as an explicit local recovery decision with a
substantive `fallback_reason`; this mode increments the retained fallback count
and does not create packet or redaction receipts. Neither mode advances the work
session or changes its legal next action.

Normal session reads expose only the safe context posture: whether the path is
commissioned, the packet-default mode, the latest binding, and cumulative
packet, fallback, and denial measurements. Packet content and raw fallback
content are never stored in work-session state. Runtime availability remains
off until Security and Platform commission the dedicated endpoint and
caller-secret projection.

### Bounded Source Realization

For manual editing, VS Code text-file/folder import and amendments of a model
proposal, follow [Operator source editing](operator-source-editing.md). These
use the same retained draft and separate exact-digest acceptance path below.

Normal source realization is a Console-driven staged operation on the active
Delivery work session. It is not a chat instruction and does not grant the
model repository or shell access.

1. Read the work session and realization status. Start only when the work
   session reports `source-work-required`, its exact base is clean, and Agent
   Gary is ready.
2. Submit the bounded implementation objective to the realization `start`
   endpoint. OOS captures repository context through the isolated executor and
   admits it through CGG before invoking the commissioned governed-model
   profile.
3. Review the returned paths, actions, commit message, and exact change-set
   digest. Generated file contents remain in private OOS custody rather than in
   the public projection.
4. Accept that exact digest through `continue`, or cancel the draft with a
   substantive reason. Acceptance is the only transition that may apply source.
5. After `source-created`, continue the ordinary work session. OOS validates,
   publishes, obtains exact-head human review and any declared Security gate,
   merges, records evidence, closes ART, and cleans resources through the
   existing lifecycle.

For a terminal cancellation or model/provider failure, a new `start` request
must bind `retry_of` to the immediately preceding request. For
`apply-unknown`, use only the realization `recover` endpoint; do not edit the
worktree or generate another draft. Recovery replays the same accepted action
and reconciles its durable receipt or exact digest-bound Git commit.

If generation was interrupted while only `accepted` was persisted, explicitly
cancel that unapplied attempt with its current revision and a substantive
reason, then submit a linked retry. Cancellation acquires the same owner lock
as generation, so it cannot race an active model call. Once applying has begun,
cancel remains forbidden and exact-action recovery is the only supported path.

Stop and repair the authoritative dependency when the API reports source drift,
unsafe context, an invalid model binding, missing Security or Platform
commissioning, identity mismatch, or an unavailable source executor. Never use
manual file edits, a raw model prompt, a shared credential, or a merge bypass to
turn a failed realization into apparent completion.

The implementation remains unavailable in normal operation until the exact
Security review and Platform activation for `source-realization-v1` are both
present. A merged OOS source change alone is not commissioning evidence.

The scaffold commands are local helpers on the same entrypoint. They generate
editable closeout payloads from repo state so operators do not have to hand-build
every JSON body for item completion or initiative closeout. When multiple repo
roots are supplied, the scaffold links them together into one closeout packet by
including changed surfaces, branch/head references, and changed change-record
paths across those repos.

Use the blocker workflow when the exact next committed ART step cannot proceed.
Do not use generic update to move work into or out of `blocked`.

### Mutation Drafts And Review Packets

Do not create long-lived ART write payloads by hand under `.tmp/`.

Use the managed draft workflow instead:

1. create the draft:
   - `npm run art -- draft operations`
   - `npm run art -- draft create <operation> <target-id-or-dash> .art/drafts/<name>.json`
2. edit only the generated draft payload
3. validate the draft:
   - `npm run art -- draft validate .art/drafts/<name>.json`
4. submit through the broker route locked into the draft:
   - `npm run art -- draft submit .art/drafts/<name>.json`
5. discard obsolete drafts instead of leaving ambiguous files behind:
   - `npm run art -- draft discard .art/drafts/<name>.json "replaced by newer draft"`

When WGCF provides a readiness receipt, blocker recommendation, closeout draft
hint, or Review Packet ref, import it through the WGCF handoff adapter instead
of copying its recommendation into a raw payload:

1. store the WGCF handoff as a reference-only JSON file
2. import it into a managed draft:
   - `npm run art -- wgcf draft .art/wgcf/<name>.json .art/drafts/<name>.json`
3. validate and submit only through the normal OOS draft commands

WGCF-sourced drafts must keep `source_authority = recommendation_only`,
`mutation_authority = operator-orchestration-service`, and
`direct_mutation_allowed = false`. Direct ART mutation endpoints reject
WGCF-class callers.

The draft validation fails or warns when:

- the operation is unsupported
- the route has been changed away from the expected broker route
- the route points outside `/v1/...`
- the route or payload tries to use raw OpenProject paths
- the draft was discarded
- payload evidence still points at `.tmp/`
- placeholders remain in the payload
- bulk-update description changes that include completion sections fail the
  same completion-evidence formatting checks used by the submit route

The direct Review Packet draft procedure below is schema-v1 compatibility for
existing packets. Do not start new source-backed work with it; use the
resumable lifecycle path above. To finish or migrate an existing schema-v1
packet:

1. create the packet from current repo state:
   - `npm run art -- review-packet draft <delivery-id> .art/review-packets/<name>.json <work-item-id...> --repo-root <source-repo>`
   - use exactly one `--repo-root`; split every additional owner repo into its
     own Review Packet and Landing Unit
   - broker-local `.art/drafts`, `.art/payloads`, `.art/outputs`,
     `.art/review-packets`, `.art/archive`, `.tmp`, and platform-drill scratch
     paths are excluded from source evidence
2. fill the pre-merge landing-unit evidence while the PR is still open:
   - `landing_unit.evidence_kind` = `open_pr`
   - `landing_unit.pr_url`
   - `landing_unit.rollback_boundary`
   - `evidence.changed_surfaces`
   - `evidence.test_results`
   - `evidence.validations`
   - `completion_mapping`
3. validate the packet shape:
   - `npm run art -- review-packet validate .art/review-packets/<name>.json`
4. run the pre-merge landing readiness gate before merging:
   - `npm run art -- review-packet readiness .art/review-packets/<name>.json`
5. merge only after readiness passes, then update durable source evidence:
   - `landing_unit.evidence_kind` = `merged_pr`
   - `landing_unit.merge_commit`
6. finalize only after source evidence or approved non-source evidence is real:
   - `npm run art -- review-packet finalize .art/review-packets/<name>.json`
7. use the finalized packet digest in ART completion evidence.

The readiness gate is the pre-merge item-completeness control. It fails closed
when the packet still has placeholders, missing open PR evidence, no item-level
completion mapping, unexplained changed surfaces, missing test or validation
evidence, empty repo changed-file evidence, more than one owner repo, an
unclear rollback boundary, or stale source binding. The CLI proves the exact
clean local head, pushed remote branch, and live open GitHub PR head before it
reports ready.
Do not merge and plan to "patch the packet later" when readiness fails; fix the
same PR or explicitly split the landing unit before merge.

`validate` and `finalize` also print compact operator summaries by default so
the normal closeout path does not paste the full evidence packet into chat. Use
`--json` only when you need the complete broker response; the full durable
packet remains in `.art/review-packets/<name>.json`.

Final Review Packet validation fails closed when durable evidence is missing,
when placeholders remain, or when the packet references `.tmp/` scratch payloads
as evidence. `.tmp/` payloads are legacy unmanaged scratch. They can be inspected
with:

- `npm run art -- scratch status`

Archive legacy scratch only after durable evidence is confirmed:

- dry-run:
  - `npm run art -- scratch cleanup --dry-run`
- archive:
  - `npm run art -- scratch cleanup --archive-legacy`

#### Governed Work-Start And Review Packet Custody

The work-session coordinator is the normal operator path over schema-v2 custody.
Use the direct commands in this section only for bounded diagnosis, recovery,
or contract verification of artifacts produced against the pinned Delivery ART
bundle. Do not hand-convert a schema-v1 Review Packet or copy a digest from
operator notes.

The Technical Plan editor reads source facts using the existing bound
operator and managed source executor. The broker verifies the selected items
belong to the Delivery initiative and limits repository reads to their
recorded owners. Default branch reads pin remote commits without changing a
checkout. Activation and authorization document reads use exact committed
files already available from the managed checkout. They return the activation
setting or the document link and SHA-256, respectively. The original file
is not returned. Prior authorization references are drawn from the same
initiative's accepted plan. These reads do not decide approval or modify
ART, source, or artifact custody.

An operator-approved architecture packet remains a local candidate until the
architecture persistence command succeeds. It is valid input to that command,
but it cannot satisfy a work-start architecture dependency until WGCF returns
durable artifact custody. OOS validates each command's transformed candidate
before registry submission so an invalid readiness or chronology projection
cannot become durable evidence.

The normal Console authoring path begins with
`POST /v1/delivery-art/architecture-packets/draft`. The Console sends only the
editable schema-v6 design, conformance plan, covered work-item ids, pinned
repository revisions, and either a draft or explicit operator decision. Its
server supplies its caller-specific OOS credential plus `x-oos-operator-id`.
OOS accepts that pair only when it matches the configured caller-to-operator
binding. OOS—not browser code—then captures the fresh ART digest, resolves the
exact current supersession reference, and derives the artifact id, decision
authority and time, local custody, scope fingerprint, and content digest.

The draft route performs no WGCF or OpenProject write. A `draft` decision keeps
`decided_by` and `decided_at` null. An explicit `architecture-ready` decision
binds those fields to the configured operator and server time. Validate the
returned candidate without editing server-authored fields, then submit that
exact approved candidate to the persistence route. Stale ART, wrong owner or
dependency topology, unbound caller/operator identity, client-supplied
authority fields, and invalid conformance all fail closed.

Architecture Packet v6 is the active authoring and new-work shape. Workspace
Governance activation records the completed OOS, WGCF, Security, and session
inventory gates. Versions 1 through 4 remain readable as immutable historical
evidence, but they cannot be persisted as a replacement or authorize a new
session. An existing session may continue against its exact historical packet
while that packet remains current and material ART semantics remain unchanged.

OOS validates the v6 source-activation chain from the exact pinned Workspace
Governance bundle. V6 requires every runtime-activation gate to cite
the exact owner repo, revision, path, field, observed value, and source posture;
the evidence revision must equal that owner's pinned source-snapshot commit.
When a source change is required, it binds a separate owner-repo Landing Unit
between the human authority and commissioning. The coordinated activation is
recorded in Workspace Governance; v1-v5 packets remain immutable historical
evidence and cannot authorize new work.

Before replacing a historical current pointer, author a v6 packet that
explicitly supersedes the exact historical URI and digest. OOS inventories the
active work-session store and blocks the cutover while any session remains
bound to that packet. Finish or deliberately recover those sessions first; do
not rewrite their historical packet or bypass the inventory.

Architecture persistence is for material delivery-design changes: covered
scope, owner boundaries, Landing Unit decomposition, dependency order, gates,
protocol, conformance, or the approved decision. Repository commits, evidence
profile maintenance, timestamps, and execution retry or recovery state belong
to work-start, Review Packet, and recovery evidence. They do not justify a new
Architecture Packet. OOS accepts exact idempotent replay, rejects a replacement
whose architecture decision is unchanged, and treats an already persisted
source-only replacement as semantically current for active-session comparison.

The equivalent lower-level command sequence is:

1. validate the local candidate:
   - `npm run art -- artifact validate <artifact.json>`
2. persist an approved architecture decision when architecture is required:
   - `npm run art -- architecture persist <architecture.json>`
3. evaluate work-start from its current scoped ART snapshot:
   - `npm run art -- work-start evaluate <work-start.json>`
4. mark a schema-v2 Review Packet merge-ready before source merge:
   - `npm run art -- review-packet readiness <packet.json>`
5. after merge evidence is real, prepare the finalization subject:
   - `npm run art -- review-packet prepare-finalization <packet.json>`
6. ask WGCF to issue the immutable operating-readiness receipt:
   - `npm run art -- review-packet operating-readiness <packet.json> <receipt.json>`
7. finalize with that exact receipt:
   - `npm run art -- review-packet finalize <packet.json> --readiness-receipt <receipt.json>`

When a recorded Technical Plan defines the selected source work, **Prepare
Session** reads that plan from durable custody and proposes its exact work
group. Review the branch and rollback boundary, then use the existing source
access approval and start steps. The broker verifies that the approved plan
digest, complete work group and owner repository still match before it
prepares access or starts the session. If the plan changes, reload and review
the current decision. Existing file-backed decision callers still use their
verified repository artifact location.

For a schema-v6 architecture packet, a lifecycle compatibility plan must carry
`landing_unit.id` with the exact evidence-owner Landing Unit identifier from
the architecture packet. The normal work-session path derives this value from
the persisted session. A recovery-authored plan with a missing, stale, or
scope-ambiguous identifier fails closed before lifecycle evidence selection.

Successful mutation commands replace the supplied local file with the exact
broker-returned artifact. `artifact resolve` reads historical immutable
evidence by the ref and digest already present in that file; it verifies the
artifact and custody chain without requiring the recorded ART snapshot to
remain current, and it does not mutate the file. Any command that consumes that
artifact to advance the lifecycle performs its own fresh scoped ART check
before mutation.

New work-start records derive their artifact id from the complete planning
scope fingerprint. Reopening an ART item for a distinct Landing Unit therefore
creates new immutable work-start custody instead of colliding with the earlier
finalized lifecycle. Existing durable work-start ids remain valid inputs and
are not rewritten.

Treat these outcomes distinctly:

- registry rejection: no OpenProject projection occurred; fix authority,
  schema, dependency, or registry availability before retrying
- corrected local source while the pull request remains open: the ordinary
  session read checks the current checkout even when the prior packet is
  merge-ready. Dirty, wrong-branch, unpublished or diverged source returns to
  source work. Continue the same approved Gary scope to publish the corrected
  clean head; expired access uses the existing approved renewal. No earlier
  packet or registry history is removed. Checks and human approval must bind
  the new head before merge; the previous review never approves a correction.
- corrected pre-merge source head: regenerate the local Review Packet through
  lifecycle reconciliation while the same pull request remains open. The
  lifecycle revalidates the clean pushed head and current evidence, then its
  deterministic packet identity includes the exact repo, base, branch, PR, and
  head revision set. The corrected packet receives new immutable custody
  without overwriting the earlier merge-ready record; a different, closed, or
  wrong-base pull request remains blocked
- corrected pre-merge evidence at the same source head: update the existing
  editable evidence document and reconcile the original session. Its ordinary
  evidence-revision transition revalidates current source and proof, drafts a
  new packet, and persists new immutable custody. Identity covers the complete
  normalized Landing Unit, evidence and exceptions, so a changed validation or
  review obligation does not reuse the earlier immutable key. Unchanged proof
  reuses its current packet; historical durable packets remain valid. Do not
  change source merely to attach already completed CI proof, delete registry
  history or use post-merge finalization supersession before merge. A normal
  continuation may automatically acquire, draft and seal before returning to
  the next operator gate; it does not promise a pause between those steps
- legacy local pre-merge draft: lifecycle reconciliation recognizes a valid
  current-head draft whose packet id predates inclusion of the full reviewed
  payload, repeats
  the clean-source, exact-PR, and current-evidence checks, and re-authors it
  under the current deterministic id before requesting merge-readiness. Do
  not submit the legacy id directly or delete earlier durable packet history
- OpenProject projection failure: WGCF custody already succeeded; retain the
  returned safe refs and retry the same canonical digest
- stale scoped ART snapshot: regenerate the local candidate from current ART
  truth; do not overwrite or delete the earlier durable record
- blocked or review-required readiness: retain the receipt as decision evidence,
  resolve its findings, regenerate the post-merge candidate, and issue a new
  receipt generation; do not attempt finalization
- missing readiness client: issuance and finalization fail closed; preparation
  output remains only a local candidate

Do not attach artifact bodies to OpenProject, use OpenProject attachments as a
fallback registry, or delete WGCF evidence to simulate rollback. Rollback is a
new superseding artifact and an explicit ART decision.

### Proposal To Delivery

- `POST /v1/ideas/{idea_id}/consume`
- `POST /v1/ideas/{idea_id}/closeout`
- `POST /v1/ideas/delivery-closeouts/reconcile`

The legacy consume route queues an accepted idea for review. An operator must
accept it in Delivery → Intake before OOS creates or reuses the Epic. Preserve
the source, optional PI and repository when resuming an interrupted acceptance.

Normal top-level initiative closeout attempts the linked Proposal transition
after Delivery is durably `done`. Read `source_closeout_status` in the close
response:

- `implemented`: source Proposal changed to terminal implementation state
- `replayed`: the exact source relationship was already closed
- `not_applicable`: the Delivery initiative did not originate from a Proposal
- `source_closeout_pending`: Delivery remains complete; retry the exact
  `source_closeout_receipt.retry` route after the source issue is resolved

Historical repair is always dry-run first. Call
`POST /v1/ideas/delivery-closeouts/reconcile` with `input.mode = dry-run`,
review every item outcome, and use `input.mode = apply` plus an explicit
`closeout_notes` value and the returned `candidate_digest` as
`expected_candidate_digest` only when the report contains the expected exact
backlinks. Apply fails before mutation when the candidate set changed.
`delivery_retired`, missing backlinks, and inspection failures are never
applied.

### Delivery Session Reads

- `GET /v1/delivery-session/bootstrap`
- `GET /v1/delivery-session/workflow-health`
- `GET /v1/delivery-session/quality-pack`

### Delivery Initiative Reads

The Console overview retains each root's recorded `initiative_family`, including
terminal roots whose child trees are intentionally deferred. An absent family
is unassigned; callers must not invent membership or infer it from a title.
This is display metadata and grants no mutation or execution eligibility.

- `GET /v1/delivery-initiatives`
- `GET /v1/delivery-initiatives/{delivery_id}/active-session-packet`
- `GET /v1/delivery-initiatives/{delivery_id}/evidence-packet`
- `GET /v1/delivery-initiatives/{delivery_id}/review-pack`
- `GET /v1/delivery-initiatives/{delivery_id}/execution-summary`
- `GET /v1/delivery-initiatives/{delivery_id}/planning`
- `GET /v1/delivery-initiatives/{delivery_id}/pi-objectives`
- `GET /v1/delivery-initiatives/{delivery_id}/closeout-readiness`

### Delivery Initiative Writes

- `POST /v1/delivery-initiatives/{delivery_id}/governance`
- `POST /v1/delivery-initiatives/{delivery_id}/plan/apply`
- `POST /v1/delivery-initiatives/{delivery_id}/plan/repair`
- `POST /v1/delivery-initiatives/{delivery_id}/system-demo`
- `POST /v1/delivery-initiatives/{delivery_id}/inspect-and-adapt`
- `POST /v1/delivery-initiatives/{delivery_id}/pi-review`
- `POST /v1/delivery-initiatives/{delivery_id}/close`

### Delivery Work-Item Reads And Writes

- `GET /v1/delivery-work-items/{work_item_id}/continuation-context`
- `GET /v1/delivery-work-items/{work_item_id}/evidence-packet`
- `POST /v1/delivery-work-items`
- `POST /v1/delivery-work-items/bulk-update`
- `POST /v1/delivery-work-items/{work_item_id}/update`
- `POST /v1/delivery-work-items/{work_item_id}/move`
- `POST /v1/delivery-work-items/{work_item_id}/blocker`
- `POST /v1/delivery-work-items/{work_item_id}/dependency`
- `POST /v1/delivery-work-items/{work_item_id}/parking`
- `POST /v1/delivery-work-items/{work_item_id}/complete`
- `POST /v1/delivery-work-items/{work_item_id}/stale-open-close`

Continuation context reports whether the broker has a source session for the
exact item. This is a custody read independent of the source executor and
repository eligibility. A null value means custody is unavailable and the
Console cannot accept non-source completion or PI Objective review.

In Console Feature completion, **Find approved evidence** looks up pull
requests from finalized Review Packets for completed direct children. Open a
link to review it or add it to **What changed?**. The form appends the selected
link to your draft. Review the full evidence and confirm before recording
completion. If coverage is partial, add any remaining evidence from the
original record. The lookup makes no changes to Delivery.

Evidence and saved outcome reads use the same caller-specific credential and
operator binding as Work Session reads. When a read fails, retry the lookup
from the form. After a child moves in or out of the Feature, reread the
completed work and review your draft before confirming again.

Use `POST /v1/delivery-work-items` and the update surfaces for rolling-wave
elaboration after PI commitment exists, or to record backlog `User story`
children that remain explicitly non-executable. They are not intended to create
pre-PI executable story forests.

Before submitting a work-item create payload, run the local preflight:

- `npm run validate:work-item-create -- <payload.json>`

This is required for active `PI Objective`, `Feature`, `User story`, `Defect`,
`Task`, and `Risk` creation. The guard checks planning posture, required active
execution fields, assignee/responsible fields, and type-specific narrative
headings. Active `Feature` work must be closeout-ready from the start: it needs
`Evidence Expectation` and `Operator work notes` before child execution can
consume the leaf front, not only when the parent is being closed.

For PI Objective creation, the request schema is not generic. The API contract
publishes a dedicated `DeliveryActivePiObjectiveCreateInput` branch and the
API-doc validator checks that branch against the same broker preflight rules,
so missing PI Objective fields are caught at draft/schema review time instead
of only by the live mutation route.

When these broker writes create, update, or complete PI-committed work, they
must keep canonical `Target PI` aligned. They keep the roadmap-compatible
`version` projection aligned in the same write only when the live OpenProject
form marks `version` writable. If the form marks it read-only, platform view
sync is the first-class projection owner for the derived roadmap field, and the
broker response reports that reconciliation requirement instead of failing the
canonical write.

Projection reconciliation is part of the ART workflow, not an exceptional
debugging step. Broker mutations that receive an OpenProject
`external_reconciler_required` roadmap projection report now mark local
projection state dirty in the canonical owner-repo
`.art/projection-state.json`. Linked worktrees resolve this same checkpoint;
they do not keep independent projection truth. `ART_PROJECTION_STATE_FILE`
remains an explicit test and recovery override. Operators may batch related
dirty events during one coherent work burst, but the checkpoint must be cleared
before using the quality gate as final evidence. This applies to:

- `plan/apply` created or updated child entries whose nested
  `creation_applied` or `changes_applied` section carries the projection report
- assigning, clearing, or retargeting `Target PI`
- moving work between backlog, committed, active, done, parked, or retired
  roadmap buckets
- carryover, decommit, parking, retirement, completion, or platform-admin
  repair work that can change the expected `version` projection

The normal checkpoint sequence is:

1. submit the broker mutation
2. inspect `npm run art -- projection status`
3. continue related child closeouts only while the projection checkpoint remains
   intentionally dirty
4. run `npm run art -- projection sync --pi-names "<known-pi-names>" --target-epic-id <epic-id> --quality`
5. continue only when roadmap projection drift is zero

Synchronization clears only the exact checkpoint it read. If a newer mutation
arrives while sync or scoped quality is running, the command fails closed and
retains the newer dirty state for retry. A failed quality check also retains the
checkpoint. Repeating sync after a successful clear is idempotent and does not
run the platform projection again.

Use `POST /v1/delivery-work-items/{work_item_id}/stale-open-close` only when a
bounded read already shows a stale-open candidate shape:

- the parent work item is still open
- its children are all terminal
- the operator is explicitly attesting that completed child scope satisfies the
  parent item

That route still requires normal completion evidence. It is a guarded closeout
helper, not a bypass around ART completion discipline.

Completing the last open child under a PI-committed `Feature` is also a parent
closeout-readiness event. WGCF readiness must block that child completion if
the parent Feature is missing the closeout-ready narrative headings. Repair the
parent through a bounded `work-item.update` draft before closing the last child;
do not wait for stale-open closeout to discover the weak parent narrative.

When a stale-open parent predates the stricter Feature execution contract,
repair only the required closeout metadata through the bounded update route
before stale-open closeout. This is allowed only when all leaf children are
already terminal and the update is limited to closeout metadata such as
acceptance criteria, definition of ready/done, narrative description, execution
context fields, execution classification, and an operator work note. It must not
be used to keep active Feature work moving without an open executable leaf.

Use `POST /v1/delivery-initiatives/{delivery_id}/plan/repair` when the operator
intent is explicitly planning repair instead of generic item patching.

Use `POST /v1/delivery-initiatives/{delivery_id}/pi-review` before closing a
PI Objective when the objective needs actual business value and review outcome
recorded. In the managed draft payload, `target_work_package_id` is the raw
positive OpenProject work-package id as an integer or numeric string; do not
use broker-shaped ids such as `work-item-476` in that field.

A successful canonical closeout read keeps source freshness separate from
closeout readiness. An exact fresh snapshot may report `not_ready` with missing
demo, open-descendant, PM² or Inspect & Adapt reasons. Its canonical source
envelope remains current so the Console can show that guidance. The domain
readiness and command guards still block premature closeout. Backend failures
do not acquire a current envelope; expiry and binding checks remain mandatory.

The existing guided closeout command records System Demo, enters Closing,
records Inspect & Adapt, and finally completes the initiative through native
backend validation. When only those three inline evidence steps remain and
all execution, evidence and ownership counts are zero, the owner returns
`prepare_delivery_closeout` while raw canonical readiness stays false. The
Console can then review the complete evidence and submit that guided command.
It need not write those same fields through another client first. Unknown
reasons, open work, missing/weak evidence, owner gaps and reconciliation still
withhold preparation; actual backend transition checks remain authoritative.

Supported repair actions are:

- `retarget`
  - carry open work into the next PI with explicit `target_pi` and
    non-backlog `iteration`
- `decommit`
  - return eligible backlog-shaped work to backlog posture
  - the broker forces `status=new`, clears `Target PI`, and applies the
    backlog iteration label
- `execution_posture_correction`
  - fix planning-governance posture such as `delivery_team`, assignee,
    responsible, `target_pi`, `iteration`, `status`, or risk posture fields
    like `roam_state`, `risk_owner`, `risk_review_date`, and
    `risk_disposition`
  - use it to restore closeout-required `target_pi` and `iteration` only when
    all Feature leaf children are terminal and no open child scope remains
  - the broker permits only that closeout metadata plus the audit note in this
    terminal-child case; ordinary Feature commitment still uses `plan/apply`

That route fail-closes when:

- a target work item is outside the requested initiative
- a target work item is already `done` or `retired`
- `decommit` is attempted on work that structurally requires `Target PI`
- `decommit` is attempted while open child scope still exists

### Completion Write Preflight

Before `POST /v1/delivery-work-items/{work_item_id}/complete`, validate the
evidence payload locally:

- `npm run validate:completion-evidence -- <payload.json>`

Then use the normal CLI completion path so WGCF readiness runs before broker
mutation dispatch and the broker's own server-side readiness gate also runs
before the OpenProject write in required profiles:

- `npm run art -- item complete <work-item-id> <payload.json>`

`<payload.json>` may be either the broker route envelope `{ "input": { ... } }`
or the inner completion-evidence object accepted by
`npm run validate:completion-evidence`; the CLI normalizes the latter before
broker submission.

The CLI fails closed when WGCF reports blocking readiness findings, before the
completion request is sent to the broker. After WGCF allows the mutation,
the broker synchronizes `Execution Context` from the stored work-item metadata
and then confirms the done-state description still follows the strong narrative
shape before writing:

- required narrative headings for the item type stay present
- `Changed Surfaces` bullets explain what changed on each surface rather than
  listing bare paths, and source paths are code-formatted or linked
- `Execution Context` stays a flat bullet list
- broker rewrites update `Execution Context` in place instead of moving it
  behind later sections such as `Operator work notes`
- `Execution Context` keeps the stored owner repo, parent item, delivery team,
  and iteration values when those fields apply
- any broker-added completion note still lands inside `Operator work notes`
  rather than as a stray evidence bullet

Required evidence line prefixes:

- `Test Result Evidence`
  - `- PASS: ...`
  - `- FAIL: ...`
  - `- NOT APPLICABLE: ...`
  - `- Attached artifact: ...`
- `Validation Evidence`
  - `- PASS: ...`
  - `- FAIL: ...`
  - `- CHECK: ...`
  - `- NOT APPLICABLE: ...`
  - `- Attached artifact: ...`

If `POST /v1/delivery-work-items/{work_item_id}/update` leaves the work item in
`done`, the broker now revalidates the final stored body before patching
OpenProject:

- completion evidence must still satisfy the ART closeout bullet contract
- the done-state narrative must still satisfy the stronger closeout template
- any broker-added work note must stay inside `Operator work notes`
- if the work item carries `Target PI`, the roadmap `version` projection must
  remain aligned while the done-state update is written when OpenProject marks
  `version` writable; otherwise the broker must report that platform projection
  reconciliation is required

Do not let the live broker write be the first place malformed completion
evidence fails.

### Assignee And Responsible Preflight

Before `POST /v1/delivery-work-items`,
`POST /v1/delivery-work-items/{work_item_id}/update`, or
`POST /v1/delivery-initiatives/{delivery_id}/governance` sets
`assignee_login` or `responsible_login`, read the live assignable-principal
list first.

The same governance route is also the only supported way to set top-level
initiative-lineage fields:

- `initiative_family`
- `lineage_role`
- `architecture_anchor_ref`
- `required_upstream_ref`

Operator rule:

- do not hand-edit lineage in raw OpenProject screens
- a top-level Epic may stay unclassified only while it is the brand-new
  `new` + `Initiating` shell with blank `Target PI`
- once it leaves that shell posture, set family and lineage through the broker
- if the lineage role requires an anchor or upstream gate, set those refs in
  the same governance write

Default local execution path from the active devint broker pod:

- `k3s kubectl -n <active-devint-namespace> exec deploy/operator-orchestration-service -- node scripts/show_delivery_art_assignables.mjs`

Operator rule:

- choose `assignee_login` and `responsible_login` only from that live list
- do not infer the login from repo names, ART board wording, or Rails-admin
  pages
- use the exact principal login the list returns

The broker still enforces assignability from the live OpenProject form schema,
but the operator should not discover that constraint only after a rejected
write.

## Read a submitted command after an interrupted response

Use the exact command id that was submitted from the Console. For a work
session, OOS reads the existing command record for the selected work item,
caller and operator. For a work-structure or PI plan change, it reads the
existing acceptance or result event for the initiative and operator. These
reads never run a source action, grant a lease or write a Delivery record.

The result is pending if acceptance exists and the outcome is still open.
An unconfirmed read means OOS could not find a record bound to that scope.
Keep following the same reference and check current owner state before taking
another action. A completed result carries the original receipt. A reported
failure still requires a current state read when the owner could have made
partial effects.

## Caller Rules

- callers use broker workflow routes, not raw OpenProject REST writes
- callers use broker caller auth, correlation, and bounded payloads
- callers may continue to use raw numeric OpenProject ids during the current
  compatibility period, but the durable contract is broker-shaped delivery and
  work-item ids

## Dev-Integration Execution

Inside the `accepted-idea-delivery` devint profile, validate these routes by
calling the broker deployment in the profile namespace.

Default local execution path:

- use `npm run art -- ...` for normal ART reads, writes, draft handling, Review
  Packet handling, and scratch inspection
- let the CLI hide the required devint `k3s kubectl exec` mechanics
- use direct top-level `k3s kubectl` calls only when the broker runtime or CLI
  path itself is being debugged, or when platform-admin runtime repair is
  required outside the delivery execution plane
- prefer the CLI over local Python wrappers, product-local OpenProject scripts,
  or ad hoc background port-forward bridges
- use localhost port-forwarding only when an operator explicitly needs a browser
  or another host-local interactive client

Use the broker pod environment for:

- `CALLER_ALLOWED_IDS`
- `CALLER_AUTH_SHARED_SECRET`

The broker `exec ... node ... fetch(...)` path reuses that environment
directly, so the local shell does not need to reconstruct the caller secret
path just to read or write ART state.

Header contract:

- `x-oos-caller-id`
- `x-oos-caller-secret`

That keeps the proof path aligned with the real internal workflow seam.

When platform-owned OpenProject admin repair is required, first read the active
runtime context from:

- `npm run art -- bootstrap`

Then bind platform-admin commands to that proven context. Do not allow generic
Makefile defaults such as `openproject/openproject-web` to run in a devint ART
lane after bootstrap has already shown a different namespace or deployment.

For the active accepted-idea-delivery devint lane, use the broker checkpoint as
the normal repair shape:

```bash
OPENPROJECT_NAMESPACE=<bootstrap runtime namespace> \
OPENPROJECT_DEPLOYMENT=<active OpenProject web deployment> \
npm run art -- projection sync --pi-names "PI-2026-02,PI-2026-03" --target-epic-id <epic-id> --quality
```

If the active OpenProject deployment is not in the bootstrap packet, prove it
from the platform runtime owner before running the admin command and state that
proof in the operator update.

## Continuation Default

When resuming active ART work:

1. use `GET /v1/delivery-initiatives/{delivery_id}/planning` to find the
   current in-progress front when the target item is not already known
2. use `GET /v1/delivery-work-items/{work_item_id}/continuation-context` to
   retrieve one compact resumption packet for the chosen item
3. do not pass the top-level delivery `Epic` itself to the continuation route
   as executable work; the broker rejects that with
   `initiative_epic_not_executable` and the operator must use initiative
   planning, governance, or review-pack surfaces first
4. if planning surfaces a `ready` `PI Objective`, `Feature`, or another
   umbrella item such as a `Feature` or `User story` classified as `Enabler`,
   do not treat planning as sufficient proof that it is executable next work
5. inspect that item's continuation packet before recommending it as the next
   front
6. if the continuation packet shows `open_child_count=0` and completed related
   scope already satisfies the item, treat it as a stale-open closeout
   candidate instead of the active execution front

The continuation packet is the default resume read for ART work because it
returns the target item, parent chain, related open siblings, previously
completed related items, target dependency context, target execution
classification, and enclosing initiative lineage context without forcing the
operator to scan the entire execution tree by hand.

It also includes compact narrative metadata (`description_present` and
`description_headings`) for work-item nodes. WGCF readiness uses those headings
for Feature completion and stale-open closeout checks, while raw OpenProject
description bodies stay out of the compact context.

## Strict Exception Rule

Direct OpenProject runners are allowed only for:

- bootstrap before the broker runtime is available
- break-glass recovery
- platform-admin maintenance that is not part of the delivery execution plane

Those exceptions are not a second supported operator surface.


### Retained Intake And Package History Reads

The Console uses the existing canonical initiative inventory with completed and
inactive records included, then declares whether the operator is viewing current
work or retained history. Inventory visibility never grants execution eligibility.

The Console reads `GET /v1/delivery-initiatives?view=console` for a complete
global package register and full active/parked execution trees. All root statuses
are included in this view, independently of the legacy `include_done` and
`include_inactive` flags. Existing default inventory clients keep those filters.
Done and retired child graphs are explicitly deferred, never projected as empty
or zero descendants. Original stage history and exact command/readiness reads
remain independent. The overview admits at most8192 roots; its operational tree
projection retains the existing8192-node and512-initiative consumer bounds.
If a Work Session record cannot be read, the overview marks the affected
package with `work_session_read_unavailable` and continues projecting the
readable sessions. Exact session reads retain their validation checks.

Work Session command clients can send `Prefer: respond-async`. A `202`
confirms the original command was durably recorded. Read that command by ID
for its outcome or an opened pull request. If the command remains pending and
its executor no longer owns its lock, read the current Work Session before
taking further action. An absent terminal result does not authorize replay.

For a prospective Delivery session, read its source preparation with
`verify_start=true` to check the approved scope against the current owner
state. A matching approval with a temporary credential near expiry reports
`renewal-required`. The explicit Start request follows existing renewal and
lease checks. A changed scope requires review of the current work and a
replacement approval.

Intake does not block initial inventory display. Normal Console reads use
`GET /v1/delivery-intake/sources?limit=20&page=1`, then `page.has_more` to
continue. Each request inspects at most20 native target candidates. Its
`inspected_target_refs` includes roots without ingress, so the Console can
verify the whole scan against the global inventory before showing global
admission totals. Optional `search` scopes that page by native title. Use
`delivery_id=delivery-<id>` instead of `page` for one exact package. Cursor,
page and exact-target modes cannot be mixed. A changing inventory, duplicate
identity, unavailable owner or incomplete scan is explicit partial/unavailable
coverage; it never becomes a successful empty history. Operational custody can
load through exact target reads before retained History is requested.

Simultaneous Console GETs with the same authority may share only their pending
request; completed reads and all commands remain fresh. An unavailable refresh
may retain last verified rows with their original observation and stale label.
Denied identity clears those rows. Stale display and list metadata grant no
work-start, review, mutation or completion authority.

- `GET /v1/delivery-intake/sources?limit=20&cursor=after:<target-id>` lists
  target-backed Proposal and Prototype admissions. Every consumed row binds the
  original source, applied target, approved custody and native receipt. It does
  not create an extra Consume operation after the existing native handoff.
  Unapplied source ideas remain in Proposal or Prototype. Target-backed evidence
  that cannot be verified is reported in `issues`, not treated as success or
  silently counted as an empty register. Follow `next_cursor` within the bounded
  inventory; repeated identities or malformed cursors are rejected.
  This compatibility scan retains its512-target bound; normal paged Console
  reads do not scan that whole collection on each request.
- `GET /v1/delivery-initiatives/{delivery_id}/history` reads the exact Delivery
  target and original Intake, Work Design, Refinement and closeout evidence.
  Every section declares current, unavailable or not-recorded coverage. The
  existing owner services retain activity-author, digest, source and target
  checks. Failed sections remain unavailable while independently verified
  sections remain readable. Each stage projects up to200 retained records with
  an explicit total and truncation marker. No history read invokes a model,
  applies a workflow, obtains source credentials or changes ART state.

  Optional `activity_page` (1-100000, default1) and `activity_limit` (1-50,
  default25) return bounded OpenProject activity under `activity`. Follow
  `has_more` with the next page. Creation/edit/comment events retain their actor,
  time and item-scoped evidence reference, distinct from workflow receipts.
  A version1 comment is not creation, and one page is not complete event coverage.

  The provider's work-package activity endpoint returns an unpaginated collection.
  OOS provides logical pages over that selected-item collection, rather than
  pretending `pageSize` limits the upstream response. Trusted receipt readers
  consume the collection once; they do not refetch it as invented backend pages.

  Exact root/project/type validation does not require a current packet, ingress
  receipt or full execution tree. Intake proof is independently verified inside
  its section. Refinement combines retained runs and trusted receipt events
  without preparing a packet. A `partial` section retains verified records from
  a readable source. Missing native records, failed reads and bounded excerpts
  stay distinct; old CLI-created work never acquires invented Console receipts.

The original event time, actor, receipt and target backlinks stay historical.
A current source update time must not substitute for an unknown historical
consume time. Retained custody records describe the original admission; the
current target owner and current command eligibility are separate observations.
Use Refresh to retry unavailable owner evidence. Repair the actual owner failure
rather than replacing it with fixture or browser-local success. Current-stage
filters may hide completed work from active queues; completed history must stay
discoverable and reviewable from the normal Console.

Closeout history preserves the native `receipt.ref` and `receipt.digest`; the
separate `outcome_ref` remains linked evidence. A Proposal handoff whose original
source version is not retained reports `not-projected`, never its current version.

Intake target enumeration uses the configured Epic type with explicit all-status
collection filtering and retained local parent/type checks. Proposal rows reuse
the fresh owner collection snapshot and reread their exact reciprocal source
proof; Prototype rows retain trusted native activity reads. This prevents
repeated descendant scans and schema-form reads from turning normal visible
workspace refresh into a readiness timeout. Read command eligibility and original receipts separately.


### Console Execution navigation and completion follow-up

When verification changes while an approved pull request is still open, read
the Work Session and choose **Continue with reviewed source** when offered.
The broker checks the exact approved head, original branch and work scope
before applying the updated plan. The earlier records stay available for
audit and the updated checks run before completion.

For a superseded session whose original changes are already merged, choose
**Finish from reviewed result**. The broker matches the stored review to the
approved scope and exact merge before completing the covered items. Feature
outcome review can read this proof from the initiative's recorded evidence.

To complete a PI Objective, first review **Prepare this objective** in
Execution and save any missing details. Record the earned outcome and actual
value after reviewing the result, then complete the objective separately.

The Console overview uses OOS `execution_navigation` from current ART preparation,
progress and terminal descendant facts. Refinement preserves native taxonomy and
status: a prepared story may still have native status `new`. Preparation routes
work into Execution for inspection; only the selected work-session preflight
can authorize starting it. No automatic `ready` transition or historical receipt
is fabricated. An active package may also retain unfinished Refinement scope.

The overview includes a bounded, caller-bound summary of existing local work
sessions without inspecting Git or a provider for each item. A recorded session
keeps open work in Execution even when native ART status has not changed. The
session must still be opened for current progress, readiness and permissions.
The current board retains the recorded session entry point after native work-item
completion so the source closeout can finish. No caller credentials, source paths
or provider secrets are part of this summary.

The package is **Blocked** when it has a package-wide hold or every
remaining execution path is held. One story or risk waiting on another item
can coexist with **In Progress** or **Ready**. The navigation identifies the
direct waits, work held by an ancestor, and work paused by a deferred parent.
An explicit hold can require operator review. An ordinary dependency wait is
shown with the affected work. The exact recorded ART status remains available
alongside the execution status.

**Closeout Pending** indicates that the recorded descendant obligations are
terminal. Open Features, PI Objectives, risks, and other remaining work
still count. The closeout read continues to decide whether the required
verification, approvals and evidence are satisfied.

Choose Work Item lists recorded sessions, active ART work and prepared
candidates. The selected Work Session names a recorded hold, prerequisite,
or missing iteration before offering preparation. A reviewed Landing Unit
can contain a dependency when its approved order and coverage permit it.

After source completion, use the owner-returned next action: retry partial
Landing Unit closeout, choose remaining work, or review package closeout. Source
review links require explicit human review; no Console action approves a PR on
behalf of the reviewer. Session reconstruction uses the existing reconstruct
command. Archiving a superseded session requires a substantive explicit reason
and exact owner source/PR bindings, retained unchanged for replay after a lost
acknowledgement. Archival preserves history and does not certify completion.
Non-source work continues through its separate completion and PI-review path.

Confirmed effects and read-recovered changes refresh the connected board;
opening a dialog is not a mutation and does not trigger a global refresh.
Delivery runtime/profile binding and application preview remain separate work.

In Edit Work Structure, select a new item's PI and iteration from Catalog. The
parent's recorded PI is the default. Choose a dated iteration from that PI's
saved calendar or an applicable registered program-wide placement. The broker
checks new or changed leaf assignments before the native write. If the result
cannot be confirmed and the package changed, reopen the work structure and
inspect the saved result before retrying. Existing assignments remain readable
when calendar dates are unavailable. The same saved-calendar check applies to
new or changed assignments from direct create, update, bulk, repair, and plan
writes. Existing assignments can be inspected and unrelated notes or edits can
be saved before those calendars are reconciled. Keep backlog Features
uncommitted until PI Planning. Schedule existing prepared Risks and Milestones
from PI Planning's Work items view. The reviewed plan uses the same dated
calendar, initiative, objective, and dependency checks as other assignments.
Their evidence and completion still use the non-source completion workflow.

To extend a committed Epic, open its Feature board in PI Planning and choose
**Add Feature**. Select the Feature's delivery target and a dated iteration for
its first Story or Defect. The first item must finish by the delivery target.
Review the Epic, choices, and descriptions before saving. The selected PI must
already have an open objective under that Epic. The plan command adds only the
reviewed Feature and child and confirms their recorded assignments. Existing
work and the existing objective keep their identities and assignments.

**Operator Remark** in Edit Work Structure is saved with the work item through
the standard Operator work notes section. A remark by itself is a reviewable
change. A remark entered on a new item is part of its reviewed creation.


### Technical plan preparation and human approval in the Console

The Console exposes the existing Architecture Packet workflow as **Technical
Plan & Approval** inside the selected package's Manage Package panel. The owner
API names and schema v6 remain unchanged. System architecture is read from the
saved Work Design brief; implementation sequencing is derived from the technical
plan. The Console does not create a second execution engine or diagram ledger.

In **Choose scope**, review the work and repository facts from Delivery.
**Work dependencies** schedules the recorded links before start or closeout.
For a single repository, confirm the prepared group and use **Source revisions**
to verify its pin. Standard installation access is applied by OOS. Add project
lifecycle, access, and handoff details where the change requires them.

Validation produces a local draft. Explicit operator approval binds the reviewed
plan to fresh ART; changed scope/source requires renewed validation and review.
For a revision, **Impact on work in progress** shows which sessions can refresh
their plan link, which can be rebuilt, and which require review. It also shows
when a session can keep working under its existing approval. OOS uses the
same Landing Unit comparison and source and evidence checks as work-session
continuation. If the current plan or an observed session changes during
recording, OOS keeps the current plan and asks for fresh validation. After
recording, the Console can open affected sessions for the accountable operator.
For a fresh review after an interrupted recording, OOS reads the newest
stored WGCF reference for the same plan and uses it for the next custody
generation. Operator approval still binds the active OpenProject plan and
its observed sessions. Retrying a recording with its exact approved
candidate can reuse the custody receipt while the reviewed state is current.
Any refresh, rebuild, or recovery remains a separate work-session action.
Recording uses the existing OOS/WGCF custody path and does not start work or grant
release permission. Missing current architecture (`delivery_art_reference_missing`)
is distinct from an unavailable owner read and does not establish that a plan is
unnecessary. A current recorded plan is revised explicitly; history remains read-only.

The `execution-architecture` advisor role uses the governed Agent Console
path. In **Check Work Requirements**, it evaluates the selected work and its
recorded schedule and dependencies on request. If a plan would help, the
operator can request a starter for that work. The Console opens the private
Technical Plan draft and preserves existing drafts and approved plans. In
the Technical Plan editor, the advisor can explain or draft the selected
summary or section. When asked
to draft the summary, it writes plain-language paragraphs into **Choose scope**.
The source-owned work guide prohibits invented evidence and reserves source
revisions, approval and canonical effects for their existing owners. Its native
activity contracts identify the role without exposing prompts or drafts in
metadata. Local drafting, human approval and durable custody remain separate
transitions.

### Reading archived reviews

In Work Session, **Archived** means a completed development session has
a saved review whose original format no longer supports detailed display.
Its session and cleanup history remain readable. Do not retry or reopen
the work for this reason. An unavailable review still warrants a check of
the service, permissions and original evidence.

Only the dev-integration history reader reports this distinction. It
matches the closed session to the finalized review, its work start and
the original four-field v3 plan under the
[Delivery compatibility boundary](https://github.com/mfshaf7/workspace-governance/blob/main/docs/delivery-art-operator-path.md#compatibility-boundary).
The response counts archived sessions separately from failed reads.
Mixed results show verified links without claiming verification across
all sessions. The completed child summary counts children with archived
detail separately when no approved link or read failure takes precedence.
These fields confer no readiness or permission to close work.

## Review incoming work in Delivery Intake

In Proposal or Prototype Studio, choose **Send to Delivery Intake**. The source
keeps its current status. Home counts pending and interrupted handoffs separately
from the historical Epic list. Open **Delivery → Intake → For review**. Review
the intended outcome, source, sender and repository before acting.

- Close to decide later. The handoff stays in this list.
- **Accept for Work Design** rechecks the prepared version or exact approved
  Prototype packet and applicable readiness. A confirmed result links the
  Epic. Open Work Design to plan it. Execution has its own controls.
- **Decline** needs a reason of 1 to 500 characters. The sender can instead
  choose **Withdraw** while the request is pending. Neither changes the
  original item. Send again deliberately from the source to start a fresh review.
- **Decisions** retains who decided, when, the reason for declining or the
  accepted target. **Linked Epics** also includes older work. Missing historical
  evidence never creates a pending handoff.

A changed source or a failed check before writing keeps the request pending.
If a check fails after the service starts applying the decision, reload the
request and inspect the original Epic. Only the original reviewer can use
**Resume acceptance**. This repeats the same operation against the original
backlinks and receipt. Never create another Epic or silently reset the decision.
If recovery still fails, retain the request ID and check the owner's evidence.

### Service contract and recovery

- A caller-specific credential and a bound operator are required. The Console
  checks the signed-in operator, role, authority and expiration for reads and
  writes. OOS checks the principal against its configured binding. The current
  installation allows one operator to act in both capacities. It does not
  enforce a separate approver or provide tenant isolation.
- `POST /v1/delivery-intake/requests` sends a Proposal or Prototype application.
  Older application endpoints and the accepted idea consume endpoint also
  return a request (202). An exact replay can return the existing status.
  After a decline or withdrawal, cite its ID in `x-intake-previous`.
- `GET /v1/delivery-intake/requests` supports `view=pending` or `view=decided`,
  search, page sizes 25, 50 or 100 and aligned offsets. Use `view=counts`
  alone for Home. Use `source=proposal:idea-851` or `source=prototype:sample`
  alone for the latest decision. Source and status are checked independently
  from the OpenProject target.
- `POST /v1/delivery-intake/decisions` accepts the request ID and action
  (`accept`, `decline` or `withdraw`). Supply `reason` only for a decline.
  A request ID is never a target receipt.
- Protect `OOS_ART_WORK_STATE_ROOT/delivery-intake-requests` as private
  durable state. Include it in a consistent snapshot with its journal and
  source evidence. Quiesce the writer for file-level backup or restore.
  The request store is distinct from the rebuildable linked-Epic index.
  Terminal rows drop the stored command. The original sender, reviewer,
  decision and source summary remain. No private command belongs in logs.
- Update the service first with submissions paused across old clients, then
  update the Console and verify both routes before reopening. To roll back,
  pause submissions and decisions and reconcile in-flight acceptance first.
  Preserve the store and existing target receipts. A legacy writer would
  bypass the checkpoint, so keep that writer disabled during rollback.

## Delivery Home and Intake reads

`GET /v1/delivery-activity` requires an authenticated caller and its bound
`X-OOS-Operator-Id`. The operator binding determines My activity. A read
cannot authorize a command. Use either of these query strings.

- `view=recent&limit=8` reads the Home summary.
- `view=history&area=all&person=all&q=&page=0&limit=20` opens history.
  For later pages include the first response's `revision`. Start again at
  page zero on a changed revision (409) or when changing the selection.

The reader checks the project and root type, reads the journals of the
selected Delivery roots and verifies recognized receipts against their
sources. Child-only activity can be outside this view. A missing journal
collection is a failed read. An empty collection with valid metadata can
legitimately contain no events. Use the individual work item to investigate
a gap.

The reader processes roots in pages of 25 and up to three journals at a time.
It checks a nine-second budget between calls, limits paged journals to 20
pages and bounds projected events to 12 MiB. A single upstream request may
take longer. Unverified or incomplete coverage sets `partial` and withholds
the handoff total. When no usable results remain the read can fail.
Check coverage before interpreting counts. Source hints are checked on
each request. Complete snapshots can be reused for a minute and verified
summaries for unchanged roots for up to five minutes. Loss of access
invalidates retained activity.

`GET /v1/delivery-intake/register` supports `origin=all`, `origin=proposal`
and `origin=prototype`. Choose 25, 50 or 100 rows and keep the selection
when following a cursor. Recorded and Unverified counts follow the selected
filters. `handoff_total` describes the unfiltered population.

For a direct link, use the Epic number or the original source reference.
A complete OpenProject work package reference matches the source Proposal.
A complete Studio reference such as `record://prototypes/sample` matches
that exact Prototype. A shorter plain text search still matches multiple
names. Check the original receipt only after identifying a unique link.

A register entry represents a linked Epic. `consumed` requires an applied
receipt. A Proposal with a reciprocal link, no route, no requested transfer
and no packet, target or receipt can supply `linked_proposal_ref` on an
`unverified` row. The exact lookup returns an issue with reason `link-only`.
Conflicting record identifiers produce `conflict`. Neither result authorizes
a retry of the transfer. Only the original applied event matched by Proposal,
command, packet and receipt supplies a direct transfer's date and recorder.
An unavailable event leaves these fields empty. The service identity alone
does not establish who approved the work.

Both projects are checked before reuse. Within 30 seconds the register can
use compact project checks. Changes require checking full revisions and
enumerating Delivery again, including removals. In memory, unchanged,
positively matched Proposal summaries can be reused if the Proposal revision,
caller, Epic identity, version and relevant fields still match. Recheck
uncertain rows and Prototype applications. The oldest proof bounds the
five-minute lifetime. Only the checked summary survives a service restart.
A new transfer invalidates the register and activity together. A contradictory
exact lookup invalidates cached evidence. Access refusal clears retained
results and fences earlier reads.

Home may reuse a fully checked journal with a reciprocal link and no
applied receipt. Keep coverage partial and the handoff total unknown.
Do not add an event for that link. Incomplete reads, unavailable sources
and contradictions do not qualify for this reuse.
