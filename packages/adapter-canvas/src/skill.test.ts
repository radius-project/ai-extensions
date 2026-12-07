import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { NodeResolution } from "./node-executable.js";
import {
  createRadiusStageSkills,
  radiusStageSkills,
  STAGE_SKILLS
} from "./skill.js";

const machineNode = vi.hoisted(() =>
  vi.fn(() => ({ executable: null, rejected: [] }))
);
vi.mock("./node-executable.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./node-executable.js")>()),
  defaultNodeExecutable: machineNode
}));

const NO_NODE: NodeResolution = { executable: null, rejected: [] };

const MODULE_DIR = path.join(
  path.parse(process.cwd()).root,
  "repo",
  "packages",
  "adapter-canvas",
  "src"
);
const HOME_DIR = path.join(path.parse(process.cwd()).root, "home", "radius");
const PLUGIN_ROOT = path.join(path.parse(process.cwd()).root, "plugin");
const CANONICAL_MODULE_DIR = path.join(
  PLUGIN_ROOT,
  "com.github.copilot",
  "extensions",
  "radius"
);
// Each skill's SKILL.md and its copies of the shared scripts.
const REQUIRED_FILES = [
  path.join("radius-app-model", "SKILL.md"),
  path.join("radius-app-model", "scripts", "common.mjs"),
  path.join("radius-app-model", "scripts", "radius-rules.mjs"),
  path.join("radius-app-model", "scripts", "bicep.mjs"),
  path.join("radius-app-model", "scripts", "radius-types.mjs"),
  path.join("radius-app-model", "scripts", "types.mjs"),
  path.join("radius-app-plan", "SKILL.md"),
  path.join("radius-app-plan", "scripts", "common.mjs"),
  path.join("radius-app-plan", "scripts", "radius-rules.mjs"),
  path.join("radius-app-plan", "scripts", "bicep.mjs"),
  path.join("radius-app-deploy", "SKILL.md"),
  path.join("radius-app-deploy", "scripts", "common.mjs"),
  path.join("radius-app-deploy", "scripts", "radius-rules.mjs"),
  path.join("radius-app-deploy", "scripts", "bicep.mjs"),
  path.join("radius-app-deploy", "scripts", "radius-types.mjs"),
  path.join("radius-app-deploy", "scripts", "types.mjs")
];
const INSTRUCTION =
  "Run the radius-app-model skill to completion, then stop. Load the skill, or read SKILL.md from its skillBase. Use its skillBase as <skill-dir>, and run its scripts with nodeCommand in place of node. Quote nodeCommand and each script path, because they can contain spaces; in PowerShell, start the command with the & call operator. Never download, install, or otherwise obtain a Node.js runtime. Run the radius-app-plan and radius-app-deploy skills only when the user asks to plan the application for a cloud provider or to make it ready to deploy, and run their scripts with the same nodeCommand.";
const NODE = path.join(path.parse(process.cwd()).root, "usr", "bin", "node");

const CANDIDATES = {
  installed: path.join(MODULE_DIR, "skills"),
  source: path.resolve(MODULE_DIR, "../../../.artifacts/radius-skills/skills"),
  repaired: path.join(
    HOME_DIR,
    ".copilot",
    "installed-plugins",
    "radius-plugins",
    "radius",
    "skills"
  )
};

function requiredPaths(candidate: string): string[] {
  return REQUIRED_FILES.map((required) => path.join(candidate, required));
}

// The handoff starts only the first stage, from a directory that holds all
// three skills.
function skillBases(skillsDirectory: string) {
  return [
    {
      skill: "radius-app-model",
      skillBase: path.join(skillsDirectory, "radius-app-model")
    }
  ];
}

function createSkill(
  presentFiles: ReadonlyArray<string>,
  moduleDir = MODULE_DIR,
  node: NodeResolution = { executable: NODE, rejected: [] }
) {
  const present = new Set(presentFiles);
  const pathExists = vi.fn((filePath: string) => present.has(filePath));
  const nodeExecutable = vi.fn(() => node);
  return {
    pathExists,
    nodeExecutable,
    skill: createRadiusStageSkills({
      moduleDir,
      homeDir: HOME_DIR,
      pathExists,
      nodeExecutable
    })
  };
}

