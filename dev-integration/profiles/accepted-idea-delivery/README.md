# Accepted Idea Delivery Dev-Integration Profile

This profile is the persistent accepted-idea delivery workbench on the shared
local-k3s lane.

Current lifecycle in the shared workspace contract:

- `active`
- self-serve launchable through the shared runner

It exists so accepted-idea delivery work can continue against one durable local
ART and broker runtime without using governed `stage` to discover basic
project-model, identity-scope, or operator-surface mistakes.

Runtime state model:

- `persistent`
- resume policy: `operator-login`

After a successful shared-runner `up`, Platform enables one secret-free
user-systemd unit for this exact profile and operator. When the operator's user
session starts after a host or WSL restart, that unit replays the normal
shared-runner `up` path. This recreates the volatile private runtime directory
and reconciles both declared host services before the broker is treated as
ready. Durable session state remains under the profile state root; the source
executor socket remains ephemeral.

This policy does not provide pre-login availability and does not grant new
runtime authority. A successful `devint-down` or `devint-reset` disables and
removes the recovery unit.

## What It Runs

- local OpenProject through the upstream Helm chart
- local OpenProject runtime bounded to:
  - `OPENPROJECT_WEB__WORKERS=1`
  - `OPENPROJECT_DISABLE__YJIT=true` to keep the Ruby 3.4 web process on the
    stable interpreter path for ART API bursts
  - `workers.default.maxThreads=10`
- PVC-backed OpenProject application and PostgreSQL data so project history can
  survive normal `devint-down` / `devint-up` cycles
- bundled local PostgreSQL and Memcached inside that chart
- `operator-orchestration-service` from local source mounted into a generic
  Node runtime pod with exact lockfile dependencies installed into an isolated
  runtime volume
  - the API and both worker preparations copy the trusted `templates/` assets
    alongside source and contracts; the mounted volume hides image contents,
    so a passing production-image smoke alone does not prove this runtime
  - `node --test test/devint-runtime-copy.test.js` executes all three native
    copy stanzas and checks exact template identity, entry-module loading,
    loopback API health and missing-asset denial without business credentials
- the source-admitted OOS workflow worker with its dedicated service account
  and identity, fixed at zero replicas until runtime activation
- the OOS-owned Lifecycle Transition journal for the three admitted Proposal
  and Prototype routes, backed by a dedicated host-persistent state directory
- broker-side WGCF ART readiness enforcement for completion-style work-item
  mutations, using the `governance-control-fabric` dev-integration WGCF API
- local proposal backlog seeding plus local delivery ART seeding through the
  canonical `platform-engineering` OpenProject platform-admin surface
- a local broker automation identity with access only to
  `workspace-proposals` and `workspace-delivery-art`
- a runner-owned host-side delivery-art view reconciler that keeps the OpenProject
  roadmap projection aligned to ART `Target PI`, the derived backlog bucket
  `Not yet committed to a PI`, and the derived retired bucket `Retired scope`

## Work Design Composition

The profile remains independently launchable for ART operations. Governed Work
Design advice is enabled when Platform runs either registered composition:

- `make devint-up COMPOSITION=work-design-advice`
- `make devint-status COMPOSITION=work-design-advice`
- `make devint-down COMPOSITION=work-design-advice`

The complete Console composition, `COMPOSITION=refinement-catalog`, includes
the same dedicated Work Design binding alongside its separate Refinement and
Agent Console bindings. Use the normal complete-runtime activation for that
Console lane, rather than starting a second standalone advice composition.

That composition supplies the CGG and governed AI gateway cluster endpoints and
one runtime-generated CGG caller credential. OOS accepts the three projections
only as one complete set under a registered composition id. The credential is
mounted from a dedicated namespace Secret, is never written to `broker.env` or
rendered YAML, is omitted from status output, and is removed on failure or
teardown. Standalone profile launch removes stale composition credentials and
leaves Work Design fail closed while preserving the existing ART workbench.

The Governance Operations Console contract does not change: the browser calls
the same-origin Console server, the Console server calls OOS, and only OOS calls
CGG and the governed AI gateway.

## Refinement And Catalog Composition

Refinement execution and Delivery Catalog control remain disabled during a
standalone profile launch. Platform enables them only through the registered
`refinement-catalog` composition. That composition projects the CGG, governed
AI gateway, WGCF repository-readiness, Temporal, and OpenProject Catalog
service endpoints together with their exact caller identities and activation
flags. The same composition now supplies the Workspace Intake and Inventory
WGCF endpoints, caller binding, and enablement flags. The profile binds those
requests to the selected WGCF Git revision, mounts the selected Workspace
Governance checkout read-only, and keeps Intake and Inventory coordination in
separate profile-owned state directories.

