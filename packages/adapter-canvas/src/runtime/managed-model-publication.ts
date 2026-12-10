import { join } from "node:path";
import type { createAppPublication } from "@radius-project/core";
import { isPublishableExtraArtifact } from "../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";
import type { RadiusExtensionDependencies } from "./dependencies.js";
import type { createModelAuthoringOwner } from "./model-authoring-owner.js";
import { optionalString } from "./util.js";

export function createManagedModelPublication(
  owner: Pick<ReturnType<typeof createModelAuthoringOwner>, "publish">,
  queue: Pick<
    ReturnType<typeof createAppPublication>,
    "enqueue" | "extensionKey" | "recipeKey"
  >,
  ports: {
    rad: Pick<
      RadiusExtensionDependencies["rad"],
      "runRadBicepPublishExtension" | "runRadBicepPublish"
    >;
    withGhcrDockerConfig: RadiusExtensionDependencies["withGhcrDockerConfig"];
    validateRegistryTarget: RadiusExtensionDependencies["publishTargets"]["validateGhcrTargetForRepo"];
    log: (message: string) => void;
  }
) {
  return {
    compile(token: string) {
      return owner.publish(
        token,
        (_, stagingDir) =>
          queue.extensionKey(join(stagingDir, "custom-types.tgz")),
        queue.enqueue,
        async (staging, _, guards) => {
          const fromFile = staging.artifact("custom-types.yaml", true);
          const target = staging.artifact("custom-types.tgz", false);
          await ports.rad.runRadBicepPublishExtension({
            fromFile,
            target,
            log: ports.log,
            prepareSpawn: guards.prepareSpawn,
            beforeSpawn() {
              guards.beforeSpawn();
              staging.artifact("custom-types.yaml", true);
              staging.artifact("custom-types.tgz", false);
            }
          });
          return target;
        }
      );
    },
    recipe(token: string, file: unknown, registryTarget: unknown) {
      const recipe = optionalString(file);
      const target = String(registryTarget ?? "").trim();
      if (
        recipe === "custom-recipe-pack.bicep" ||
        !isPublishableExtraArtifact(recipe)
      ) {
        throw new Error(
          "Managed publication requires a staged recipe filename, not a path."
        );
      }
      return owner.publish(
        token,
        (source) => {
          const error = ports.validateRegistryTarget(
            registryTarget,
            source.repo
          );
          if (error) throw new Error(error);
          return queue.recipeKey(target);
        },
        queue.enqueue,
        async (staging, _, guards) => {
          const published = await ports.withGhcrDockerConfig((env) => {
            guards.assertCurrent();
            return ports.rad.runRadBicepPublish({
              file: staging.artifact(recipe, true),
              target,
              env,
              log: ports.log,
              prepareSpawn: guards.prepareSpawn,
              beforeSpawn() {
                guards.beforeSpawn();
                staging.artifact(recipe, true);
              }
            });
          });
          return { kind: "published", reference: String(published) } as const;
        }
      );
    }
  };
}
