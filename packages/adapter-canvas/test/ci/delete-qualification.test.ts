import { ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applicationDeleteRunTitle,
  createDeploymentMutationClaims,
  renderImmutableDeleteBundle
} from "@radius-project/adapter-shared";
import { build } from "esbuild";
import { parse } from "yaml";
import { expect, it, vi } from "vitest";
import { createProductionApplicationDeleteRecovery } from "../../src/runtime/production-application-delete.js";
import { bindDeploymentMutationReservation } from "../../src/server/services/guarded-application-delete.js";
import {
  createApprovalProbe,
  executeNoopDispatch,
  type Preview
} from "../fixtures/delete-qualification/approval.js";
import { buildHostedDeleteQualification } from "../fixtures/delete-qualification/build-hosted.js";
import {
  approved,
  file,
  login,
  readTemplate,
  target
} from "../support/server/application-delete-fixture.js";

const preview: Preview = {
  accountId: 12,
  repositoryId: 13,
  login: "operator",
  target: { repo: "fixture/demo", environment: "preview", application: "app" },
  identity: {
    deploymentId: "3",
    runId: 4,
    runAttempt: 2,
    runUrl: "https://github.com/fixture/demo/actions/runs/4",
    provider: "azure"
  },
  workflow: {
    ref: "radius-delete-workflows-test",
    commit: "a".repeat(40),
    id: 5
  }
};
const accept = { action: "accept", content: { approve: true } } as const;
const evidence = { ...preview, correlationId: "dep-one" };
type Execute = Parameters<typeof createApprovalProbe>[0]["execute"];

it("shows the binding fields and records the real dispatch boundary with no GitHub I/O", async () => {
  const elicit = vi.fn(async () => accept);
  const probe = createApprovalProbe({
    now: () => 0,
    elicit,
    execute: (target, verify, current) =>
      executeNoopDispatch(target, verify, current, () => "one")
  });
  await expect(probe(preview, "call-one")).resolves.toEqual({
    kind: "recorded",
    recordedDispatches: 1,
    correlationId: "dep-one"
  });
  expect(elicit).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining(
        `Tag: ${preview.workflow.ref}; commit: ${preview.workflow.commit}; workflow ID: 5`
      )
    })
  );
  expect(elicit).toHaveBeenCalledOnce();
  expect(elicit).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringMatching(
        /operator \(12\)[\s\S]*fixture\/demo[\s\S]*Deployment: 3; run: 4; attempt: 2/u
      )
    })
  );
});

it.each([
  [{ action: "decline" }, "decline"],
  [{ action: "cancel" }, "cancel"],
  [{ action: "accept", content: { approve: false } }, "not-approved"]
] as const)("does not execute for %j", async (response, kind) => {
  const execute = vi.fn<Execute>();
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => response,
    execute
  });
  await expect(probe(preview, "call")).resolves.toEqual({
    kind,
    recordedDispatches: 0
  });
  expect(execute).not.toHaveBeenCalled();
});

it("never executes on an unsupported or failed prompt", async () => {
  const execute = vi.fn<Execute>();
  const ports = { now: () => 0, execute };
  await expect(
    createApprovalProbe(ports)(preview, "call")
  ).resolves.toMatchObject({ kind: "unsupported" });
  const error = new Error("host interaction failed");
  await expect(
    createApprovalProbe({
      ...ports,
      elicit: async () => {
        throw error;
      }
    })(preview, "call")
  ).rejects.toBe(error);
  expect(execute).not.toHaveBeenCalled();
});

it.each([59_999, 60_000, 60_001, -1, Number.NaN])(
  "consumes approval only once and only within the fixture window at age %s",
  async (age) => {
    let now = 0;
    const valid = age === 59_999;
    const probe = createApprovalProbe({
      now: () => now,
      elicit: async () => accept,
      async execute(_target, verify) {
        now = age;
        expect(await verify(evidence)).toBe(valid);
        expect(await verify({ ...evidence, correlationId: "dep-replay" })).toBe(
          false
        );
        return valid ? evidence.correlationId : undefined;
      }
    });
    await expect(probe(preview, "call")).resolves.toMatchObject({
      recordedDispatches: Number(valid)
    });
  }
);

it.each([
  { ...evidence, accountId: 13 },
  { ...evidence, identity: { ...evidence.identity, runAttempt: 3 } },
  { ...evidence, workflow: { ...evidence.workflow, commit: "b".repeat(40) } }
])("refuses changed authority %j", async (changed) => {
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => accept,
    async execute(_target, verify) {
      expect(await verify(changed)).toBe(false);
      return undefined;
    }
  });
  await expect(probe(preview, "call")).resolves.toMatchObject({
    recordedDispatches: 0
  });
});