Runtime credentials are held in namespace Secrets and mounted only into the
broker, the dedicated Refinement worker, or OpenProject process that consumes
them. They are never written to `broker.env`, rendered manifests, status
output, or Git. The OpenProject Catalog extension and contract are mounted
directly from the canonical `platform-engineering` source through a ConfigMap;
OOS does not keep a copied implementation.

The composition runs a dedicated `src/refinement-worker.js` process. Failure,
suspension, standalone launch, and destructive reset remove the worker and all
composition-owned Secrets, ConfigMap data, and service aliases. This remains a
local `dev-integration` shape; it grants no stage or production authority and
does not change the Console's same-origin browser route through OOS.

The same composition has a default-off Agent Console hook. Platform may enable
it only by supplying the exact OOS-to-CGG endpoint, caller id, and ephemeral
caller credential together. OOS then binds the Console caller to the selected
operator, persists session state under the profile state root, and reuses the
composition's governed AI gateway and WGCF Delivery ART bindings. The CGG
credential is mounted from a dedicated namespace Secret and is never written
to `broker.env` or rendered YAML. Disabled, failed, suspended, and standalone
states remove that Secret and keep the Agent Console routes fail closed.

The Workspace Governance GitHub App token is not generated by this profile.
After composition startup, Platform must deliver the dedicated short-lived
Workspace Intake identity through its primary
`make workspace-intake-identity ACTION=deliver` operator surface. Startup may
report `workspace operations identity: credential-required` while that bounded
projection is pending; `status` fails closed until the exact Secret, mount,
repository owner, and repository id are present. No Intake or Inventory request
may be treated as ready from broker health alone.

The composed host source executor also consumes this same Platform-managed
canonical record cache, selected from the reviewed complete-runtime policy.
It requires the existing freshness checkpoint and exact WG control pin for
every source admission/action; it does not fetch, mutate, or resurrect Intake.
New owners resolve their provider identity from active Inventory and promotion
lineage, whose admitted Intake entry has been atomically consumed. Missing or
stale record authority denies composed source actions. Standalone ART and
engineering recovery retain the original eleven-owner fixed-set lane; they
cannot authorize a new organization owner. This adds no service, activation
manifest, token-in-environment projection, or model permission.

## Delivery ART Custody Posture

This persistent profile carries the OOS work-session and source-executor
composition, but Delivery artifact mutation remains disabled by default. The
profile generates a caller-specific Console credential, binds it to the exact
local operator, and supervises an authenticated host source executor. Its
transient socket uses a short operator-private runtime directory while durable
session state stays under the profile state root. The OOS pod receives only the
private executor socket and work-session state paths; it does not receive a
workspace source mount.

Completed owner-evidence acquisition results are stored under the profile
state root before the executor replies. Records contain typed evidence results
and digests, not command output or credentials, and use operator-private
directory and file modes. This lets a replacement OOS controller replay an
exact completed acquisition without rerunning owner commands; a destructive
profile reset retires the local replay state with the rest of the profile.

The registered `refinement-catalog` composition already supplies the exact
method-scoped OOS caller credential accepted by the WGCF artifact registry.
Work sessions reuse that identity for Delivery artifact registration and
readiness; they do not grant WGCF ART mutation authority or introduce a second
ambient credential.

For the bounded commissioning proof only, launch the composition from the
reviewed OOS worktree with explicit single-writer mutation admission:

```bash
OOS_DELIVERY_ART_MUTATION_ENABLED=true \
OOS_DELIVERY_ART_WRITER_TOPOLOGY=single-writer \
make devint-up COMPOSITION=refinement-catalog \
  EXTRA_ARGS="--repo-path operator-orchestration-service=/absolute/reviewed/oos-worktree"
```

Without that explicit environment, `OOS_DELIVERY_ART_MUTATION_ENABLED=false`
and work-session mutation fails closed. The Console still uses its same-origin
server route; browser code never receives OOS, WGCF, OpenProject, Git, or source
executor credentials.

Profile convergence also removes direct Deployment overrides for
`CALLER_ALLOWED_IDS` and `CALLER_AUTH_SECRETS_JSON` before rollout. Those values
must come from the profile-owned environment Secret so stale commissioning
overlays cannot shadow the current caller bindings.

