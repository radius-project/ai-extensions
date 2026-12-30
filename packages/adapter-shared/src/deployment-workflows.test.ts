import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { parse, parseDocument } from "yaml";
import {
  DEPLOY_AWS_FILE,
  DEPLOY_DISPATCHER_FILE,
  DEPLOY_GCP_FILE,
  DEPLOY_PLUGIN_FILE,
  stripAwsDispatcherJob,
  stripGcpDispatcherJob,
  stripPluginDispatcherJob,
  type WorkflowEnvironmentProvider
} from "@radius-project/core";
import {
  createDeploymentWorkflows,
  type DeploymentWorkflowPorts
} from "./deployment-workflows.js";
import { deploymentTemplates } from "../test/fixtures/deployment-workflows.js";
import { workflowsBeforeParameterSecrets } from "../test/fixtures/workflows-before-parameter-secrets.js";

function fixture(
  includeAws = false,
  includeGcp = false,
  includePlugins = false
) {
  const files = new Map<string, string>();
  const ports = {
    readRepositoryFile: vi.fn<DeploymentWorkflowPorts["readRepositoryFile"]>(
      async (_repo, path) => {
        const file = path.slice(path.lastIndexOf("/") + 1);
        if (!deploymentTemplates[file])
          throw new Error(`Unexpected template: ${path}`);
        return { content: deploymentTemplates[file] };
      }
    ),
    now: () => 0,
    ghOrThrow: vi
      .fn<DeploymentWorkflowPorts["ghOrThrow"]>()
      .mockResolvedValue("blob"),
    readFile: vi.fn<DeploymentWorkflowPorts["readFile"]>(
      async (_repo, path, branch) => files.get(`${branch}:${path}`) ?? null
    ),
    defaultBranch: vi
      .fn<DeploymentWorkflowPorts["defaultBranch"]>()
      .mockResolvedValue("main"),
    branchHead: vi
      .fn<DeploymentWorkflowPorts["branchHead"]>()
      .mockResolvedValue("head"),
    commitFile: vi.fn<DeploymentWorkflowPorts["commitFile"]>(
      async (_repo, path, content, branch) => {
        files.set(`${branch}:${path}`, content);
        return true;
      }
    ),
    environmentProvider: vi
      .fn<DeploymentWorkflowPorts["environmentProvider"]>()
      .mockResolvedValue("azure"),
    reportDiagnostic: vi.fn()
  } satisfies DeploymentWorkflowPorts;
  return {
    files,
    ports,
    workflows: createDeploymentWorkflows(
      includeAws,
      ports,
      includeGcp,
      includePlugins
    )
  };
}

