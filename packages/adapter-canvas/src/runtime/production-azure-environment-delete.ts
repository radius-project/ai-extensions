import {
  findAzureEnvironmentDeleteRun,
  matchesGuardedAzureEnvironmentDeleteRun,
  readDeploymentMutationRepository,
  type AzureDeleteReservation,
  type DeploymentMutationClaims
} from "@radius-project/adapter-shared";
import { isValidRepoSlug } from "../azure-oidc.js";
import { createSelectedDeleteRecoveryGitHub } from "../server/services/guarded-application-delete.js";
import type { GitHubAccountCoordinator } from "../server/services/github-account-coordinator.js";
import { composeAzureEnvironmentDelete } from "./compose-azure-environment-delete.js";
import { createGuardedAzureDeleteProvider } from "./guarded-azure-delete-provider.js";
import { createGuardedAzureEnvironmentCleanup } from "../server/services/guarded-azure-environment-cleanup.js";
import type { createGuardedAzureEnvironmentDelete } from "../server/services/guarded-azure-environment-delete.js";

type EnabledEffects = Extract<
  Parameters<typeof createGuardedAzureEnvironmentDelete>[0],
  { archiveEvidence: "exact-run" }
>;
interface VerifiedArchiveCapability extends Pick<
  Parameters<typeof createGuardedAzureDeleteProvider>[0],
  "assertNoLiveApps" | "readAzureTenant" | "confirm"
> {
  observeRun: EnabledEffects["observeRun"];
  cleanup: Parameters<typeof createGuardedAzureEnvironmentCleanup>[0];
}

interface ProductionAzureDeletePorts {
  admission: "enabled" | "disabled";
  claims: DeploymentMutationClaims;
  createExecutor: GitHubAccountCoordinator["createReadOnlyExecutor"];
  selectedLogin(): Promise<string>;
  assertCurrent(): void;
  verifiedArchive?: VerifiedArchiveCapability;
}

export function createProductionAzureEnvironmentDelete(
  ports: ProductionAzureDeletePorts
) {
  async function selected(repo: string) {
    if (!isValidRepoSlug(repo)) return null;
    ports.assertCurrent();
    const login = await ports.selectedLogin();
    if (!login) return null;
    const executor = await ports.createExecutor(login);
    if (executor.login !== login) return null;
    const github = createSelectedDeleteRecoveryGitHub(executor);
    await github.verifyIdentity();
    const account: unknown = await github.readAccount();
    if (
      !account ||
      typeof account !== "object" ||
      !("id" in account) ||
      typeof account.id !== "number" ||
      !Number.isSafeInteger(account.id) ||
      account.id < 1 ||
      !("login" in account) ||
      typeof account.login !== "string" ||
      account.login.toLowerCase() !== login.toLowerCase()
    )
      return null;
    const { id } = await readDeploymentMutationRepository(repo, github.read);
    if (login !== (await ports.selectedLogin())) return null;
    ports.assertCurrent();
    return {
      executor,
      github,
      authority: {
        host: "github.com",
        repositoryId: id,
        login,
        accountId: account.id
      }
    };
  }

  async function runReader(
    reservation: Readonly<AzureDeleteReservation>,
    correlationId: string
  ) {
    if (!reservation.immutableWorkflow) return null;
    const reader = await selected(reservation.repository);
    if (
      !reader ||
      reader.authority.host !== reservation.host ||
      reader.authority.repositoryId !== reservation.repositoryId ||
      reader.authority.accountId !== reservation.accountId ||
      reader.authority.login !== reservation.login
    )
      return null;
    return {
      reader: reader.github,
      target: {
        repo: reservation.repository,
        repoId: reservation.repositoryId,
        environment: reservation.environment,
        login: reservation.login
      },
      evidence: {
        workflow: {
          id: reservation.workflowId,
          ref: reservation.immutableWorkflow.ref,
          revision: reservation.workflowRevision
        },
        correlationId
      }
    };
  }
  const observation = {
    claims: ports.claims,
    async authorize({ repo }: { repo: string }) {
      return (await selected(repo))?.authority ?? null;
    },
    async findRun(
      reservation: Readonly<AzureDeleteReservation>,
      correlationId: string
    ) {
      const run = await runReader(reservation, correlationId);
      if (!run) return null;
      const runId = await findAzureEnvironmentDeleteRun(
        run.target,
        run.evidence,
        { readGitHub: run.reader.read, assertOwner: ports.assertCurrent },
        reservation.accountId
      );
      ports.assertCurrent();
      return runId === null ? null : { runId, attempt: 1 as const };
    }
  };
  const archive = ports.verifiedArchive;
  const admission = ports.admission;
  if (!archive) {
    return {
      admission: "disabled" as const,
      ...composeAzureEnvironmentDelete({
        ...observation,
        admission: "disabled",
        archiveEvidence: "unavailable"
      })
    };
  }
  const provider = createGuardedAzureDeleteProvider({
    ...ports,
    ...archive,
    selected
  });
  return {
    admission,
    ...composeAzureEnvironmentDelete({
      ...observation,
      ...provider,
      ...(admission === "enabled" ?
        { admission, identifyReservation: provider.identifyReservation }
      : { admission }),
      archiveEvidence: "exact-run",
      cleanup: createGuardedAzureEnvironmentCleanup(archive.cleanup),
      async observeRun(reservation, correlationId, receipt) {
        const run = await runReader(reservation, correlationId);
        if (!run) return { kind: "unresolved" };
        const value = await run.reader.read(
          `/repos/${reservation.repository}/actions/runs/${receipt.runId}`
        );
        if (
          !matchesGuardedAzureEnvironmentDeleteRun(
            value,
            receipt.runId,
            run.target,
            run.evidence,
            reservation.accountId
          )
        )
          return { kind: "unresolved" };
        ports.assertCurrent();
        return archive.observeRun(reservation, correlationId, receipt);
      }
    })
  };
}