The profile generates distinct caller-specific credentials for the Governance
Operations Console and the host Delivery ART operator. The host operator uses
`operator:workspace-owner` for direct schema-v2 artifact operations. The
Console may author and persist Architecture Packets only through its existing
exact caller-to-operator binding and `x-oos-operator-id`; OOS records the
machine caller and accountable operator separately. Neither caller-specific
credential may reuse the compatibility shared broker secret.

The host Delivery source executor also activates the OOS Agent Gary consumer.
It reads the Platform-owned short-lived credential projection from
`${XDG_RUNTIME_DIR:-/tmp}/platform-engineering/agent-source-identity`, uses the
same Platform projection lock for every action, and loads the reviewed OOS
consumer contract from the selected OOS checkout. The profile does not copy a
GitHub App private key or token into its environment, container, state, or
browser surface. Human review and merge remain outside the Agent identity.

The same profile activates the Lifecycle Transition journal only under the
explicit `dev-integration` runtime profile. The journal has a separate durable
state directory under the profile root and explicit caller-to-owner writer
bindings. Broker restart or pod replacement must preserve accepted transition
records; missing state custody or bindings fail startup rather than falling
back to process memory. This does not activate WGCF transition evaluation,
Console consumption, stage, or production authority.

## What It Reuses

- canonical OpenProject proposal backlog provisioning surface from
  `platform-engineering`
- canonical OpenProject delivery ART provisioning surface from
  `platform-engineering`
- canonical delivery-art view sync surface from `platform-engineering`
- canonical OpenProject broker-identity surface from `platform-engineering`
- real broker API and real ART read/update path

The profile targets local `k3s` and defaults to
`KUBECONFIG=/etc/rancher/k3s/k3s.yaml`. Override that with `DEVINT_KUBECONFIG`
only if your local cluster uses a different kubeconfig path.

The API container uses an immutable published OOS runtime image for its Node,
Git, and Python toolchain. The profile still copies the selected local OOS
checkout into `/runtime` before launch, so the session manifest and source
mount remain the implementation truth. Startup fails before service readiness
if Git or Python is unavailable.

## What It Must Never Touch

- governed `stage` or `prod` backends
- the real `Workspace Proposals` runtime
- the real `Workspace Delivery ART` runtime
- shared governed Vault secrets
- governed rollout evidence
- Telegram delivery-management surfaces
- mutating smoke traffic for accepted-idea consumption

Mutating consume/backlink smoke now belongs in the disposable companion profile:

- `accepted-idea-delivery-mutation-smoke`

When the registered `refinement-catalog` composition is active, the profile
accepts only the same operator-scoped Temporal workflow namespace that it
already derives as `governance-${DEVINT_OPERATOR}`. A literal `default`, an
empty value, or another operator's namespace fails closed before the
Refinement worker starts. This keeps one durable history boundary per local
operator and does not create a second generic namespace.

## Conditional model-profile and durable bindings

Epic1332 extends this source profile; source landing alone does not commission
these capabilities. The exact Platform composition and final Security acceptance
remain prerequisites for operating qualification.

The existing model-profile request settings are forwarded through the API
configuration: `OOS_MODEL_PROFILE_REQUEST_ENABLED`,
`OOS_MODEL_PROFILE_REQUEST_CALLER_OPERATOR_BINDINGS_JSON`, and
`OOS_MODEL_PROFILE_FULFILLMENT_CALLER_IDS`. Request state has its own private
session directory, mounted only into the API at
`/var/lib/oos/model-profile-requests`. Platform must supply the existing
authenticated operator and distinct fulfillment callers before enabling the
service; this profile does not change review permissions or grant fulfillment
authority.

Durable execution still defaults to all three existing switches off and zero
workers. Before any runtime mutation, `up` reuses the existing OOS activation
validator for both API and workflow-worker roles. An enabled launch requires all
three switches, exact accepted evidence, and the configured Temporal target.
Partial switches, missing/altered/expired evidence or mismatched identities deny
launch. The fixed in-container manifest path is
`/var/run/oos/orchestration-activation/manifest.json`; Platform publishes the
bundle and relative evidence records into the session's private
`orchestration-activation` directory. Both processes mount it read-only and
revalidate it at use. The worker receives only the required runtime settings,
not the API caller credentials or request-state volume.

Normal restart uses the same valid manifest and generated queue. Changed
activation, revocation and generation retirement retain their existing owner
procedure. Do not set switches as an alternative to admission. See the
[durable operator surface](../../../docs/operations/durable-orchestration-operator-surface.md)
and [model-profile request procedure](../../../docs/operations/model-profile-request-operator-surface.md).

## Operator Actions

