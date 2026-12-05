import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { evaluateDeleteConflictEvidence } from "../../../../packages/core/src/delete-conflict-evidence.ts";

const id = /^[1-9]\d*$/u;
const runCommand = promisify(execFile);
const proofFile = "rad-delete-result.json";

export async function readDeleteProofArchive(bytes) {
  const directory = await mkdtemp(join(tmpdir(), "radius-delete-proof-"));
  try {
    const archive = join(directory, "proof.zip");
    await writeFile(archive, bytes);
    const { stdout: entries } = await runCommand("unzip", ["-Z1", archive], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024
    });
    if (entries !== `${proofFile}\n`)
      throw new Error("The force proof archive has unexpected entries.");
    const { stdout } = await runCommand("unzip", ["-p", archive, proofFile], {
      encoding: "buffer",
      timeout: 5000,
      maxBuffer: 1024 * 1024
    });
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      stdout
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function matchesRun(repo, url, run) {
  const prefix = `https://github.com/${repo}/actions/runs/${run}`.toLowerCase();
  return (
    typeof url === "string" &&
    url.toLowerCase().startsWith(prefix) &&
    /^(?:\/job\/[1-9]\d*)?\/?$/u.test(url.slice(prefix.length))
  );
}

export async function verifyApprovedDeployment(env, read, downloadProof) {
  const {
    APPROVED_DEPLOYMENT_ID: deployment,
    APPROVED_RUN_ID: approvedRun,
    APPROVED_RUN_ATTEMPT: approvedAttempt,
    GITHUB_RUN_ID: currentRun,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_REPOSITORY: repo,
    TARGET_ENVIRONMENT: environment,
    DECLARED_APPLICATION: application,
    FORCE_DELETE: force,
    APPROVED_FORCE_PROOF: proof
  } = env;
  if (!deployment && !approvedRun && !approvedAttempt && !proof) return;
  const [, artifactId, digest] =
    /^([1-9]\d*):([a-f0-9]{64})$/u.exec(proof ?? "") ?? [];
  const refuse = () => {
    throw new Error(
      "The approved deployment could not be verified as current. Refresh the Radius listing and confirm again. No cloud work was started."
    );
  };
  if (
    !id.test(deployment ?? "") ||
    !id.test(approvedRun ?? "") ||
    !id.test(approvedAttempt ?? "") ||
    !id.test(currentRun ?? "") ||
    attempt !== "1" ||
    approvedRun === currentRun ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") ||
    !environment ||
    (force === "true" ? !artifactId || !digest || !application : !!proof)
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

  const approvedPath = `/repos/${repo}/actions/runs/${approvedRun}`;
  async function verifyApprovedRun() {
    const original = await read(approvedPath);
    if (
      !Number.isSafeInteger(original?.id) ||
      String(original.id) !== approvedRun ||
      !Number.isSafeInteger(original.run_attempt) ||
      String(original.run_attempt) !== approvedAttempt ||
      original.event !== "workflow_dispatch" ||
      ![
        ".github/workflows/delete-application.yml",
        ".github/workflows/run-rad-commands.yml"
      ].includes(original.path) ||
      typeof original.repository?.full_name !== "string" ||
      original.repository.full_name.toLowerCase() !== repo.toLowerCase() ||
      original.status !== "completed" ||
      typeof original.conclusion !== "string" ||
      !original.conclusion ||
      (force === "true" &&
        (original.run_attempt !== 1 ||
          original.path !== ".github/workflows/delete-application.yml" ||
          original.conclusion !== "failure"))
    )
      refuse();
  }
  async function verifyForceProof(status) {
    async function checkProof() {
      await verifyApprovedRun();
      const list = await read(`${approvedPath}/artifacts?per_page=100`);
      if (
        !Array.isArray(list?.artifacts) ||
        list.artifacts.length !== list.total_count
      )
        refuse();
      const matches = list.artifacts.filter(
        (artifact) => artifact?.name === "rad-delete-result"
      );
      if (
        matches.length !== 1 ||
        String(matches[0].id) !== artifactId ||
        matches[0].expired !== false ||
        String(matches[0].workflow_run?.id) !== approvedRun
      )
        refuse();
    }
    if (status.state !== "failure" || typeof downloadProof !== "function")
      refuse();
    await checkProof();
    const source = await downloadProof(
      `/repos/${repo}/actions/artifacts/${artifactId}/zip`
    );
    if (
      typeof source !== "string" ||
      createHash("sha256").update(source).digest("hex") !== digest ||
      evaluateDeleteConflictEvidence(source, application).state !== "conflict"
    )
      refuse();
    await checkProof();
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
  const statusesPath = `${base}/${deployment}/statuses?per_page=1`;
  async function approvedStatus() {
    const statuses = await read(statusesPath);
    const status =
      Array.isArray(statuses) && statuses.length === 1 && statuses[0];
    if (
      !status ||
      !matchesRun(repo, status.log_url || status.target_url, approvedRun) ||
      !["success", "failure", "error"].includes(status.state)
    )
      refuse();
    return status;
  }
  const status = await approvedStatus();
  if (force === "true") {
    await verifyForceProof(status);
    if ((await approvedStatus()).state !== "failure") refuse();
  }
  const after = await orderedRecords();
  if (
    after.length !== before.length ||
    after.some(
      ({ id: value, node }, i) =>
        value !== before[i].id || node !== before[i].node
    )
  )
    refuse();
  await verifyApprovedRun();
}
