import type { DeploymentFileResult } from "@radius-project/adapter-shared";
import {
  APP_ORIGIN_REPO_PATH,
  STAGE_MODEL_PATH,
  deployStages,
  parseAppOrigin,
  type DeployPreparationStage
} from "@radius-project/core/modeling";
import type { CanvasState } from "../../shared.js";
import { hashAppBicep } from "../../app-bicep-hash.js";
import { assertDeployDependencies } from "./deploy-service-dependencies.js";

// The stages publish into this directory and nowhere else, so it is what Copilot
// commits before it pushes a stage model.
export const STAGE_MODEL_DIRECTORY = STAGE_MODEL_PATH.slice(
  0,
  STAGE_MODEL_PATH.lastIndexOf("/")
);

export type DeployModelSource =
  | { status: "available"; content: string; fromWorkspace: boolean }
  | { status: "missing" }
  | { status: "unavailable"; error: string };

// What a deploy that names no model, or names `.radius/app.bicep`, does with
// the model on the branch: deploy it from `path`, or refuse because it needs
// later modeling stages, or because the workflow would deploy an earlier model
// from GitHub. A deploy that names its model keeps it whatever `path` says.
export type DeployModelCheck =
  | { kind: "deploy"; path: string }
  | {
      kind: "stages";
      stages: DeployPreparationStage[];
      fromWorkspace: boolean;
    }
  | { kind: "not-on-github" };

// `workspaceOnly` reads a workspace file without falling back to GitHub.
type ReadModelFile = (
  path: string,
  options?: { workspaceOnly?: boolean }
) => Promise<DeployModelSource>;

export async function checkDeployModel(
  provider: string,
  readSelected: ReadModelFile,
  readOnGitHub: ReadModelFile
): Promise<DeployModelCheck> {
  const selected = await readSelected(STAGE_MODEL_PATH);
  if (selected.status === "unavailable") throw new Error(selected.error);
  if (selected.status !== "available" || !selected.content)
    return { kind: "deploy", path: "app.bicep" };
  const { content: model, fromWorkspace } = selected;
  // A workspace model's record is the one beside it. Without one, the model
  // deploys as before.
  const record = await readSelected(APP_ORIGIN_REPO_PATH, {
    workspaceOnly: fromWorkspace
  });
  if (record.status === "unavailable") throw new Error(record.error);
  const origin = record.status === "available" ? record.content : null;
  const stages = deployStages({ model, origin }, provider, hashAppBicep);
  if (stages.length > 0) return { kind: "stages", stages, fromWorkspace };
  // The workflow deploys GitHub, so a ready workspace model is not enough
  // until GitHub has the same model.
  const parsed = parseAppOrigin(origin);
  if (
    fromWorkspace &&
    parsed?.stage !== undefined &&
    parsed.appBicepHash === hashAppBicep(model)
  ) {
    const published = await readOnGitHub(STAGE_MODEL_PATH);
    if (published.status === "unavailable") throw new Error(published.error);
    if (
      published.status !== "available" ||
      hashAppBicep(published.content) !== hashAppBicep(model)
    )
      return { kind: "not-on-github" };
  }
  return { kind: "deploy", path: STAGE_MODEL_PATH };
}

export function createDeployModelSource(ports: {
  readWorkspace(
    state: CanvasState,
    repo: string,
    branch: string,
    path: string
  ): Promise<string | null>;
  readRepository(
    repo: string,
    path: string,
    branch: string
  ): Promise<DeploymentFileResult>;
  redactDiagnostic(value: string): string;
}) {
  assertDeployDependencies("createDeployModelSource", ports, [
    "readWorkspace",
    "readRepository",
    "redactDiagnostic"
  ]);
  return async (
    entry: { state: CanvasState },
    repo: string,
    branch: string,
    path: string,
    options: { workspaceOnly?: boolean } = {}
  ): Promise<DeployModelSource> => {
    try {
      const local = await ports.readWorkspace(entry.state, repo, branch, path);
      if (local !== null)
        return { status: "available", content: local, fromWorkspace: true };
      if (options.workspaceOnly) return { status: "missing" };
      const remote = await ports.readRepository(repo, path, branch);
      if (remote.status === 404) return { status: "missing" };
      if (remote.error === null && remote.content !== null)
        return {
          status: "available",
          content: remote.content,
          fromWorkspace: false
        };
      return {
        status: "unavailable",
        error: ports.redactDiagnostic(
          remote.error || "The model source could not be read."
        )
      };
    } catch (error) {
      return {
        status: "unavailable",
        error: ports.redactDiagnostic(
          error instanceof Error ? error.message : String(error)
        )
      };
    }
  };
}