Run through the shared `platform-engineering` entrypoints:

- `make devint-up PROFILE=accepted-idea-delivery`
- `make devint-status PROFILE=accepted-idea-delivery`
- `make devint-access PROFILE=accepted-idea-delivery`
- `make devint-smoke PROFILE=accepted-idea-delivery`
- `make devint-down PROFILE=accepted-idea-delivery`
- `make devint-reset PROFILE=accepted-idea-delivery`
- `make devint-promote-check PROFILE=accepted-idea-delivery`

`http://localhost:18183/login` is the primary UI path for this local lane. The
profile exposes its OpenProject Service on stable NodePort `32183`; Platform's
existing `PlatformCoreHostStack` task maps Windows `127.0.0.1:18183` to that
WSL port and refreshes the mapping after restart. `make devint-access
PROFILE=accepted-idea-delivery` reports Kubernetes and Windows access health
and prints the disposable OpenProject admin credential; it does not own a
foreground tunnel. `make devint-status PROFILE=accepted-idea-delivery` reports
Kubernetes runtime health and localhost access health separately.
`make devint-up PROFILE=accepted-idea-delivery` now also synchronizes that
same admin password into the running OpenProject app after Helm rollout so the
printed credential stays valid.
It also converges the managed delivery-art views:

- `PM² Initiative Register`
- `ART Execution Kanban`
- `Program Increment Planning` when PI versions exist
- the roadmap-compatible backlog bucket for work that is not yet committed to a
  PI

While the persistent lane is up, the shared runner supervises a minute-level
host-side reconciler that heals the roadmap projection through the canonical
platform-admin sync surface from `platform-engineering`. The profile declares
the foreground service and a functional readiness probe; the runner owns
detach, process identity, source-bound command digest, logs, status, and
teardown. `make devint-down PROFILE=accepted-idea-delivery` stops the declared
service before suspending the rest of the lane.

Lifecycle semantics for this persistent profile:

- `make devint-down PROFILE=accepted-idea-delivery`
  - suspends the runtime but preserves OpenProject data and local profile state
- `make devint-up PROFILE=accepted-idea-delivery`
  - resumes or reconciles the preserved runtime
  - enables operator-login recovery for the exact active source paths
- operator login after a host or WSL restart
  - replays the same shared `up` lifecycle and reconciles the declared host
    services; it does not bypass profile validation
- `make devint-reset PROFILE=accepted-idea-delivery`
  - destructive rebuild that wipes the namespace, PVC-backed data, and local
    profile state

To test a worktree instead of the default repo root, pass repo overrides
through `EXTRA_ARGS`, for example:

```bash
make devint-up PROFILE=accepted-idea-delivery \
  EXTRA_ARGS="--repo-path operator-orchestration-service=/home/mfshaf7/worktrees/oos-delivery --repo-path platform-engineering=/home/mfshaf7/worktrees/platform-delivery"
```

## Dependency preparation during recovery

The API, orchestration worker and Refinement worker share only an npm download
cache under this operator profile's `npm-cache` state directory. Each init
container still creates fresh `node_modules` with `npm ci --omit=dev`, the selected
lockfile and npm integrity checks. The cache contains no caller credential or
business record and is never executable authority. It is disposable; a missing
cache downloads locked dependencies again. A symlink cache root is refused.
The directory is operator-owned, mode0700. Package installation drops to uid/gid
1000, including lifecycle scripts; it never writes cached packages as host root.

`--prefer-offline` reuses verified downloads. Fetches remain bounded at30seconds
with one retry; normal npm audit reporting is retained. Dependency preparation
has an eight-minute process bound, followed by a ten-minute worker rollout
allowance. These are failure deadlines, not expected startup durations. Failed
installation or rollout remains a failed profile and uses existing compensation;
no ready state is fabricated. The worker deployment-generation check retains its
separate three-minute bound. Normal down/restart preserves the package cache.
Do not point it at a developer's home cache or copy credentials into it.

The pinned API image contains a different dependency lock from current source;
its bundled dependencies are not silently substituted. The existing GHCR image
registry is not an npm package mirror. No new registry service is required for
this cache. Review and exact composed acceptance precede native activation.

## Smoke Scope

The shared `make devint-smoke PROFILE=accepted-idea-delivery` path is now
read-only. It exercises:

- broker readiness
- composed Refinement worker readiness and read-only Catalog projection when
  the `refinement-catalog` composition is active
- Workspace Intake and Inventory composition bindings and the dedicated
  Workspace Governance identity projection when `refinement-catalog` is active
