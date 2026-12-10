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
  verifyApproval(context: {
    accountId: number;
    correlationId: string;
    target: Target;
    identity: AdmittedApplicationDelete;
    login: string;
    workflow: { ref: string; commit: string; id: number };
  }): Promise<boolean>;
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
    now,
    id,
    assertCurrent
  } = input;
  const target = { ...input.target };
  const selection = { ...input.selection };
  if (force) refuseForce();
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
    admitApplicationDelete(target, selection, false, {
      async resolveDeployment() {
        const row = await github.resolveDeployment({ ...target });
        return row?.environment === target.environment ? row : null;
      },
      probeConflict: refuseForce
    });
  const dispatch = async (
    journal: PrepareDeleteJournal,
    accountId: number
  ): Promise<ApplicationDeleteDispatchResult> => {
    const sourceRevision = await resolveDeleteTemplateCommit((path) =>
      github.read(path)
    );
    const bundle = await resolveImmutableDeleteBundle(
      {
        repo: target.repo,
        sourceRevision,
        variant: selection.provider === "aws" ? "azure-aws" : "azure"
      },
      github
    );
    const admitted = await admit();
    if (admitted.kind !== "admitted")
      return {
        kind: "refused",
        error:
          admitted.kind === "identity-refused" ?
            admitted.error
          : `Deletion admission refused: ${admitted.kind}.`
      };
    return dispatchApprovedApplicationDelete({
      target,
      identity: admitted.identity,
      force: false,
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
        const approved = await verifyApproval({
          accountId,
          correlationId,
          target: { ...target },
          identity: { ...admitted.identity },
          login: approvedLogin,
          workflow: {
            ref: bundle.ref,
            commit: bundle.commit,
            id: bundle.workflowIds.application
          }
        });
        if (approved !== true)
          throw new Error(
            "The current delete request was not explicitly approved."
          );
        if (github.login !== approvedLogin)
          throw new Error(
            "The selected GitHub account does not match the approval."
          );
        await github.verifyIdentity();
        if ((await admit()).kind !== "admitted")
          throw new Error(
            "The approved deployment changed or could not be revalidated."
          );
      }
    });
  };
  const repository = await readDeploymentMutationRepository(
    target.repo,
    (path) => github.read(path)
  );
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