describe("deployment workflow production bindings", () => {
  it("validates consumer identity without requiring a package-manager lockfile", async () => {
    const action = parse(
      await readFile(
        new URL(
          "../../../.github/extension/actions/validate-deployment-identity/action.yml",
          import.meta.url
        ),
        "utf8"
      )
    );
    expect(action.runs.steps[0].with).toEqual({
      "node-version": "24",
      "package-manager-cache": false
    });
  });

  it.each(["azure", "aws"])(
    "passes the force proof to the gated %s provider preflight before credentials",
    async (provider) => {
      const readWorkflow = async (file: string) =>
        parseDocument(
          await readFile(
            new URL(`../../../.github/extension/${file}`, import.meta.url),
            "utf8"
          )
        );
      const dispatcher = await readWorkflow("delete-application.yml");
      const providerWorkflow = await readWorkflow(`delete-${provider}.yml`);
      const credentialStep =
        provider === "azure" ? "Azure Login (OIDC)" : (
          "Configure AWS Credentials (OIDC)"
        );
      const preflight = 2;
      const steps = ["jobs", "delete", "steps"];
      expect(
        dispatcher.getIn(["jobs", provider, "with", "approved_force_proof"])
      ).toBe("${{ inputs.approved_force_proof }}");
      expect(providerWorkflow.getIn(["jobs", "delete", "environment"])).toBe(
        "${{ inputs.environment }}"
      );
      expect(
        providerWorkflow.getIn([
          ...steps,
          preflight,
          "with",
          "approved-force-proof"
        ])
      ).toBe("${{ inputs.approved_force_proof }}");
      expect(
        providerWorkflow.getIn([...steps, preflight, "with", "force-delete"])
      ).toBe("${{ inputs.force }}");
      const names = (
        providerWorkflow.toJS() as {
          jobs: { delete: { steps: { name: string }[] } };
        }
      ).jobs.delete.steps.map((step) => step.name);
      // Only the offline AWS input check may sit between the identity
      // preflight and the sign-in.
      expect(names.slice(preflight + 1, names.indexOf(credentialStep))).toEqual(
        provider === "azure" ? [] : ["Check AWS delete inputs"]
      );
    }
  );

  it.each([
    {
      name: "wrong application input type",
      path: ["on", "workflow_call", "inputs", "application", "type"],
      value: "boolean",
      error: "string application input"
    },
    {
      name: "missing preflight identity",
      path: ["jobs", "run", "steps", 1, "id"],
      value: undefined,
      error: "before cloud work"
    },
    {
      name: "missing preflight action",
      path: ["jobs", "run", "steps", 1, "uses"],
      value: undefined,
      error: "before cloud work"
    },
    {
      name: "unrecognized preflight action",
      path: ["jobs", "run", "steps", 1, "uses"],
      value: "another/action@fixture",
      error: "before cloud work"
    },
    {
      name: "conditional preflight",
      path: ["jobs", "run", "steps", 1, "if"],
      value: "${{ always() }}",
      error: "before cloud work"
    },
    {
      name: "mismatched declared identity",
      path: ["jobs", "run", "steps", 1, "with", "application"],
      value: "another-app",
      error: "before cloud work"
    },
    {
      name: "mismatched preflight model",
      path: ["jobs", "run", "steps", 1, "with", "app-file"],
      value: ".radius/another.bicep",
      error: "before cloud work"
    },
    {
      name: "unchecked repository command fallback",
      path: ["jobs", "run", "steps", 1, "with", "rad-commands"],
      value: "${{ inputs.rad_commands }}",
      error: "before cloud work"
    },
    {
      name: "teardown after refused preflight",
      path: ["jobs", "run", "steps", 4],
      value: {
        uses: "radius-project/ai-extensions/.github/extension/actions/teardown@fixture",
        if: "${{ always() }}"
      },
      error: "must not run teardown"
    },
    {
      name: "teardown gated only on control-plane setup",
      path: ["jobs", "run", "steps", 4],
      value: {
        uses: "radius-project/ai-extensions/.github/extension/actions/teardown@fixture",
        if: "${{ always() && (steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure') }}"
      },
      error: "must not run teardown"
    },
    {
      name: "missing Radius model-aware command runner",
      path: ["jobs", "run", "steps", 3, "uses"],
      value: "another/action@fixture",
      error: "no model-aware command runner"
    }
  ])(
    "refuses $name on the selected provider",
    async ({ path, value, error }) => {
      const h = fixture();
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const key = `topic:.github/workflows/${h.workflows.files[1]}`;
      const source = h.files.get(key);
      if (!source) throw new Error("Missing fixture workflow");
      const document = parseDocument(source);
      if (value === undefined) document.deleteIn(path);
      else document.setIn(path, value);
      h.files.set(key, document.toString());
      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
      ).rejects.toThrow(error);
    }
  );

  it.each([false, true])(
    "reports that the real workflows from before parameter secrets read only RADIUS_DEPLOY_PARAMS (AWS %s)",
    async (aws) => {
      const h = fixture(aws);
      h.ports.readRepositoryFile.mockImplementation(async (_repo, path) => ({
        content:
          workflowsBeforeParameterSecrets[path.slice(path.lastIndexOf("/") + 1)]
      }));
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );

      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "azure")
      ).resolves.toEqual({ parameterSecrets: false });
    }
  );

  it.each([
    {
      name: "without the collect step",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.deleteIn(["jobs", "run", "steps", 2])
    },
    {
      name: "when the runner doesn't get the collected file",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.deleteIn([
          "jobs",
          "run",
          "steps",
          3,
          "with",
          "param-secrets-file"
        ])
    },
    {
      name: "when the collect step runs after the runner",
      edit: (document: ReturnType<typeof parseDocument>) => {
        const collect: unknown = document.getIn(["jobs", "run", "steps", 2]);
        document.deleteIn(["jobs", "run", "steps", 2]);
        document.addIn(["jobs", "run", "steps"], collect);
      }
    },
    {
      name: "when the collect step runs an action",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.setIn(["jobs", "run", "steps", 2, "uses"], "other/action@v1")
    },
    {
      name: "when the collect step only runs on a condition",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.setIn(
          ["jobs", "run", "steps", 2, "if"],
          "${{ inputs.rad_commands == '' }}"
        )
    },
    {
      name: "when the collect step has no env",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.deleteIn(["jobs", "run", "steps", 2, "env"])
    },
    {
      name: "when the collect step doesn't read the secrets context",
      edit: (document: ReturnType<typeof parseDocument>) =>
        document.setIn(
          ["jobs", "run", "steps", 2, "env", "RADIUS_SECRETS"],
          "${{ secrets.RADIUS_DEPLOY_PARAMS }}"
        )
    }
  ])("reports no parameter-secret consumer $name", async ({ edit }) => {
    const h = fixture();
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const key = `topic:.github/workflows/${h.workflows.files[1]}`;
    const document = parseDocument(h.files.get(key) ?? "");
    edit(document);
    h.files.set(key, document.toString());

    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).resolves.toEqual({ parameterSecrets: false });
  });

  it.each<[WorkflowEnvironmentProvider | Error, boolean]>([
    ["aws", true],
    ["azure", false]
  ])(
    "uses the workflow of the environment's provider (%s) when an Azure deploy's workflows disagree",
    async (environmentProvider, expected) => {
      const h = fixture(true);
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const key = `topic:.github/workflows/${h.workflows.files[1]}`;
      const document = parseDocument(h.files.get(key) ?? "");
      document.deleteIn(["jobs", "run", "steps", 2]);
      h.files.set(key, document.toString());
      if (environmentProvider instanceof Error)
        h.ports.environmentProvider.mockRejectedValue(environmentProvider);
      else h.ports.environmentProvider.mockResolvedValue(environmentProvider);

      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "azure")
      ).resolves.toEqual({ parameterSecrets: expected });
    }
  );

  it.each<[string, WorkflowEnvironmentProvider | Error]>([
    ["Azure", new Error("HTTP 502")],
    ["Azure", ""],
    ["AWS", new Error("HTTP 502")],
    ["AWS", ""]
  ])(
    "stops when only the %s workflow is old and the provider is %s",
    async (old, environmentProvider) => {
      const h = fixture(true);
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const key = `topic:.github/workflows/${old === "AWS" ? DEPLOY_AWS_FILE : h.workflows.files[1]}`;
      const document = parseDocument(h.files.get(key) ?? "");
      document.deleteIn(["jobs", "run", "steps", 2]);
      h.files.set(key, document.toString());
      if (environmentProvider instanceof Error)
        h.ports.environmentProvider.mockRejectedValue(environmentProvider);
      else h.ports.environmentProvider.mockResolvedValue(environmentProvider);

      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "azure")
      ).rejects.toThrow(
        'Could not tell which provider "dev" deploys with, and the Azure and AWS deploy workflows on "topic" read secure parameters differently. Retry the deploy, or commit the current Radius deploy workflows on "topic".'
      );
    }
  );

  it.each(["success()", "${{ success() }}"])(
    "accepts a collect step guarded by GitHub's default condition %s",
    async (condition) => {
      const h = fixture();
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const key = `topic:.github/workflows/${h.workflows.files[1]}`;
      const document = parseDocument(h.files.get(key) ?? "");
      document.setIn(["jobs", "run", "steps", 2, "if"], condition);
      h.files.set(key, document.toString());

      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
      ).resolves.toEqual({ parameterSecrets: true });
    }
  );

  it.each([
    ["azure", "the Azure workflow is old", false],
    ["aws", "the Azure workflow is old", true],
    ["", "the Azure workflow is old", false],
    ["azure", "the AWS workflow is old", true],
    ["aws", "the AWS workflow is old", false]
  ])(
    "uses the %s deploy's own provider workflow when %s",
    async (provider, _label, expected) => {
      const h = fixture(true);
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const old =
        _label.includes("AWS") ? DEPLOY_AWS_FILE : h.workflows.files[1];
      const key = `topic:.github/workflows/${old}`;
      const document = parseDocument(h.files.get(key) ?? "");
      document.deleteIn(["jobs", "run", "steps", 2]);
      h.files.set(key, document.toString());

      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev", provider)
      ).resolves.toEqual({ parameterSecrets: expected });
    }
  );

  it.each([
    "${{ always() && steps.identity.outcome == 'success' }}",
    "${{ always() && steps.identity.outcome == 'success' && (steps.setup-control-plane.outcome == 'success' || steps.setup-control-plane.outcome == 'failure') }}"
  ])("accepts teardown gated on the identity preflight: %s", async (gate) => {
    const h = fixture();
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const key = `topic:.github/workflows/${h.workflows.files[1]}`;
    const source = h.files.get(key);
    if (!source) throw new Error("Missing fixture workflow");
    const document = parseDocument(source);
    document.setIn(["jobs", "run", "steps", 4], {
      uses: "radius-project/ai-extensions/.github/extension/actions/teardown@fixture",
      if: gate
    });
    h.files.set(key, document.toString());
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).resolves.toEqual({ parameterSecrets: true });
  });

  it.each(
    [
      ["dispatcher", "app_file"],
      ["provider", "app_file"],
      ["aws", "app_file"],
      ["dispatcher", "correlation_id"]
    ].flatMap(([kind, input]) =>
      [
        ["missing", undefined],
        ["null", null],
        ["scalar", "string"],
        ["array", []],
        ["missing type", {}],
        ["wrong type", { type: "boolean" }]
      ].map(([shape, value]) => ({ kind, input, shape, value }))
    )
  )(
    "gives upgrade guidance for $shape $input on $kind",
    async ({ kind, input, value }) => {
      const h = fixture(kind === "aws");
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const file =
        h.workflows.files[
          kind === "dispatcher" ? 0
          : kind === "aws" ? 2
          : 1
        ];
      const key = `topic:.github/workflows/${file}`;
      const source = h.files.get(key);
      if (!source) throw new Error("Missing fixture workflow");
      const document = parseDocument(source);
      const path = [
        "on",
        kind === "dispatcher" ? "workflow_dispatch" : "workflow_call",
        "inputs",
        input
      ];
      if (value === undefined) document.deleteIn(path);
      else document.setIn(path, value);
      h.files.set(key, document.toString());
      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
      ).rejects.toThrow(new RegExp(`${input}.*Update the Radius workflows`));
    }
  );

  it.each(["dispatcher", "provider"])(
    "gives actionable input guidance for absent or malformed %s parents",
    async (kind) => {
      const h = fixture();
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      const file = h.workflows.files[kind === "dispatcher" ? 0 : 1];
      const key = `topic:.github/workflows/${file}`;
      const source = h.files.get(key);
      if (!source) throw new Error("Missing fixture workflow");
      for (const path of [
        ["on"],
        ["on", kind === "dispatcher" ? "workflow_dispatch" : "workflow_call"],
        [
          "on",
          kind === "dispatcher" ? "workflow_dispatch" : "workflow_call",
          "inputs"
        ]
      ]) {
        for (const value of [undefined, null, [], "invalid"]) {
          const document = parseDocument(source);
          if (value === undefined) document.deleteIn(path);
          else document.setIn(path, value);
          h.files.set(key, document.toString());
          await expect(
            h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
          ).rejects.toThrow(`${file} must accept the string app_file input`);
        }
      }
    }
  );

  it.each([false, true])(
    "verifies the real generated templates after competing environment synchronization (AWS %s)",
    async (aws) => {
      const h = fixture(aws);
      h.ports.readRepositoryFile.mockImplementation(async (_repo, path) => ({
        content: await readFile(
          new URL(`../../../${path}`, import.meta.url),
          "utf8"
        )
      }));
      await Promise.all(
        ["dev", "prod"].map((environment) =>
          h.workflows.ensureCurrent(
            "owner/app",
            environment,
            "azure",
            h.workflows.files,
            "topic"
          )
        )
      );
      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
      ).resolves.toEqual({ parameterSecrets: true });
      for (const file of h.workflows.files) {
        const source = h.files.get(`topic:.github/workflows/${file}`);
        if (!source) throw new Error(`Missing generated workflow: ${file}`);
        const workflow: unknown = parse(source);
        const trigger =
          file === DEPLOY_DISPATCHER_FILE ? "workflow_dispatch" : (
            "workflow_call"
          );
        expect(workflow).toMatchObject({
          on: {
            [trigger]: {
              inputs: {
                app_file: {
                  type: "string",
                  required: false,
                  default: ""
                }
              }
            }
          }
        });
        if (file !== DEPLOY_DISPATCHER_FILE)
          expect(workflow).toMatchObject({
            env: { APP_FILE: "${{ inputs.app_file || '.radius/app.bicep' }}" }
          });
      }
    }
  );

  it.each([true, false])(
    "requires readback capability when workflow writes are declined (existing capability %s)",
    async (capable) => {
      const h = fixture();
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      if (!capable) {
        const key = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
        h.files.set(
          key,
          h.files.get(key)?.replace("app_file:", "old_input:") ?? ""
        );
      }
      h.ports.commitFile.mockResolvedValue(false);
      await h.workflows.ensureCurrent(
        "owner/app",
        "prod",
        "azure",
        h.workflows.files,
        "topic"
      );
      const verified = h.workflows.verifyAppFileInput(
        "owner/app",
        "topic",
        "dev"
      );
      if (capable)
        await expect(verified).resolves.toEqual({ parameterSecrets: true });
      else await expect(verified).rejects.toThrow();
    }
  );

  // A branch that declined the update keeps the workflows committed before
  // AWS: a dispatcher without its AWS job, and no AWS provider.
  async function azureOnlyBranch() {
    const h = fixture(true);
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const dispatcher = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
    h.files.set(
      dispatcher,
      stripAwsDispatcherJob(h.files.get(dispatcher) ?? "")
    );
    h.files.delete(`topic:.github/workflows/${DEPLOY_AWS_FILE}`);
    return h;
  }

  it("keeps deploying Azure from a dispatcher committed before AWS", async () => {
    const h = await azureOnlyBranch();
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).resolves.toEqual({ parameterSecrets: true });
    expect(h.ports.environmentProvider).toHaveBeenLastCalledWith(
      "owner/app",
      "dev"
    );
  });

  it("refuses an AWS environment whose dispatcher has no AWS job", async () => {
    const h = await azureOnlyBranch();
    h.ports.environmentProvider.mockResolvedValue("aws");
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow(
      `The dispatcher must forward app_file to ${DEPLOY_AWS_FILE}.`
    );
  });

  it("stops when it can't read the provider for a dispatcher without an AWS job", async () => {
    const h = await azureOnlyBranch();
    h.ports.environmentProvider.mockRejectedValue(new Error("HTTP 502"));
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow("HTTP 502");
  });

  it("checks the AWS route without reading the provider when the dispatcher has one", async () => {
    const h = fixture(true);
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    h.ports.environmentProvider.mockClear();
    await h.workflows.verifyAppFileInput("owner/app", "topic", "dev");
    expect(h.ports.environmentProvider).not.toHaveBeenCalled();
  });

  // An AWS deploy sends expected_provider, which GitHub rejects unless the
  // dispatcher declares it.
  async function withoutProviderInput(aws: boolean) {
    const h = fixture(aws);
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const dispatcher = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
    h.files.set(
      dispatcher,
      (h.files.get(dispatcher) ?? "").replace(
        "      expected_provider:\n        type: string\n        required: false\n        default: ''\n",
        ""
      )
    );
    expect(h.files.get(dispatcher)).not.toContain("expected_provider");
    h.ports.environmentProvider.mockClear();
    return h;
  }

  it("publishes the GCP workflow and its dispatcher job only while GCP is on", async () => {
    const on = fixture(false, true);
    expect(on.workflows.files).toContain(DEPLOY_GCP_FILE);
    await on.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "gcp",
      on.workflows.files,
      "topic"
    );
    expect(on.files.has(`topic:.github/workflows/${DEPLOY_GCP_FILE}`)).toBe(
      true
    );
    expect(
      parse(on.files.get(`topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`)!)
        .jobs
    ).toHaveProperty("gcp");
    await expect(
      on.workflows.verifyAppFileInput("owner/app", "topic", "dev", "gcp")
    ).resolves.toEqual({ parameterSecrets: true });

    const off = fixture();
    expect(off.workflows.files).not.toContain(DEPLOY_GCP_FILE);
    await off.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      off.workflows.files,
      "topic"
    );
    expect(off.files.has(`topic:.github/workflows/${DEPLOY_GCP_FILE}`)).toBe(
      false
    );
    expect(
      parse(off.files.get(`topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`)!)
        .jobs
    ).not.toHaveProperty("gcp");
  });

  it("skips the GCP route of a dispatcher committed before GCP for an Azure environment", async () => {
    const h = fixture(false, true);
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const dispatcher = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
    h.files.set(
      dispatcher,
      stripGcpDispatcherJob(h.files.get(dispatcher) ?? "")
    );
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).resolves.toEqual({ parameterSecrets: true });
    h.ports.environmentProvider.mockResolvedValue("gcp");
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow(
      `The dispatcher must forward app_file to ${DEPLOY_GCP_FILE}.`
    );
  });

  it("publishes one workflow and dispatcher job for every plugin cloud, only while they are on", async () => {
    const on = fixture(false, false, true);
    await on.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "fabrikam",
      on.workflows.files,
      "topic"
    );
    const dispatcher = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
    expect(on.files.has(`topic:.github/workflows/${DEPLOY_PLUGIN_FILE}`)).toBe(
      true
    );
    expect(parse(on.files.get(dispatcher)!).jobs).toHaveProperty("plugin");
    await expect(
      on.workflows.verifyAppFileInput("owner/app", "topic", "dev", "fabrikam")
    ).resolves.toEqual({ parameterSecrets: true });

    // A dispatcher from before plugin clouds still serves other environments.
    on.files.set(
      dispatcher,
      stripPluginDispatcherJob(on.files.get(dispatcher) ?? "")
    );
    await expect(
      on.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).resolves.toEqual({ parameterSecrets: true });
    on.ports.environmentProvider.mockResolvedValue("fabrikam");
    await expect(
      on.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow(
      `The dispatcher must forward app_file to ${DEPLOY_PLUGIN_FILE}.`
    );

    const off = fixture();
    expect(off.workflows.files).not.toContain(DEPLOY_PLUGIN_FILE);
    const generated = await off.workflows.generate("dev", ".radius/app.bicep");
    expect(parse(generated[DEPLOY_DISPATCHER_FILE]).jobs).not.toHaveProperty(
      "plugin"
    );
  });

  it("refuses a GCP deploy whose dispatcher has no expected_provider input", async () => {
    const h = fixture(false, true);
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "gcp",
      h.workflows.files,
      "topic"
    );
    const dispatcher = `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`;
    h.files.set(
      dispatcher,
      (h.files.get(dispatcher) ?? "").replace(
        "      expected_provider:\n        type: string\n        required: false\n        default: ''\n",
        ""
      )
    );
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "gcp")
    ).rejects.toThrow(
      "The dispatcher must accept the string expected_provider input to deploy to GCP."
    );
  });

  it("refuses an AWS deploy whose dispatcher has no expected_provider input", async () => {
    const h = await withoutProviderInput(true);
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "aws")
    ).rejects.toThrow(
      "The dispatcher must accept the string expected_provider input to deploy to AWS."
    );
  });

  it.each([false, true])(
    "keeps deploying Azure from a dispatcher without expected_provider, without reading the provider (AWS %s)",
    async (aws) => {
      const h = await withoutProviderInput(aws);
      h.ports.environmentProvider.mockRejectedValue(new Error("HTTP 502"));
      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev", "azure")
      ).resolves.toEqual({ parameterSecrets: true });
      expect(h.ports.environmentProvider).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    "verifies every enabled provider on the selected branch (AWS %s)",
    async (aws) => {
      const h = fixture(aws);
      await h.workflows.ensureCurrent(
        "owner/app",
        "dev",
        "azure",
        h.workflows.files,
        "topic"
      );
      await expect(
        h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
      ).resolves.toEqual({ parameterSecrets: true });
      h.ports.commitFile.mockClear();
      await h.workflows.verifyAppFileInput("owner/app", "topic", "dev");
      expect(h.ports.commitFile).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["missing", "provider"],
    ["malformed", "provider"],
    ["non-object", "provider"],
    ["missing schema", "dispatcher"],
    ["missing correlation", "dispatcher"],
    ["uncorrelated title", "dispatcher"],
    ["no steps", "provider"],
    ["schema", "dispatcher"],
    ["schema", "provider"],
    ["forwarding", "dispatcher"],
    ["routing", "dispatcher"],
    ["effective", "provider"],
    ["runner", "provider"],
    ["job override", "provider"],
    ["step override", "provider"],
    ["no runner", "provider"]
  ])("refuses %s in the selected %s contract", async (failure, kind) => {
    const h = fixture();
    await h.workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      h.workflows.files,
      "topic"
    );
    const file = h.workflows.files[kind === "dispatcher" ? 0 : 1];
    const key = `topic:.github/workflows/${file}`;
    const source = h.files.get(key);
    if (!source) throw new Error("Fixture was not synchronized");
    const replacements: Record<string, string> = {
      missing: "",
      malformed: "[",
      "non-object": "[]",
      "missing schema": source.replace("app_file:", "old_input:"),
      "missing correlation": source.replace(
        "correlation_id:",
        "old_correlation:"
      ),
      "uncorrelated title": source.replace(
        "${{ inputs.correlation_id }}",
        "uncorrelated"
      ),
      "no steps": source.slice(0, source.indexOf("    steps:")),
      schema: source.replace("type: string", "type: number"),
      forwarding: source.replace("${{ inputs.app_file }}", "default.bicep"),
      routing: source.replace(
        "./.github/workflows/run-rad-commands-azure.yml",
        "./.github/workflows/other.yml"
      ),
      effective: source.replace(
        "${{ inputs.app_file || '.radius/app.bicep' }}",
        ".radius/app.bicep"
      ),
      runner: source.replace("${{ env.APP_FILE }}", ".radius/app.bicep"),
      "job override": source.replace(
        "    runs-on:",
        "    env:\n      APP_FILE: wrong.bicep\n    runs-on:"
      ),
      "step override": source.replace(
        "        with:",
        "        env:\n          APP_FILE: wrong.bicep\n        with:"
      ),
      "no runner": source.replace(
        "/actions/run-rad-commands@",
        "/actions/other@"
      )
    };
    h.files.set(key, replacements[failure]);
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow();
  });

  it("propagates input-contract read failure", async () => {
    const h = fixture();
    h.ports.readFile.mockRejectedValue(new Error("unreadable"));
    await expect(
      h.workflows.verifyAppFileInput("owner/app", "topic", "dev")
    ).rejects.toThrow("unreadable");
  });

  it("does not republish existing workflows", async () => {
    const { ports, workflows } = fixture();
    const written = vi.fn();
    await workflows.ensureOnBranch(
      "owner/app",
      "feature/model",
      "dev",
      vi.fn(),
      written
    );
    expect(ports.ghOrThrow).toHaveBeenCalledWith(
      [
        "api",
        `/repos/owner/app/contents/.github/workflows/${DEPLOY_DISPATCHER_FILE}?ref=feature%2Fmodel`,
        "--jq",
        ".sha"
      ],
      15000
    );
    expect(ports.readRepositoryFile).not.toHaveBeenCalled();
    expect(ports.commitFile).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
  });

  it.each(["", "read failure"])(
    "publishes a missing preflight workflow after %s",
    async (reason) => {
      const { ports, workflows } = fixture();
      if (reason) ports.ghOrThrow.mockRejectedValueOnce(new Error(reason));
      else ports.ghOrThrow.mockResolvedValueOnce("");
      const log = vi.fn();
      const written = vi.fn();
      await workflows.ensureOnBranch("owner/app", "topic", "dev", log, written);
      expect(written).toHaveBeenCalledExactlyOnceWith(DEPLOY_DISPATCHER_FILE);
      expect(ports.commitFile.mock.calls[0].slice(0, 2)).toEqual([
        "owner/app",
        `.github/workflows/${DEPLOY_DISPATCHER_FILE}`
      ]);
      expect(log).toHaveBeenCalledWith(
        `Publishing deploy workflow(s) to branch "topic": ${DEPLOY_DISPATCHER_FILE}`
      );
    }
  );

  it("does not claim a concurrent publication as its own write", async () => {
    const { ports, workflows } = fixture();
    ports.ghOrThrow.mockResolvedValue("");
    ports.commitFile.mockResolvedValue(false);
    const written = vi.fn();
    await workflows.ensureOnBranch(
      "owner/app",
      "topic",
      "dev",
      vi.fn(),
      written
    );
    expect(written).not.toHaveBeenCalled();
  });

  it("commits no dispatcher when a provider commit fails on a branch without workflows", async () => {
    const { files, ports, workflows } = fixture(true);
    ports.ghOrThrow.mockResolvedValue("");
    ports.commitFile.mockImplementation(
      async (_repo, path, content, branch) => {
        if (path.endsWith(DEPLOY_AWS_FILE)) throw new Error("protected path");
        files.set(`${branch}:${path}`, content);
        return true;
      }
    );
    await expect(
      workflows.ensureOnBranch("owner/app", "topic", "dev", vi.fn(), vi.fn())
    ).rejects.toThrow("protected path");
    expect(files.has(`topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`)).toBe(
      false
    );
  });

  // The issue's repro: a protected branch whose workflows a Canvas with AWS
  // off committed, deployed with AWS on.
  async function protectedAzureOnlyBranch() {
    const h = await azureOnlyBranch();
    h.ports.ghOrThrow.mockImplementation(async ([, url]) =>
      (
        h.files.has(
          `topic:${url.slice(url.indexOf(".github"), url.indexOf("?"))}`
        )
      ) ?
        "sha"
      : ""
    );
    h.ports.commitFile.mockReset();
    h.ports.commitFile.mockRejectedValue(
      new Error("Changes must be made through a pull request. (HTTP 409)")
    );
    h.ports.environmentProvider.mockClear();
    return h;
  }

  it.each<[string, WorkflowEnvironmentProvider]>([
    ["an Azure", "azure"],
    ["an unconfigured", ""]
  ])(
    "publishes no AWS workflow for %s environment whose dispatcher has no AWS job",
    async (_name, provider) => {
      const h = await protectedAzureOnlyBranch();
      h.ports.environmentProvider.mockResolvedValue(provider);
      const log = vi.fn();
      await expect(
        h.workflows.ensureOnBranch("owner/app", "topic", "dev", log, vi.fn())
      ).resolves.toBeUndefined();
      expect(h.ports.commitFile).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(h.ports.environmentProvider).toHaveBeenCalledWith(
        "owner/app",
        "dev"
      );
    }
  );

  type AzureOnlyBranch = Awaited<ReturnType<typeof protectedAzureOnlyBranch>>;
  it.each<[string, (h: AzureOnlyBranch) => void]>([
    [
      "an AWS environment",
      (h) => {
        h.ports.environmentProvider.mockResolvedValue("aws");
      }
    ],
    [
      "an unreadable environment provider",
      (h) => {
        h.ports.environmentProvider.mockRejectedValue(new Error("HTTP 502"));
      }
    ],
    [
      "an unreadable dispatcher",
      (h) => {
        h.ports.readFile.mockRejectedValue(new Error("HTTP 502"));
      }
    ],
    [
      "an empty dispatcher",
      (h) => {
        h.ports.readFile.mockResolvedValue(" ");
      }
    ],
    [
      "a malformed dispatcher",
      (h) => {
        h.ports.readFile.mockResolvedValue("jobs: [");
      }
    ],
    [
      "a dispatcher that calls the AWS workflow",
      (h) => {
        h.files.set(
          `topic:.github/workflows/${DEPLOY_DISPATCHER_FILE}`,
          `jobs:\n  aws:\n    uses: ./.github/workflows/${DEPLOY_AWS_FILE}\n`
        );
      }
    ]
  ])("still publishes the AWS workflow for %s", async (_name, arrange) => {
    const h = await protectedAzureOnlyBranch();
    arrange(h);
    const log = vi.fn();
    await expect(
      h.workflows.ensureOnBranch("owner/app", "topic", "dev", log, vi.fn())
    ).rejects.toThrow("Changes must be made through a pull request.");
    expect(h.ports.commitFile).toHaveBeenCalledExactlyOnceWith(
      "owner/app",
      `.github/workflows/${DEPLOY_AWS_FILE}`,
      expect.any(String),
      "topic",
      expect.any(String)
    );
    expect(log).toHaveBeenCalledWith(
      `Publishing deploy workflow(s) to branch "topic": ${DEPLOY_AWS_FILE}`
    );
  });

  it("uses the deploy's provider without reading the environment's", async () => {
    const h = await protectedAzureOnlyBranch();
    h.ports.environmentProvider.mockRejectedValue(new Error("HTTP 502"));
    const log = vi.fn();
    await h.workflows.ensureOnBranch(
      "owner/app",
      "topic",
      "dev",
      log,
      vi.fn(),
      "azure"
    );
    expect(h.ports.commitFile).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    h.ports.commitFile.mockResolvedValue(true);
    const written = vi.fn();
    await h.workflows.ensureOnBranch(
      "owner/app",
      "topic",
      "dev",
      vi.fn(),
      written,
      "aws"
    );
    expect(written).toHaveBeenCalledExactlyOnceWith(DEPLOY_AWS_FILE);
    expect(h.ports.environmentProvider).not.toHaveBeenCalled();
  });

  it("publishes the AWS workflow for an AWS environment on an open branch", async () => {
    const h = await protectedAzureOnlyBranch();
    h.ports.environmentProvider.mockResolvedValue("aws");
    h.ports.commitFile.mockResolvedValue(true);
    const written = vi.fn();
    await h.workflows.ensureOnBranch(
      "owner/app",
      "topic",
      "dev",
      vi.fn(),
      written
    );
    expect(written).toHaveBeenCalledExactlyOnceWith(DEPLOY_AWS_FILE);
  });

  it("propagates publication refusal before dispatch can proceed", async () => {
    const { ports, workflows } = fixture();
    ports.ghOrThrow.mockResolvedValue("");
    ports.commitFile.mockRejectedValue(new Error("protected branch"));
    await expect(
      workflows.ensureOnBranch("owner/app", "topic", "dev", vi.fn(), vi.fn())
    ).rejects.toThrow("protected branch");
  });

  it.each([
    ["", "topic"],
    ["owner/app", ""]
  ])("skips incomplete publication targets %s/%s", async (repo, branch) => {
    const { ports, workflows } = fixture();
    await workflows.ensureOnBranch(repo, branch, "dev", vi.fn(), vi.fn());
    expect(ports.ghOrThrow).not.toHaveBeenCalled();
  });

  it("synchronizes selected deployment files on both branches, providers first", async () => {
    const { ports, workflows } = fixture();
    const result = await workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      workflows.files,
      "topic"
    );
    expect(result.created).toHaveLength(2);
    expect(result.updated).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(
      ports.commitFile.mock.calls.map((call) => [call[1], call[3]])
    ).toEqual([
      [`.github/workflows/${workflows.files[1]}`, "main"],
      [`.github/workflows/${workflows.files[0]}`, "main"],
      [`.github/workflows/${workflows.files[1]}`, "topic"],
      [`.github/workflows/${workflows.files[0]}`, "topic"]
    ]);
    expect(ports.environmentProvider).not.toHaveBeenCalled();
    expect(ports.reportDiagnostic).toHaveBeenCalledWith(
      expect.stringContaining("before dispatch")
    );
  });

  it("deduplicates the selected default branch and updates drift", async () => {
    const { files, ports, workflows } = fixture();
    for (const file of workflows.files)
      files.set(`main:.github/workflows/${file}`, "old");
    const result = await workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      workflows.files,
      "main"
    );
    expect(result.updated).toHaveLength(2);
    expect(ports.commitFile).toHaveBeenCalledTimes(2);
  });

  it("honors the workflow allowlist without generating unrelated workflow families", async () => {
    const { ports, workflows } = fixture();
    const result = await workflows.ensureCurrent("owner/app", "dev", "", [
      `.github/workflows/${workflows.files[1]}`
    ]);
    expect(result.created).toEqual([`.github/workflows/${workflows.files[1]}`]);
    expect(ports.commitFile).toHaveBeenCalledTimes(1);
    expect(ports.readRepositoryFile).toHaveBeenCalledTimes(2);
  });

  it("includes concurrently created files in registration waits", async () => {
    const { ports, workflows } = fixture();
    ports.commitFile.mockResolvedValue(false);
    expect(
      (
        await workflows.ensureCurrent(
          "owner/app",
          "dev",
          "azure",
          workflows.files
        )
      ).created
    ).toHaveLength(2);
  });

  it("retains per-branch refusal details without treating Azure best-effort sync as a dispatch failure", async () => {
    const { ports, workflows } = fixture();
    ports.commitFile.mockRejectedValue(new Error("protected"));
    const result = await workflows.ensureCurrent(
      "owner/app",
      "dev",
      "azure",
      workflows.files
    );
    expect(result.failed).toHaveLength(2);
    expect(result.created).toEqual([]);
  });

  it.each(["missing branch", "template failure", "read failure"])(
    "reports Azure synchronization failure: %s",
    async (reason) => {
      const { ports, workflows } = fixture();
      if (reason === "missing branch")
        ports.defaultBranch.mockResolvedValue(null);
      if (reason === "template failure")
        ports.readRepositoryFile.mockRejectedValue(new Error(reason));
      if (reason === "read failure") ports.readFile.mockRejectedValue(reason);
      expect(
        await workflows.ensureCurrent(
          "owner/app",
          "dev",
          "azure",
          workflows.files
        )
      ).toEqual({
        created: [],
        updated: [],
        failed: []
      });
      expect(ports.commitFile).not.toHaveBeenCalled();
      expect(ports.reportDiagnostic).toHaveBeenCalledWith(
        expect.stringContaining("[radius workflow-presync] owner/app:")
      );
    }
  );

  it.each([
    ["", "dev", ["file"]],
    ["owner/app", "", ["file"]],
    ["owner/app", "dev", []]
  ] as const)(
    "does not synchronize incomplete target %#",
    async (repo, environment, files) => {
      const { ports, workflows } = fixture();
      expect(
        await workflows.ensureCurrent(repo, environment, "", [...files])
      ).toEqual({
        created: [],
        updated: [],
        failed: []
      });
      expect(ports.defaultBranch).not.toHaveBeenCalled();
    }
  );

  it("requires current AWS workflow readback on both selected branches", async () => {
    const { ports, workflows } = fixture(true);
    ports.environmentProvider.mockResolvedValue("aws");
    await workflows.ensureCurrent(
      "owner/app",
      "dev",
      "aws",
      workflows.files,
      "topic"
    );
    expect(ports.readFile).toHaveBeenCalledWith(
      "owner/app",
      `.github/workflows/${DEPLOY_AWS_FILE}`,
      "main"
    );
    expect(ports.readFile).toHaveBeenCalledWith(
      "owner/app",
      `.github/workflows/${DEPLOY_AWS_FILE}`,
      "topic"
    );
    expect(ports.defaultBranch).toHaveBeenCalledTimes(2);
  });

  it("rejects stale AWS workflows even when publication claims success", async () => {
    const { ports, workflows } = fixture(true);
    ports.environmentProvider.mockResolvedValue("aws");
    ports.commitFile.mockResolvedValue(true);
    await expect(
      workflows.ensureCurrent("owner/app", "dev", "aws", workflows.files)
    ).rejects.toThrow("not confirmed current");
  });

  it("uses the stored provider, not an editable request, when deciding AWS verification", async () => {
    const { ports, workflows } = fixture(true);
    await workflows.ensureCurrent("owner/app", "dev", "aws", workflows.files);
    expect(ports.environmentProvider).toHaveBeenCalledWith("owner/app", "dev");
    expect(ports.defaultBranch).toHaveBeenCalledTimes(1);
  });
});
