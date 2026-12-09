import type { CommandRunner } from "./aws-cloud-cleanup-ports.js";

// A local AWS run takes over an hour, and a Mac that sleeps partway through
// stops the canvas's polling while the cloud keeps going, so the run fails
// for a reason no stage names. These warnings say so at the start. CI and
// other platforms get none.

export interface LocalSleepRiskInput {
  readonly platform: NodeJS.Platform;
  readonly continuousIntegration: boolean;
  /** `pmset -g batt` output, or null when it couldn't be read. */
  readonly battery: string | null;
  /** `pmset -g assertions` output, or null when it couldn't be read. */
  readonly assertions: string | null;
}

/** What could put this machine to sleep during the run. */
export function describeLocalSleepRisks(input: LocalSleepRiskInput): string[] {
  if (input.continuousIntegration || input.platform !== "darwin") return [];
  const warnings: string[] = [];
  if (input.battery === null)
    warnings.push(
      "Could not read the power source with `pmset -g batt`; keep the Mac plugged in for the whole run."
    );
  else if (input.battery.includes("'Battery Power'"))
    warnings.push(
      "This Mac is on battery power and may sleep during the run. Plug it in."
    );
  const caffeinated =
    input.assertions !== null &&
    input.assertions
      .split("\n")
      .some(
        (line) =>
          line.includes("(caffeinate)") &&
          line.includes("PreventUserIdleSystemSleep")
      );
  if (!caffeinated)
    warnings.push(
      "Nothing keeps this Mac awake during the run. Run it under `caffeinate -dims`, plugged in with the lid open: a Mac that sleeps stops the canvas's polling, and the stage it was in fails without saying why."
    );
  return warnings;
}

/** Reads the power state with `pmset`, and answers the warnings. */
export async function readLocalSleepRisks(
  run: CommandRunner,
  platform: NodeJS.Platform,
  continuousIntegration: boolean
): Promise<string[]> {
  if (continuousIntegration || platform !== "darwin") return [];
  const read = async (args: readonly string[]) => {
    try {
      const result = await run("pmset", args, { timeoutMs: 10_000 });
      return result.code === 0 ? result.stdout : null;
    } catch {
      return null;
    }
  };
  return describeLocalSleepRisks({
    platform,
    continuousIntegration,
    battery: await read(["-g", "batt"]),
    assertions: await read(["-g", "assertions"])
  });
}
