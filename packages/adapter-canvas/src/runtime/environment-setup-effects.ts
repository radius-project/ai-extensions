import {
  ensureAzureServicePrincipal,
  assertSetupExecutionActive,
  isSetupExecutionInterrupted,
  LEGACY_DEPLOY_WORKFLOW_FILE
} from "@radius-project/core";
import { createAzureRecoveryPort } from "../server/services/azure-setup-recovery.js";
import { createGkeKubectl } from "../server/services/gke-cluster-access.js";
import { createTemporaryKubeconfig } from "../server/services/temporary-kubeconfig.js";
import { writeFileSync } from "node:fs";
import type { RemediationView } from "@radius-project/core";
import {
  BARE_GH_COMMAND_PRESENTATION,
  displayGhCommand,
  presentedRemediationView
} from "../gh-command-display.js";
import {
  describeMissingGitHubAppAccess,
  GITHUB_APP_ACCESS_PROBES,
  isGitHubAppBotLogin
} from "../github-app-installation.js";
import {
  cliExec,
  ghApiJson,
  getGitHubIdentity,
  getGhPackageCredentials,
  createSelectedGhExecutor,
  selectedGhApiJson
} from "../gh.js";
import type { GitHubIdentityAccount, SelectedGhExecutor } from "../gh.js";
import {
  buildAppDeleteArgs,
  buildFederatedCredentialDeleteArgs,
  isAzResourceNotFound,
  GITHUB_API_VERSION
} from "../azure-oidc.js";
import type { GitHubJsonResponse } from "../azure-oidc.js";
import {
  operations,
  toClientView,
  addLegacyStep,
  getSetupArtifactLedger,
  recordCleanupState,
  recordCleanupDeletion,
  cleanupArtifactIdentity,
  cleanupTargetKey,
  formatGitHubEnvironmentLabel,
  hasReachedSetupCommitPoint,
  projectCleanupSummary,
  finish,
  providerRecoveryManualGuidance,
  settleProviderMutation,
  unresolvedProviderMutations,
  githubEnvironmentVariableRollbackTargets,
  workflowRollbackCommitState,
  workflowRollbackTargets
} from "../operations.js";
import type {
  SetupCleanupArtifactType,
  SetupCleanupOutcome,
  SetupCleanupResult
} from "../operations.js";
import { explainRepoAccessForEnvSetup } from "../deploy.js";
import { honorStopBoundary } from "../server/services/operation-stop-boundary.js";
import { runWorkflowRollback } from "../server/services/workflow-rollback.js";
import type { WorkflowRollbackPorts } from "../server/services/workflow-rollback.js";
import { createSelectedWorkflowRollbackCommand } from "../server/services/workflow-rollback-ports.js";
import type { WorkflowRollbackCommand } from "../server/services/workflow-rollback-ports.js";
import {
  rollbackGitHubEnvironmentVariables,
  type GitHubVariableCommand
} from "../server/services/github-environment-variable-rollback.js";
import { createSelectedNamespaceClaimsPorts } from "../server/services/create-environment-namespace-claims.js";
import type { EnvironmentAccountContext } from "./environment-account-context.js";
import { toGhCommandResult } from "../server/services/gh-command-result.js";
import { isNotFoundResponse } from "../server/services/branch-absence.js";
import {
  buildGitHubEnvironmentDeleteArgs,
  parseEnvironmentProviderId
} from "../server/services/github-environment.js";
import {
  CleanupJournalPersistenceError,
  type CleanupIdentityVerdict,
  executeJournaledCleanupDeletion,
  isCleanupDeletionKind,
  type CleanupDeletionCommandResult,
  type CleanupDeletionOutcome,
  type ExactIdentityRead
} from "../server/services/cleanup-deletion-journal.js";
import type { ResourceAbsenceProof } from "../server/services/resource-absence.js";
import {
  environmentListingArgs,
  environmentNameFromApiPath,
  environmentsApiPath,
  proveEnvironmentAbsent
} from "../server/services/environment-absence.js";
import type { RemediationReference } from "../server/services/environment-operation.js";
import {
  assessSetupPackageWriteAccess,
  preflightSetupRepository,
  selectedSetupPackageIdentity
} from "@radius-project/core";
import { errorMessage, optionalString, record } from "./util.js";
export interface CommandResult {
  code: string | number;
  stdout: string;
  stderr: string;
  // Set when the runner's timeout killed the child. The command's outcome is
  // then unknown, so no credential fallback may re-run it.
  timedOut?: boolean;
}

export async function guardStopBoundary({
  operation,
  boundary,
  persist,
  report,
  respond
}: {
  operation: any;
  boundary: string;
  persist: () => Promise<void>;
  report?: (diagnostic: { code: string; message: string }) => void;
  respond: (status: number, body: Record<string, unknown>) => void;
}): Promise<boolean> {
  const proceed = await honorStopBoundary({
    operation,
    boundary,
    persist,
    report
  });
  if (proceed) return true;
  respond(200, {
    cancelled: true,
    code: "operation-stopped",
    boundary,
    operationId: operation.operationId,
    operation: toClientView(operation)
  });
  return false;
}

interface ChildProcessInput {
  stdin: { end(): unknown } | null;
}

export function endChildInput(child: ChildProcessInput): void {
  try {
    child.stdin?.end();
  } catch (_error: unknown) {
    // Closing stdin is best-effort; the command callback remains authoritative.
  }
}

export function runCliCommand(
  cmd: string,
  args: string[],
  timeout = 60000
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = cliExec(cmd, args, { timeout }, (err, stdout, stderr) => {
      resolve(toGhCommandResult(err, stdout, stderr));
    });
    endChildInput(child);
  });
}

export function runAwsCli(args: string[]): Promise<CommandResult> {
  return runCliCommand("aws", args);
}

// Enabling APIs and creating a pool take longer than other CLI calls.
export function runGcloudCli(args: string[]): Promise<CommandResult> {
  return runCliCommand("gcloud", args, 180000);
}

// kubectl against a GKE cluster with the developer's gcloud token, for the
// RBAC binding GCP setup creates and environment delete removes.
export const withGkeKubectl = createGkeKubectl({
  createTemporaryKubeconfig,
  write: (path, content) => writeFileSync(path, content, { mode: 0o600 }),
  runKubectl: (args) => runCliCommand("kubectl", args, 60000)
});

export async function runGitHubJsonRequest(
  apiPath: string,
  executor?: SelectedGhExecutor,
  assertActive?: () => void
): Promise<GitHubJsonResponse> {
  const result =
    executor ?
      await selectedGhApiJson(executor, apiPath, assertActive)
    : await ghApiJson(apiPath, {
        headers: { "X-GitHub-Api-Version": GITHUB_API_VERSION }
      });
  return {
    ok: result.ok,
    status: result.status,
    json:
      (
        result.json !== null &&
        typeof result.json === "object" &&
        !Array.isArray(result.json)
      ) ?
        record(result.json)
      : null,
    stderr: result.stderr
  };
}

export const VERIFY_WORKFLOW_FILE = "radius-verify-credentials.yml";

export const namespaceClaimsFor = (
  accountContext: Pick<EnvironmentAccountContext, "getExecutor">,
  operationId: string
) => {
  const executor = accountContext.getExecutor(operationId);
  return executor ? createSelectedNamespaceClaimsPorts(executor) : null;
};

export type EnvironmentOperationRunner = (
  operationId: string,
  commandId?: string
) => Promise<void>;

export function cleanupProviderRecoveryDisposition(operation: any): {
  blockers: ReturnType<typeof unresolvedProviderMutations>;
  mayStartDestructiveCleanup: boolean;
  mayCompleteCleanup: boolean;
} {
  const blockers = unresolvedProviderMutations(operation);
  return {
    blockers,
    mayStartDestructiveCleanup: blockers.every(
      (mutation) => mutation.kind === "github_branch.delete"
    ),
    mayCompleteCleanup: blockers.length === 0
  };
}

