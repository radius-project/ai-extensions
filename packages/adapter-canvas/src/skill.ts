// Bootstrap for the Radius modeling stage skills packaged with the Canvas:
// radius-app-model, radius-app-plan, and radius-app-deploy. The build copies
// them from the radius-skills plugin, with each skill's copy of the shared
// scripts, so the Canvas runs the skills it was built and tested with. All
// three skills come from the same skills directory. A missing or stale model
// needs only the first stage, so the handoff names radius-app-model; the user
// asks for the later stages when they want them.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SKILLS } from "radius-skills/layout";
import {
  defaultNodeExecutable,
  MINIMUM_NODE_MAJOR,
  type NodeResolution
} from "./node-executable.js";
import { resolvePluginRoot } from "./plugin-root.js";

// The order the skills run in. Each stage starts from the model that the stage
// before it published.
export const STAGE_SKILLS = [
  "radius-app-model",
  "radius-app-plan",
  "radius-app-deploy"
] as const;
export type StageSkill = (typeof STAGE_SKILLS)[number];
// The skill that the handoff starts.
export const HANDOFF_SKILL: StageSkill = "radius-app-model";

// Each skill's SKILL.md and the shared scripts that the radius-skills layout
// copies into it.
const REQUIRED_SKILL_FILES = Object.entries(SKILLS).flatMap(
  ([skill, shared]) => [
    path.join(skill, "SKILL.md"),
    ...shared.map((file) => path.join(skill, "scripts", file))
  ]
);
const NODE_COMMAND_QUOTING =
  "Quote nodeCommand and each script path, because they can contain spaces; in PowerShell, start the command with the & call operator.";
const NO_NODE_INSTALL =
  "Never download, install, or otherwise obtain a Node.js runtime.";
const SKILL_INSTRUCTION = `Run the ${HANDOFF_SKILL} skill to completion, then stop. Load the skill, or read SKILL.md from its skillBase. Use its skillBase as <skill-dir>, and run its scripts with nodeCommand in place of node. ${NODE_COMMAND_QUOTING} ${NO_NODE_INSTALL} Run the radius-app-plan and radius-app-deploy skills only when the user asks to plan the application for a cloud provider or to make it ready to deploy, and run their scripts with the same nodeCommand.`;
// Repair prompts start the stage skills without a handoff. The skills run a
// bare `node`, which the Copilot app does not put on the agent's PATH, so the
// prompts carry the Node.js rules that the handoff would.
export const STAGE_SKILL_NODE_NOTE = `Run the skills' scripts with nodeCommand from an earlier Radius handoff in place of node, quoted, and after & in PowerShell. Never install a Node.js runtime; if Node.js ${MINIMUM_NODE_MAJOR} or newer does not run, stop and ask the user to install it.`;
// Returned instead of the handoff when the machine has no Node.js interpreter
// the scripts can run. The run cannot start, and the only permitted next step
// is to ask the user — never to download or install a runtime on their behalf.
const MISSING_NODE_INSTRUCTION = `Do not start the modeling run: the skills' scripts need Node.js ${MINIMUM_NODE_MAJOR} or newer and the Radius extension found none on this machine. Never download, install, unpack, or otherwise obtain a Node.js runtime, and never run the scripts through another runtime. Report this to the user, ask them to install Node.js ${MINIMUM_NODE_MAJOR} or newer (or to make their existing installation visible to the Copilot app), and stop. Only a fresh user request may start another run.`;

export interface RadiusStageSkillsDependencies {
  moduleDir: string;
  homeDir: string;
  pathExists(filePath: string): boolean;
  // Where the skill scripts run: an existing Node.js interpreter new enough for
  // them, or none. They are never invoked as a bare `node`, because the Copilot
  // app's own runtime is not on the agent's PATH.
  nodeExecutable(): NodeResolution;
}

interface RadiusStageSkillsHandoff {
  skills: { skill: StageSkill; skillBase: string }[];
  repoPath: string;
  nodeCommand: string;
  instruction: string;
  brief?: string;
}

interface RadiusStageSkillsNodeMissing {
  skills: { skill: StageSkill }[];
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

// Directories that hold the skills, in probe order: the installed Canvas
// plugin, the radius-skills build in a source checkout, and the plugin path
// that a repaired installation uses. Never a standalone radius-skills
// installation, which can hold a different version of the skills.
function skillsDirectoryCandidates(
  moduleDir: string,
  homeDir: string
): readonly string[] {
  const pluginRoot = resolvePluginRoot(moduleDir);
  return [
    path.join(pluginRoot, "skills"),
    path.resolve(moduleDir, "../../../.artifacts/radius-skills/skills"),
    path.join(
      homeDir,
      ".copilot",
      "installed-plugins",
      "radius-plugins",
      "radius",
      "skills"
    )
  ];
}

export function createRadiusStageSkills(
  dependencies: RadiusStageSkillsDependencies
): (repoPath?: string, brief?: string) => string {
  const candidates = skillsDirectoryCandidates(
    dependencies.moduleDir,
    dependencies.homeDir
  );

  return (repoPath?: string, brief?: string): string => {
    const resolution = dependencies.nodeExecutable();
    const nodeCommand = resolution.executable;
    if (!nodeCommand) {
      const rejectedRuntimes = describeRejected(resolution);
      const missing: RadiusStageSkillsNodeMissing = {
        skills: [{ skill: HANDOFF_SKILL }],
        repoPath: sanitizeRepoPath(repoPath),
        nodeCommand: null,
        ...(rejectedRuntimes ? { rejectedRuntimes } : {}),
        instruction: MISSING_NODE_INSTRUCTION
      };
      return JSON.stringify(missing);
    }
    const skillsDirectory = candidates.find((candidate) =>
      REQUIRED_SKILL_FILES.every((requiredFile) =>
        dependencies.pathExists(path.join(candidate, requiredFile))
      )
    );
    if (!skillsDirectory) {
      throw new Error(
        [
          `Unable to locate usable Radius modeling skills (${STAGE_SKILLS.join(", ")}).`,
          "Checked skills directories:",
          ...candidates.map((candidate) => `- ${candidate}`),
          "Each directory must include:",
          ...REQUIRED_SKILL_FILES.map((requiredFile) => `- ${requiredFile}`),
          "Repair the Radius plugin installation, or run `pnpm run build` in the source checkout."
        ].join("\n")
      );
    }

    const handoff: RadiusStageSkillsHandoff = {
      skills: [
        {
          skill: HANDOFF_SKILL,
          skillBase: path.join(skillsDirectory, HANDOFF_SKILL)
        }
      ],
      repoPath: sanitizeRepoPath(repoPath),
      nodeCommand,
      instruction: SKILL_INSTRUCTION,
      ...(brief ? { brief } : {})
    };
    return JSON.stringify(handoff);
  };
}

const defaultRadiusStageSkills = createRadiusStageSkills({
  moduleDir: path.dirname(fileURLToPath(import.meta.url)),
  homeDir: homedir(),
  pathExists: existsSync,
  nodeExecutable: defaultNodeExecutable
});

export function radiusStageSkills(repoPath?: string, brief?: string): string {
  return defaultRadiusStageSkills(repoPath, brief);
}
