import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../../..");
const EXTENSION_ROOT = join(REPO_ROOT, ".github", "extension");
const INTERNAL_PREFIX =
  "radius-project/ai-extensions/.github/extension/actions/";
const EXTENSION_ACTION_PATH = "/.github/extension/actions/";
const FULL_SHA_REFERENCE = /^[^@\s]+@[0-9a-f]{40}$/;

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

function usesReferences(value, references = []) {
  if (Array.isArray(value)) {
    for (const child of value) usesReferences(child, references);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "uses" && typeof child === "string") references.push(child);
      usesReferences(child, references);
    }
  }
  return references;
}

function runScripts(value, scripts = []) {
  if (Array.isArray(value)) {
    for (const child of value) runScripts(child, scripts);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "run" && typeof child === "string") scripts.push(child);
      runScripts(child, scripts);
    }
  }
  return scripts;
}

describe(".github/extension release assets", () => {
  it("keeps the packaged report template aligned with every bug-report form field", () => {
    const template = parseYaml(
      readFileSync(
        join(REPO_ROOT, ".github", "ISSUE_TEMPLATE", "bug-report.yml"),
        "utf8"
      )
    );
    const fallback = readFileSync(
      join(
        REPO_ROOT,
        "extensions",
        "radius",
        "skills",
        "radius-report-issue",
        "references",
        "bug-report.md"
      ),
      "utf8"
    );
    expect(
      [...fallback.matchAll(/^### (.+)$/gm)].map((match) => match[1])
    ).toEqual(template.body.map((field) => field.attributes.label));
    expect(template.labels).toEqual(["bug"]);
    for (const option of template.body.find((field) => field.id === "area")
      .attributes.options) {
      expect(fallback).toContain(option);
    }
  });

  it("routes all owning skills to the same reviewed failure-report flow", () => {
    const skills = [
      "radius-app-model",
      "radius-app-plan",
      "radius-app-complete",
      "radius-app-graph",
      "radius-deploy",
      "radius-environment",
      "radius-delete"
    ];
    for (const skill of skills) {
      const guidance = readFileSync(
        join(REPO_ROOT, "extensions", "radius", "skills", skill, "SKILL.md"),
        "utf8"
      );
      expect(guidance, skill).toContain("`radius-report-issue` skill");
      expect(guidance, skill).toContain(
        "require separate explicit permission to submit the reviewed draft"
      );
    }
  });

  it("pins every remote action to a commit or the source-build placeholder", () => {
    const workflows = filesUnder(EXTENSION_ROOT).filter((path) =>
      /\.ya?ml$/u.test(path)
    );
    const references = workflows.flatMap((path) =>
      usesReferences(parseYaml(readFileSync(path, "utf8"))).map((uses) => ({
        path,
        uses
      }))
    );

    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      if (reference.uses.startsWith("./")) continue;
      if (reference.uses.includes(EXTENSION_ACTION_PATH)) {
        expect(reference.uses, reference.path).toMatch(
          /^radius-project\/ai-extensions\/\.github\/extension\/actions\//u
        );
      }
      if (reference.uses.startsWith(INTERNAL_PREFIX)) {
        expect(reference.uses).toMatch(/@\{\{RADIUS_REF\}\}$/u);
      } else {
        expect(reference.uses, reference.path).toMatch(FULL_SHA_REFERENCE);
      }
    }
  });

  it("requests 500m CPU for the control-plane database", () => {
    const action = parseYaml(
      readFileSync(
        join(EXTENSION_ROOT, "actions", "setup-control-plane", "action.yml"),
        "utf8"
      )
    );
    const installStep = action.runs.steps.find(
      (step) => step.name === "Install Radius on control plane"
    );

    expect(installStep).toBeDefined();
    expect(
      installStep.run.match(
        /--set database\.resources\.requests\.cpu=[^\s\\]+/gu
      ) ?? []
    ).toEqual(["--set database.resources.requests.cpu=500m"]);
  });

  it("installs the pinned Radius release instead of edge", () => {
    const action = parseYaml(
      readFileSync(
        join(EXTENSION_ROOT, "actions", "setup-control-plane", "action.yml"),
        "utf8"
      )
    );
    const installStep = action.runs.steps.find(
      (step) => step.name === "Install Radius CLI"
    );

    expect(installStep).toBeDefined();
    expect(installStep.run).toContain(
      'bash "${GITHUB_ACTION_PATH}/install-radius.sh"'
    );
    expect(action.inputs["release-override"]).toMatchObject({
      required: false,
      default: ""
    });
    expect(installStep.env.RADIUS_RELEASE_OVERRIDE).toBe(
      "${{ inputs.release-override }}"
    );
    // Edge is opt-in so an Azure environment's override cannot select it.
    expect(action.inputs["allow-edge"]).toMatchObject({
      required: false,
      default: "false"
    });
    expect(installStep.env.RADIUS_ALLOW_EDGE).toBe("${{ inputs.allow-edge }}");
    expect(installStep.env.RADIUS_INSTALL_REF).toMatch(/^v\d+\.\d+\.\d+$/u);
    // The shared default stays the release the rest of the extension pins. Only
    // the AWS workflows pass their own edge default.
    const release = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "packages",
          "adapter-shared",
          "src",
          "radius-release.json"
        ),
        "utf8"
      )
    );
    expect(installStep.env.RADIUS_INSTALL_REF).toBe(release.tag);
    expect(installStep.env.RADIUS_INSTALL_COMMIT).toBe(release.commit);
  });

  it("passes the selected environment's release override to every control-plane action", () => {
    const callers = readdirSync(EXTENSION_ROOT)
      .filter((file) => /\.ya?ml$/u.test(file))
      .flatMap((file) => {
        const workflow = parseYaml(
          readFileSync(join(EXTENSION_ROOT, file), "utf8")
        );
        return Object.values(workflow.jobs ?? {}).flatMap((job) =>
          (job.steps ?? [])
            .filter((step) =>
              step.uses?.startsWith(`${INTERNAL_PREFIX}setup-control-plane@`)
            )
            .map((step) => ({ file, job, step }))
        );
      });

    expect(callers.map(({ file }) => file).sort()).toEqual([
      "delete-aws.yml",
      "delete-azure.yml",
      "delete-environment-aws.yml",
      "delete-environment-azure.yml",
      "delete-environment-gcp.yml",
      "delete-environment-plugin.yml",
      "delete-gcp.yml",
      "delete-plugin.yml",
      "run-rad-commands-aws.yml",
      "run-rad-commands-azure.yml",
      "run-rad-commands-gcp.yml",
      "run-rad-commands-plugin.yml"
    ]);
    for (const { file, job, step } of callers) {
      // Environment-delete jobs bind the environment without a deployment
      // record, which needs the mapping form.
      const environment =
        typeof job.environment === "string" ?
          job.environment
        : job.environment?.name;
      expect(environment, file).toBe("${{ inputs.environment }}");
      // AWS workflows fall back to the AWS-only edge default the extension
      // fills in; Azure workflows use the shared release default. GCP and
      // plugin cloud workflows install the prototype build the repository pins instead.
      expect(step.with?.["release-override"], file).toBe(
        file.includes("aws") ?
          "${{ vars.RADIUS_RELEASE_OVERRIDE || '{{AWS_RADIUS_RELEASE_OVERRIDE}}' }}"
        : /gcp|plugin/u.test(file) ? undefined
        : "${{ vars.RADIUS_RELEASE_OVERRIDE }}"
      );
      expect(step.with?.prototype, file).toBe(
        file.includes("gcp") ? "${{ vars.RADIUS_GCP_PROTOTYPE }}"
        : file.includes("plugin") ? "${{ vars.RADIUS_CLOUD_PROTOTYPE }}"
        : undefined
      );
      // Only AWS workflows may install edge; Azure leaves the input unset.
      expect(step.with?.["allow-edge"], file).toBe(
        file.includes("aws") ? "true" : undefined
      );
    }
  });

  // The chart generates a new AWS fingerprint key unless the Secret exists
  // before `rad install`, and the restored fingerprints can only be checked
  // after `rad startup`, so the order of these steps is the fix.
  it("restores the AWS fingerprint key before Radius installs and saves it before a deploy", () => {
    const readAction = (name) =>
      parseYaml(
        readFileSync(
          join(EXTENSION_ROOT, "actions", name, "action.yml"),
          "utf8"
        )
      );
    const stepNames = (steps) => steps.map((step) => step.name);
    const setup = readAction("setup-control-plane");
    const setupSteps = stepNames(setup.runs.steps);
    const restoreKey = setup.runs.steps.find(
      (step) => step.name === "Restore the AWS fingerprint key"
    );
    expect(setup.inputs["aws-fingerprint-key"]).toMatchObject({
      required: false,
      default: "false"
    });
    expect(restoreKey).toMatchObject({
      if: "${{ inputs.aws-fingerprint-key == 'true' }}",
      run: 'bash "${GITHUB_ACTION_PATH}/../../scripts/aws-fingerprint-key.sh" restore'
    });
    expect(setupSteps.indexOf("Install oras")).toBeLessThan(
      setupSteps.indexOf(restoreKey.name)
    );
    expect(setupSteps.indexOf(restoreKey.name)).toBeLessThan(
      setupSteps.indexOf("Install Radius on control plane")
    );

    const restoreState = readAction("restore-state");
    const restoreSteps = stepNames(restoreState.runs.steps);
    const saveKey = restoreState.runs.steps.find(
      (step) => step.name === "Check and save the AWS fingerprint key"
    );
    expect(restoreState.inputs["aws-fingerprint-key"]).toMatchObject({
      required: false,
      default: "false"
    });
    expect(saveKey).toMatchObject({
      if: "${{ inputs.aws-fingerprint-key == 'true' }}",
      run: 'bash "${GITHUB_ACTION_PATH}/../../scripts/aws-fingerprint-key.sh" save'
    });
    expect(
      restoreSteps.indexOf("Restore Radius state (rad startup)")
    ).toBeLessThan(restoreSteps.indexOf(saveKey.name));

    const workflows = readdirSync(EXTENSION_ROOT).filter((file) =>
      /\.ya?ml$/u.test(file)
    );
    const callers = workflows.flatMap((file) => {
      const workflow = parseYaml(
        readFileSync(join(EXTENSION_ROOT, file), "utf8")
      );
      return Object.values(workflow.jobs ?? {}).flatMap((job) => {
        const steps = job.steps ?? [];
        const index = (action) =>
          steps.findIndex((step) =>
            step.uses?.startsWith(`${INTERNAL_PREFIX}${action}@`)
          );
        const setupIndex = index("setup-control-plane");
        if (setupIndex < 0) return [];
        return [
          {
            file,
            loginIndex: steps.findIndex((step) =>
              step.uses?.startsWith("docker/login-action@")
            ),
            setupIndex,
            saveIndex: index("restore-state"),
            // The first step that can create or update cloud resources.
            deployIndex: steps.findIndex(
              (step) =>
                /\brad deploy\b/u.test(step.run ?? "") ||
                /\/actions\/(?:run-rad-commands|attach-recipe-pack|apply-custom-recipe-packs)@/u.test(
                  step.uses ?? ""
                )
            ),
            restoreKey: steps[setupIndex].with?.["aws-fingerprint-key"],
            saveKey:
              steps[index("restore-state")]?.with?.["aws-fingerprint-key"]
          }
        ];
      });
    });

    expect(callers).toHaveLength(12);
    for (const caller of callers) {
      const aws = caller.file.includes("aws");
      // Only the AWS deploy sends write-only values. A delete must not need
      // the key, so a broken saved key can't block deleting the applications
      // whose fingerprints it made.
      const deploy = caller.file === "run-rad-commands-aws.yml";
      expect(caller.restoreKey, caller.file).toBe(deploy ? "true" : undefined);
      expect(caller.saveKey, caller.file).toBe(deploy ? "true" : undefined);
      if (deploy) {
        expect(caller.setupIndex).toBeLessThan(caller.saveIndex);
        expect(caller.deployIndex).toBeGreaterThan(caller.saveIndex);
      }
      if (aws) {
        expect(caller.loginIndex, caller.file).toBeGreaterThanOrEqual(0);
        expect(caller.loginIndex, caller.file).toBeLessThan(caller.setupIndex);
      }
    }
  });

  // A `workflow_dispatch` boolean input is a real boolean in the `inputs`
  // context, but older runners and `github.event.inputs` carry the string
  // "true"/"false" (actions/runner#1483). Comparing only to 'true' turns a real
  // `true` into false, so a forwarded value must accept both forms, e.g.
  // `${{ inputs.force == true || inputs.force == 'true' }}`.
  it("coerces every dispatch boolean it forwards to a reusable workflow", () => {
    const workflows = filesUnder(EXTENSION_ROOT).filter((path) =>
      /\.ya?ml$/u.test(path)
    );
    const uncoerced = [];
    let forwarded = 0;
    for (const path of workflows) {
      const workflow = parseYaml(readFileSync(path, "utf8"));
      const inputs = workflow?.on?.workflow_dispatch?.inputs ?? {};
      const booleans = Object.entries(inputs)
        .filter(([, spec]) => spec?.type === "boolean")
        .map(([name]) => name);
      if (booleans.length === 0) continue;
      for (const job of Object.values(workflow?.jobs ?? {})) {
        if (typeof job?.uses !== "string") continue;
        for (const [input, value] of Object.entries(job.with ?? {})) {
          if (typeof value !== "string") continue;
          const named = booleans.find((name) =>
            value.includes(`inputs.${name}`)
          );
          if (!named) continue;
          forwarded++;
          if (
            !value.includes(`inputs.${named} == true`) ||
            !value.includes(`inputs.${named} == 'true'`)
          ) {
            uncoerced.push(`${path}: ${input}: ${value}`);
          }
        }
      }
    }

    expect(forwarded).toBeGreaterThan(0);
    expect(uncoerced).toEqual([]);
  });

  it.each([
    ["edge", "publish.yml", "$GITHUB_SHA"],
    ["stable", "release.yml", "$SOURCE_SHA"]
  ])(
    "publishes the complete tree and validates the %s source",
    (channel, file, source) => {
      const workflow = parseYaml(
        readFileSync(join(REPO_ROOT, ".github", "workflows", file), "utf8")
      );
      const scripts = runScripts(workflow);
      const commitScript = scripts.find((script) =>
        script.includes("verified-git.mjs commit")
      );
      const validationScript = scripts.find((script) =>
        script.includes("validate-plugin-dist.mjs")
      );

      expect(commitScript).toContain('--path ".github/extension"');
      expect(validationScript).toContain(`--source "${source}"`);

      // The complete install unit belongs only under plugins/<name>. Publishing
      // the same tree under extensions/<name> creates nested extensions, skills,
      // and workflows directories that are not release-root components.
      expect(commitScript).not.toContain("PLUGIN_PUBLISH_DIR");
      expect(commitScript).toContain('--path "$PLUGIN_DIST=$PLUGIN_DIR"');
      expect(commitScript).toContain('--path "$MANIFEST"');
      if (channel === "stable") {
        expect(commitScript).toContain('--arg path "$PLUGIN_DIR"');
        expect(commitScript).toContain(".source.path = $path");
      }
    }
  );

  it("re-baselines edge when a reachable source is no longer in main history", () => {
    const workflow = parseYaml(
      readFileSync(
        join(REPO_ROOT, ".github", "workflows", "publish.yml"),
        "utf8"
      )
    );
    const publishScript = runScripts(workflow).find((script) =>
      script.includes("Published edge source")
    );

    expect(publishScript).toContain(
      'git fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main"'
    );
    expect(publishScript).toContain(
      '! git merge-base --is-ancestor "$current_source" refs/remotes/origin/main'
    );
    expect(publishScript).toContain(
      'if [ "$GITHUB_SHA" != "$(git rev-parse refs/remotes/origin/main)" ]; then'
    );
  });

  it("uses the completed pre-canonical release as the verification cutover", () => {
    const workflow = parseYaml(
      readFileSync(
        join(REPO_ROOT, ".github", "workflows", "release.yml"),
        "utf8"
      )
    );
    const completionScripts = runScripts(workflow).filter((script) =>
      script.includes("verified-git.mjs verify-completion")
    );
    const previousReleaseScript = workflow.jobs.prepare.steps.find(
      (step) => step.name === "Verify the previous release is complete"
    ).run;
    const cutover = 'if [ "${plugin}@${version}" = "radius@0.1.0" ]; then';

    expect(completionScripts).toHaveLength(3);
    expect(previousReleaseScript).toContain(cutover);
    expect(previousReleaseScript).toContain(
      "completion verification starts with its successor"
    );
    expect(previousReleaseScript.indexOf(cutover)).toBeLessThan(
      previousReleaseScript.indexOf("verified-git.mjs verify-completion")
    );
    expect(previousReleaseScript).toMatch(
      /if ! node scripts\/verified-git\.mjs verify-completion \\\n\s+--plugin "\$plugin" --version "\$version" >\/dev\/null 2>&1; then/u
    );
  });
});