export function sleepMs(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function deleteLegacyDeployWorkflow(
  targetRepo: string,
  executor?: SelectedGhExecutor,
  beforeDelete?: () => Promise<boolean>,
  branch?: string
): Promise<boolean | "cancelled"> {
  const path = ".github/workflows/" + LEGACY_DEPLOY_WORKFLOW_FILE;
  const contentPath =
    "/repos/" +
    targetRepo +
    "/contents/" +
    path +
    (branch ? "?ref=" + encodeURIComponent(branch) : "");
  if (executor) {
    const lookup = await executor.run(["api", contentPath, "--jq", ".sha"], {
      timeout: 30000
    });
    const sha = lookup.code === 0 ? lookup.stdout.trim() : "";
    if (!sha) return false;
    if (beforeDelete && !(await beforeDelete())) return "cancelled";
    // Answering `true` for a DELETE that failed would report a removal that did
    // not happen, and the legacy workflow would keep double-triggering
    // alongside the new dispatcher with nothing saying so.
    const removed = await executor.run(
      [
        "api",
        "--method",
        "DELETE",
        "/repos/" + targetRepo + "/contents/" + path,
        "-f",
        "message=Remove legacy Radius deploy workflow (replaced by run-rad-commands.yml)",
        "-f",
        "sha=" + sha,
        ...(branch ? ["-f", "branch=" + branch] : [])
      ],
      { timeout: 30000 }
    );
    return removed.code === 0 || removed.code === "0";
  }
  return new Promise((resolve, reject) => {
    cliExec(
      "gh",
      ["api", contentPath, "--jq", ".sha"],
      { timeout: 30000 },
      (err, stdout) => {
        const sha = err ? "" : (stdout || "").trim();
        if (!sha) {
          resolve(false);
          return;
        }
        void (async () => {
          if (beforeDelete && !(await beforeDelete())) {
            resolve("cancelled");
            return;
          }
          cliExec(
            "gh",
            [
              "api",
              "--method",
              "DELETE",
              "/repos/" + targetRepo + "/contents/" + path,
              "-f",
              "message=Remove legacy Radius deploy workflow (replaced by run-rad-commands.yml)",
              "-f",
              "sha=" + sha,
              ...(branch ? ["-f", "branch=" + branch] : [])
            ],
            { timeout: 30000 },
            (deleteErr) => resolve(!deleteErr)
          );
        })().catch(reject);
      }
    );
  });
}

export interface CleanupGitHubContext {
  rollbackCommand: WorkflowRollbackCommand;
  deleteEnvironment(args: string[]): Promise<void>;
  /** Reads an exact resource back through the same selected account. */
  readEnvironment(args: string[]): Promise<CommandResult>;
}

export async function resolveCleanupGitHubContext({
  targets,
  selectedLogin,
  createExecutor = createSelectedGhExecutor,
  formatError = errorMessage,
  isStopped
}: {
  targets: readonly { artifactType: string }[];
  selectedLogin: string;
  createExecutor?: (login: string) => Promise<SelectedGhExecutor>;
  formatError?: (error: unknown) => string;
  isStopped?: () => boolean;
}): Promise<CleanupGitHubContext> {
  const needsGitHub = targets.some(
    (entry) =>
      entry.artifactType === "workflow_file" ||
      entry.artifactType === "github_environment_variable" ||
      entry.artifactType === "github_environment"
  );
  let executor: SelectedGhExecutor | null = null;
  let unavailable = "";
  if (needsGitHub) {
    if (!selectedLogin) {
      unavailable =
        "The operation record does not name the GitHub account that created these artifacts.";
    } else {
      try {
        executor = await createExecutor(selectedLogin);
        assertSetupExecutionActive(isStopped);
        await executor.verifyIdentity();
        assertSetupExecutionActive(isStopped);
      } catch (error) {
        if (isSetupExecutionInterrupted(error)) throw error;
        unavailable = formatError(error);
      }
    }
  }
  const failure = unavailable || "The selected GitHub account is unavailable.";
  return {
    rollbackCommand:
      executor ?
        createSelectedWorkflowRollbackCommand(executor)
      : async () => ({
          ok: false,
          status: null,
          stdout: "",
          stderr: failure
        }),
    readEnvironment:
      executor ?
        (args) => executor.run(args, { timeout: 12000 })
      : async () => ({ code: 1, stdout: "", stderr: failure }),
    deleteEnvironment:
      executor ?
        async (args) => {
          const deleted = await executor.run(args, { timeout: 20000 });
          if (deleted.code === 0 || deleted.code === "0") return;
          const detail = (deleted.stderr || deleted.stdout || "").trim();
          if (!deleted.timedOut) {
            throw new Error(
              detail || "Could not delete the GitHub environment."
            );
          }
          const path = args.at(-1) || "";
          const reread = await executor.run(["api", path], { timeout: 12000 });
          if (reread.code === 0 || reread.code === "0") {
            throw new Error(
              "Outcome unknown after provider timeout; Radius will not repeat this delete blindly. The GitHub environment identity is still present, and deleting it by name again could remove a replacement resource."
            );
          }
          if (
            /(?:HTTP\s+404|\bNot Found\b)/i.test(
              `${reread.stderr}\n${reread.stdout}`
            )
          ) {
            // GitHub answers 404 both for an environment that is gone and for
            // one this token is not allowed to see, and it decides that per
            // resource: reading the repository proves nothing about the Actions
            // environments API. So the corroborating read is the environments
            // listing itself, read to its end by the same executor, and absence
            // only means absence when the whole listing came back without it.
            const proof = await proveEnvironmentAbsentAt(path, (args) =>
              executor.run(args, { timeout: 12000 })
            );
            if (proof.state === "absent") return;
            throw new Error(
              "Outcome unknown after provider timeout; Radius will not repeat this delete blindly. " +
                proof.detail
            );
          }
          throw new Error(
            "Outcome unknown after provider timeout; Radius will not repeat this delete blindly. GitHub environment state could not be read safely."
          );
        }
      : async () => {
          throw new Error(failure);
        }
  };
}

/**
 * Prove the environment an API path names absent, through the same account.
 *
 * Shared by the timed-out delete and the journal's reconcile so the two cannot
 * disagree: neither may read a bare 404 from the environment endpoint as
 * absence, because GitHub returns that for a hidden environment too.
 */
async function proveEnvironmentAbsentAt(
  environmentApiPath: string,
  run: (args: string[]) => Promise<CommandResult>,
  recordedProviderId?: string | null
): Promise<ResourceAbsenceProof> {
  const name = environmentNameFromApiPath(environmentApiPath);
  const listingPath = environmentsApiPath(environmentApiPath);
  if (!name || !listingPath) {
    return {
      state: "unknown",
      detail:
        "Radius could not derive the environments listing for the path it deleted through."
    };
  }
  return proveEnvironmentAbsent({
    repo: listingPath.replace(/^\/repos\//, "").replace(/\/environments$/, ""),
    name,
    recordedProviderId,
    ports: {
      listEnvironments: (page) =>
        run(environmentListingArgs(listingPath, page)),
      readEnvironment: () => run(["api", environmentApiPath])
    }
  });
}

export async function deleteNewlyCreatedGitHubEnvironment(
  artifact:
    | { state?: string | null; repo?: string | null; name?: string | null }
    | null
    | undefined,
  runDelete: (args: string[]) => Promise<unknown> = (args) =>
    ghOrThrow(args, 20000)
): Promise<boolean> {
  if (!artifact || artifact.state !== "created") return false;
  const repo = optionalString(artifact.repo);
  const name = optionalString(artifact.name);
  if (!repo || !name) return false;
  await runDelete([
    "api",
    "--method",
    "DELETE",
    `/repos/${repo}/environments/${encodeURIComponent(name)}`
  ]);
  return true;
}

function buildRoleAssignmentDeleteArgs({
  assignmentId,
  objectId,
  role,
  scope
}: {
  assignmentId?: string;
  objectId: string;
  role: string;
  scope: string;
}): string[] {
  if (assignmentId) {
    const assignmentResourceId = `${scope.replace(
      /\/+$/,
      ""
    )}/providers/Microsoft.Authorization/roleAssignments/${assignmentId}`;
    return [
      "role",
      "assignment",
      "delete",
      "--ids",
      assignmentResourceId,
      "--output",
      "none"
    ];
  }
  return [
    "role",
    "assignment",
    "delete",
    "--assignee-object-id",
    objectId,
    "--role",
    role,
    "--scope",
    scope,
    "--output",
    "none"
  ];
}

function buildServicePrincipalDeleteArgs({ id }: { id: string }): string[] {
  return ["ad", "sp", "delete", "--id", id];
}

function isAzureCleanupNotFound(
  artifactType: string,
  result: Partial<CommandResult> | null | undefined
): boolean {
  const detail = `${result?.stderr || ""}\n${result?.stdout || ""}`;
  if (artifactType === "role_assignment") {
    if (result?.code === 0 || result?.code === "0") {
      try {
        const matches = JSON.parse(String(result.stdout || ""));
        if (Array.isArray(matches) && matches.length === 0) return true;
      } catch {
        // Fall through to the provider's diagnostic text.
      }
    }
    return /No matched assignments were found to delete|No matching role assignments were found|The role assignment does not exist/i.test(
      detail
    );
  }
  return (
    isAzResourceNotFound(detail) ||
    /FederatedIdentityCredential.*not found|service principal.*not found|application.*not found|does not exist/i.test(
      detail
    )
  );
}

function cleanupTargetLabel(
  artifactType: string,
  artifact: Record<string, unknown>
): string {
  if (artifactType === "role_assignment") {
    return `${String(artifact.role || "")} @ ${String(artifact.scope || "")}`;
  }
  if (artifactType === "federated_credential") {
    return `${String(artifact.name || "")} @ ${String(artifact.subject || "")}`;
  }
  if (artifactType === "service_principal") {
    return String(artifact.appId || artifact.objectId || "");
  }
  return String(artifact.appId || "");
}

/**
 * Find or create the Service Principal for an App Registration, and say which
 * of the two actually happened.
 *
 * Three outcomes, deliberately not two:
 *
 *   reused            — the lookup that runs *before* any create found it, so
 *                       it existed independently of this attempt.
 *   created           — the lookup found nothing and `az ad sp create`
 *                       succeeded, so this attempt made it and may remove it.
 *   created_candidate — the lookup found nothing, the create's outcome could
 *                       not be established, and a later lookup found a
 *                       principal anyway. Radius very likely created it, but
 *                       "very likely" is not a licence to delete, and calling
 *                       it `reused` would claim something provably false: it
 *                       was absent moments ago.
 *
 * Collapsing the third case into `reused` is what put a Service Principal this
 * setup created under "Radius will keep — reused" and out of every rollback.
 *
 * The create itself is journaled when a recovery port is supplied. Without one,
 * a restart between the request and its answer left no record that a create had
 * been issued at all, so the next attempt reran it — the one replay the
 * journal exists to prevent.
 */
export async function ensureServicePrincipal(
  clientId: string,
  runAz: (args: string[]) => Promise<Partial<CommandResult>>,
  mutationRecovery?: {
    isStopped(): boolean;
    operation: object & { operationId: string };
    persist(): Promise<void>;
  },
  beforeCreate: () => Promise<boolean> = async () => true,
  sleep: (milliseconds: number) => Promise<void> = sleepMs
) {
  return ensureAzureServicePrincipal(
    clientId,
    runAz,
    mutationRecovery ?
      createAzureRecoveryPort(
        mutationRecovery.operation,
        mutationRecovery.persist,
        mutationRecovery.isStopped
      )
    : undefined,
    beforeCreate,
    sleep
  );
}

/**
 * Hand every deletion this pass could not settle to the customer.
 *
 * Reconciliation only ever runs against a live record, so an unresolved cleanup
 * delete on a record that is about to become terminal would stay unresolved for
 * the life of the extension — blocking the destructive commands, blocking a
 * forward retry, and holding the repository lock with nothing able to release
 * it. Naming the resource converts that into a refusal the panel can show and
 * the customer can act on, and releases the lock so a fresh setup is possible.
 */
export function quarantineUnsettledCleanupDeletions(op: any): number {
  const unsettled = unresolvedProviderMutations(op).filter((mutation) =>
    isCleanupDeletionKind(mutation.kind)
  );
  for (const mutation of unsettled) {
    settleProviderMutation(
      op,
      mutation.mutationId,
      "manual_required",
      `Radius issued one delete for ${mutation.kind.replace(".cleanup_delete", "")} ${mutation.target} and could not establish whether it took effect. ` +
        "It will not repeat that delete. Check that resource and remove it yourself if it is unwanted, then start a new setup."
    );
  }
  return unsettled.length;
}

export async function cleanupAzureSetupArtifacts(
  op: any,
  {
    runAz: runAzCommand,
    steps,
    only,
    onResultRecorded,
    persistJournal,
    isStopped
  }: {
    runAz: (args: string[]) => Promise<Partial<CommandResult>>;
    steps?: string[];
    // The stable keys a retry is allowed to touch. Rebuilding the full deletion
    // set instead would re-issue deletes for artifacts an earlier attempt
    // already removed and, worse, silently drop the ones it could not.
    only?: ReadonlySet<string> | null;
    // Called after each result is written into the ledger, so a caller that
    // owns durable storage can save one deletion before the next one starts.
    onResultRecorded?: () => Promise<void> | void;
    // Writes the mutation journal to disk. Supplied wherever durable storage
    // exists, because a delete that is not written down before it is issued is
    // one a later attempt cannot tell from a delete that never happened.
    persistJournal?: () => Promise<void>;
    isStopped?: () => boolean;
  }
): Promise<{
  attempt: number;
  state: "not_needed" | "succeeded" | "succeeded_with_warnings" | "interrupted";
  results: SetupCleanupResult[];
  warnings: string[];
  attemptedKeys: Set<string>;
}> {
  const ledger = getSetupArtifactLedger(op);
  const attempt = Number(ledger?.cleanup?.attempts || 0) + 1;
  if (isStopped?.())
    return {
      attempt,
      state: "interrupted",
      results: [],
      warnings: [],
      attemptedKeys: new Set()
    };
  const runAz = (args: string[]) => {
    assertSetupExecutionActive(isStopped);
    return runAzCommand(args);
  };
  const priorResults =
    Array.isArray(ledger?.cleanup?.results) ? ledger.cleanup.results : [];
  if (!ledger) {
    return {
      attempt,
      state: "not_needed",
      results: [],
      warnings: [],
      attemptedKeys: new Set()
    };
  }

  const deletions: Array<{
    artifactType: SetupCleanupArtifactType;
    artifact: Record<string, unknown>;
    args?: string[];
    readArgs?: string[];
    // Reads the resource's own immutable id, for kinds addressed by a name the
    // customer may reuse. Present together with the id the ledger recorded.
    identityArgs?: string[];
    recordedProviderId?: string | null;
    missingDetail?: string;
  }> = [];

  for (const roleAssignment of [...ledger.roleAssignments].reverse()) {
    const objectId = String(roleAssignment.principalObjectId || "").trim();
    deletions.push({
      artifactType: "role_assignment",
      artifact: roleAssignment as Record<string, unknown>,
      ...(objectId ?
        {
          args: buildRoleAssignmentDeleteArgs({
            assignmentId: String(roleAssignment.assignmentId || ""),
            objectId,
            role: String(roleAssignment.role || ""),
            scope: String(roleAssignment.scope || "")
          }),
          ...(roleAssignment.assignmentId ?
            {
              readArgs: [
                "role",
                "assignment",
                "list",
                "--scope",
                String(roleAssignment.scope || ""),
                "--query",
                `[?name=='${String(roleAssignment.assignmentId)}'].id`,
                "-o",
                "json"
              ]
            }
          : {})
        }
      : {
          missingDetail:
            "Missing the Service Principal object id needed to target this role assignment precisely."
        })
    });
  }

  const cleanupAppId = String(
    ledger.azureApp.appId || ledger.servicePrincipal.appId || ""
  ).trim();
  for (const credential of [...ledger.federatedCredentials].reverse()) {
    deletions.push({
      artifactType: "federated_credential",
      artifact: credential as Record<string, unknown>,
      ...(cleanupAppId ?
        {
          args: buildFederatedCredentialDeleteArgs({
            appId: cleanupAppId,
            credentialId: String(credential.name || "")
          }),
          readArgs: [
            "ad",
            "app",
            "federated-credential",
            "show",
            "--id",
            cleanupAppId,
            "--federated-credential-id",
            String(credential.name || ""),
            "-o",
            "none"
          ],
          // A credential name is the customer's to reuse inside their own
          // application, so the id decides whether this is still Radius's.
          identityArgs: [
            "ad",
            "app",
            "federated-credential",
            "show",
            "--id",
            cleanupAppId,
            "--federated-credential-id",
            String(credential.name || ""),
            "--query",
            "id",
            "-o",
            "tsv"
          ],
          recordedProviderId: optionalString(credential.providerId)
        }
      : {
          missingDetail:
            "Missing the App Registration id needed to target this federated credential."
        })
    });
  }

  if (ledger.servicePrincipal.state === "created") {
    // Only the object id will do. `az ad sp delete --id <appId>` removes
    // whichever principal that application has now, which is the replacement
    // if the customer made one.
    const spObjectId = optionalString(ledger.servicePrincipal.objectId);
    deletions.push({
      artifactType: "service_principal",
      artifact: ledger.servicePrincipal as Record<string, unknown>,
      ...(spObjectId ?
        {
          args: buildServicePrincipalDeleteArgs({ id: spObjectId }),
          readArgs: ["ad", "sp", "show", "--id", spObjectId, "-o", "none"],
          identityArgs: [
            "ad",
            "sp",
            "show",
            "--id",
            spObjectId,
            "--query",
            "id",
            "-o",
            "tsv"
          ],
          recordedProviderId: spObjectId
        }
      : {
          missingDetail:
            "The Service Principal was recorded without Microsoft Entra's own object id for it, so Radius cannot tell it from a principal recreated for the same application. Review it and remove it yourself if it is unwanted."
        })
    });
  }

  if (ledger.azureApp.state === "created") {
    const appId = String(ledger.azureApp.appId || "").trim();
    deletions.push({
      artifactType: "azure_app",
      artifact: ledger.azureApp as Record<string, unknown>,
      ...(appId ?
        {
          args: buildAppDeleteArgs({ appId }),
          readArgs: ["ad", "app", "show", "--id", appId, "-o", "none"]
        }
      : {
          missingDetail:
            "Missing the App Registration id needed to delete the created application."
        })
    });
  }

  const selected =
    only ?
      deletions.filter((deletion) => {
        const label = cleanupTargetLabel(
          deletion.artifactType,
          deletion.artifact
        );
        // Matched on the label as well as the identity, because a result an
        // earlier version wrote was keyed before the provider's own id led the
        // identity. Without this a retry would find nothing to do and leave
        // the target it was named for outstanding forever.
        return (
          only.has(
            cleanupTargetKey({
              artifactType: deletion.artifactType,
              identity: cleanupArtifactIdentity(
                deletion.artifactType,
                deletion.artifact
              ),
              target: label
            })
          ) ||
          only.has(
            cleanupTargetKey({
              artifactType: deletion.artifactType,
              identity: "",
              target: label
            })
          )
        );
      })
    : deletions;
  const attemptedKeys = new Set<string>();

  if (selected.length === 0) {
    recordCleanupState(op, { attempts: attempt, state: "not_needed" });
    return {
      attempt,
      state: "not_needed",
      results: [],
      warnings: [],
      attemptedKeys
    };
  }

  recordCleanupState(op, { attempts: attempt, state: "running" });
  steps?.push(
    "Cleaning up Azure artifacts created during this setup attempt..."
  );

  const warnings: string[] = [];
  const attemptResults: SetupCleanupResult[] = [];
  // Results this pass did not produce survive it. A caller that already
  // recorded part of the same attempt — the rollback runner's GitHub pass runs
  // before this one — must not lose its row to the replace rule below.
  const mergedResults = (): SetupCleanupResult[] => [
    ...priorResults.filter(
      (entry: SetupCleanupResult) =>
        entry.attempt < attempt || !attemptedKeys.has(cleanupTargetKey(entry))
    ),
    ...attemptResults
  ];
  const pushResult = async (
    artifactType: SetupCleanupArtifactType,
    artifact: Record<string, unknown>,
    outcome: SetupCleanupOutcome,
    detail: string | null
  ) => {
    const identity = cleanupArtifactIdentity(artifactType, artifact);
    attemptResults.push({
      attempt,
      artifactType,
      target: cleanupTargetLabel(artifactType, artifact),
      identity,
      outcome,
      detail
    });
    attemptedKeys.add(cleanupTargetKey({ artifactType, identity }));
    // Ownership moves only on proof. A warning leaves the ledger claiming the
    // resource, which is what keeps it retryable and keeps it listed.
    if (outcome === "deleted" || outcome === "not_found") {
      recordCleanupDeletion(op, { artifactType, identity });
    }
    // Each outcome lands in the ledger before the next deletion starts, so an
    // interrupted rollback never loses the record of a resource it removed.
    // The attempt stays `running` until the pass ends, which is how a later
    // read tells an interrupted attempt from a finished one.
    recordCleanupState(op, {
      attempts: attempt,
      state: "running",
      results: mergedResults()
    });
    await onResultRecorded?.();
  };

  for (const deletion of selected) {
    if (isStopped?.())
      return {
        attempt,
        state: "interrupted",
        results: attemptResults,
        warnings,
        attemptedKeys
      };
    const label = cleanupTargetLabel(deletion.artifactType, deletion.artifact);
    const identity = cleanupArtifactIdentity(
      deletion.artifactType,
      deletion.artifact
    );
    // Every delete below is addressed by an exact immutable provider identity
    // and read back by the same one. An artifact that cannot supply both is one
    // Radius could only delete by name, and a name after a rebuild belongs to
    // the customer's replacement rather than to this attempt's leftover.
    const unidentifiable =
      deletion.missingDetail ||
      (!deletion.readArgs ?
        `${label} has no stable provider identity Radius can verify before and after a delete, so it will not remove it. Review it and delete it yourself if it is unwanted.`
      : !identity ?
        `${label} was recorded without the provider identity a safe delete needs.`
      : null);
    if (unidentifiable) {
      warnings.push(unidentifiable);
      steps?.push(`⚠ ${unidentifiable}`);
      await pushResult(
        deletion.artifactType,
        deletion.artifact,
        "skipped",
        unidentifiable
      );
      continue;
    }

    const readArgs = deletion.readArgs as string[];
    const readExactIdentity = async (): Promise<ExactIdentityRead> => {
      let reread: Partial<CommandResult>;
      try {
        reread = await runAz(readArgs);
      } catch {
        return "unreadable";
      }
      if (isAzureCleanupNotFound(deletion.artifactType, reread))
        return "absent";
      return reread.code === 0 || reread.code === "0" ?
          "present"
        : "unreadable";
    };

    async function confirmRecordedIdentity(): Promise<CleanupIdentityVerdict> {
      const recorded = deletion.recordedProviderId;
      if (!recorded) {
        return {
          decision: "refuse",
          detail: `${label} was recorded without the provider id that tells it from a resource recreated under the same name, so Radius will not delete it. Review it and remove it yourself if it is unwanted.`
        };
      }
      let current: Partial<CommandResult>;
      try {
        current = await runAz(deletion.identityArgs as string[]);
      } catch (error) {
        return {
          decision: "refuse",
          detail: `Radius could not read ${label} to confirm its identity: ${errorMessage(error)}. It removed nothing.`
        };
      }
      if (current.code !== 0 && current.code !== "0") {
        // Already gone. There is nothing under the name to delete, so the
        // artifact settles without a request that could only ever reach
        // whichever resource takes the name next.
        if (isAzureCleanupNotFound(deletion.artifactType, current)) {
          return { decision: "absent" };
        }
        return {
          decision: "refuse",
          detail: `Radius could not read ${label} to confirm its identity, so it removed nothing.`
        };
      }
      const live = String(current.stdout || "").trim();
      if (!live) {
        return {
          decision: "refuse",
          detail: `The provider did not report an id for ${label}, so Radius cannot confirm it is the resource it created. It removed nothing.`
        };
      }
      if (live === recorded) return { decision: "delete" };
      return {
        decision: "refuse",
        detail: `${label} now has a different provider id than the one Radius created, so the name belongs to a replacement. Radius removed nothing.`
      };
    }

    let settled: CleanupDeletionOutcome;
    try {
      settled = await executeJournaledCleanupDeletion({
        operation: op,
        artifactType: deletion.artifactType,
        identity,
        label,
        ...(deletion.identityArgs ? { confirmRecordedIdentity } : {}),
        persist: persistJournal ?? (async () => {}),
        isStopped,
        onConfirmed: () =>
          recordCleanupDeletion(op, {
            artifactType: deletion.artifactType,
            identity
          }),
        runDelete: async () => {
          const result = await runAz(deletion.args || []);
          return {
            code: result.code ?? 1,
            stdout: String(result.stdout || ""),
            stderr: String(result.stderr || ""),
            ...(result.timedOut === true ? { timedOut: true } : {})
          };
        },
        isAlreadyAbsent: (result: CleanupDeletionCommandResult) =>
          isAzureCleanupNotFound(deletion.artifactType, result),
        readExactIdentity
      });
    } catch (error) {
      if (isSetupExecutionInterrupted(error))
        return {
          attempt,
          state: "interrupted",
          results: attemptResults,
          warnings,
          attemptedKeys
        };
      if (!(error instanceof CleanupJournalPersistenceError)) throw error;
      // The journal did not reach disk. Radius stops here rather than deleting
      // anything else it could not account for afterwards.
      const detail = `Radius stopped this deletion because it could not save the record of what it was deleting: ${error.message}`;
      warnings.push(detail);
      steps?.push(`⚠ ${detail}`);
      await pushResult(
        deletion.artifactType,
        deletion.artifact,
        "warning",
        detail
      );
      break;
    }

    if (settled.outcome === "deleted") {
      steps?.push(`✅ Deleted ${label}`);
    } else if (settled.outcome === "not_found") {
      steps?.push(`✅ ${label} was already absent`);
    } else {
      const warning = `Failed to delete ${label}: ${settled.detail}`;
      warnings.push(warning);
      steps?.push(`⚠ ${warning}`);
    }
    await pushResult(
      deletion.artifactType,
      deletion.artifact,
      settled.outcome,
      settled.detail
    );
  }

  if (isStopped?.())
    return {
      attempt,
      state: "interrupted",
      results: attemptResults,
      warnings,
      attemptedKeys
    };
  const finalState = warnings.length ? "succeeded_with_warnings" : "succeeded";
  // Results from this attempt replace the ones it re-tried; anything an earlier
  // attempt recorded and this one did not touch survives untouched.
  const results = mergedResults();
  recordCleanupState(op, {
    state: finalState,
    attempts: attempt,
    results
  });
  return {
    attempt,
    state: finalState,
    results: attemptResults,
    warnings,
    attemptedKeys
  };
}

function sanitizeFailureExtra(extra: Record<string, unknown> = {}) {
  const safe = { ...(extra || {}) };
  delete safe.azError;
  delete safe.ghError;
  return safe;
}

export async function rollbackGitHubEnvironmentVariableArtifacts(
  op: any,
  {
    attempt,
    run,
    persist,
    only,
    steps,
    isStopped
  }: {
    attempt: number;
    run: GitHubVariableCommand;
    persist(): Promise<void>;
    only?: Set<string> | null;
    steps?: string[];
    isStopped?: () => boolean;
  }
): Promise<{
  results: SetupCleanupResult[];
  warnings: string[];
  blocked: boolean;
  attempted: boolean;
  interrupted?: boolean;
}> {
  const variables = githubEnvironmentVariableRollbackTargets(op, only ?? null);
  if (variables.length === 0) {
    return { results: [], warnings: [], blocked: false, attempted: false };
  }
  const outcome = await rollbackGitHubEnvironmentVariables({
    attempt,
    operation: op,
    persist,
    variables,
    run,
    isStopped,
    onConfirmed: (variable) =>
      recordCleanupDeletion(op, {
        artifactType: "github_environment_variable",
        identity: variable.identity
      })
  });
  for (const entry of outcome.results) {
    if (
      entry.outcome === "deleted" ||
      entry.outcome === "restored" ||
      entry.outcome === "not_found"
    ) {
      recordCleanupDeletion(op, {
        artifactType: "github_environment_variable",
        identity: entry.identity ?? undefined
      });
    }
  }
  steps?.push(...outcome.steps);
  return {
    results: outcome.results,
    warnings: outcome.warnings,
    blocked: outcome.blocked,
    interrupted: outcome.interrupted,
    attempted: true
  };
}

/**
 * Remove the GitHub environment this attempt created, or explain why it stays.
 *
 * Shared by the failure path and the cleanup retry. A retry that skipped this
 * would offer to remove a proven-owned environment and then quietly delete only
 * the Azure artifacts, reporting a clean rollback while the environment survived.
 */
/**
 * Revert the workflow files this operation committed, and say whether anything
 * else may be removed.
 *
 * Extracted alongside `cleanupGitHubEnvironmentArtifact` for the same reason:
 * the pass that decides whether a rollback may proceed is the one that most
 * needs to be exercised directly, without a live instance or a real `gh`. The
 * selection, the provenance proof, and the removal itself live in the workflow
 * rollback service; this function is the ledger's half of the transaction —
 * choosing the targets, recording what came back, and reporting the block.
 */
export async function rollbackCommittedWorkflowFiles(
  op: any,
  {
    attempt,
    ports,
    only,
    steps,
    isStopped,
    persist
  }: {
    attempt: number;
    ports: WorkflowRollbackPorts;
    only?: Set<string> | null;
    steps?: string[];
    isStopped?: () => boolean;
    persist?: () => Promise<void>;
  }
): Promise<{
  results: SetupCleanupResult[];
  warnings: string[];
  blocked: boolean;
  attempted: boolean;
  interrupted?: boolean;
}> {
  const files = workflowRollbackTargets(op, only ?? null);
  if (files.length === 0) {
    return { results: [], warnings: [], blocked: false, attempted: false };
  }
  const outcome = await runWorkflowRollback(
    {
      repo: String(op?.repo || ""),
      attempt,
      commit: workflowRollbackCommitState(op),
      files
    },
    {
      ...ports,
      isStopped,
      onResultRecorded: async (entry) => {
        recordCleanupDeletion(op, {
          artifactType: "workflow_file",
          identity: entry.identity ?? undefined
        });
        await persist?.();
      }
    }
  );
  for (const entry of outcome.results) {
    if (
      entry.outcome === "deleted" ||
      entry.outcome === "restored" ||
      entry.outcome === "not_found"
    ) {
      recordCleanupDeletion(op, {
        artifactType: "workflow_file",
        identity: entry.identity ?? undefined
      });
    }
  }
  steps?.push(...outcome.steps);
  return {
    results: outcome.results,
    warnings: outcome.warnings,
    blocked: outcome.blocked,
    interrupted: outcome.interrupted,
    attempted: true
  };
}

export async function cleanupGitHubEnvironmentArtifact(
  op: any,
  {
    attempt,
    runDeleteEnvironment,
    readEnvironment: readEnvironmentCommand,
    persistJournal,
    invalidateEnvironmentListing,
    steps,
    isStopped
  }: {
    attempt: number;
    runDeleteEnvironment?: ((args: string[]) => Promise<unknown>) | null;
    // Reads the exact environment back after an interrupted delete, and writes
    // the mutation journal. Supplied wherever durable storage exists.
    readEnvironment?: ((args: string[]) => Promise<CommandResult>) | null;
    persistJournal?: () => Promise<void>;
    // Called with the repository whose environment was proven removed, so the
    // listing the picker reads stops answering from a cache that still holds
    // it. The server owns this: the browser cannot invalidate a server cache,
    // and a reload that hits the cached payload would redisplay the
    // rolled-back environment under its last known status.
    invalidateEnvironmentListing?: ((repo: string) => void) | null;
    steps?: string[];
    isStopped?: () => boolean;
  }
): Promise<{
  results: SetupCleanupResult[];
  warnings: string[];
  attempted: boolean;
  interrupted?: boolean;
}> {
  const ledger = getSetupArtifactLedger(op);
  const results: SetupCleanupResult[] = [];
  const warnings: string[] = [];
  if (isStopped?.())
    return { results, warnings, attempted: false, interrupted: true };
  const readEnvironment =
    readEnvironmentCommand ?
      async (args: string[]) => {
        assertSetupExecutionActive(isStopped);
        const result = await readEnvironmentCommand(args);
        assertSetupExecutionActive(isStopped);
        return result;
      }
    : undefined;
  if (!ledger) return { results, warnings, attempted: false };
  const artifact = ledger.githubEnvironment;
  if (artifact.state !== "created" && artifact.state !== "created_candidate") {
    return { results, warnings, attempted: false };
  }
  const envRepo = optionalString(artifact.repo);
  const envName = optionalString(artifact.name);
  const target = formatGitHubEnvironmentLabel(artifact);
  const identity = cleanupArtifactIdentity("github_environment", artifact);
  const recordOutcome = (
    outcome: SetupCleanupOutcome,
    detail: string | null
  ) => {
    results.push({
      attempt,
      artifactType: "github_environment",
      target,
      identity,
      outcome,
      detail
    });
    if (outcome === "deleted" || outcome === "not_found") {
      recordCleanupDeletion(op, {
        artifactType: "github_environment",
        identity
      });
    }
  };

  if (artifact.state === "created_candidate") {
    const detail = `Radius left GitHub environment "${target}" in place because a pre-create 404 followed by GitHub's idempotent PUT could not verify that this setup created it. To finish deleting the setup, review the GitHub environment and delete it manually if it belongs to this setup.`;
    warnings.push(detail);
    steps?.push(`⚠️ ${detail}`);
    recordOutcome("skipped", detail);
    return { results, warnings, attempted: true };
  }

  if (!runDeleteEnvironment) {
    const detail =
      "Missing the GitHub delete helper needed to remove the newly created environment.";
    warnings.push(detail);
    steps?.push(`⚠️ ${detail}`);
    recordOutcome("warning", detail);
    return { results, warnings, attempted: true };
  }

  if (!envRepo || !envName) {
    const detail =
      "Missing the GitHub environment name or repository needed to target the newly created environment precisely.";
    warnings.push(detail);
    steps?.push(`⚠️ ${detail}`);
    recordOutcome("warning", detail);
    return { results, warnings, attempted: true };
  }

  const environmentPath = `/repos/${envRepo}/environments/${encodeURIComponent(envName)}`;
  const deleteArgs = buildGitHubEnvironmentDeleteArgs(envRepo, envName);
  let settled: CleanupDeletionOutcome;
  try {
    settled = await executeJournaledCleanupDeletion({
      operation: op,
      artifactType: "github_environment",
      identity: identity || `${envRepo}:${envName}`,
      label: `GitHub environment "${target}"`,
      persist: persistJournal ?? (async () => {}),
      isStopped,
      onConfirmed: () =>
        recordCleanupDeletion(op, {
          artifactType: "github_environment",
          identity
        }),
      runDelete: async () => {
        try {
          await runDeleteEnvironment(deleteArgs);
          return { code: 0, stdout: "", stderr: "" };
        } catch (cleanupError) {
          const detail = errorMessage(cleanupError);
          // The delete helper throws its own "outcome unknown" sentence when a
          // timeout left the answer in doubt. That is not a rejection, so it is
          // carried through as one rather than settled as "nothing happened".
          return {
            code: 1,
            stdout: "",
            stderr: detail,
            ...(/Outcome unknown after provider timeout/i.test(detail) ?
              { timedOut: true }
            : {})
          };
        }
      },
      // GitHub answers 404 to the DELETE itself both for an environment that
      // is already gone and for one this token is not allowed to see. Neither
      // reading is safe to record, so the answer is deferred to the
      // reconciliation below, which proves absence through the listing.
      // Names are reused. Before the one delete goes out, the environment
      // answering to this name has to still be the one the ledger recorded.
      confirmRecordedIdentity: async (): Promise<CleanupIdentityVerdict> => {
        const recorded = optionalString(artifact.providerId);
        if (!recorded) {
          return {
            decision: "refuse",
            detail: `GitHub environment "${target}" was recorded without GitHub's own id for it, so Radius cannot tell it from an environment recreated under the same name. Review it and delete it yourself if it is unwanted.`
          };
        }
        if (!readEnvironment) {
          return {
            decision: "refuse",
            detail: `Radius has no way to read GitHub environment "${target}" back, so it cannot confirm the environment under that name is still the one it created.`
          };
        }
        let current: CommandResult;
        try {
          current = await readEnvironment(["api", environmentPath]);
        } catch (error) {
          if (isSetupExecutionInterrupted(error)) throw error;
          return {
            decision: "refuse",
            detail: `Radius could not read GitHub environment "${target}" to confirm its identity: ${errorMessage(error)}. It removed nothing.`
          };
        }
        if (current.code !== 0 && current.code !== "0") {
          // A bare 404 here is what GitHub answers for an environment this
          // token may not see, so it authorizes nothing on its own. Absence has
          // to come from a listing the same account can actually read, and a
          // resource that is gone settles without a delete being issued at all.
          if (!isNotFoundResponse(current)) {
            return {
              decision: "refuse",
              detail: `Radius could not read GitHub environment "${target}" to confirm its identity, so it removed nothing.`
            };
          }
          let proof: Awaited<ReturnType<typeof proveEnvironmentAbsentAt>>;
          try {
            proof = await proveEnvironmentAbsentAt(
              environmentPath,
              readEnvironment,
              recorded
            );
          } catch (error) {
            return {
              decision: "refuse",
              detail: `Radius could not confirm whether GitHub environment "${target}" is gone: ${errorMessage(error)}. It removed nothing.`
            };
          }
          if (proof.state === "absent") return { decision: "absent" };
          return {
            decision: "refuse",
            detail: `GitHub answered 404 for environment "${target}", but Radius could not prove from a listing the selected account can read that it is actually gone, so it removed nothing.`
          };
        }
        let live: string | null;
        try {
          live = parseEnvironmentProviderId(JSON.parse(current.stdout));
        } catch {
          live = null;
        }
        if (!live) {
          return {
            decision: "refuse",
            detail: `GitHub did not report an id for environment "${target}", so Radius cannot confirm it is the environment it created. It removed nothing.`
          };
        }
        return live === recorded ?
            { decision: "delete" }
          : {
              decision: "refuse",
              detail: `GitHub environment "${target}" now has a different id than the one Radius created, so the name belongs to a replacement. Radius removed nothing.`
            };
      },
      isAlreadyAbsent: (result) =>
        isNotFoundResponse(result) ? "unproven" : false,
      // The same proof the delete port uses. A bare 404 from the environment
      // endpoint is what GitHub answers for an environment this token cannot
      // see, so settling a deletion on it would move ledger ownership for a
      // resource that is still there.
      readExactIdentity: async () => {
        if (!readEnvironment) return "unreadable";
        try {
          const proof = await proveEnvironmentAbsentAt(
            environmentPath,
            readEnvironment,
            optionalString(artifact.providerId)
          );
          if (proof.state === "absent") return "absent";
          return proof.state === "present" ? "present" : "unreadable";
        } catch {
          return "unreadable";
        }
      }
    });
  } catch (error) {
    if (isSetupExecutionInterrupted(error))
      return { results, warnings, attempted: true, interrupted: true };
    if (!(error instanceof CleanupJournalPersistenceError)) throw error;
    const detail = `Radius stopped before removing GitHub environment "${target}" because it could not save the record of what it was deleting: ${error.message}`;
    warnings.push(detail);
    steps?.push(`⚠️ ${detail}`);
    recordOutcome("warning", detail);
    return { results, warnings, attempted: true };
  }

  if (settled.outcome === "deleted" || settled.outcome === "not_found") {
    steps?.push(
      settled.outcome === "deleted" ?
        `✅ Deleted GitHub environment "${envName}"`
      : `✅ GitHub environment "${envName}" was already absent`
    );
    recordOutcome(settled.outcome, null);
    invalidateEnvironmentListing?.(envRepo);
  } else {
    const warning = `Failed to delete GitHub environment "${envName}": ${settled.detail}`;
    warnings.push(warning);
    steps?.push(`⚠️ ${warning}`);
    recordOutcome(settled.outcome, settled.detail);
  }
  return { results, warnings, attempted: true };
}

export async function finalizeSetupFailure(
  op: any,
  {
    status,
    error,
    code,
    stage,
    classification,
    evidence = null,
    remediation = null,
    extra = {},
    steps,
    runAz,
    runGitHubVariable,
    runDeleteEnvironment,
    readEnvironment,
    isStopped,
    invalidateEnvironmentListing
  }: {
    status: number;
    error: string;
    code: string;
    stage?: string | null;
    classification?: string;
    evidence?: string | null;
    remediation?: RemediationReference | null;
    extra?: Record<string, unknown>;
    steps?: string[];
    runAz?: ((args: string[]) => Promise<Partial<CommandResult>>) | null;
    runGitHubVariable?: GitHubVariableCommand | null;
    runDeleteEnvironment?: ((args: string[]) => Promise<unknown>) | null;
    readEnvironment?: ((args: string[]) => Promise<CommandResult>) | null;
    isStopped?: () => boolean;
    invalidateEnvironmentListing?: (repo: string) => void;
  }
): Promise<{ status: number; body: Record<string, unknown> }> {
  assertSetupExecutionActive(isStopped);
  const safeExtra = sanitizeFailureExtra(extra || {});
  const body: Record<string, unknown> = {
    error,
    ...(code ? { code } : {}),
    ...(op ? { operationId: op.operationId } : {}),
    ...safeExtra
  };
  const ledger = getSetupArtifactLedger(op);
  const commitPointReached = hasReachedSetupCommitPoint(op);
  let terminalState: "failed" | "failed_partial" = "failed";
  let cleanupSummary:
    | {
        attempt: number;
        rollbackAttempted: boolean;
        rollbackBeforeCommit: boolean;
        state: "not_needed" | "succeeded" | "succeeded_with_warnings";
        warnings: string[];
        results: SetupCleanupResult[];
      }
    | undefined;

  if (ledger) {
    // A quarantined or unproven provider mutation means Radius cannot say what
    // this attempt owns. Deleting the App Registration and the GitHub
    // environment on that footing is the destructive half of the same guess the
    // journal exists to refuse — and it would contradict, in the same response,
    // the guidance the record already carries. Unproven counts as well as
    // quarantined: an interrupted request that reached the provider is exactly
    // the one whose resource is missing from the ledger. This is deliberately
    // stricter than the disposition that governs a customer's explicit
    // post-terminal rollback, because nobody asked for this one.
    const unresolved = unresolvedProviderMutations(op);
    const quarantine =
      providerRecoveryManualGuidance(op) ||
      (unresolved.length > 0 ?
        `Radius has not confirmed the outcome of ${unresolved[0].kind} for ${unresolved[0].target}, so it cannot tell which resources this attempt owns.`
      : null);
    if (quarantine && !commitPointReached) {
      recordCleanupState(op, { state: "not_needed" });
      addLegacyStep(
        op,
        "⚠️ Radius removed nothing automatically because it could not prove what this attempt owns."
      );
      body.providerRecoveryGuidance = quarantine;
      cleanupSummary = projectCleanupSummary(op);
      terminalState = "failed_partial";
    } else if (commitPointReached) {
      recordCleanupState(op, { state: "not_needed" });
      cleanupSummary = projectCleanupSummary(op);
      if (ledger.commit.workflowFiles.length > 0)
        terminalState = "failed_partial";
    } else {
      const attempt = Number(ledger.cleanup.attempts || 0) + 1;
      const warnings: string[] = [];
      let results: SetupCleanupResult[] = [];
      let cleanupState: "not_needed" | "succeeded" | "succeeded_with_warnings" =
        "not_needed";

      const variableCleanup = await rollbackGitHubEnvironmentVariableArtifacts(
        op,
        {
          attempt,
          isStopped,
          run:
            runGitHubVariable ??
            (async () => ({
              code: 1,
              stdout: "",
              stderr: "The selected GitHub account is unavailable."
            })),
          persist: () => operations.persist(),
          steps
        }
      );
      assertSetupExecutionActive(isStopped);
      warnings.push(...variableCleanup.warnings);
      results = [...results, ...variableCleanup.results];
      if (variableCleanup.results.length > 0) {
        cleanupState =
          variableCleanup.blocked ? "succeeded_with_warnings" : "succeeded";
      }

      if (!variableCleanup.blocked && runAz) {
        const azureCleanup = await cleanupAzureSetupArtifacts(op, {
          runAz,
          isStopped,
          steps,
          persistJournal: () => operations.persist()
        });
        assertSetupExecutionActive(isStopped);
        warnings.push(...azureCleanup.warnings);
        results = [...results, ...azureCleanup.results];
        if (
          azureCleanup.state === "succeeded_with_warnings" ||
          (cleanupState === "not_needed" && azureCleanup.state === "succeeded")
        ) {
          cleanupState = azureCleanup.state;
        }
      } else if (!variableCleanup.blocked) {
        recordCleanupState(op, { attempts: attempt, state: "not_needed" });
      }

      if (!variableCleanup.blocked) {
        const environmentCleanup = await cleanupGitHubEnvironmentArtifact(op, {
          attempt,
          isStopped,
          runDeleteEnvironment,
          readEnvironment,
          persistJournal: () => operations.persist(),
          invalidateEnvironmentListing: (repo) => {
            invalidateEnvironmentListing?.(repo);
          },
          steps
        });
        assertSetupExecutionActive(isStopped);
        warnings.push(...environmentCleanup.warnings);
        results = [...results, ...environmentCleanup.results];
        if (environmentCleanup.warnings.length > 0) {
          cleanupState = "succeeded_with_warnings";
        } else if (
          environmentCleanup.results.length > 0 &&
          cleanupState === "not_needed"
        ) {
          cleanupState = "succeeded";
        }
      }

      // Same reason as the rollback runner: this record is about to be terminal,
      // so an unresolved deletion would have nobody left to settle it.
      quarantineUnsettledCleanupDeletions(op);
      if (results.length > 0) {
        const priorResults =
          Array.isArray(ledger.cleanup.results) ?
            ledger.cleanup.results.filter(
              (entry: any) => entry.attempt < attempt
            )
          : [];
        if (warnings.length > 0) cleanupState = "succeeded_with_warnings";
        else if (cleanupState === "not_needed") cleanupState = "succeeded";
        recordCleanupState(op, {
          attempts: attempt,
          state: cleanupState,
          results: [...priorResults, ...results]
        });
      }

      cleanupSummary = projectCleanupSummary(op);
      if (warnings.length > 0 || ledger.commit.workflowFiles.length > 0) {
        terminalState = "failed_partial";
      }
    }
  }

  if (cleanupSummary) {
    body.cleanup = cleanupSummary;
    if (cleanupSummary.warnings.length > 0) {
      body.cleanupWarning = cleanupSummary.warnings[0];
    }
  }
  if (op) {
    finish(op, terminalState, {
      failure: {
        code: code || "setup-failed",
        stage: stage || op.currentStage,
        message: error,
        classification:
          classification ||
          (status === 403 ? "needs-someone-else" : "user-fixable"),
        evidence,
        // Only the id and params: the canvas rebuilds the command from the
        // registry so a persisted record cannot carry one of its own.
        ...(remediation ? { remediation } : {})
      }
    });
  }
  return { status, body };
}

// Preflight the acting gh account's access to `repo` BEFORE any Azure/GitHub
// mutation (App Registration create, environment PUT). Uses ghApiJson, which
// routes through cliExec→ghChildEnv and therefore acts as the same active
// keyring account the later mutations use. Returns a clear, actionable error
// string when the account can't read the repo or lacks admin, else ''.
//
// Keying on ghApiJson's parsed HTTP status (not string-matched error text) makes
// the two failure modes unambiguous: a 404 means the account genuinely can't see
// the repo (readFailed), while any other non-ok result — a transient error, a
// non-JSON body, or an unparseable status — is treated as ambiguous and returns
// '' so the preflight never silently misdirects; the real op then surfaces the
// true error. GitHub still enforces permissions server-side regardless.
export async function preflightRepoAdmin(
  repo: string,
  executor?: SelectedGhExecutor,
  ghCommandPresentation = BARE_GH_COMMAND_PRESENTATION,
  assertActive?: () => void
): Promise<string> {
  const read = async <T>(work: () => Promise<T>): Promise<T> => {
    assertActive?.();
    try {
      return await work();
    } finally {
      assertActive?.();
    }
  };
  const result = await preflightSetupRepository(repo, {
    read: (path) =>
      read(() =>
        executor ?
          selectedGhApiJson(executor, path, assertActive)
        : ghApiJson(path)
      ),
    fallbackLogin: async () =>
      executor ?
        executor.login
      : (await read(() => getGitHubIdentity())).actingLogin,
    isAppLogin: isGitHubAppBotLogin,
    probes: GITHUB_APP_ACCESS_PROBES,
    optionalString,
    record
  });
  if (result.kind === "allowed" || result.kind === "ambiguous") return "";
  if (result.kind === "app-denied") {
    return describeMissingGitHubAppAccess(
      result.login,
      repo,
      result.permission
    );
  }
  return explainRepoAccessForEnvSetup(
    { repo, ...result },
    ghCommandPresentation
  );
}

type GhcrPackageCredentialLoader = typeof getGhPackageCredentials;
type GhcrPackageIdentityLoader = typeof getGitHubIdentity;
export type GhcrPackageCredentials = Awaited<
  ReturnType<GhcrPackageCredentialLoader>
>;
type GhcrPackageIdentity = Awaited<ReturnType<GhcrPackageIdentityLoader>>;
type GhcrPackagePreflightResult =
  | {
      ok: true;
      credentials: GhcrPackageCredentials;
      identity: GhcrPackageIdentity;
      login: string;
    }
  | {
      ok: false;
      status: 403;
      code: "ghcr-auth-failed" | "ghcr-scope-required";
      error: string;
      // The command the customer should run, when there is one the registry
      // will build. Carried alongside the prose so the canvas can offer Copy /
      // Run with Copilot instead of leaving a command to be retyped by hand.
      remediation?: RemediationView | null;
    };

// Resolve the exact GitHub Packages credential GHCR writes will use, then check
// that very account for write:packages. The package credential is
// authoritative: on multi-account machines it can differ from a merely-active
// gh login, and the credential's own `source` decides both which scopes are
// read and which remediation is possible — a `gh auth refresh` cannot change an
// injected session token.
export async function preflightGhcrPackageWriteAccess(
  loadCredentials: GhcrPackageCredentialLoader = getGhPackageCredentials,
  loadIdentity: GhcrPackageIdentityLoader = getGitHubIdentity,
  selectedExecutor?: SelectedGhExecutor,
  ghCommandPresentation = BARE_GH_COMMAND_PRESENTATION
): Promise<GhcrPackagePreflightResult> {
  let packageCredentials: GhcrPackageCredentials;
  try {
    packageCredentials =
      selectedExecutor ?
        selectedExecutor.packageCredentials()
      : await loadCredentials();
  } catch (e) {
    const loginCommand = displayGhCommand(ghCommandPresentation, [
      "auth",
      "login",
      "-h",
      "github.com",
      "-s",
      "read:packages",
      "-s",
      "write:packages"
    ]);
    const guidance =
      loginCommand ?
        ` Run \`${loginCommand}\` in a terminal, then retry.${
          ghCommandPresentation.installationNote ?
            ` ${ghCommandPresentation.installationNote}`
          : ""
        }`
      : ` ${ghCommandPresentation.installationNote}`;
    return {
      ok: false,
      status: 403,
      code: "ghcr-auth-failed",
      error: `Could not authenticate to GitHub Packages for this repository. ${errorMessage(
        e
      )}${guidance}`
    };
  }

  let ghPkgIdentity: GhcrPackageIdentity;
  try {
    if (selectedExecutor) {
      ghPkgIdentity = selectedSetupPackageIdentity(
        {
          username: packageCredentials.username,
          source: packageCredentials.source,
          scopes: packageCredentials.scopes
        },
        { login: selectedExecutor.login, scopes: selectedExecutor.scopes }
      );
    } else {
      ghPkgIdentity = await loadIdentity();
    }
  } catch (e) {
    return {
      ok: false,
      status: 403,
      code: "ghcr-auth-failed",
      error: `Could not authenticate to GitHub Packages for this repository. ${errorMessage(
        e
      )}`
    };
  }

  const access = assessSetupPackageWriteAccess(
    {
      username: packageCredentials.username,
      source: packageCredentials.source,
      scopes: packageCredentials.scopes
    },
    ghPkgIdentity
  );
  if (access.kind === "identity-missing") {
    return {
      ok: false,
      status: 403,
      code: "ghcr-auth-failed",
      error:
        "Could not determine which GitHub account the GHCR package credentials belong to. Re-authenticate to GitHub Packages and retry."
    };
  }
  const ghPkgLogin = access.login;
  if (access.kind === "scope-required") {
    const scope = explainMissingPackagesScope(
      ghPkgLogin,
      packageCredentials.source,
      ghPkgIdentity.accounts || [],
      ghCommandPresentation
    );
    return {
      ok: false,
      status: 403,
      code: "ghcr-scope-required",
      error: scope.message,
      remediation: scope.remediation
    };
  }

  return {
    ok: true,
    credentials: packageCredentials,
    identity: ghPkgIdentity,
    login: ghPkgLogin
  };
}

// Build the remediation for a packages credential that lacks write:packages.
// The advice depends on WHICH credential was resolved: a stored keyring login
// can be refreshed in place, while the host-injected session token overrides
// stored logins and can only be replaced by selecting another stored account —
// and that is worth suggesting only when such an account actually exists.
export function explainMissingPackagesScope(
  login: string,
  source: GhcrPackageCredentials["source"],
  accounts: readonly GitHubIdentityAccount[],
  ghCommandPresentation = BARE_GH_COMMAND_PRESENTATION
): { message: string; remediation: RemediationView | null } {
  const missing = `The GitHub account @${login} is missing the "write:packages" scope required to create this repository's private Radius state package in GHCR.`;
  if (source === "injected-token") {
    const alternative =
      accounts.find(
        (a) => a.switchable && a.hasPackages && a.login !== login
      ) || null;
    const preamble = `${missing} That credential is the Copilot session token, which overrides stored gh logins, so "gh auth refresh" cannot add the scope to it. `;
    if (alternative) {
      // Switching accounts happens in the dialog, so there is no command here.
      return {
        message: `${preamble}Select the stored account @${alternative.login} in the Create Environment dialog, then retry.`,
        remediation: null
      };
    }
    const login_ = presentedRemediationView(
      "github-cli-login",
      { packages: "true" },
      ghCommandPresentation
    );
    return {
      message:
        preamble +
        (login_.runnable ?
          "Run the command below to sign in a stored account that can publish packages, then retry."
        : `${ghCommandPresentation.installationNote} Then sign in a stored account that can publish packages and retry.`),
      remediation: login_.runnable ? login_ : null
    };
  }
  // Build the command from the remediation registry rather than by hand. A
  // hand-written copy drifts from what the Copy/Run buttons offer and misses
  // registry-wide rules -- notably one command per line, because `&&` does not
  // parse in Windows PowerShell 5.1.
  const fix = presentedRemediationView(
    "github-account-scopes",
    {
      login,
      packages: "true"
    },
    ghCommandPresentation
  );
  const grant =
    fix.runnable ?
      "Run the command below (or switch to an account that has it in the Create Environment dialog), then retry."
    : `Grant @${login} the read:packages and write:packages scopes with GitHub CLI (or switch to an account that has them in the Create Environment dialog), then retry.`;
  const accountSwitchWarning =
    fix.runnable ?
      ` This will make @${login} the active GitHub CLI account if it is not already active. Note: gh auth switch changes your machine's active GitHub account for every tool in this terminal until you switch back.`
    : "";
  return {
    message: `${missing} ${grant}${accountSwitchWarning}`,
    remediation: fix.runnable ? fix : null
  };
}

// gh runner that REJECTS on failure, so callers can fail closed instead of
// silently treating a GitHub outage or timeout as "no data". Used by the
// deployment-resolution paths where an empty result must not be mistaken for a
// definitive answer (e.g. "no app is deployed" → allow environment deletion).
export function ghOrThrow(
  args: string[],
  timeout = 12000,
  execute: typeof cliExec = cliExec
): Promise<string> {
  return new Promise((resolve, reject) => {
    execute("gh", args, { timeout }, (err, stdout) => {
      if (err) reject(err);
      else resolve((stdout || "").trim());
    });
  });
}
