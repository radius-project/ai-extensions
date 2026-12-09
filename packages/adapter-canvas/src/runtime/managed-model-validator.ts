import { isAbsolute, join } from "node:path";
import { redactCredentials } from "@radius-project/core";
import type { RadiusExtensionDependencies } from "./dependencies.js";
import type {
  AuthoringValidator,
  createModelAuthoringOwner
} from "./model-authoring-owner.js";
import { errorMessage } from "./util.js";

export function readCanvasAuthoringBootstrap(skillHandoff: string) {
  const handoff: unknown = JSON.parse(skillHandoff);
  if (typeof handoff !== "object" || !handoff) {
    throw new Error("The Radius authoring skill did not provide a bootstrap.");
  }
  const node = Reflect.get(handoff, "nodeCommand");
  const skillBase = Reflect.get(handoff, "skillBase");
  return {
    handoff,
    node:
      node === null ? null
      : typeof node === "string" && isAbsolute(node) ? node
      : undefined,
    skillBase:
      typeof skillBase === "string" && isAbsolute(skillBase) ?
        skillBase
      : undefined
  };
}

export function beginManagedModel(
  owner: Pick<ReturnType<typeof createModelAuthoringOwner>, "begin">,
  bootstrap: ReturnType<typeof readCanvasAuthoringBootstrap>,
  runValidator: RadiusExtensionDependencies["process"]["runValidator"],
  ...[token, target, current, settled, mode, observed, events]: OmitValidator
): string | null {
  const { node, skillBase } = bootstrap;
  if (node === null) return null;
  if (!target.workspace || !target.sourceRevision || !node || !skillBase) {
    throw new Error(
      "Cannot establish the managed Radius authoring source or validator."
    );
  }
  return owner.begin(
    token,
    target,
    current,
    createManagedModelValidator(
      runValidator,
      target.workspace,
      node,
      skillBase
    ),
    settled,
    mode,
    observed,
    events
  );
}

type BeginArgs = Parameters<
  ReturnType<typeof createModelAuthoringOwner>["begin"]
>;
type OmitValidator = [
  token: BeginArgs[0],
  target: BeginArgs[1],
  current: BeginArgs[2],
  ...rest: [
    settled?: BeginArgs[4],
    mode?: BeginArgs[5],
    observed?: BeginArgs[6],
    events?: BeginArgs[7]
  ]
];

function createManagedModelValidator(
  runValidator: RadiusExtensionDependencies["process"]["runValidator"],
  workspace: string,
  node: string,
  skillBase: string
): AuthoringValidator {
  return async (appFile, signal) => {
    try {
      await runValidator(
        node,
        [
          join(skillBase, "scripts", "validate-bicep.mjs"),
          appFile,
          "--require-staged"
        ],
        {
          cwd: workspace,
          timeout: 120_000,
          signal,
          label: "Radius model validator"
        }
      );
    } catch (error) {
      const stderr =
        error instanceof Error ? Reflect.get(error, "stderr") : undefined;
      const diagnostic =
        typeof stderr === "string" && stderr.trim() ?
          stderr.trim()
        : errorMessage(error);
      throw new Error(
        `Radius model validation failed: ${redactCredentials(diagnostic).slice(0, 4000)}`,
        { cause: error }
      );
    }
  };
}
