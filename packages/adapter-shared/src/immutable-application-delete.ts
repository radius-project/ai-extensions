import {
  admitApplicationDelete,
  type AdmittedApplicationDelete,
  type DeploymentRow
} from "@radius-project/core";
import {
  dispatchApprovedApplicationDelete,
  type ApplicationDeleteDispatchResult
} from "./application-delete-dispatch.js";
import {
  resolveDeleteTemplateCommit,
  resolveImmutableDeleteBundle
} from "./application-delete-revision.js";
import {
  readDeploymentMutationRepository,
  type ApplicationDeleteRecovery,
  type PrepareDeleteJournal
} from "./application-delete-recovery.js";

type Dispatch = Parameters<typeof dispatchApprovedApplicationDelete>[0];
type Target = Dispatch["target"];
type Selection = Pick<
  AdmittedApplicationDelete,
  "deploymentId" | "runUrl" | "runAttempt" | "provider"
>;
type SelectedGitHub = Parameters<typeof resolveImmutableDeleteBundle>[1] &
  Pick<Dispatch, "send" | "redact"> & {
    login: string;
    verifyIdentity(): Promise<void>;
    readAccount?(): Promise<unknown>;
    resolveDeployment(target: Target): Promise<DeploymentRow | null>;
  };

interface DeleteApprovalContext {
  accountId: number;
  repositoryId: number;
  correlationId: string;
  target: Target;
  identity: AdmittedApplicationDelete;
  login: string;
  workflow: { ref: string; commit: string; id: number };
}

type ForceAuthorization = {
  probeConflict: Parameters<typeof admitApplicationDelete>[3]["probeConflict"];
  verifyApproval(context: DeleteApprovalContext): Promise<boolean>;
};

function refuseForce(): never {
  throw new Error("Force deletion is not supported by this entry point.");
}