it("rejects a superseded prompt response and an aborted invocation", async () => {
  let finish: (result: typeof accept) => void = () => {
    throw new Error("The test prompt was not started.");
  };
  const pending = new Promise<typeof accept>((resolve) => {
    finish = resolve;
  });
  const execute = vi.fn<Execute>();
  const elicit = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ action: "cancel" });
  const probe = createApprovalProbe({ now: () => 0, elicit, execute });
  const first = probe(preview, "call");
  await probe(preview, "call");
  finish(accept);
  await expect(first).resolves.toMatchObject({ kind: "stale" });
  await expect(
    probe(preview, "cancelled", AbortSignal.abort())
  ).resolves.toMatchObject({ kind: "cancelled" });
  expect(execute).not.toHaveBeenCalled();
});

it("refuses to report a simulated transport call without matching approval", async () => {
  const probe = createApprovalProbe({
    now: () => 0,
    elicit: async () => accept,
    execute: async () => "dep-unapproved"
  });
  await expect(probe(preview, "call")).rejects.toThrow(
    "without matching approval"
  );
});

it("starts the standalone bundle and exercises the registered probe with a mock SDK", async () => {
  const output = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../fixtures/delete-qualification/extension.ts",
          import.meta.url
        )
      )
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "mock-extension-sdk",
        setup(builder) {
          builder.onResolve(
            { filter: /^@github\/copilot-sdk\/extension$/ },
            (args) => ({
              path: args.path,
              namespace: "mock-sdk"
            })
          );
          builder.onLoad({ filter: /.*/, namespace: "mock-sdk" }, () => ({
            contents: `
            export async function joinSession({ tools }) {
              if (tools.length !== 1 || tools[0].name !== "radius_qualify_delete_approval_noop")
                throw new Error("Unexpected tool registration");
              const capabilities = { ui: { elicitation: false } };
              setImmediate(async () => {
                const run = async () => tools[0].handler(undefined, { toolCallId: "fixture" });
                const unsupported = await run();
                capabilities.ui.elicitation = true;
                const approved = await run();
                console.log(JSON.stringify([unsupported, approved]));
              });
              return { capabilities, ui: { elicitation: async () => ({
                action: "accept", content: { approve: true }
              }) } };
            }`
          }));
        }
      }
    ]
  });
  const stdout = execFileSync(process.execPath, ["--input-type=module"], {
    input: output.outputFiles[0].text,
    encoding: "utf8",
    timeout: 4_000
  });
  expect(JSON.parse(stdout)).toEqual([
    { kind: "unsupported", recordedDispatches: 0 },
    {
      kind: "recorded",
      recordedDispatches: 1,
      correlationId: expect.stringMatching(/^dep-/u)
    }
  ]);
});

