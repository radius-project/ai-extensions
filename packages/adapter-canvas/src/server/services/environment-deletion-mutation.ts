import { pendingRunRefusal } from "@radius-project/core";
import type { EnvironmentDeletionPorts } from "./environment-deletion.js";

type ReserveMutation = (target: {
  repo: string;
  environment: string;
}) => Promise<(() => void) | null>;

// Hold the environment's deployment mutation claim, the one deploys and
// application deletes hold while they run, from before the delete-environment
// workflow is committed and dispatched until its run finishes. A deploy that
// holds it stops the deletion before anything is sent, and a deploy started
// while the workflow runs is refused, so the workflow's guard never races a
// deploy for the shared concurrency group.
export function holdMutationDuringEnvironmentDeletion<
  Ports extends Pick<
    EnvironmentDeletionPorts,
    "deleteRadiusEnvironment" | "errorMessage"
  >
>(ports: Ports, reserveMutation: ReserveMutation): Ports {
  return {
    ...ports,
    async deleteRadiusEnvironment(input, onHeartbeat) {
      let release: (() => void) | null;
      try {
        release = await reserveMutation({
          repo: input.repo,
          environment: input.environment
        });
      } catch (error) {
        return {
          outcome: "failed",
          detail: `Could not check whether a deploy or delete is in progress in this environment (${ports.errorMessage(
            error
          )}). The environment was not deleted. Retry the deletion.`
        };
      }
      if (!release)
        return {
          outcome: "failed",
          detail: pendingRunRefusal("The environment was not deleted.")
        };
      try {
        return await ports.deleteRadiusEnvironment(input, onHeartbeat);
      } finally {
        release();
      }
    }
  };
}
