// Compact bootstrap for the radius-app-model skill packaged with the Canvas.
// A graph needs only Stage 1, so the handoff names radius-app-model. The plugin
// build copies the radius-app-bicep scripts into each modeling skill, so the
// skill base holds the checker that the Canvas runs on a managed run.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGeneratorVersion } from "./generator-version.js";
import {
  defaultNodeExecutable,
  MINIMUM_NODE_MAJOR,
  type NodeResolution
} from "./node-executable.js";
import { resolvePluginRoot } from "./plugin-root.js";

const MODELING_SKILL = "radius-app-model";
const REQUIRED_SKILL_FILES = [
  "SKILL.md",
  path.join("scripts", "validate-bicep.mjs"),
  path.join("scripts", "prepare-ghcr-bicep.mjs"),
  path.join("scripts", "bicep-security-rules.mjs"),
  path.join("scripts", "mongodb-credentials.mjs"),
  path.join("scripts", "route-conflicts.mjs"),
  path.join("references", "example.bicep")
];
const SKILL_INSTRUCTION =
  "Continue with the loaded radius-app-model skill. If it is unavailable, read SKILL.md from skillBase. Use skillBase as <skill-dir>, and run the skill's scripts with nodeCommand in place of node.";
// Returned instead of the handoff when the machine has no Node.js interpreter
// the scripts can run. The run cannot start, and the only permitted next step
// is to ask the user — never to download or install a runtime on their behalf.
const MISSING_NODE_INSTRUCTION = `Do not start the modeling run: the skill's scripts need Node.js ${MINIMUM_NODE_MAJOR} or newer and the Radius extension found none on this machine. Never download, install, unpack, or otherwise obtain a Node.js runtime, and never run the scripts through another runtime. Report this to the user, ask them to install Node.js ${MINIMUM_NODE_MAJOR} or newer (or to make their existing installation visible to the Copilot app), and stop. Only a fresh user request may start another run.`;

export interface RadiusAppBicepSkillDependencies {
  moduleDir: string;
  homeDir: string;
  pathExists(filePath: string): boolean;
  generatorVersion(): string;
  // Where the skill scripts run: an existing Node.js interpreter new enough for
  // them, or none. They are never invoked as a bare `node`, because the Copilot
  // app's own runtime is not on the agent's PATH.
  nodeExecutable(): NodeResolution;
}

interface RadiusAppBicepHandoff {
  skill: typeof MODELING_SKILL;
  repoPath: string;
  skillBase: string;
  skillVersion?: string;
  nodeCommand: string;
  instruction: string;
  brief?: string;
}

interface RadiusAppBicepNodeMissing {
  skill: typeof MODELING_SKILL;
  repoPath: string;
  nodeCommand: null;
  // What was found and refused, so the report names the user's actual
  // installation instead of claiming the machine has no Node.js at all.
  rejectedRuntimes?: readonly string[];
  instruction: string;
}

function describeRejected(
  resolution: NodeResolution
): readonly string[] | undefined {
  if (resolution.rejected.length === 0) return undefined;
  return resolution.rejected.map(({ executable, version, reason }) => {
    if (reason === "unsupported-version")
      return `${executable} (${version}, older than Node.js ${MINIMUM_NODE_MAJOR})`;
    if (reason === "unsafe-path")
      return `${executable} (path contains characters that are unsafe in a shell command)`;
    return `${executable} (did not report a Node.js version)`;
  });
}

function sanitizeRepoPath(repoPath: unknown): string {
  const FALLBACK = "the current workspace";
  if (typeof repoPath !== "string") return FALLBACK;
  const cleaned = repoPath
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 256);
  return cleaned || FALLBACK;
}

function skillBaseCandidates(
  moduleDir: string,
  homeDir: string
): readonly string[] {
  const pluginRoot = resolvePluginRoot(moduleDir);
  return [
    path.join(pluginRoot, "skills", MODELING_SKILL),
    // A source checkout keeps the scripts in radius-app-bicep/scripts, and the
    // build copies them into each stage skill, so development uses the build.
    path.resolve(
      moduleDir,
      "../../../.artifacts/radius/skills",
      MODELING_SKILL
    ),
    path.join(
      homeDir,
      ".copilot",
      "installed-plugins",
      "radius-plugins",
      "radius",
      "skills",
      MODELING_SKILL
    )
  ];
}

export function createRadiusAppBicepSkill(
  dependencies: RadiusAppBicepSkillDependencies
): (repoPath?: string, brief?: string) => string {
  const candidates = skillBaseCandidates(
    dependencies.moduleDir,
    dependencies.homeDir
  );

  return (repoPath?: string, brief?: string): string => {
    const resolution = dependencies.nodeExecutable();
    const nodeCommand = resolution.executable;
    if (!nodeCommand) {
      const rejectedRuntimes = describeRejected(resolution);
      const missing: RadiusAppBicepNodeMissing = {
        skill: MODELING_SKILL,
        repoPath: sanitizeRepoPath(repoPath),
        nodeCommand: null,
        ...(rejectedRuntimes ? { rejectedRuntimes } : {}),
        instruction: MISSING_NODE_INSTRUCTION
      };
      return JSON.stringify(missing);
    }
    const skillBase = candidates.find((candidate) =>
      REQUIRED_SKILL_FILES.every((requiredFile) =>
        dependencies.pathExists(path.join(candidate, requiredFile))
      )
    );
    if (!skillBase) {
      throw new Error(
        [
          `Unable to locate a usable ${MODELING_SKILL} skill.`,
          "Checked candidates:",
          ...candidates.map((candidate) => `- ${candidate}`),
          "Each candidate must include:",
          ...REQUIRED_SKILL_FILES.map((requiredFile) => `- ${requiredFile}`),
          "Repair the Radius plugin installation or run the extension from its source checkout."
        ].join("\n")
      );
    }

    const skillVersion = dependencies.generatorVersion().trim();
    const handoff: RadiusAppBicepHandoff = {
      skill: MODELING_SKILL,
      repoPath: sanitizeRepoPath(repoPath),
      skillBase,
      ...(skillVersion ? { skillVersion } : {}),
      nodeCommand,
      instruction: SKILL_INSTRUCTION,
      ...(brief ? { brief } : {})
    };
    return JSON.stringify(handoff);
  };
}

const defaultRadiusAppBicepSkill = createRadiusAppBicepSkill({
  moduleDir: path.dirname(fileURLToPath(import.meta.url)),
  homeDir: homedir(),
  pathExists: existsSync,
  generatorVersion: resolveGeneratorVersion,
  nodeExecutable: defaultNodeExecutable
});

export function radiusAppBicepSkill(repoPath?: string, brief?: string): string {
  return defaultRadiusAppBicepSkill(repoPath, brief);
}

// The interpreter that a prompt naming the modeling skills tells the agent to
// run their scripts with, or null when this machine has none.
export function radiusModelingNodeCommand(): string | null {
  return defaultNodeExecutable().executable;
}
