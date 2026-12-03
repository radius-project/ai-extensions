const id = /^[1-9]\d*$/u;

function matchesRun(repo, url, run) {
  const prefix = `https://github.com/${repo}/actions/runs/${run}`.toLowerCase();
  return (
    typeof url === "string" &&
    url.toLowerCase().startsWith(prefix) &&
    /^(?:\/job\/[1-9]\d*)?\/?$/u.test(url.slice(prefix.length))
  );
}

export async function verifyApprovedDeployment(env, read) {
  const {
    APPROVED_DEPLOYMENT_ID: deployment,
    APPROVED_RUN_ID: approvedRun,
    GITHUB_RUN_ID: currentRun,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_REPOSITORY: repo,
    TARGET_ENVIRONMENT: environment
  } = env;
  if (!deployment && !approvedRun) return;
  const refuse = () => {
    throw new Error(
      "The approved deployment could not be verified as current. Refresh the Radius listing and confirm again. No cloud work was started."
    );
  };
  if (
    !id.test(deployment ?? "") ||
    !id.test(approvedRun ?? "") ||
    !id.test(currentRun ?? "") ||
    attempt !== "1" ||
    approvedRun === currentRun ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") ||
    !environment
  )
    refuse();

  const base = `/repos/${repo}/deployments`;
  const history = `${base}?environment=${encodeURIComponent(environment)}&per_page=10`;
  async function orderedRecords() {
    const rows = await read(history);
    if (!Array.isArray(rows) || rows.length < 2) refuse();
    const ids = rows.map((row) => row?.id);
    const nodes = rows.map((row) => row?.node_id);
    if (
      ids.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
      new Set(ids).size !== ids.length ||
      nodes.some((value) => typeof value !== "string" || !value) ||
      new Set(nodes).size !== nodes.length ||
      rows.some((row) => row?.environment !== environment)
    )
      refuse();
    return ids.map((value, i) => ({ id: String(value), node: nodes[i] }));
  }

  const before = await orderedRecords();
  if (before[1]?.id !== deployment) refuse();
  const runPath = `/repos/${repo}/actions/runs/${currentRun}`;
  const run = await read(runPath);
  if (
    !Number.isSafeInteger(run?.id) ||
    String(run.id) !== currentRun ||
    run.run_attempt !== 1 ||
    run.event !== "workflow_dispatch" ||
    run.path !== ".github/workflows/delete-application.yml" ||
    typeof run.repository?.full_name !== "string" ||
    run.repository.full_name.toLowerCase() !== repo.toLowerCase() ||
    typeof run.node_id !== "string" ||
    !run.node_id
  )
    refuse();
  const jobs = await read(`${runPath}/attempts/${attempt}/jobs?per_page=30`);
  if (
    !Array.isArray(jobs?.jobs) ||
    jobs.jobs.length === 0 ||
    jobs.total_count !== jobs.jobs.length ||
    jobs.jobs.length > 30
  )
    refuse();
  const ids = jobs.jobs.map((job) => job?.node_id);
  if (
    ids.some((value) => typeof value !== "string" || !value) ||
    new Set(ids).size !== ids.length
  )
    refuse();
  // Status URLs are writer-controlled; a GitHub-populated job/deployment
  // relationship is required before excluding the current run's record.
  const links = await read("/graphql", {
    query: `query($ids: [ID!]!) { nodes(ids: $ids) {
      ... on CheckRun {
        id
        checkSuite { workflowRun { id } }
        deployment { id environment }
      }
    } }`,
    variables: { ids }
  });
  const nodes = links?.data?.nodes;
  if (
    links?.errors ||
    !Array.isArray(nodes) ||
    nodes.length !== ids.length ||
    nodes.some(
      (node, i) =>
        node?.id !== ids[i] ||
        node.checkSuite?.workflowRun?.id !== run.node_id ||
        !Object.hasOwn(node, "deployment")
    )
  )
    refuse();
  const linked = nodes.filter((node) => node.deployment !== null);
  const own = linked.length === 1 ? linked[0].deployment : null;
  if (own?.environment !== environment || own.id !== before[0].node) refuse();
  const statuses = await read(`${base}/${deployment}/statuses?per_page=1`);
  const status = Array.isArray(statuses) && statuses[0];
  if (
    !status ||
    !matchesRun(repo, status.log_url || status.target_url, approvedRun) ||
    !["success", "failure", "error"].includes(status.state)
  )
    refuse();
  const after = await orderedRecords();
  if (
    after.length !== before.length ||
    after.some(
      ({ id: value, node }, i) =>
        value !== before[i].id || node !== before[i].node
    )
  )
    refuse();
}