- proposal backlog list read through the broker projection
- delivery artifact mutation draft creation and validation through the broker
- optimized ART active-session and initiative evidence packet reads through
  the broker
- landing-unit closeout evidence read for the first #650 optimized ART
  dogfood parent, proving the closeout evidence remains valid after automated
  child and parent closure
- proposal project verification through the local OpenProject API
- delivery-art project verification through the local OpenProject API

If you need the full mutating consume/backlink rehearsal, use:

- `make devint-smoke PROFILE=accepted-idea-delivery-mutation-smoke`

The persistent Windows mapping already owns `localhost:18183`. Run read-only
smoke on alternate local ports while keeping the canonical host header:

```bash
DEVINT_OPENPROJECT_LOCAL_PORT=28183 \
DEVINT_OPENPROJECT_HOST_HEADER=localhost:18183 \
DEVINT_BROKER_LOCAL_PORT=28180 \
make devint-smoke PROFILE=accepted-idea-delivery
```

## Stage Handoff Checks

The governed `stage` rehearsal for this active profile is not complete until it
proves these profile-owned checks:

- `broker readiness`
- `composed Work Design dependency and caller binding readiness`
- `composed Refinement and Catalog dependency, caller, credential, and profile binding readiness`
- `composed Workspace Intake and Inventory endpoint, caller, credential, exact-WGCF-revision, source-authority, and runtime-state readiness`
- `dedicated Workspace Governance identity projection and revocation readiness`
- `dedicated Refinement worker readiness and composition-owned teardown`
- `default-off Agent Console endpoint, caller, credential, operator binding, state custody, and teardown`
- `bounded Catalog control authorization and readback`
- `durable orchestration definition catalog and zero-replica worker`
- `lifecycle transition journal contract, persistent custody, and authenticated read access`
- `proposal backlog list read`
- `delivery artifact mutation draft workflow`
- `WGCF ART readiness is required for broker completion-style mutations`
- `optimized ART packet reads`
- `landing-unit closeout evidence read`
- `proposal project verification`
- `delivery-art project verification`

## Handoff

`dev-integration` does not promote its runtime directly.

Use `make devint-promote-check PROFILE=accepted-idea-delivery` to generate the
local promotion report. That report must stay aligned with the active profile
`stage_handoff.required_checks`; if the workflow surface changes, update the
profile contract and this README in the same work before treating the handoff
as ready.

Then move the winning source changes into the governed repo and stage path.

When the work still needs mutating consume/backlink rehearsal before stage, run
that proof through the disposable companion profile instead of the persistent
working lane:

- `make devint-up PROFILE=accepted-idea-delivery-mutation-smoke`
- `make devint-smoke PROFILE=accepted-idea-delivery-mutation-smoke`
- `make devint-down PROFILE=accepted-idea-delivery-mutation-smoke`

When that handoff reaches the PR path, use the workspace-level PR review and
optional advisory-review procedure in:

- [workspace-governance/docs/pull-request-review-and-automation.md](https://github.com/mfshaf7/workspace-governance/blob/main/docs/pull-request-review-and-automation.md)

## Design References

- [docs/contracts/accepted-idea-delivery-consumption-v1.md](../../../docs/contracts/accepted-idea-delivery-consumption-v1.md)
- [`platform-engineering/products/openproject/delivery-art-contract.md`](https://github.com/mfshaf7/platform-engineering/blob/main/products/openproject/delivery-art-contract.md)
- [`platform-engineering/docs/decisions/adr/ADR-013-openproject-proposal-to-delivery-split-and-one-art-model.md`](https://github.com/mfshaf7/platform-engineering/blob/main/docs/decisions/adr/ADR-013-openproject-proposal-to-delivery-split-and-one-art-model.md)

### Repeated activation and view freshness

Use the normal profile up command. It verifies the pinned OpenProject archive
locally before fetching a replacement. A successful Helm rollout records a
private digest. Matching chart, values, deployed revision, live resources,
referenced Secrets and ready workloads permit reuse. Missing evidence or drift
runs the normal upgrade. Remove only the local openproject-release.sha256
receipt to force that path on the next up. The application configuration,
identity and readiness checks still run. API and worker templates reload their
inputs as part of the apply, without a second forced restart.

The Delivery configuration already emits the roadmap result. The periodic
service also runs a full sync on start, after changes or uncertain observations,
and at least every 30 minutes while healthy. Between full runs it checks the
database and local result digests. A failed repair clears readiness. Stale
heartbeats cannot keep a wedged process ready. No credentials or work item
contents are stored in the change detector.
