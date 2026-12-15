import { canonicalDigest } from "./canonical-json.js";

// A locally created branch and an initially empty remote are insufficient.
// Bind only the broker's confirmed new-ref push to the exact reviewed subject.
export function bindPublishedBranch(resources, session, publication) {
  if (!publication?.remote_branch_created) return resources;
  const { receipt_digest, state, ...receipt } = publication;
  const pr = receipt.pull_request;
  if (state !== "published" || receipt.action !== "publish-exact-source" ||
      receipt.remote_branch_created !== true || canonicalDigest(receipt) !== receipt_digest ||
      receipt.session_id !== session.session_id || receipt.owner_repo !== session.owner_repo ||
      receipt.landing_unit_id !== session.landing_unit_id ||
      receipt.branch !== session.landing_unit.branch || receipt.fetched_base !== session.landing_unit.base_commit ||
      !pr?.url || !pr.head_commit || receipt.pushed_head !== pr.head_commit) return resources;
  return resources.map(resource => {
    if (resource.resource_type !== "git-remote-branch" ||
        resource.ownership_provenance !== "ambiguous" ||
        resource.retention_class !== "policy-retained" || resource.outcome !== "pending" ||
        resource.locator.repo !== session.owner_repo || resource.locator.remote !== "origin" ||
        resource.locator.branch !== receipt.branch || resource.locator.ownership_marker !== session.session_id ||
        resource.locator.pull_request_ref !== `pending:${session.session_id}`) return resource;
    return {
      ...resource, ownership_provenance: "session-created", retention_class: "retire-on-terminal-close",
      locator: { ...resource.locator, expected_head_commit: pr.head_commit, pull_request_ref: pr.url },
    };
  });
}

// Both native source workflows require a complete plan before any deletion.
export async function retireMergedSource({ source, session, pullRequest, resources, publication }) {
  const bound = bindPublishedBranch(resources, session, publication);
  await source.prepareResourceRetirementExecution(session);
  const inspect = () => source.planResourceRetirement({ manifest: { resources: bound }, pullRequest, session });
  const plan = await inspect();
  if (plan.some(resource => !["removed", "eligible"].includes(resource.outcome))) return plan;
  for (const type of ["git-worktree", "git-local-branch", "git-remote-branch"]) {
    const resource = plan.find(entry => entry.resource_type === type);
    if (resource.outcome === "eligible") await source.retireResource({ resource, pullRequest, session });
  }
  return inspect();
}
