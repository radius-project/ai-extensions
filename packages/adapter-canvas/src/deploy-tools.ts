// Pure helpers behind the radius_deploy / radius_deploy_status tools, kept out of
// extension.ts so they can be tested without the SDK or a live canvas server.

import type { DeploymentTarget } from "@radius-project/core";
import { buildRemediation } from "@radius-project/core/remediations";
import {
  STAGE_MODEL_PATH,
  type DeployPreparationStage
} from "@radius-project/core/modeling";
import {
  fenceDeployDiagnostic,
  DEPLOY_DIAGNOSTIC_NOTE
} from "./deploy-diagnostics.js";

export interface DeployStatusInput {
  status?: string;
  errorKind?: string | null;
  deployRunUrl?: string | null;
  startedAt?: string | number | null;
  finishedAt?: string | number | null;
  error?: unknown;
  logs?: unknown;
}

export interface DeployStatusSummary {
  status: "in_progress" | "success" | "failed";
  errorKind: string | null;
  deployRunUrl: string | null;
  startedAt: string | number | null;
  finishedAt: string | number | null;
  diagnosticNote?: string;
  diagnostic?: string;
  error?: never;
  logTail?: never;
  resources?: never;
}

// Describe a started deploy back to the agent. A redeploy inside a repair loop
// also reports where it sits in that loop: the cap is stated once in the
// handoff prompt, which is easy to lose track of several repairs later, so it
// is repeated on every attempt alongside the server-side enforcement.
export function describeDeployStarted(
  payload: { targetRepo?: string; branch?: string; environment?: string } = {},
  result: { repairAttempt?: unknown; repairAttemptCap?: unknown } = {}
): string {
  const attempt = Number(result.repairAttempt) || 0;
  const cap = Number(result.repairAttemptCap) || 0;
  let budget = "";
  if (attempt > 0 && cap > 0) {
    budget =
      ` This is automatic repair attempt ${attempt} of ${cap}.` +
      (attempt >= cap ?
        " It is the last one: if it fails, report the failure to the user instead of redeploying again."
      : "");
  }
  return (
    `Deploy of ${payload.targetRepo}${payload.branch ? ` (branch ${payload.branch})` : ""} to environment "${payload.environment}" started.` +
    ` It deploys ${payload.branch || "that branch"} as it exists on GitHub, so confirm any repair was pushed.` +
    ` Poll the radius_deploy_status tool until it reports success or failed.${budget}`
  );
}

export const DEPLOY_LOG_TAIL_DEFAULT = 40;
export const DEPLOY_LOG_TAIL_MAX = 200;

// Compact the status payload: the raw response carries the full resource graph and
// up to 4000 log lines, which would swamp the agent's context. The error and log
// tail are workflow output, so they are returned as one fenced diagnostic block
// rather than raw strings, matching the repair handoff.
export function summarizeDeployStatus(
  d: DeployStatusInput = {},
  logLines?: number
): DeployStatusSummary {
  const status =
    d.status === "pending" || d.status === "in_progress" ? "in_progress"
    : d.status === "complete" ? "success"
    : d.status === "failed" ? "failed"
    : null;
  if (!status)
    throw new Error(
      "The deployment service returned a missing or invalid status."
    );
  const requested = Number(logLines) || DEPLOY_LOG_TAIL_DEFAULT;
  const cap = Math.min(Math.max(requested, 1), DEPLOY_LOG_TAIL_MAX);
  const logs = Array.isArray(d.logs) ? d.logs : [];
  const sections: string[] = [];
  if (d.error) sections.push(`error: ${d.error}`);
  const tail = logs.slice(-cap);
  if (tail.length)
    sections.push(`last ${tail.length} log line(s):\n${tail.join("\n")}`);
  const diagnostic = fenceDeployDiagnostic(sections.join("\n\n"));
  return {
    status,
    errorKind: d.errorKind || null,
    deployRunUrl: d.deployRunUrl || null,
    startedAt: d.startedAt || null,
    finishedAt: d.finishedAt || null,
    ...(diagnostic ?
      { diagnosticNote: DEPLOY_DIAGNOSTIC_NOTE, diagnostic }
    : {})
  };
}

