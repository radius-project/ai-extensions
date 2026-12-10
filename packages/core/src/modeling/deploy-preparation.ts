// Whether a deploy of `.radius/app.bicep` needs the later modeling stages first.
//
// radius-app-model writes a model that shows the app's resources and
// connections but cannot deploy yet. radius-app-plan (Azure only) and
// radius-app-complete prepare it for one provider, and each records its stage
// and provider in `.radius/app.origin.json` beside the model. The deploy
// workflow deploys the branch on GitHub, so the record and model on that
// branch decide.
//
// Only a model whose record names a stage and still matches the model's hash
// needs stages. A model from radius-app-bicep (a record with no stage), a
// hand-written model (no record), and a hand-edited model (a hash that no
// longer matches) deploy as they always have.

import { parseAppOrigin, type AppOrigin } from "./app-origin.js";

// The only model path that the stage skills write. A deploy of any other path
// is not judged.
export const STAGE_MODEL_PATH = ".radius/app.bicep";

export type DeployPreparationStage = "plan" | "complete";

// The stages a stage-recorded model still needs before it deploys to
// `provider`. A model is ready only after radius-app-complete checked it for
// that provider. Only Azure has a plan stage, and its completion requires a
// matching plan; a completion for AWS claims no plan.
export function stagesBeforeDeploy(
  origin: Pick<AppOrigin, "stage" | "provider">,
  provider: string
): DeployPreparationStage[] {
  if (origin.stage === "complete" && origin.provider === provider) return [];
  if (provider !== "azure") return ["complete"];
  return origin.stage !== "model" && origin.provider === "azure" ?
      ["complete"]
    : ["plan", "complete"];
}

// The stages that the model on the branch needs before it deploys to
// `provider`: none when it is ready or deploys as before, because its record
// names no stage or no longer describes it.
export function deployStages(
  files: { model: string | null; origin: string | null },
  provider: string,
  hashAppBicep: (content: string) => string
): DeployPreparationStage[] {
  const origin = parseAppOrigin(files.origin);
  if (!origin?.stage || files.model === null) return [];
  if (origin.appBicepHash !== hashAppBicep(files.model)) return [];
  return stagesBeforeDeploy(origin, provider);
}
