import { createHash } from "node:crypto";
import {
  DEFAULT_STATE_ARCHIVE,
  stateRegistryForEnvironment
} from "@radius-project/core";
import {
  dispatchWasRejected,
  immutableDeleteBundleTag,
  readDispatchResponse,
  renderImmutableDeleteBundle,
  resolveDeleteTemplateCommit,
  resolveImmutableDeleteBundle,
  type AzureDeleteReservation
} from "@radius-project/adapter-shared";
import type { SelectedGhExecutor } from "../gh.js";
import type { createSelectedDeleteRecoveryGitHub } from "../server/services/guarded-application-delete.js";
import type { createGuardedAzureEnvironmentDelete } from "../server/services/guarded-azure-environment-delete.js";

type CapableEffects = Extract<
  Parameters<typeof createGuardedAzureEnvironmentDelete>[0],
  { archiveEvidence: "exact-run" }
>;
type Authority = Pick<
  AzureDeleteReservation,
  "host" | "repositoryId" | "accountId" | "login"
>;
type Reader = ReturnType<typeof createSelectedDeleteRecoveryGitHub>;
type Selection = {
  executor: SelectedGhExecutor;
  github: Reader;
  authority: Authority;
};
type Target = Authority & { repo: string; environment: string };
type Binding = Omit<AzureDeleteReservation, "operationId">;
interface ProviderPorts {
  selected(repo: string): Promise<Selection | null>;
  assertCurrent(): void;
  assertNoLiveApps(target: Readonly<Binding>, reader: Reader): Promise<void>;
  readAzureTenant(): Promise<string>;
  confirm(message: string): Promise<boolean>;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value))
    : {};
}

function configured(values: Map<string, string>, name: string): string {
  const value = values.get(name)?.trim();
  if (!value) throw new Error(`The Azure deletion target is missing ${name}.`);
  return value;
}

async function targetBinding(target: Target, selected: Selection) {
  const path = `/repos/${target.repo}/environments/${encodeURIComponent(target.environment)}`;
  const environment = object(await selected.github.read(path));
  const { id, name } = environment;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    name !== target.environment
  )
    throw new Error(
      "The numeric Azure environment identity could not be verified."
    );
  const { variables, total_count } = object(
    await selected.github.read(`${path}/variables?per_page=100`)
  );
  if (
    !Array.isArray(variables) ||
    total_count !== variables.length ||
    variables.length > 100
  )
    throw new Error(
      "GitHub did not return the full Azure environment configuration."
    );
  const values = new Map<string, string>();
  for (const raw of variables) {
    const { name, value } = object(raw);
    if (
      typeof name !== "string" ||
      typeof value !== "string" ||
      values.has(name)
    )
      throw new Error("GitHub returned ambiguous Azure environment settings.");
    values.set(name, value);
  }
  if (values.has("AWS_ROLE_ARN"))
    throw new Error(
      "The environment does not identify an unambiguous Azure provider."
    );
  const registry = configured(values, "RADIUS_STATE_REGISTRY");
  const archive = configured(values, "RADIUS_STATE_ARCHIVE");
  if (
    registry !== stateRegistryForEnvironment(target.repo, target.environment) ||
    archive !== DEFAULT_STATE_ARCHIVE
  )
    throw new Error(
      "The workflow does not use this environment's dedicated state archive."
    );
  return {
    ...selected.authority,
    repository: target.repo,
    environment: target.environment,
    environmentId: id,
    tenantId: configured(values, "AZURE_TENANT_ID"),
    clientId: configured(values, "AZURE_CLIENT_ID"),
    subscriptionId: configured(values, "AZURE_SUBSCRIPTION_ID"),
    resourceGroup:
      values.get("AZURE_AKS_RESOURCE_GROUP")?.trim() ||
      configured(values, "AZURE_RESOURCE_GROUP"),
    cluster: configured(values, "AZURE_AKS_CLUSTER_NAME"),
    registry,
    archive
  };
}