const STAGE_SKILL = {
  plan: "radius-app-plan",
  complete: "radius-app-complete"
} as const satisfies Record<DeployPreparationStage, string>;

// What Copilot does in the session so the Deploy button can deploy the model
// in the session's workspace: run the modeling stages it still needs for the
// target's provider, publish it to the branch on GitHub, and deploy.
export interface DeploymentPreparation {
  target: Readonly<DeploymentTarget>;
  // In the order to run them. Empty when the model is ready but not on GitHub.
  stages: readonly DeployPreparationStage[];
  // Generated model paths to commit before the push. Empty pushes the branch
  // as it is.
  paths: readonly string[];
}

export function preparationSkills(preparation: {
  stages: readonly DeployPreparationStage[];
}): string {
  return preparation.stages.map((stage) => STAGE_SKILL[stage]).join(", then ");
}

export function preparationNeeds(preparation: {
  target: Readonly<DeploymentTarget>;
  stages: readonly DeployPreparationStage[];
}): string {
  return `The application model needs ${preparationSkills(preparation)} for ${preparation.target.provider} before it can deploy. Nothing was deployed.`;
}

// An environment name reaches the prompt and the radius_deploy call, so a name
// that could end a quoted value or start a new line is refused.
const PROMPT_SAFE_ENVIRONMENT = /^[^\u0000-\u001f\u007f`"\\]{1,255}$/;

export type DeployPreparationPrompt =
  | { ok: true; prompt: string; displayPrompt: string }
  | { ok: false; error: string };

// The prompt that the Deploy button queues when the model in the session's
// worktree is not deployable from GitHub yet. Copilot asks once before it
// commits and pushes, then deploys, so the user does not click Deploy again.
export function deployPreparationPrompt(
  preparation: DeploymentPreparation,
  nodeCommand: string | null
): DeployPreparationPrompt {
  const { repo, branch, environment, provider } = preparation.target;
  // The same rules as the canvas push action, so the branch and paths that
  // reach git are ones Radius would push itself.
  const publish = buildRemediation("git-push-branch", {
    branch,
    currentBranch: branch,
    paths: preparation.paths.join(",")
  });
  if (!publish.ok) return { ok: false, error: publish.reason };
  if (!PROMPT_SAFE_ENVIRONMENT.test(environment))
    return {
      ok: false,
      error: `Radius will not hand environment ${JSON.stringify(environment)} to Copilot, because its name has a quote, backslash, backtick, or control character.`
    };
  // Signed off, so a branch that enforces DCO accepts the push. The user's own
  // git settings still decide whether the commit is signed.
  const commands = publish.remediation.displayCommand
    .split("\n")
    .map((line) => line.replace(/^git commit /, "git commit --signoff "));
  const push = commands[commands.length - 1];
  const paths = publish.remediation.params.paths;
  const skills = preparationSkills(preparation);
  const steps = [
    `In this session's workspace, run \`git branch --show-current\`. If it does not print \`${branch}\`, tell the user that the workspace is on another branch, and stop.`
  ];
  if (preparation.stages.length > 0)
    steps.push(
      `Run these skills on \`${STAGE_MODEL_PATH}\` in order, each with \`--provider ${provider}\`: ${skills}. Before each one, read \`.radius/app.origin.json\`, and skip the skill when the record already has its \`stage\`, or \`"complete"\`, with \`"provider": "${provider}"\`. ` +
        (nodeCommand ?
          `Run each skill script with ${JSON.stringify(nodeCommand)} in place of \`node\`; quote it, and in PowerShell start the command with \`&\`. Never install Node.js.`
        : "Radius could not find a Node.js runtime for the skill scripts. Stop and ask the user how to run Node.js; never install it.") +
        " If a stage fails or stops, tell the user which stage stopped and why, and that nothing was deployed, and stop."
    );
  const status = `git status --porcelain -uall -- ${paths.split(",").join(" ")}`;
  // Radius commits the deploy workflows to the branch on GitHub through the
  // API, so a branch deployed before is often ahead of the workspace and a
  // plain push is rejected. Merging keeps the workspace's commits, and their
  // signatures, as they are; a rebase would rewrite them.
  const remote = `git ls-remote --exit-code origin refs/heads/${branch}`;
  // Full ref names: a short name also matches other branches ending in it,
  // and a tag of the same name wins over the branch.
  const fetch = `git fetch origin refs/heads/${branch}`;
  const ahead = "git log --oneline HEAD..FETCH_HEAD";
  steps.push(
    `The deploy runs on GitHub Actions from branch \`${branch}\` as it is on GitHub. ` +
      (paths ? `Run \`${status}\` to list the files you would commit. ` : "") +
      `Run \`${remote}\`. If it exits 2, the branch is not on GitHub yet. If it exits 0, run \`${fetch}\` and \`${ahead}\` to list the commits GitHub has that this workspace lacks, such as the deploy workflows Radius adds. If one of these commands fails, tell the user what failed and that nothing was deployed, and stop. ` +
      `Ask the user once whether you may ` +
      (paths ? "commit the listed files, naming each one, " : "") +
      `merge the listed commits, naming each one, and push \`${branch}\` to GitHub` +
      `, and then deploy to environment \`${environment}\`. Do not commit or push without a yes. If they do not say yes, tell them that nothing was deployed and that selecting Deploy in the Radius canvas asks again, and stop.`,
    `Run \`git branch --show-current\` again, and if it does not print \`${branch}\`, tell the user that the workspace changed branch and nothing was deployed, and stop. ` +
      (paths ?
        `Run \`${status}\` again. If it lists a file the user did not approve, ask again before you continue. If it lists files, run these commands in order:\n\n\`\`\`console\n${commands.slice(0, -1).join("\n")}\n\`\`\`\n\nStage and commit only these paths. `
      : "") +
      `If the branch is on GitHub, run \`${fetch}\` and \`${ahead}\` again. If it lists a commit the user did not approve, ask again before you continue. If it lists commits, run \`git merge --no-edit --signoff FETCH_HEAD\`. Merge, never rebase: a rebase rewrites this workspace's commits and drops their signatures. If the merge stops on a conflict, run \`git merge --abort\`, tell the user, and stop. Then run \`${push}\`.` +
      " Run them from this session's workspace. If a command fails, tell the user what failed and that nothing was deployed, and stop.",
    `Call the radius_deploy tool with repo ${JSON.stringify(repo)}, branch ${JSON.stringify(branch)}, environment ${JSON.stringify(environment)}, and provider ${JSON.stringify(provider)}. Then poll the radius_deploy_status tool with the observationId it returns until it reports success or failed, and tell the user the result and the workflow run URL. If it fails, tell the user why, and ask before you change the model or deploy again.`
  );
  const reason =
    preparation.stages.length > 0 ?
      `The application model needs ${skills} before it can deploy.`
    : `The deploy runs from GitHub, and branch \`${branch}\` on GitHub does not have the application model in this workspace yet.`;
  return {
    ok: true,
    prompt: `The user clicked Deploy in the Radius canvas for branch \`${branch}\` of ${repo} and environment \`${environment}\`. ${reason} Nothing was deployed yet. Do these steps once:\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
    displayPrompt:
      preparation.stages.length > 0 ?
        `Preparing the Radius model on branch \`${branch}\` and deploying it to environment \`${environment}\`.`
      : `Publishing branch \`${branch}\` and deploying it to environment \`${environment}\`.`
  };
}