export async function executeImmutableApplicationDelete(input: {
  target: Target;
  selection: Selection;
  approvedLogin: string;
  force: boolean;
  awsEnabled: boolean;
  github: SelectedGitHub;
  verifyApproval(context: DeleteApprovalContext): Promise<boolean>;
  forceAuthorization?: ForceAuthorization;
  now: Dispatch["now"];
  id: Dispatch["id"];
  assertCurrent: Dispatch["assertCurrent"];
  recovery: ApplicationDeleteRecovery;
  reportError(error: unknown): void;
}): Promise<ApplicationDeleteDispatchResult> {
  const {
    github,
    approvedLogin,
    force,
    awsEnabled,
    verifyApproval,
    forceAuthorization,
    now,
    id,
    assertCurrent
  } = input;
  const target = { ...input.target };
  const selection = { ...input.selection };
  if (force && !forceAuthorization) refuseForce();
  if (!approvedLogin || approvedLogin !== github.login)
    return {
      kind: "refused",
      error: "The selected GitHub account does not match the approval."
    };
  if (!selection.deploymentId || !selection.runUrl)
    return {
      kind: "refused",
      error: "Deletion requires an exact deployment and source run."
    };
  if (
    selection.provider !== "azure" &&
    !(selection.provider === "aws" && awsEnabled)
  )
    return {
      kind: "refused",
      error: "The approved deployment provider is not enabled."
    };

  assertCurrent();
  await github.verifyIdentity();
  const admit = () =>
    admitApplicationDelete(target, selection, force, {
      async resolveDeployment() {
        const row = await github.resolveDeployment({ ...target });
        return row?.environment === target.environment ? row : null;
      },
      probeConflict: forceAuthorization?.probeConflict ?? refuseForce
    });
  const repository = await readDeploymentMutationRepository(
    target.repo,
    (path) => github.read(path)
  );
  const dispatch = async (
    journal: PrepareDeleteJournal,
    accountId: number
  ): Promise<ApplicationDeleteDispatchResult> => {
    const sourceRevision = await resolveDeleteTemplateCommit((path) =>
      github.read(path)
    );
    const resolveBundle = async () => {
      const bundle = await resolveImmutableDeleteBundle(
        {
          repo: target.repo,
          sourceRevision,
          variant: selection.provider === "aws" ? "azure-aws" : "azure"
        },
        github
      );
      if (force) {
        const [dispatcher, provider] = await Promise.all([
          github.file(
            target.repo,
            ".github/workflows/delete-application.yml",
            bundle.commit
          ),
          github.file(
            target.repo,
            `.github/workflows/delete-${selection.provider}.yml`,
            bundle.commit
          )
        ]);
        if (
          !dispatcher?.includes("approved_force_proof:") ||
          !provider?.includes("approved-force-proof:")
        )
          throw new Error(
            "The approved immutable workflow does not support guarded force deletion."
          );
      }
      return bundle;
    };
    const bundle = await resolveBundle();
    const admitted = await admit();
    assertCurrent();
    if (admitted.kind !== "admitted")
      return {
        kind: "refused",
        error:
          admitted.kind === "identity-refused" ?
            admitted.error
          : `Deletion admission refused: ${admitted.kind}.`
      };
    const proof = admitted.identity.forceProof && {
      ...admitted.identity.forceProof
    };
    if (
      force &&
      (admitted.identity.runAttempt !== 1 ||
        !proof ||
        !Number.isSafeInteger(proof.artifactId) ||
        proof.artifactId < 1 ||
        !/^[a-f0-9]{64}$/u.test(proof.digest))
    )
      return {
        kind: "refused",
        error: "Force deletion requires a verifiable conflict artifact."
      };
    return dispatchApprovedApplicationDelete({
      target,
      identity: {
        ...admitted.identity,
        ...(proof ? { forceProof: proof } : {})
      },
      force,
      ref: bundle.ref,
      workflowId: bundle.workflowIds.application,
      read: (path) => github.read(path),
      send: (args, options) => github.send(args, options),
      redact: (value) => github.redact(value),
      now,
      id,
      assertCurrent,
      journal: journal({
        environment: target.environment,
        application: target.application,
        deploymentId: admitted.identity.deploymentId,
        sourceRunId: admitted.identity.runId,
        sourceRunAttempt: admitted.identity.runAttempt,
        provider: admitted.identity.provider,
        workflowId: bundle.workflowIds.application,
        ref: bundle.ref,
        commit: bundle.commit
      }),
      async verifyApproval({ correlationId }) {
        const approvalContext = (): DeleteApprovalContext => ({
          accountId,
          repositoryId: repository.id,
          correlationId,
          target: { ...target },
          identity: {
            ...admitted.identity,
            ...(proof ? { forceProof: { ...proof } } : {})
          },
          login: approvedLogin,
          workflow: {
            ref: bundle.ref,
            commit: bundle.commit,
            id: bundle.workflowIds.application
          }
        });
        if ((await verifyApproval(approvalContext())) !== true)
          throw new Error(
            "The current delete request was not explicitly approved."
          );
        assertCurrent();
        if (
          force &&
          (await forceAuthorization?.verifyApproval(approvalContext())) !== true
        )
          throw new Error(
            "The current force delete was not separately approved."
          );
        assertCurrent();
        if (github.login !== approvedLogin)
          throw new Error(
            "The selected GitHub account does not match the approval."
          );
        await github.verifyIdentity();
        const currentRepository = await readDeploymentMutationRepository(
          target.repo,
          (path) => github.read(path)
        );
        if (currentRepository.id !== repository.id)
          throw new Error("The approved GitHub repository changed.");
        const currentBundle = await resolveBundle();
        if (
          currentBundle.ref !== bundle.ref ||
          currentBundle.commit !== bundle.commit ||
          currentBundle.workflowIds.application !==
            bundle.workflowIds.application
        )
          throw new Error("The approved immutable workflow changed.");
        const refreshed = await admit();
        if (
          refreshed.kind !== "admitted" ||
          (force &&
            (refreshed.identity.forceProof?.artifactId !== proof?.artifactId ||
              refreshed.identity.forceProof?.digest !== proof?.digest))
        )
          throw new Error(
            "The approved deployment changed or could not be revalidated, or its force evidence changed."
          );
      },
      staleTargetMessage:
        "The approved deployment is not the newest GitHub deployment record. No delete was dispatched. Inspect the newer record in GitHub before deciding how to proceed. Do not redeploy while a delete claim is unresolved."
    });
  };
  return input.recovery.execute(
    { ...target, host: "github.com", repositoryId: repository.id },
    {
      login: approvedLogin,
      verifyIdentity: () => github.verifyIdentity(),
      read: (path) => github.read(path),
      readAccount: github.readAccount?.bind(github),
      file: github.file.bind(github),
      reportError: input.reportError
    },
    dispatch
  );
}
