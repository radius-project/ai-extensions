import { createHash } from "node:crypto";
import { normalizeAppBicep, type DeploymentTarget } from "@radius-project/core";
import {
  APP_ORIGIN_REPO_PATH,
  STAGE_MODEL_PATH,
  deployStages,
  parseAppOrigin,
  type DeployPreparationStage
} from "@radius-project/core/modeling";
import type { DeploymentFileResult } from "./deployment-repository.js";
import { assertDeployDependencies } from "./deployment-service-dependencies.js";

export type DeploymentModelCheck =
  | { kind: "deploy" }
  | { kind: "refuse"; status: 503; error: string }
  // The model on the branch needs these stages before it deploys to the
  // target's provider.
  | { kind: "prepare"; error: string; stages: DeployPreparationStage[] };

export interface DeploymentModelCheckPorts {
  readRepositoryFile(
    repo: string,
    path: string,
    ref: string
  ): Promise<DeploymentFileResult>;
  redactDiagnostic(value: string): string;
}

const NOTHING = "Nothing was deployed.";

const STAGE_SKILL: Record<DeployPreparationStage, string> = {
  plan: "radius-app-plan",
  complete: "radius-app-complete"
};

class ModelReadError extends Error {}

// The same `appBicepHash` as adapter-canvas's hashAppBicep and the modeling
// skills' hashModel.
function hashAppBicep(content: string): string {
  const digest = createHash("sha256")
    .update(normalizeAppBicep(content), "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * Decides, before anything is dispatched, whether `.radius/app.bicep` on the
 * target branch can deploy or needs the later modeling stages first. Every
 * other model path, and a model without a stage record, deploys as before.
 */
export function createDeploymentModelCheck(ports: DeploymentModelCheckPorts) {
  assertDeployDependencies("createDeploymentModelCheck", ports, [
    "readRepositoryFile",
    "redactDiagnostic"
  ]);

  return async (
    target: Readonly<DeploymentTarget>
  ): Promise<DeploymentModelCheck> => {
    if (target.appFile !== STAGE_MODEL_PATH) return { kind: "deploy" };
    const where = `branch \`${target.branch}\` of ${target.repo}`;
    const read = async (path: string): Promise<string | null> => {
      const file = await ports.readRepositoryFile(
        target.repo,
        path,
        target.branch
      );
      if (file.status === 404) return null;
      if (file.error !== null || file.content === null)
        throw new ModelReadError(
          `Could not read \`${path}\` from ${where} to check whether the model is ready to deploy (${file.error ?? "no content"}). Try again. ${NOTHING}`
        );
      return file.content;
    };
    let stages: DeployPreparationStage[];
    try {
      const origin = await read(APP_ORIGIN_REPO_PATH);
      // A branch without a stage record deploys as before, after one read.
      if (!parseAppOrigin(origin)?.stage) return { kind: "deploy" };
      stages = deployStages(
        { origin, model: await read(STAGE_MODEL_PATH) },
        target.provider,
        hashAppBicep
      );
    } catch (error) {
      if (error instanceof ModelReadError)
        return {
          kind: "refuse",
          status: 503,
          error: ports.redactDiagnostic(error.message)
        };
      throw error;
    }
    if (stages.length === 0) return { kind: "deploy" };
    return {
      kind: "prepare",
      stages,
      error: ports.redactDiagnostic(
        `The model on ${where} needs ${stages.map((stage) => STAGE_SKILL[stage]).join(" and ")} for ${target.provider} before it can deploy. ${NOTHING}`
      )
    };
  };
}