it("preserves hosted delete safety across shutdown, deploy reservation, and restart", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "radius-hosted-delete-"));
  try {
    const extension = join(workspace, ".github", "extensions", "qualification");
    const profile = join(workspace, "profile");
    await mkdir(extension, { recursive: true });
    await mkdir(profile);
    const bundle = join(extension, "extension.mjs");
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: profile,
      USERPROFILE: profile,
      TMP: workspace,
      TEMP: workspace,
      TMPDIR: workspace,
      GIT_CONFIG_NOSYSTEM: "1"
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: workspace, env, stdio: "pipe" });
    const start = (cwd: string, mode = "decline", userProfile = profile) =>
      spawnSync(process.execPath, [bundle, mode], {
        cwd,
        env: { ...env, HOME: userProfile, USERPROFILE: userProfile },
        encoding: "utf8",
        timeout: 4_000
      });

    const source = "a".repeat(40);
    const commit = "b".repeat(40);
    const root = `/repos/${target.repo}`;
    const workflowDir = ".github/workflows";
    const run = `${root}/actions/runs/${approved.runId}`;
    const responses: Record<string, string> = {};
    const json = (path: string, value: unknown) => {
      responses[path] = JSON.stringify(value);
    };
    const { tag, workflows } = await renderImmutableDeleteBundle(
      target.environment,
      source,
      "azure",
      async (repo, path, ref) => {
        const template = await readTemplate(
          path.replace(".github/extension/", "")
        );
        json(
          `/repos/${repo}/contents/${path}?ref=${ref}`,
          file(path, template)
        );
        return template;
      }
    );
    json(root, { id: 5, full_name: target.repo, default_branch: "main" });
    json("/user", { id: 17, login });
    json(`${root}/releases/tags/${tag}`, {
      tag_name: tag,
      draft: false,
      immutable: true
    });
    json(`${root}/git/ref/tags/${tag}`, {
      ref: `refs/tags/${tag}`,
      object: { type: "commit", sha: commit }
    });
    for (const [index, name] of [
      "delete-application.yml",
      "delete-environment.yml"
    ].entries()) {
      const path = `${workflowDir}/${name}`;
      json(`${root}/actions/workflows/${name}`, {
        id: 21 + index,
        state: "active",
        path
      });
      json(`${root}/contents/${path}`, { path, type: "file" });
    }
    for (const [name, body] of Object.entries(workflows)) {
      const path = `${workflowDir}/${name}`;
      json(`${root}/contents/${path}?ref=${commit}`, file(path, body));
    }
    responses[
      `${root}/environments/${target.environment}/variables?per_page=100`
    ] = "AZURE_CLIENT_ID";
    responses[
      `${root}/deployments?per_page=100&environment=${target.environment}`
    ] = approved.deploymentId;
    json(`${root}/deployments?environment=${target.environment}&per_page=1`, [
      { id: Number(approved.deploymentId), environment: target.environment }
    ]);
    responses[
      `${root}/deployments/${approved.deploymentId}/statuses?per_page=1`
    ] = `success\t${approved.runUrl}\t`;
    responses[run] = [
      `${workflowDir}/run-rad-commands.yml`,
      "completed",
      "success",
      approved.runAttempt,
      commit,
      "",
      approved.runId,
      target.repo,
      "workflow_dispatch"
    ].join("\t");
    json(`${run}/artifacts?per_page=100`, {
      artifacts: [
        {
          id: 1,
          name: "radius-deploy-status-dev-todo",
          workflow_run: { id: approved.runId }
        }
      ]
    });

    const ports = fileURLToPath(
      new URL(
        "../fixtures/delete-qualification/hosted-smoke-ports.ts",
        import.meta.url
      )
    );
    const writeGitHubFixture = () =>
      writeFile(
        join(extension, "github.json"),
        JSON.stringify({
          responses,
          progress: {
            schemaVersion: 1,
            environment: target.environment,
            application: target.application,
            runId: approved.runId,
            sequence: 1,
            resources: []
          }
        })
      );
    await Promise.all([
      writeFile(
        join(extension, "target.json"),
        JSON.stringify({ ...target, login })
      ),
      writeGitHubFixture(),
      buildHostedDeleteQualification(bundle, source, [
        {
          name: "offline-hosted-ports",
          setup(builder) {
            builder.onResolve(
              {
                filter:
                  /(?:^@github\/copilot-sdk\/extension$|\/(?:gh|production-github-account-context)\.js$)/
              },
              ({ importer }) =>
                /[/\\]hosted-extension\.ts$/u.test(importer) ?
                  { path: ports }
                : undefined
            );
          }
        }
      ])
    ]);

    git("init", "--quiet");
    git("remote", "add", "origin", "https://github.com/fixture/wrong.git");
    const wrongDirectory = start(profile);
    expect(wrongDirectory.status).toBe(1);
    expect(wrongDirectory.stderr).toContain("only in its disposable workspace");
    const wrongOrigin = start(workspace);
    expect(wrongOrigin.status).toBe(1);
    expect(wrongOrigin.stderr).toContain("origin does not match");

    git("remote", "set-url", "origin", `https://github.com/${target.repo}.git`);
    const declined = start(workspace);
    expect(declined.error).toBeUndefined();
    expect(declined.status, declined.stderr).toBe(0);
    expect(declined.stdout).toBe("hosted smoke passed\n");

    const claimTarget = { ...target, host: "github.com", repositoryId: 5 };
    const pending = (userProfile: string) =>
      createDeploymentMutationClaims(
        join(userProfile, ".copilot", "radius", "deployment-claims")
      ).lookupPendingDelete(claimTarget);
    const stuck = start(workspace, "stuck-approval");
    expect(stuck.error).toBeUndefined();
    expect(stuck.status, stuck.stderr).toBe(1);
    expect(stuck.stderr).toContain(
      "Qualification shutdown was incomplete; inspect the original delete claim."
    );
    expect(pending(profile)).toBeNull();

    const lost = start(workspace, "lost-receipt");
    expect(lost.error).toBeUndefined();
    expect(lost.status, lost.stderr).toBe(0);
    expect(lost.stdout).toBe("hosted send drained\n");
    const claim = pending(profile);
    expect(claim?.receipt).toBeNull();
    if (!claim) throw new Error("The possible send did not retain its claim.");

    const runList = `${root}/actions/workflows/${claim.intent.workflowId}/runs?`;
    const execute: Parameters<
      typeof bindDeploymentMutationReservation
    >[0]["execute"] = (tool, args, _options, callback) => {
      expect(tool).toBe("gh");
      const [command, endpoint, ...rest] = args;
      expect(command).toBe("api");
      expect(rest).toEqual([]);
      const response =
        endpoint === root ? responses[root]
        : endpoint?.startsWith(runList) ?
          JSON.stringify({ total_count: 0, workflow_runs: [] })
        : undefined;
      if (response === undefined)
        throw new Error(`Unexpected deploy reservation read: ${endpoint}`);
      callback(null, response, "");
      return new ChildProcess();
    };
    const recovery = (() => {
      vi.stubEnv("HOME", profile);
      vi.stubEnv("USERPROFILE", profile);
      try {
        return createProductionApplicationDeleteRecovery();
      } finally {
        vi.unstubAllEnvs();
      }
    })();
    const reserveDeployment = bindDeploymentMutationReservation({
      recovery,
      prepareCredential: async () => {},
      execute,
      redact: String
    });
    const deploymentTarget = {
      repo: target.repo,
      environment: target.environment
    };
    const blocked = await reserveDeployment(deploymentTarget);
    blocked?.();
    expect(blocked).toBeNull();
    expect(pending(profile)).toEqual(claim);

    json(`${root}/actions/runs/99`, {
      id: 99,
      repository: { id: claimTarget.repositoryId },
      actor: { id: claim.intent.accountId },
      workflow_id: claim.intent.workflowId,
      path: `${workflowDir}/delete-application.yml`,
      event: "workflow_dispatch",
      display_title: applicationDeleteRunTitle(
        target,
        claim.intent.correlationId
      ),
      head_sha: claim.intent.commit,
      created_at: new Date(claim.intent.dispatchedAt).toISOString(),
      run_attempt: 1,
      status: "completed",
      conclusion: "success"
    });
    await writeGitHubFixture();

    const reconciliation = start(workspace, "reconcile");
    expect(reconciliation.error).toBeUndefined();
    expect(reconciliation.status, reconciliation.stderr).toBe(0);
    expect(reconciliation.stdout).toBe("hosted reconciliation drained\n");
    expect(pending(profile)).toEqual(claim);

    const restarted = start(workspace, "reconcile-after-restart");
    expect(restarted.error).toBeUndefined();
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(pending(profile)).toBeNull();
    const release = await reserveDeployment(deploymentTarget);
    release?.();
    expect(release).toBeTypeOf("function");

    const receiptProfile = join(workspace, "receipt-profile");
    await mkdir(receiptProfile);
    const received = start(workspace, "receipt", receiptProfile);
    expect(received.error).toBeUndefined();
    expect(received.status, received.stderr).toBe(0);
    expect(received.stdout).toBe("hosted send drained\n");
    expect(pending(receiptProfile)?.receipt).toBe(99);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}, 15_000);

