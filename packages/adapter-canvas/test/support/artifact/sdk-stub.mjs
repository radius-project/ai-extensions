import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

let joinCount = 0;
let joinedDeclaration;
let closeCount = 0;

export function artifactCloseCount() {
  return closeCount;
}

export async function runArtifactReadiness() {
  const tool = joinedDeclaration?.tools.find(
    (candidate) => candidate.name === "radius_setup_environment"
  );
  if (!tool) throw new Error("Setup tool was not registered.");
  return JSON.parse(
    String(
      await tool.handler({
        repo: "fixture/app",
        environment: "dev",
        branch: "feature/setup",
        provider: "azure",
        tenantId: "11111111-1111-4111-8111-111111111111",
        subscriptionId: "22222222-2222-4222-8222-222222222222",
        resourceGroup: "fixture-group",
        cluster: "fixture-cluster"
      })
    )
  );
}

// Each skill's own scripts and its copies of the shared scripts.
const REQUIRED_SKILL_FILES = {
  "radius-app-model": [
    "SKILL.md",
    "scripts/model.mjs",
    "scripts/types.mjs",
    "scripts/common.mjs",
    "scripts/bicep.mjs",
    "scripts/radius-types.mjs"
  ],
  "radius-app-plan": [
    "SKILL.md",
    "scripts/plan.mjs",
    "scripts/common.mjs",
    "scripts/bicep.mjs"
  ],
  "radius-app-deploy": [
    "SKILL.md",
    "scripts/deploy.mjs",
    "scripts/types.mjs",
    "scripts/recipe.mjs",
    "scripts/common.mjs",
    "scripts/bicep.mjs",
    "scripts/radius-types.mjs"
  ]
};

