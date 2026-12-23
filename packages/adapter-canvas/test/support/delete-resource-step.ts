// Runs the delete action's own "Delete Radius resource" step script
// (.github/extension/actions/delete-resource/action.yml) with a fake `rad`,
// so a test reads the rad-delete-result.json the action really writes and the
// output it really prints, instead of a hand-written copy of either.

import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { requireStepBash } from "./bash.js";

const ACTION = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../.github/extension/actions/delete-resource/action.yml"
);
const STEP = "Delete Radius resource";
// The step writes its result here; each run gets its own directory instead.
const RESULT_DIRECTORY = "/tmp/radius-output";

interface ActionStep {
  readonly name?: string;
  readonly run?: string;
}

/** The step's script, read from the action as the runner reads it. */
export async function readDeleteResourceScript(): Promise<string> {
  const action = parse(await readFile(ACTION, "utf8")) as {
    runs?: { steps?: readonly ActionStep[] };
  };
  const script = action.runs?.steps?.find((step) => step.name === STEP)?.run;
  if (!script) throw new Error(`${ACTION} has no "${STEP}" step script.`);
  if (!script.includes(RESULT_DIRECTORY))
    throw new Error(
      `The "${STEP}" step no longer writes to ${RESULT_DIRECTORY}; update this helper.`
    );
  return script;
}

export interface DeleteResourceStepRun {
  /** The step's exit status. */
  readonly status: number | null;
  /** What the step printed, as the run log shows it after the script. */
  readonly output: string;
  /** The rad-delete-result.json the step wrote, or undefined. */
  readonly result: string | undefined;
}

/**
 * Runs the step for an application delete. The fake `rad` prints
 * `radOutput` and exits with `radExit`.
 */
export async function runDeleteResourceStep(input: {
  readonly application: string;
  readonly force: boolean;
  readonly radOutput: string;
  readonly radExit: number;
}): Promise<DeleteResourceStepRun> {
  requireStepBash();
  const script = await readDeleteResourceScript();
  const directory = await mkdtemp(path.join(tmpdir(), "delete-resource-"));
  try {
    const bin = path.join(directory, "bin");
    const results = path.join(directory, "radius-output");
    await writeFile(path.join(directory, "rad-output.txt"), input.radOutput);
    await mkdir(bin);
    const rad = path.join(bin, "rad");
    await writeFile(
      rad,
      `#!/usr/bin/env bash\ncat "${path.join(directory, "rad-output.txt")}"\nexit ${input.radExit}\n`
    );
    await chmod(rad, 0o755);
    const child = spawn(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        script.replaceAll(RESULT_DIRECTORY, results)
      ],
      {
        cwd: directory,
        env: {
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          HOME: directory,
          RESOURCE_TYPE: "application",
          RESOURCE_NAME: input.application,
          REFRESH_AZURE_OIDC_TOKEN: "false",
          RADIUS_AWS_ROLE_ARN: "",
          RADIUS_AWS_EKS_CLUSTER_NAME: "",
          RADIUS_AWS_REGION: "",
          FORCE_DELETE: String(input.force)
        }
      }
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const result = await readFile(
      path.join(results, "rad-delete-result.json"),
      "utf8"
    ).catch(() => undefined);
    return { status, output, result };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