it("mirrors the approved dispatch path without credentials or write permissions", async () => {
  const load = async (path: string) =>
    parse(
      await readFile(new URL(`../../../../${path}`, import.meta.url), "utf8")
    );
  const folder = "scripts/fixtures/delete-qualification/workflows";
  const [production, productionReusable, probe, reusable] = await Promise.all([
    load(".github/extension/delete-application.yml"),
    load(".github/extension/delete-azure.yml"),
    load(`${folder}/qualify-application-delete.yml`),
    load(`${folder}/qualify-application-delete-reusable.yml`)
  ]);
  expect(probe["run-name"]).toBe(production["run-name"]);
  const { approved_force_proof: forceProof, ...nonForceInputs } =
    production.on.workflow_dispatch.inputs;
  expect(forceProof).toBeDefined();
  expect(Object.keys(probe.on.workflow_dispatch.inputs).sort()).toEqual(
    Object.keys(nonForceInputs).sort()
  );
  expect(production.jobs.azure.uses).toBe(
    "./.github/workflows/delete-azure.yml"
  );
  expect(probe.jobs.azure.uses).toBe(
    "./.github/workflows/qualify-application-delete-reusable.yml"
  );
  expect(probe.jobs.azure.needs).toBe(production.jobs.azure.needs);
  for (const key of ["deployment_id", "run_id", "run_attempt", "provider"]) {
    for (const workflow of [production, probe]) {
      expect(workflow.jobs.detect.if).toContain(`inputs.approved_${key} == ''`);
    }
  }
  expect(production.jobs.azure.if).toContain(
    "needs.detect.result == 'skipped'"
  );
  expect(probe.jobs.azure.if).toContain("needs.detect.result == 'skipped'");
  expect(productionReusable.jobs.delete.environment).toBeDefined();
  expect(probe.jobs.detect.environment).toBe("radius-delete-qualification");
  expect(reusable.jobs.delete.environment).toBe(probe.jobs.detect.environment);
  expect(probe.permissions).toEqual({});
  expect(reusable.permissions).toEqual({});
  expect(probe.jobs.azure.secrets).toBeUndefined();
});