// The handoff names each skill by path; it never copies skill guidance.
function inlinesSkillHeading(bootstrapText, skillBase) {
  const heading = readFileSync(join(skillBase, "SKILL.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith("# "));
  return heading !== undefined && bootstrapText.includes(heading);
}

// The skill scripts are launched through the interpreter the bootstrap names,
// so the artifact contract is that the named path really runs a script rather
// than merely existing.
function runsScripts(nodeCommand) {
  if (typeof nodeCommand !== "string" || nodeCommand === "") return false;
  const result = spawnSync(nodeCommand, ["-e", "process.exit(0)"], {
    stdio: "ignore",
    timeout: 10_000
  });
  return !result.error && result.status === 0;
}

function json(value) {
  return JSON.parse(JSON.stringify(value));
}

function send(message) {
  if (typeof process.send !== "function") return Promise.resolve();
  return new Promise((resolve, reject) => {
    process.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

export function createCanvas(declaration) {
  return declaration;
}

export async function joinSession(declaration) {
  joinCount++;
  joinedDeclaration = declaration;
  const generateApp = declaration.tools.find(
    (tool) => tool.name === "radius_generate_app"
  );
  const bootstrapText = await generateApp?.handler({
    repoPath: process.env.RADIUS_ARTIFACT_WORKSPACE
  });
  const bootstrap = JSON.parse(String(bootstrapText));
  const artifactDir = resolve(process.env.RADIUS_ARTIFACT_ROOT);
  await send({
    type: "registered",
    snapshot: snapshot(
      declaration,
      bootstrap,
      String(bootstrapText),
      artifactDir
    )
  });
  return session();
}

export async function assertArtifactPublicationRefusals() {
  const compileExtension = joinedDeclaration?.tools.find(
    (tool) => tool.name === "radius_publish_custom_type_extension"
  );
  const publishRecipe = joinedDeclaration?.tools.find(
    (tool) => tool.name === "radius_publish_recipe"
  );
  const compilationRefusal = await compileExtension?.handler({
    stagingDir: ".radius/not-a-staging-directory"
  });
  const publicationRefusal = await publishRecipe?.handler({
    target: "br:example.invalid/fixture/app/recipe:1"
  });
  if (
    !String(compilationRefusal).startsWith(
      "⚠️ Could not publish the custom-type extension:"
    ) ||
    !/Cannot determine the repository being modeled|The recipe target must be br:ghcr\.io/.test(
      String(publicationRefusal)
    )
  ) {
    throw new Error(
      "The packaged publication tools did not refuse invalid inputs."
    );
  }
}

function snapshot(declaration, bootstrap, bootstrapText, artifactDir) {
  const skills = Array.isArray(bootstrap.skills) ? bootstrap.skills : [];
  const skillBases = skills.map(({ skillBase }) => String(skillBase));
  return {
    joinCount,
    canvases: declaration.canvases.map((canvas) => ({
      id: canvas.id,
      displayName: canvas.displayName,
      description: canvas.description,
      inputSchema: json(canvas.inputSchema),
      actions: canvas.actions.map((action) => ({
        name: action.name,
        description: action.description,
        inputSchema: json(action.inputSchema),
        handlerCallable: typeof action.handler === "function"
      })),
      hasOpen: typeof canvas.open === "function",
      hasOnClose: typeof canvas.onClose === "function"
    })),
    tools: declaration.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: json(tool.parameters),
      handlerCallable: typeof tool.handler === "function"
    })),
    hooks: Object.entries(declaration.hooks)
      .map(([name, hook]) => ({
        name,
        callable: typeof hook === "function"
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    bootstrap: {
      fields: Object.keys(bootstrap),
      skills: skills.map(({ skill, skillBase }) => ({
        skill,
        skillBaseRelativeToArtifact: relative(
          artifactDir,
          String(skillBase)
        ).replaceAll("\\", "/"),
        requiredFiles: (REQUIRED_SKILL_FILES[skill] ?? []).filter(
          (requiredFile) => existsSync(join(String(skillBase), requiredFile))
        )
      })),
      repoPathMatchesWorkspace:
        bootstrap.repoPath === process.env.RADIUS_ARTIFACT_WORKSPACE,
      nodeCommandRunsScripts: runsScripts(bootstrap.nodeCommand),
      instruction: bootstrap.instruction,
      inlinesSkillHeading: skillBases.some((skillBase) =>
        inlinesSkillHeading(bootstrapText, skillBase)
      )
    }
  };
}

function session() {
  return {
    workspacePath: process.env.RADIUS_ARTIFACT_WORKSPACE,
    send: async () => undefined,
    log: () => undefined,
    capabilities: {
      ui: {
        elicitation:
          process.env.RADIUS_ARTIFACT_UPDATE_APPROVAL !== "unavailable"
      }
    },
    ui: {
      select: async () => {
        throw new Error("Unexpected artifact selection request.");
      },
      confirm: async (message) => {
        await send({ type: "plugin-approval", detail: message });
        return process.env.RADIUS_ARTIFACT_UPDATE_APPROVAL === "approve";
      }
    },
    rpc: {
      canvas: { open: async () => ({}) },
      plugins: {
        list: async () => ({
          plugins: [
            {
              name: "radius",
              marketplace: "radius-plugins",
              version: "0.4.0",
              enabled: true
            }
          ]
        }),
        update: async ({ name }) => {
          await send({ type: "plugin-update", detail: name });
          return { skillsInstalled: 5 };
        }
      }
    },
    metadata: { snapshot: async () => ({}) },
    close: async () => {
      closeCount++;
      await send({ type: "shutdown", closeCount: 1 });
      if (process.env.RADIUS_ARTIFACT_SHUTDOWN === "hung-session")
        await new Promise(() => {});
      if (process.env.RADIUS_ARTIFACT_SHUTDOWN === "failed-session")
        throw new Error("Controlled session teardown failure");
    }
  };
}

export async function renderArtifactPage() {
  const canvas = joinedDeclaration?.canvases.find(
    (candidate) => candidate.id === "radius"
  );
  if (!canvas) throw new Error("Radius canvas was not registered.");
  const context = {
    extensionId: "radius",
    canvasId: "radius",
    instanceId: "artifact-smoke",
    input: { page: "environment" }
  };
  let opened = false;
  try {
    const page = await canvas.open(context);
    opened = true;
    const response = await fetch(page.url);
    if (!response.ok) {
      throw new Error(`Artifact page returned HTTP ${response.status}.`);
    }
    return await response.text();
  } finally {
    if (opened) await canvas.onClose(context);
  }
}
