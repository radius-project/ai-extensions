// Single source of truth for deciding which cloud provider an environment was
// created for, given its GitHub Actions variables. Environment listing and
// environment deletion both need this answer and previously computed it two
// different ways: listing joined every variable name and ran a `/AZURE_/`
// substring regex, while deletion keyed off the exact `AZURE_CLIENT_ID` name.
// The regex misclassifies a user-defined `MY_AZURE_THING`, so the two paths
// could disagree about the same environment. Keying off the exact canonical
// name each provider always writes keeps them in lockstep.
//
// Each platform names its marker (ComputePlatform.credentialMarker), and the
// platforms are checked in registry order. A cloud that a Radius plugin adds
// has one marker for all of them, whose value names the cloud.
import { PLATFORMS } from "./platforms/index.js";
import { pluginCloudOf } from "./platforms/plugin-cloud.js";

/** A cloud's name, or "" for an environment whose cloud isn't known. */
export type ClassifiedProvider = string;

export function classifyProvider(
  vars: Record<string, string>
): ClassifiedProvider {
  for (const platform of PLATFORMS) {
    if (Object.prototype.hasOwnProperty.call(vars, platform.credentialMarker)) {
      return platform.id;
    }
  }
  return pluginCloudOf(vars);
}

// Parses the tab-delimited `name\tvalue` lines emitted by the environment
// variables `gh api --jq` query into a variable map for classifyProvider and
// the delete flow. Splits on `\r?\n` rather than `\n` because the `gh` process'
// stdout is consumed verbatim: a Windows host can terminate lines with CRLF, and
// a stray trailing carriage return would otherwise be captured as part of the
// final variable's value and corrupt an id (e.g. AZURE_TENANT_ID) passed on to
// downstream `az` commands.
export function parseGitHubEnvironmentVariables(
  out: string
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of (out || "").split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) {
      vars[line] = "";
      continue;
    }
    vars[line.slice(0, tab)] = line.slice(tab + 1);
  }
  return vars;
}