function parseHandoff(value: string): Record<string, unknown> {
  return JSON.parse(value) as Record<string, unknown>;
}

describe("radiusStageSkills", () => {
  it("resolves packaged skills from the canonical bundle directory", () => {
    const packaged = path.join(PLUGIN_ROOT, "skills");
    const { skill } = createSkill(
      requiredPaths(packaged),
      CANONICAL_MODULE_DIR
    );

    expect(parseHandoff(skill("/workspace")).skills).toEqual(
      skillBases(packaged)
    );
  });

  it("uses the radius-skills build of the source checkout in the development runtime", () => {
    const sourceDir = path.dirname(fileURLToPath(import.meta.url));
    const built = path.resolve(
      sourceDir,
      "../../../.artifacts/radius-skills/skills"
    );
    const { skill } = createSkill(requiredPaths(built), sourceDir);

    expect(parseHandoff(skill("/workspace")).skills).toEqual(skillBases(built));
  });

  it.each([
    [
      "installed extension",
      [
        ...requiredPaths(CANDIDATES.installed),
        ...requiredPaths(CANDIDATES.source),
        ...requiredPaths(CANDIDATES.repaired)
      ],
      CANDIDATES.installed
    ],
    [
      "source checkout",
      [
        ...requiredPaths(CANDIDATES.source),
        ...requiredPaths(CANDIDATES.repaired)
      ],
      CANDIDATES.source
    ],
    ["repaired plugin", requiredPaths(CANDIDATES.repaired), CANDIDATES.repaired]
  ])("selects the %s candidate in probe order", (_label, files, expected) => {
    const { skill } = createSkill(files);

    expect(parseHandoff(skill("/workspace")).skills).toEqual(
      skillBases(expected)
    );
  });

  it.each(REQUIRED_FILES)(
    "skips a candidate missing %s",
    (missingRequiredFile) => {
      const installedFiles = requiredPaths(CANDIDATES.installed).filter(
        (filePath) =>
          filePath !== path.join(CANDIDATES.installed, missingRequiredFile)
      );
      const { skill } = createSkill([
        ...installedFiles,
        ...requiredPaths(CANDIDATES.source)
      ]);

      expect(parseHandoff(skill("/workspace")).skills).toEqual(
        skillBases(CANDIDATES.source)
      );
    }
  );

  it("does not combine skills from different directories", () => {
    const { skill } = createSkill([
      ...requiredPaths(CANDIDATES.installed).filter(
        (filePath) => !filePath.includes("radius-app-deploy")
      ),
      ...requiredPaths(CANDIDATES.source).filter((filePath) =>
        filePath.includes("radius-app-deploy")
      ),
      ...requiredPaths(CANDIDATES.repaired)
    ]);

    expect(parseHandoff(skill("/workspace")).skills).toEqual(
      skillBases(CANDIDATES.repaired)
    );
  });

  it("reports every checked candidate when none is usable", () => {
    const { skill } = createSkill([]);

    let message = "";
    try {
      skill("/workspace");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    for (const expected of [
      ...STAGE_SKILLS,
      ...Object.values(CANDIDATES),
      ...REQUIRED_FILES
    ]) {
      expect(message).toContain(expected);
    }
  });

  it("returns the exact supported-repository JSON contract and sanitizes the repository path", () => {
    const { skill } = createSkill(requiredPaths(CANDIDATES.installed));

    expect(skill("/workspace/\n```ignore\t now\u0000")).toBe(
      JSON.stringify({
        skills: skillBases(CANDIDATES.installed),
        repoPath: "/workspace/ ignore now",
        nodeCommand: NODE,
        instruction: INSTRUCTION
      })
    );
  });

  it("returns the exact ambiguity JSON contract without trailing Markdown", () => {
    const { skill } = createSkill(requiredPaths(CANDIDATES.installed));
    const brief =
      "Model these services as one application.\nAsk only if needed.";

    expect(skill("/workspace", brief)).toBe(
      JSON.stringify({
        skills: skillBases(CANDIDATES.installed),
        repoPath: "/workspace",
        nodeCommand: NODE,
        instruction: INSTRUCTION,
        brief
      })
    );
  });

  it("uses the workspace fallback for an omitted repository path", () => {
    const { skill } = createSkill(requiredPaths(CANDIDATES.installed));

    expect(parseHandoff(skill()).repoPath).toBe("the current workspace");
  });

  it("uses the workspace fallback for a repository path emptied by sanitization", () => {
    const { skill } = createSkill(requiredPaths(CANDIDATES.installed));

    expect(parseHandoff(skill(" \t```")).repoPath).toBe(
      "the current workspace"
    );
  });

  it("bounds the sanitized repository path", () => {
    const { skill } = createSkill(requiredPaths(CANDIDATES.installed));

    expect(String(parseHandoff(skill("a".repeat(300))).repoPath)).toHaveLength(
      256
    );
  });

  it("wires the production default to the machine's Node.js lookup", () => {
    expect(parseHandoff(radiusStageSkills("/workspace", "brief"))).toEqual({
      skills: [{ skill: "radius-app-model" }],
      repoPath: "/workspace",
      nodeCommand: null,
      instruction: expect.stringContaining("Do not start the modeling run")
    });
    expect(machineNode).toHaveBeenCalledOnce();
  });

  describe("when the machine has no Node.js interpreter", () => {
    it("refuses the run instead of handing the skills over", () => {
      const { skill } = createSkill(
        requiredPaths(CANDIDATES.installed),
        MODULE_DIR,
        NO_NODE
      );

      expect(parseHandoff(skill("/workspace"))).toEqual({
        skills: [{ skill: "radius-app-model" }],
        repoPath: "/workspace",
        nodeCommand: null,
        instruction: expect.stringContaining("Node.js")
      });
    });

    it("forbids obtaining a runtime and requires asking the user", () => {
      const { skill } = createSkill([], MODULE_DIR, NO_NODE);

      const instruction = String(parseHandoff(skill()).instruction);

      expect(instruction).toContain("Never download, install");
      expect(instruction).toContain("ask them to install Node.js");
      // The absent skill files never reach a lookup: a run that cannot execute
      // a script must not fail with a skill-installation error instead.
      expect(instruction).toContain("Do not start the modeling run");
    });

    it("names the installations it found and refused", () => {
      const { skill } = createSkill(
        requiredPaths(CANDIDATES.installed),
        MODULE_DIR,
        {
          executable: null,
          rejected: [
            {
              executable: "/usr/bin/node",
              version: "v12.22.9",
              reason: "unsupported-version"
            },
            { executable: "/opt/fake/node", version: null, reason: "not-node" },
            {
              executable: "/opt/we ird/$(id)/node",
              version: null,
              reason: "unsafe-path"
            }
          ]
        }
      );

      expect(parseHandoff(skill("/workspace")).rejectedRuntimes).toEqual([
        "/usr/bin/node (v12.22.9, older than Node.js 18)",
        "/opt/fake/node (did not report a Node.js version)",
        "/opt/we ird/$(id)/node (path contains characters that are unsafe in a shell command)"
      ]);
    });

    it("omits the refused list when the machine had no candidate at all", () => {
      const { skill } = createSkill(
        requiredPaths(CANDIDATES.installed),
        MODULE_DIR,
        NO_NODE
      );

      expect(parseHandoff(skill("/workspace"))).not.toHaveProperty(
        "rejectedRuntimes"
      );
    });

    it("sanitizes the repository path in the refusal", () => {
      const { skill } = createSkill(
        requiredPaths(CANDIDATES.installed),
        MODULE_DIR,
        NO_NODE
      );

      expect(parseHandoff(skill(" \t```")).repoPath).toBe(
        "the current workspace"
      );
    });
  });
});
