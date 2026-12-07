import {
  bindAzureEnvironmentDelete,
  readAzureEnvironmentDeleteDispatch,
  readAzureEnvironmentDeleteTarget,
  runAzureEnvironmentDeleteDispatch,
  sameAzureEnvironmentDeleteTarget,
  type AzureEnvironmentDeleteBindingPorts,
  type AzureEnvironmentDeleteDispatch,
  type AzureEnvironmentDeleteDispatchPorts
} from "@radius-project/adapter-shared";
import {
  runEnvironmentDeletion,
  type DeletionOperation,
  type EnvironmentDeletionPorts
} from "./environment-deletion.js";
import {
  confirmGitHubEnvironmentAbsent,
  deleteGitHubEnvironmentIdempotent,
  type GitHubEnvironmentDeletionPorts
} from "./github-environment.js";
import {
  createStatePackageDeletion,
  type StatePackageDeletionDependencies
} from "./state-package-deletion.js";
import type { GhPackageCredentials } from "../../gh.js";
import { parseGhHttpStatus } from "./gh-command-result.js";
import {
  STAGE_DELETE_CREDENTIAL,
  STAGE_DELETE_RADIUS_ENV
} from "../../operations.js";

function boundRequest(op: DeletionOperation) {
  const request = op.request;
  const target = readAzureEnvironmentDeleteTarget(request?.azureDeleteTarget);
  if (
    !request ||
    !target ||
    op.provider !== "azure" ||
    target.repo !== op.repo ||
    target.environment !== op.environment ||
    request.repoId !== target.repoId ||
    request.clientId !== target.clientId ||
    request.tenantId !== target.tenantId ||
    !Object.hasOwn(request, "azureDeleteDispatch")
  ) {
    throw new Error(
      "This deletion has no verified Azure account and dispatch record. Review the original GitHub Actions run and cloud resources before proceeding; Radius will not replay this deletion."
    );
  }
  const raw = request.azureDeleteDispatch;
  const prior = readAzureEnvironmentDeleteDispatch(raw);
  if (raw !== null && !prior) {
    throw new Error(
      "The saved Azure environment dispatch evidence is invalid. Radius will not replay it."
    );
  }
  if (prior && !sameAzureEnvironmentDeleteTarget(prior.target, target)) {
    throw new Error(
      "The saved dispatch belongs to a different Azure target or account. Radius will not replay or clean it up."
    );
  }
  return { request, target, prior };
}

export async function runJournaledAzureEnvironmentDelete(
  op: DeletionOperation,
  ports: Omit<AzureEnvironmentDeleteDispatchPorts, "save"> & {
    persist(): Promise<void>;
  }
) {
  const { request, target, prior } = boundRequest(op);
  return runAzureEnvironmentDeleteDispatch(target, prior, {
    ...ports,
    async save(evidence: AzureEnvironmentDeleteDispatch) {
      request.azureDeleteDispatch = evidence;
      // Never restore null on failure: persistence may have committed before
      // reporting its failure, and a later save must not forget the send.
      await ports.persist();
    }
  });
}

export async function runBoundAzureEnvironmentDeletion(
  op: DeletionOperation,
  ports: {
    runner: Omit<
      EnvironmentDeletionPorts,
      | "deleteRadiusEnvironment"
      | "deleteGitHubEnvironment"
      | "deleteStatePackage"
    >;
    github: AzureEnvironmentDeleteBindingPorts & GitHubEnvironmentDeletionPorts;
    package: StatePackageDeletionDependencies & {
      verifyIdentity(credentials: GhPackageCredentials): Promise<string>;
    };
    ownership: Pick<
      AzureEnvironmentDeleteDispatchPorts,
      "assertOwner" | "now" | "id" | "sleep"
    >;
  }
): Promise<void> {
  const { target, prior } = boundRequest(op);
  const cloud = op.stages.find((stage) => stage.id === STAGE_DELETE_RADIUS_ENV);
  if (
    !cloud ||
    !(
      cloud.state === "running" ||
      cloud.state === "pending" ||
      (cloud.state === "succeeded" && prior?.state === "received")
    )
  ) {
    throw new Error(
      "The saved Azure deletion has no confirmed workflow receipt. Radius will not clean up its resources."
    );
  }
  const { runner, github, ownership } = ports;
  const binding = bindAzureEnvironmentDelete(target, github);
  async function assertEnvironmentAbsent(repo: string, environment: string) {
    const absence = await confirmGitHubEnvironmentAbsent(
      repo,
      environment,
      github
    );
    if (!absence.absent) {
      throw new Error(
        "GitHub did not confirm the environment is gone. Check whether it still exists and that the recorded account can list environments."
      );
    }
  }
  const deleteStatePackage = createStatePackageDeletion({
    ...ports.package,
    async getCredentials(options) {
      const credentials = await ports.package.getCredentials(options);
      if (
        !credentials.token ||
        credentials.username.toLowerCase() !== target.login.toLowerCase() ||
        (await ports.package.verifyIdentity(credentials)).toLowerCase() !==
          target.login.toLowerCase()
      ) {
        throw new Error(
          "GitHub Packages is not authenticated as the recorded deletion account."
        );
      }
      ownership.assertOwner();
      return credentials;
    }
  });
  ownership.assertOwner();
  await runEnvironmentDeletion(op, {
    ...runner,
    deleteRadiusEnvironment: (_input, heartbeat) =>
      runJournaledAzureEnvironmentDelete(op, {
        ...binding,
        assertOwner: () => ownership.assertOwner(),
        now: () => ownership.now(),
        id: () => ownership.id(),
        sleep: (ms) => ownership.sleep(ms),
        persist: () => runner.persist(),
        heartbeat
      }),
    withCredentialProvenanceLock: (work) =>
      runner.withCredentialProvenanceLock(async () => {
        const credential = op.stages.find(
          (stage) => stage.id === STAGE_DELETE_CREDENTIAL
        );
        if (
          credential?.state === "pending" ||
          credential?.state === "running"
        ) {
          await binding.assertEnvironment();
        }
        ownership.assertOwner();
        return work();
      }),
    runAz: async (args) => {
      ownership.assertOwner();
      return runner.runAz(args);
    },
    removeCredentialProvenance: async (clientId, credentialId) => {
      ownership.assertOwner();
      await runner.removeCredentialProvenance(clientId, credentialId);
    },
    clearEnvironmentCredentialProvenance: async (repoId, environment) => {
      ownership.assertOwner();
      await runner.clearEnvironmentCredentialProvenance(repoId, environment);
    },
    deleteGitHubEnvironment: async ({ repo, environment }) => {
      await binding.assertRepository();
      const live = await github.runGh([
        "api",
        `/repos/${repo}/environments/${encodeURIComponent(environment)}`
      ]);
      const readable = live.code === 0 || live.code === "0";
      if (
        live.timedOut ||
        (!readable && parseGhHttpStatus(live.stderr ?? "") !== 404)
      ) {
        throw new Error("GitHub did not confirm the environment identity.");
      }
      if (!readable) {
        await assertEnvironmentAbsent(repo, environment);
        ownership.assertOwner();
        github.invalidateEnvListCache(repo);
        return { outcome: "not_found" };
      }
      await binding.assertEnvironment();
      ownership.assertOwner();
      return deleteGitHubEnvironmentIdempotent(repo, environment, github);
    },
    deleteStatePackage: async ({ repo, environment }) => {
      await binding.assertRepository();
      await assertEnvironmentAbsent(repo, environment);
      ownership.assertOwner();
      return deleteStatePackage({ repo, environment });
    }
  });
}