export function createGuardedAzureDeleteProvider(ports: ProviderPorts) {
  async function selected(target: Target) {
    ports.assertCurrent();
    const access = await ports.selected(target.repo);
    if (
      !access ||
      access.authority.host !== target.host ||
      access.authority.accountId !== target.accountId ||
      access.authority.login !== target.login ||
      access.authority.repositoryId !== target.repositoryId
    )
      throw new Error("The selected account or repository changed.");
    return access;
  }

  async function identify(
    target: Target,
    access: Selection,
    sourceRevision: string
  ): Promise<Binding> {
    const binding = await targetBinding(target, access);
    if (
      (await ports.readAzureTenant()).toLowerCase() !==
      binding.tenantId.toLowerCase()
    )
      throw new Error(
        "The active Azure tenant does not match the recorded environment."
      );
    const variant = "azure";
    const bundle = await resolveImmutableDeleteBundle(
      { repo: target.repo, sourceRevision, variant },
      access.github
    );
    const { workflows } = await renderImmutableDeleteBundle(
      "radius-delete-bundle-default",
      sourceRevision,
      variant,
      access.github.file
    );
    const reservation = {
      ...binding,
      workflowId: bundle.workflowIds.environment,
      workflowRevision: bundle.commit,
      workflowChainDigest: digest(
        Object.entries(workflows).sort(([a], [b]) => a.localeCompare(b))
      ),
      immutableWorkflow: { ref: bundle.ref, sourceRevision }
    };
    await ports.assertNoLiveApps(reservation, access.github);
    ports.assertCurrent();
    return reservation;
  }

  async function revalidate(reservation: Readonly<AzureDeleteReservation>) {
    const {
      immutableWorkflow,
      operationId: _attempt,
      ...binding
    } = reservation;
    if (
      !immutableWorkflow ||
      immutableWorkflow.ref !==
        `refs/tags/${immutableDeleteBundleTag(immutableWorkflow.sourceRevision, "azure")}`
    )
      throw new Error(
        "The pinned Azure delete workflow ref is missing or unverified."
      );
    const target = { ...binding, repo: binding.repository };
    const access = await selected(target);
    const current = await identify(
      target,
      access,
      immutableWorkflow.sourceRevision
    );
    // Both sides use their canonical field names; field order is not authority.
    if (
      Object.entries(current).some(([field, value]) => {
        const observed = Object.getOwnPropertyDescriptor(
          reservation,
          field
        )?.value;
        return typeof value === "object" ?
            digest(value) !== digest(observed)
          : value !== observed;
      })
    )
      throw new Error(
        "The approved Azure target or immutable workflow changed."
      );
    return access;
  }

  const send: CapableEffects["send"] = async (reservation, correlationId) => {
    const access = await revalidate(reservation);
    if (!reservation.immutableWorkflow)
      throw new Error("The approved workflow has no pinned ref.");
    const result = await access.executor.run(
      [
        "api",
        "--include",
        "--method",
        "POST",
        `/repos/${reservation.repository}/actions/workflows/${reservation.workflowId}/dispatches`,
        "-H",
        "X-GitHub-Api-Version: 2026-03-10",
        "--input",
        "-"
      ],
      {
        timeout: 20000,
        beforeExecute: ports.assertCurrent,
        stdin: JSON.stringify({
          ref: reservation.immutableWorkflow.ref,
          return_run_details: true,
          inputs: {
            environment: reservation.environment,
            environment_name: reservation.environment,
            correlation_id: correlationId,
            expected_provider: "azure"
          }
        })
      }
    );
    const raw = result.timedOut ? null : readDispatchResponse(result.stdout);
    if (raw && dispatchWasRejected(raw.status))
      return {
        kind: "rejected",
        evidenceDigest: digest([
          reservation.operationId,
          correlationId,
          raw.status
        ])
      };
    if (raw?.status === "200" && (result.code === 0 || result.code === "0")) {
      try {
        const { workflow_run_id: id } = object(JSON.parse(raw.body));
        if (typeof id === "number" && Number.isSafeInteger(id) && id > 0)
          return { kind: "accepted", receipt: { runId: id, attempt: 1 } };
      } catch {
        // A malformed receipt does not prove that GitHub refused the dispatch.
      }
    }
    return { kind: "unconfirmed" };
  };

  return {
    async identifyReservation(target: Target) {
      const access = await selected(target);
      const sourceRevision = await resolveDeleteTemplateCommit(
        access.github.read
      );
      return identify(target, access, sourceRevision);
    },
    approve: (reservation: Readonly<AzureDeleteReservation>) =>
      ports.confirm(
        `Delete the Azure environment and its dedicated state archive? The shared Entra app registration is retained.\n\n${JSON.stringify(reservation, null, 2)}`
      ),
    revalidate: async (reservation: Readonly<AzureDeleteReservation>) => {
      await revalidate(reservation);
    },
    send
  };
}
