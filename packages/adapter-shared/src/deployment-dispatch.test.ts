import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";
import {
  buildFederatedCredentialListArgs,
  createDeployDispatchService,
  type DeployCommandOptions,
  type DeployCommandResult,
  type DeployDispatchDependencies
} from "./deployment-dispatch.js";
import {
  appParams,
  partitionParams,
  type DeploymentBicepParameter as BicepParam,
  type DeploymentState as CanvasState
} from "@radius-project/core";
import { resolveDeployParams } from "./deployment-parameters.js";
import type {
  GitHubJsonResponse,
  GitHubJsonRunner
} from "@radius-project/core/platforms";
import { createGitHubEnvironmentFake } from "../test/support/github-environment.js";

const OK: DeployCommandResult = { code: 0, stdout: "", stderr: "" };

interface GhCall {
  args: string[];
  stdin?: string;
  env?: NodeJS.ProcessEnv;
}

function dependencies(
  overrides: Partial<DeployDispatchDependencies> = {}
): DeployDispatchDependencies {
  return {
    id: () => "execution",
    environmentProvider: async () => "",
    deployWorkflowFile: "run-rad-commands.yml",
    deployWorkflowFiles: ["run-rad-commands.yml", "run-rad-commands-azure.yml"],
    branchNotPushedKind: "branch-not-pushed",
    oidcSubjectMissingKind: "oidc-subject-missing",
    oidcSubjectCaseMismatchKind: "oidc-subject-case-mismatch",
    getBranchHeadSha: () => Promise.resolve("sha-1"),
    getDefaultBranch: () => {
      throw new Error("getDefaultBranch not stubbed");
    },
    runGh: () => Promise.resolve(OK),
    runGhWithStdin: () => {
      throw new Error("runGhWithStdin not stubbed");
    },
    runAz: () => {
      throw new Error("runAz not stubbed");
    },
    runGitHubJson: () => {
      throw new Error("runGitHubJson not stubbed");
    },
    readProcessEnv: () => ({}),
    ghCredentialSource: () => "keyring",
    fetchFileForSelection: () => Promise.resolve("bicep source"),
    appParams: () => [],
    resolveDeployParams: () => ({}),
    partitionParams: () => ({ public: {}, secret: {} }),
    extractAppName: () => "",
    buildDeployRadCommand: () => "rad deploy",
    buildAppGraphRadCommand: () => "rad app graph",
    ensureDeployWorkflowsOnBranch: () => Promise.resolve(),
    ensureWorkflowsCurrent: () =>
      Promise.resolve({ created: [], updated: [], failed: [] }),
    verifyAppFileInput: () => Promise.resolve({ parameterSecrets: true }),
    sleep: () => Promise.resolve(),
    latestWorkflowRunId: () => Promise.resolve(null),
    classifyDeployDispatchFailure: () => "run-unconfirmed",
    uncommittedGeneratedPaths: () => Promise.resolve([]),
    invalidateDeployListCache: () => {},
    errorMessage: (error) =>
      error instanceof Error ? error.message : String(error),
    now: () => 1_700_000_000_000,
    ...overrides
  };
}

function request(state: CanvasState = {}) {
  const logs: string[] = [];
  return {
    logs,
    state,
    input: {
      appFile: ".radius/app.bicep",
      entry: { state },
      repo: "acme/widgets",
      branch: "feat",
      provider: "aws",
      requestedEnvironment: "production",
      log: (message: string) => logs.push(message)
    }
  };
}

function recordingGh(results: DeployCommandResult[] = []) {
  const calls: GhCall[] = [];
  let index = 0;
  const next = (): DeployCommandResult => results[index++] ?? OK;
  return {
    calls,
    runGh: (args: string[], options: DeployCommandOptions = {}) => {
      calls.push({ args, env: options.env });
      return Promise.resolve(next());
    },
    runGhWithStdin: (
      args: string[],
      stdin: string,
      options: DeployCommandOptions = {}
    ) => {
      calls.push({ args, stdin, env: options.env });
      return Promise.resolve(next());
    }
  };
}

const DEFAULT_OIDC_CUSTOMIZATION: GitHubJsonResponse = {
  ok: false,
  status: 404
};

function oidcGitHubRunner(
  customization: GitHubJsonResponse = DEFAULT_OIDC_CUSTOMIZATION
): GitHubJsonRunner {
  return (path) => {
    if (path === "/repos/acme/widgets") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: {
          full_name: "acme/widgets",
          id: 202,
          owner: { id: 101 }
        }
      });
    }
    if (path === "/repos/acme/widgets/actions/oidc/customization/sub") {
      return Promise.resolve(customization);
    }
    throw new Error(`unexpected GitHub JSON path: ${path}`);
  };
}

interface AzurePreflightOptions {
  customization?: GitHubJsonResponse;
  environmentLookup?: GitHubJsonResponse;
  environmentVariable?: GitHubJsonResponse;
  oidcError?: Error;
  repositoryVariable?: GitHubJsonResponse;
  runAz?: (args: string[]) => Promise<DeployCommandResult>;
  subjects?: unknown;
  variableError?: Error;
}

const ABSENT: GitHubJsonResponse = { ok: false, status: 404 };

function azurePreflight(options: AzurePreflightOptions = {}) {
  const azCalls: string[][] = [];
  const githubJsonCalls: string[] = [];
  return {
    azCalls,
    githubJsonCalls,
    runGitHubJson: (path: string) => {
      githubJsonCalls.push(path);
      if (
        path.startsWith("/repos/acme/widgets/environments/") &&
        path.endsWith("/variables/AZURE_CLIENT_ID")
      ) {
        if (options.variableError) throw options.variableError;
        return Promise.resolve(
          options.environmentVariable ?? {
            ok: true,
            status: 200,
            json: { value: "client-123" }
          }
        );
      }
      if (path === "/repos/acme/widgets/actions/variables/AZURE_CLIENT_ID") {
        return Promise.resolve(options.repositoryVariable ?? ABSENT);
      }
      if (path.startsWith("/repos/acme/widgets/environments/")) {
        // GitHub echoes the environment's stored name, which is what the
        // subject must be built from.
        const requested = decodeURIComponent(
          path.slice("/repos/acme/widgets/environments/".length)
        );
        return Promise.resolve(
          options.environmentLookup ?? {
            ok: true,
            status: 200,
            json: { name: requested }
          }
        );
      }
      if (options.oidcError) throw options.oidcError;
      return oidcGitHubRunner(
        options.customization ?? DEFAULT_OIDC_CUSTOMIZATION
      )(path);
    },
    runAz:
      options.runAz ??
      ((args: string[]) => {
        azCalls.push(args);
        return Promise.resolve({
          ...OK,
          stdout: JSON.stringify(
            options.subjects ?? [
              "repo:acme/widgets:environment:production",
              "repo:acme@101/widgets@202:environment:production"
            ]
          )
        });
      })
  };
}

const SECRET_PARAM: BicepParam = {
  name: "dbPassword",
  type: "string",
  secure: true,
  hasDefault: false,
  default: "",
  description: ""
};

const PUBLIC_PARAM: BicepParam = {
  name: "port",
  type: "int",
  secure: false,
  hasDefault: true,
  default: "8080",
  description: ""
};

describe("deploy dispatch construction", () => {
  it("cancels after workflow verification loses invocation authority, before reading or writing secrets", async () => {
    let current = true;
    const gh = recordingGh();
    const { input, state } = request();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        partitionParams: () => ({
          public: {},
          secret: { password: "generated-value" }
        }),
        verifyAppFileInput: async () => {
          current = false;
          return { parameterSecrets: true };
        }
      })
    );
    await expect(
      service.prepareAndDispatch({ ...input, isCurrent: () => current })
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(gh.calls).toEqual([]);
    expect(state.deployErrorKind).toBeUndefined();
  });

  it("uses installation guidance when no usable GitHub CLI command can be shown", async () => {
    const f = request();
    await createDeployDispatchService(
      dependencies({
        ghCommandPresentation: {
          kind: "unavailable",
          shell: "posix",
          installationNote: "Install GitHub CLI on your terminal PATH."
        },
        runGh: async () => ({
          code: 1,
          stdout: "",
          stderr: "missing workflow scope"
        })
      })
    ).prepareAndDispatch(f.input);
    expect(f.state.deployError).toContain(
      "Install GitHub CLI on your terminal PATH."
    );
    expect(f.state.deployError).not.toContain("Run `");
  });

  it.each(["aws", "azure", ""])(
    "propagates AWS workflow verification refusal with provider hint %j",
    async (hint) => {
      const { input } = request();
      input.provider = hint;
      const gh = recordingGh();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          runGitHubJson: azurePreflight({
            environmentVariable: ABSENT,
            repositoryVariable: ABSENT
          }).runGitHubJson,
          deployWorkflowFiles: [
            "run-rad-commands.yml",
            "run-rad-commands-aws.yml"
          ],
          ensureDeployWorkflowsOnBranch: async () => {
            throw new Error("Protected branch");
          },
          ensureWorkflowsCurrent: async (
            repo,
            environment,
            provider,
            files,
            workingBranch
          ) => {
            expect({
              repo,
              environment,
              provider,
              files,
              workingBranch
            }).toEqual({
              repo: "acme/widgets",
              environment: "production",
              provider: hint,
              files: ["run-rad-commands.yml", "run-rad-commands-aws.yml"],
              workingBranch: "feat"
            });
            throw new Error(
              "AWS workflows are not confirmed current; the branch is protected."
            );
          }
        })
      );
      await expect(service.prepareAndDispatch(input)).resolves.toEqual({
        dispatched: false
      });
      expect(input.entry.state.deployErrorKind).toBe(
        "workflow-preflight-failed"
      );
      expect(input.entry.state.deployError).toContain("branch is protected");
      expect(gh.calls).toEqual([]);
    }
  );
  it.each([
    "getBranchHeadSha",
    "getDefaultBranch",
    "runGh",
    "runGhWithStdin",
    "runAz",
    "runGitHubJson",
    "readProcessEnv",
    "fetchFileForSelection",
    "appParams",
    "resolveDeployParams",
    "partitionParams",
    "extractAppName",
    "buildDeployRadCommand",
    "buildAppGraphRadCommand",
    "ensureDeployWorkflowsOnBranch",
    "ensureWorkflowsCurrent",
    "sleep",
    "latestWorkflowRunId",
    "classifyDeployDispatchFailure",
    "uncommittedGeneratedPaths",
    "invalidateDeployListCache",
    "errorMessage",
    "now"
  ] as const)("refuses to construct without %s", (name) => {
    const incomplete = dependencies();
    delete incomplete[name];
    expect(() => createDeployDispatchService(incomplete)).toThrow(
      `createDeployDispatchService is missing required dependencies: ${name}`
    );
  });

  it("refuses to construct without the workflow file names", () => {
    expect(() =>
      createDeployDispatchService(dependencies({ deployWorkflowFile: "" }))
    ).toThrow(
      "createDeployDispatchService is missing required dependencies: deployWorkflowFile"
    );
    expect(() =>
      createDeployDispatchService(dependencies({ deployWorkflowFiles: [] }))
    ).toThrow(
      "createDeployDispatchService is missing required dependencies: deployWorkflowFiles"
    );
  });

  it("refuses to construct without the branch-not-pushed error kind", () => {
    const missing: Partial<DeployDispatchDependencies> = dependencies();
    delete missing.branchNotPushedKind;
    expect(() =>
      createDeployDispatchService(missing as DeployDispatchDependencies)
    ).toThrow(
      "createDeployDispatchService is missing required dependencies: branchNotPushedKind"
    );
    const empty = dependencies();
    Object.defineProperty(empty, "branchNotPushedKind", { value: "" });
    expect(() => createDeployDispatchService(empty)).toThrow(
      "createDeployDispatchService is missing required dependencies: branchNotPushedKind"
    );
  });

  it("refuses to construct without the OIDC-subject-missing error kind", () => {
    const missing: Partial<DeployDispatchDependencies> = dependencies();
    delete missing.oidcSubjectMissingKind;
    expect(() =>
      createDeployDispatchService(missing as DeployDispatchDependencies)
    ).toThrow(
      "createDeployDispatchService is missing required dependencies: oidcSubjectMissingKind"
    );
    const empty = dependencies();
    Object.defineProperty(empty, "oidcSubjectMissingKind", { value: "" });
    expect(() => createDeployDispatchService(empty)).toThrow(
      "createDeployDispatchService is missing required dependencies: oidcSubjectMissingKind"
    );
  });

  it("refuses to construct without the OIDC-subject-case-mismatch error kind", () => {
    const missing: Partial<DeployDispatchDependencies> = dependencies();
    delete missing.oidcSubjectCaseMismatchKind;
    expect(() =>
      createDeployDispatchService(missing as DeployDispatchDependencies)
    ).toThrow(
      "createDeployDispatchService is missing required dependencies: oidcSubjectCaseMismatchKind"
    );
    const empty = dependencies();
    Object.defineProperty(empty, "oidcSubjectCaseMismatchKind", { value: "" });
    expect(() => createDeployDispatchService(empty)).toThrow(
      "createDeployDispatchService is missing required dependencies: oidcSubjectCaseMismatchKind"
    );
  });
});

describe("federated credential list arguments", () => {
  it("passes only --id and global arguments az accepts", () => {
    const args = buildFederatedCredentialListArgs("client-123");

    expect(args).toEqual([
      "ad",
      "app",
      "federated-credential",
      "list",
      "--id",
      "client-123",
      "--query",
      "[].subject",
      "-o",
      "json"
    ]);
    // `az ad app federated-credential list` rejects any scoping flag with
    // "unrecognized arguments", which would make the preflight a no-op.
    expect(args).not.toContain("--tenant");
    expect(args).not.toContain("--subscription");
  });
});

describe("deploy dispatch environment and branch preflight", () => {
  it.each([0, 1])(
    "admits the 256-character title boundary but refuses overflow by %s",
    async (overflow) => {
      const fixed = "Radius - Deploy  [radius:v1 app=unknown] dep-execution"
        .length;
      const environment = "e".repeat(256 - fixed + overflow);
      const { input, state } = request({ envName: environment });
      const gh = recordingGh();
      const service = createDeployDispatchService(dependencies({ ...gh }));
      if (overflow) {
        expect(await service.prepareAndDispatch(input)).toEqual({
          dispatched: false
        });
        expect(state.deployError).toContain("256-character budget");
        expect(gh.calls).toEqual([]);
      } else {
        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true,
          environment
        });
        expect(gh.calls).toHaveLength(1);
      }
    }
  );

  it("prefers the resolved instance environment over the request's", async () => {
    const { input, state } = request({ envName: "resolved-env" });
    const gh = recordingGh();
    const service = createDeployDispatchService(dependencies({ ...gh }));

    const outcome = await service.prepareAndDispatch(input);

    expect(state.deployEnvName).toBe("resolved-env");
    expect(outcome).toEqual({
      dispatched: true,
      workflowFile: "run-rad-commands.yml",
      dispatchedAt: 1_700_000_000_000,
      environment: "resolved-env",
      correlationId: "dep-execution",
      baselineRunId: null
    });
  });

  it.each([
    ["the request", { requestedEnvironment: "production" }, "production"],
    ["the dev floor", { requestedEnvironment: undefined }, "dev"],
    ["the dev floor for a non-string", { requestedEnvironment: 7 }, "dev"]
  ])(
    "falls back to %s when the instance carries no environment",
    async (_name, overrides, expected) => {
      const { input, state } = request();
      const gh = recordingGh();
      const service = createDeployDispatchService(dependencies({ ...gh }));

      await service.prepareAndDispatch({ ...input, ...overrides });

      expect(state.deployEnvName).toBe(expected);
      expect(gh.calls[0].args).toContain("environment=" + expected);
    }
  );

  it("refuses to dispatch a branch that is not on the remote", async () => {
    const { input, state, logs } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main")
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployStatus).toBe("failed");
    expect(state.deployErrorKind).toBe("branch-not-pushed");
    expect(state.deployErrorBranch).toBe("feat");
    expect(state.deployError).toContain("git push -u origin feat");
    expect(logs).toEqual([
      "━━ Deploying Radius application ━━",
      '❌ Branch "feat" has not been pushed to acme/widgets.',
      "   Push it and redeploy:  git push -u origin feat"
    ]);
    // Nothing may be dispatched, because the run would be doomed.
    expect(gh.calls).toEqual([]);
  });

  it("tells the user to commit the generated model before pushing it", async () => {
    const { input, state, logs } = request({ workspaceBranch: "feat" });
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main"),
        uncommittedGeneratedPaths: () =>
          Promise.resolve([".radius", "app.bicep"])
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorPaths).toBe(".radius,app.bicep");
    // The staging and commit steps must precede the push, or the pushed branch
    // arrives on GitHub without the model the workflow reads.
    expect(state.deployError).toContain("git add -- .radius app.bicep");
    expect(state.deployError).toContain(
      'git commit -m "Add Radius application model" -- .radius app.bicep'
    );
    expect(state.deployError).toContain("git push -u origin feat");
    expect(state.deployError).toContain("pushing on its own would not publish");
    expect(logs).toEqual([
      "━━ Deploying Radius application ━━",
      '❌ Branch "feat" has not been pushed to acme/widgets.',
      "   Generated files are not committed yet: .radius, app.bicep — pushing alone would not publish them.",
      '   Commit and push, then redeploy:  git add -- .radius app.bicep\ngit commit -m "Add Radius application model" -- .radius app.bicep\ngit push -u origin feat'
    ]);
    expect(gh.calls).toEqual([]);
  });

  it("reports no uncommitted generated paths when the worktree is clean", async () => {
    const { input, state } = request();
    const service = createDeployDispatchService(
      dependencies({
        ...recordingGh(),
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main"),
        uncommittedGeneratedPaths: () => Promise.resolve([])
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployErrorPaths).toBe("");
    expect(state.deployError).not.toContain("git add");
  });

  it("does not blame the branch when the repository itself is unreachable", async () => {
    const { input, state } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve(null)
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(state.deployErrorKind).toBeUndefined();
  });

  it("skips the branch preflight when no ref was resolved", async () => {
    const { input } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        getBranchHeadSha: () => {
          throw new Error("an empty ref must not be looked up");
        }
      })
    );

    expect(
      await service.prepareAndDispatch({ ...input, branch: "" })
    ).toMatchObject({ dispatched: true });
    expect(gh.calls[0].args).toEqual([
      "workflow",
      "run",
      "run-rad-commands.yml",
      "--ref",
      "",
      "-f",
      "environment=production",
      "-f",
      "app_file=.radius/app.bicep",
      "-f",
      "correlation_id=dep-execution",
      "-f",
      "expected_provider=aws",
      "--repo",
      "acme/widgets",
      "-f",
      "application=unknown",
      "-f",
      'rad_commands=["rad deploy"]'
    ]);
  });

  it("fails fast when no Azure federated credential covers the target environment and truncates near matches", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const preflight = azurePreflight({
      subjects: ["dev", "test", "staging", "preview"].map(
        (environment) => `repo:acme/widgets:environment:${environment}`
      )
    });
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ...preflight
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployStatus).toBe("failed");
    // Marked so the repair loop stays shut: no model edit can add a federated
    // credential in Azure.
    expect(state.deployErrorKind).toBe("oidc-subject-missing");
    expect(state.deployError).toContain(
      '"repo:acme/widgets:environment:production" or "repo:acme@101/widgets@202:environment:production"'
    );
    expect(state.deployError).toContain("expected one of");
    expect(state.deployError).toContain(
      "repo:acme/widgets:environment:dev, repo:acme/widgets:environment:test, repo:acme/widgets:environment:staging, ..."
    );
    expect(state.deployError).not.toContain(
      "repo:acme/widgets:environment:preview"
    );
    expect(gh.calls.some(({ args }) => args[0] === "workflow")).toBe(false);
    expect(preflight.azCalls).toEqual([
      [
        "ad",
        "app",
        "federated-credential",
        "list",
        "--id",
        "client-123",
        "--query",
        "[].subject",
        "-o",
        "json"
      ]
    ]);
  });

  it("names every mis-cased subject, marks the rejection as predicted, and carries the az fix", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const preflight = azurePreflight({
      subjects: [
        "repo:Acme/Widgets:environment:Production",
        "repo:acme@101/Widgets@202:environment:PRODUCTION"
      ]
    });
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ...preflight
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployStatus).toBe("failed");
    expect(state.deployErrorKind).toBe("oidc-subject-case-mismatch");
    // Both halves of the mutable/immutable pair are reported, so one pass of
    // the fix below clears the block rather than leaving the second spelling
    // to trip the partial-coverage warning on the next attempt.
    expect(state.deployError).toContain(
      'expected "repo:acme/widgets:environment:production" but the app has "repo:Acme/Widgets:environment:Production"'
    );
    expect(state.deployError).toContain(
      'expected "repo:acme@101/widgets@202:environment:production" but the app has "repo:acme@101/Widgets@202:environment:PRODUCTION"'
    );
    // Predicted rather than quoted: no run exists to search for the code in.
    expect(state.deployError).toContain("would be rejected");
    expect(state.deployError).toContain("No workflow run was started");
    expect(state.deployError).toContain("AADSTS700213");
    expect(state.deployError).toContain("AADSTS7002138");
    expect(state.deployError).toContain(
      'az ad app federated-credential list --id client-123 --query "[].{id:id,subject:subject}" -o table'
    );
    expect(state.deployError).toContain(
      "az ad app federated-credential update --id client-123 --federated-credential-id <id> --parameters"
    );
    expect(state.deployError).not.toContain("Create Environment with");
    expect(gh.calls.some(({ args }) => args[0] === "workflow")).toBe(false);
  });

  it("identifies a case-only mismatch against the immutable subject candidate", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ...azurePreflight({
          subjects: ["repo:Acme@101/Widgets@202:environment:Production"]
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("oidc-subject-case-mismatch");
    expect(state.deployError).toContain(
      'expected "repo:acme@101/widgets@202:environment:production" but the app has "repo:Acme@101/Widgets@202:environment:Production"'
    );
  });

  it("never passes a scoping flag az would reject", async () => {
    const { input } = request();
    input.provider = "azure";
    const preflight = azurePreflight();
    const service = createDeployDispatchService(
      dependencies({ ...recordingGh(), ...preflight })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    // `az ad app federated-credential list` exits with "unrecognized
    // arguments" for --tenant, which would make every check unverified and the
    // whole preflight a no-op.
    expect(preflight.azCalls[0]).toEqual([
      "ad",
      "app",
      "federated-credential",
      "list",
      "--id",
      "client-123",
      "--query",
      "[].subject",
      "-o",
      "json"
    ]);
  });

  it("skips the check when the environment deliberately disables Azure login", async () => {
    const { input, state, logs } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const preflight = azurePreflight({
      environmentVariable: { ok: true, status: 200, json: { value: "  " } }
    });
    const service = createDeployDispatchService(
      dependencies({ ...gh, ...preflight })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(state.deployStatus).not.toBe("failed");
    // The upstream workflow gates azure/login on `vars.AZURE_CLIENT_ID != ''`,
    // so a blank value means there is no login to fail — not broken config.
    expect(
      logs.some(
        (line) =>
          line.startsWith("• ") && line.includes("Azure login is disabled")
      )
    ).toBe(true);
    expect(
      logs.some((line) => line.includes("federated credential coverage"))
    ).toBe(false);
    expect(preflight.azCalls).toEqual([]);
  });

  it("builds the subject from the environment name GitHub reports, not the requested spelling", async () => {
    const { input } = request();
    input.provider = "azure";
    input.requestedEnvironment = "dev";
    const preflight = azurePreflight({
      environmentLookup: { ok: true, status: 200, json: { name: "Dev" } },
      subjects: [
        "repo:acme/widgets:environment:Dev",
        "repo:acme@101/widgets@202:environment:Dev"
      ]
    });
    const service = createDeployDispatchService(
      dependencies({ ...recordingGh(), ...preflight })
    );

    // GitHub resolves the environment case-insensitively but Entra compares the
    // subject case-sensitively, so the requested spelling would wrongly block a
    // deploy that works today.
    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
  });

  it("ignores credentials that report no subject instead of disabling the check", async () => {
    const { input } = request();
    input.provider = "azure";
    const preflight = azurePreflight({
      // Entra flexible federated credentials match on claimsMatchingExpression
      // and report a null subject.
      subjects: [
        null,
        "repo:acme/widgets:environment:production",
        "repo:acme@101/widgets@202:environment:production"
      ]
    });
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({ ...gh, ...preflight })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    // Azure deploys stay unbound, so dispatchers from before the input work.
    const dispatch = gh.calls.find((call) => call.args[1] === "run");
    expect(dispatch?.args).toContain("correlation_id=dep-execution");
    expect(
      dispatch?.args.some((arg) => arg.startsWith("expected_provider="))
    ).toBe(false);
  });

  it("lists immutable-form subjects as near matches when the credential is missing", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const service = createDeployDispatchService(
      dependencies({
        ...recordingGh(),
        ...azurePreflight({
          subjects: ["repo:acme@101/widgets@202:environment:staging"]
        })
      })
    );

    await service.prepareAndDispatch(input);

    // A prefix filter built from the mutable spelling would hide these exactly
    // when the user most needs to see how close the credential was.
    expect(state.deployError).toContain(
      "Existing credential subjects on the app: repo:acme@101/widgets@202:environment:staging."
    );
  });

  describe("the environment's saved provider", () => {
    function guarded(
      saved: "azure" | "aws" | "gcp" | "" | Error,
      overrides: Partial<DeployDispatchDependencies> = {}
    ) {
      const gh = recordingGh();
      const preflight = azurePreflight();
      const lookups: string[][] = [];
      const writes = vi.fn(() =>
        Promise.resolve({ created: [], updated: [], failed: [] })
      );
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ...preflight,
          environmentProvider: (repo, environment) => {
            lookups.push([repo, environment]);
            return saved instanceof Error ?
                Promise.reject(saved)
              : Promise.resolve(saved);
          },
          ensureWorkflowsCurrent: writes,
          ...overrides
        })
      );
      return { gh, preflight, lookups, writes, service };
    }

    it.each([
      ["azure", "aws", "AWS", "Azure"],
      ["aws", "azure", "Azure", "AWS"],
      ["gcp", "aws", "AWS", "Google Cloud"],
      ["azure", "gcp", "Google Cloud", "Azure"]
    ] as const)(
      "refuses a %s deploy to an environment set up for %s before changing anything",
      async (requested, saved, savedName, requestedName) => {
        const { input, state } = request({ envName: "prod" });
        input.provider = requested;
        const { gh, preflight, lookups, writes, service } = guarded(saved);

        expect(await service.prepareAndDispatch(input)).toEqual({
          dispatched: false
        });
        expect(lookups).toEqual([["acme/widgets", "prod"]]);
        expect(state).toMatchObject({
          deployStatus: "failed",
          deployErrorKind: "workflow-preflight-failed",
          deployError: `Environment "prod" is set up for ${savedName}, but this deploy asked for ${requestedName}, so nothing was deployed. Deploy again with provider "${saved}".`
        });
        expect(writes).not.toHaveBeenCalled();
        expect(preflight.azCalls).toEqual([]);
        expect(gh.calls).toEqual([]);
      }
    );

    it.each([
      ["azure", "azure"],
      ["aws", "aws"],
      ["gcp", "gcp"],
      ["azure", ""],
      ["aws", ""],
      ["gcp", ""]
    ] as const)(
      "dispatches a %s deploy to an environment saved as %j",
      async (requested, saved) => {
        const { input, state } = request();
        input.provider = requested;
        const { gh, writes, service } = guarded(saved);

        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true
        });
        expect(state.deployErrorKind).toBeUndefined();
        expect(writes).toHaveBeenCalledOnce();
        expect(
          gh.calls[0].args.filter((arg) => arg.startsWith("expected_provider="))
        ).toEqual(
          requested === "azure" ? [] : [`expected_provider=${requested}`]
        );
      }
    );

    it("refuses when the saved provider can't be read, before changing anything", async () => {
      const { input, state } = request();
      input.provider = "azure";
      const { gh, preflight, writes, service } = guarded(new Error("HTTP 502"));

      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(state).toMatchObject({
        deployStatus: "failed",
        deployErrorKind: "workflow-preflight-failed",
        deployError:
          'Could not read which cloud environment "production" is set up for (HTTP 502), so nothing was deployed. Retry the deploy.'
      });
      expect(writes).not.toHaveBeenCalled();
      expect(preflight.azCalls).toEqual([]);
      expect(gh.calls).toEqual([]);
    });

    it("reports an unpushed branch without reading the provider", async () => {
      const { input, state } = request();
      const { lookups, service } = guarded("azure", {
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main")
      });

      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(state.deployErrorKind).toBe("branch-not-pushed");
      expect(lookups).toEqual([]);
    });

    it("stops a cancelled deploy after the provider read", async () => {
      const { input, state } = request();
      input.provider = "azure";
      let current = true;
      const { writes, service } = guarded("azure", {
        environmentProvider: async () => {
          current = false;
          return "azure";
        }
      });

      await expect(
        service.prepareAndDispatch({ ...input, isCurrent: () => current })
      ).rejects.toMatchObject({ reason: "cancelled" });
      expect(writes).not.toHaveBeenCalled();
      expect(state.deployErrorKind).toBeUndefined();
    });
  });

  it("reports an unpushed branch before spending the Azure preflight", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const preflight = azurePreflight();
    const service = createDeployDispatchService(
      dependencies({
        ...recordingGh(),
        ...preflight,
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main")
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("branch-not-pushed");
    expect(preflight.azCalls).toEqual([]);
    expect(preflight.githubJsonCalls).toEqual([]);
  });

  it.each([
    {
      name: "default compatibility pair",
      environment: "production",
      customization: DEFAULT_OIDC_CUSTOMIZATION,
      subjects: [
        "repo:acme/widgets:environment:production",
        "repo:acme@101/widgets@202:environment:production"
      ]
    },
    {
      name: "immutable-only subject",
      environment: "production",
      customization: {
        ok: true,
        status: 200,
        json: { use_default: true, use_immutable_subject: true }
      },
      subjects: ["repo:acme@101/widgets@202:environment:production"]
    },
    {
      name: "custom subject",
      environment: "production",
      customization: {
        ok: true,
        status: 200,
        json: {
          use_default: false,
          include_claim_keys: ["repository_owner", "repository", "environment"],
          use_immutable_subject: false
        }
      },
      subjects: [
        "repository_owner:acme:repository:acme/widgets:environment:production"
      ]
    },
    {
      name: "colon-escaped environment subjects",
      environment: "prod:west",
      customization: DEFAULT_OIDC_CUSTOMIZATION,
      subjects: [
        "repo:acme/widgets:environment:prod%3Awest",
        "repo:acme@101/widgets@202:environment:prod%3Awest"
      ]
    }
  ])("continues with a covered $name", async (scenario) => {
    const { input } = request();
    input.provider = "azure";
    input.requestedEnvironment = scenario.environment;
    const gh = recordingGh();
    const preflight = azurePreflight({
      customization: scenario.customization,
      subjects: scenario.subjects.map((subject) => `  ${subject}  `)
    });
    const service = createDeployDispatchService(
      dependencies({ ...gh, ...preflight })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(gh.calls.some(({ args }) => args[0] === "workflow")).toBe(true);
  });

  it.each([
    {
      name: "only the mutable form",
      present: "repo:acme/widgets:environment:production",
      missing: "repo:acme@101/widgets@202:environment:production"
    },
    {
      name: "only the immutable form",
      present: "repo:acme@101/widgets@202:environment:production",
      missing: "repo:acme/widgets:environment:production"
    }
  ])(
    "warns but still deploys when the default compatibility pair has $name",
    async (scenario) => {
      const { input, state, logs } = request();
      input.provider = "azure";
      const gh = recordingGh();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ...azurePreflight({ subjects: [scenario.present] })
        })
      );

      // Only one of the pair is ever presented and the resolver could not tell
      // which, so holding the other half is not proof the deploy is doomed.
      expect(await service.prepareAndDispatch(input)).toMatchObject({
        dispatched: true
      });
      expect(state.deployStatus).not.toBe("failed");
      const warning = logs.find((line) => line.startsWith("⚠ "));
      expect(warning).toContain(`"${scenario.missing}"`);
      expect(warning).not.toContain(`"${scenario.present}"`);
      expect(gh.calls.some(({ args }) => args[0] === "workflow")).toBe(true);
    }
  );

  it("lists near matches without an ellipsis when three or fewer exist", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const service = createDeployDispatchService(
      dependencies({
        ...recordingGh(),
        ...azurePreflight({
          subjects: ["dev", "test"].map(
            (environment) => `repo:acme/widgets:environment:${environment}`
          )
        })
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain(
      "Existing credential subjects on the app: repo:acme/widgets:environment:dev, repo:acme/widgets:environment:test."
    );
    expect(state.deployError).not.toContain("...");
  });

  it("reports a missing subject without inventing near matches", async () => {
    const { input, state } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ...azurePreflight({
          subjects: []
        })
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).not.toContain("Existing credential subjects");
  });

  it("uses a repository-scoped client id when the environment variable is absent", async () => {
    const { input } = request();
    input.provider = "azure";
    const gh = recordingGh();
    const preflight = azurePreflight({
      environmentVariable: { ok: false, status: 404 },
      repositoryVariable: {
        ok: true,
        status: 200,
        json: { value: "repo-client-456" }
      }
    });
    const service = createDeployDispatchService(
      dependencies({ ...gh, ...preflight })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(preflight.githubJsonCalls.slice(0, 2)).toEqual([
      "/repos/acme/widgets/environments/production/variables/AZURE_CLIENT_ID",
      "/repos/acme/widgets/actions/variables/AZURE_CLIENT_ID"
    ]);
    expect(preflight.azCalls[0]).toContain("repo-client-456");
  });

  it.each([
    {
      name: "GitHub environment lookup failure",
      options: {
        environmentVariable: {
          ok: false,
          status: 403,
          stderr: "environment unavailable"
        }
      },
      message:
        'GitHub environment "production" AZURE_CLIENT_ID lookup failed (environment unavailable)'
    },
    {
      name: "GitHub lookup rejection",
      options: { variableError: new Error("GitHub process failed") },
      message: "GitHub variable lookup failed (GitHub process failed)"
    },
    {
      name: "GitHub environment lookup failure without diagnostics",
      options: {
        environmentVariable: { ok: false, status: 503 }
      },
      message:
        'GitHub environment "production" AZURE_CLIENT_ID lookup failed (HTTP 503)'
    },
    {
      name: "GitHub environment lookup failure without status",
      options: {
        environmentVariable: { ok: false }
      },
      message:
        'GitHub environment "production" AZURE_CLIENT_ID lookup failed (HTTP unknown)'
    },
    {
      name: "invalid environment client id",
      options: {
        environmentVariable: {
          ok: true,
          status: 200,
          json: { value: 42 }
        }
      },
      message: 'GitHub environment "production" has an invalid AZURE_CLIENT_ID'
    },
    {
      name: "environment name lookup failure",
      options: {
        environmentLookup: {
          ok: false,
          status: 403,
          stderr: "environment unavailable"
        }
      },
      message:
        'GitHub environment "production" lookup failed (environment unavailable)'
    },
    {
      name: "environment name lookup failure without diagnostics",
      options: {
        environmentLookup: { ok: false, status: 503 }
      },
      message: 'GitHub environment "production" lookup failed (HTTP 503)'
    },
    {
      name: "environment name lookup failure without a status",
      options: {
        environmentLookup: { ok: false }
      },
      message: 'GitHub environment "production" lookup failed (HTTP unknown)'
    },
    {
      name: "environment name missing from the lookup",
      options: {
        environmentLookup: { ok: true, status: 200, json: { name: "  " } }
      },
      message: 'GitHub did not report a name for environment "production"'
    },
    {
      name: "missing environment and repository client id",
      options: {
        environmentVariable: { ok: false, status: 404 },
        repositoryVariable: { ok: false, status: 404 }
      },
      message:
        'neither GitHub environment "production" nor repository "acme/widgets" defines AZURE_CLIENT_ID'
    },
    {
      name: "GitHub repository lookup failure",
      options: {
        environmentVariable: { ok: false, status: 404 },
        repositoryVariable: {
          ok: false,
          status: 403,
          stderr: "repository unavailable"
        }
      },
      message:
        'GitHub repository "acme/widgets" AZURE_CLIENT_ID lookup failed (repository unavailable)'
    },
    {
      name: "GitHub repository lookup failure without diagnostics",
      options: {
        environmentVariable: { ok: false, status: 404 },
        repositoryVariable: { ok: false }
      },
      message:
        'GitHub repository "acme/widgets" AZURE_CLIENT_ID lookup failed (HTTP unknown)'
    },
    {
      name: "invalid repository client id",
      options: {
        environmentVariable: { ok: false, status: 404 },
        repositoryVariable: {
          ok: true,
          status: 200,
          json: { value: 42 }
        }
      },
      message: 'GitHub repository "acme/widgets" has an invalid AZURE_CLIENT_ID'
    },
    {
      name: "GitHub OIDC resolution failure",
      options: { oidcError: new Error("GitHub timed out") },
      message: "GitHub OIDC subject resolution failed (GitHub timed out)"
    },
    {
      name: "Azure CLI timeout",
      options: {
        runAz: () =>
          Promise.resolve({
            code: "ETIMEDOUT",
            stdout: "",
            stderr: "command timed out"
          })
      },
      message: "Azure federated credential lookup failed (command timed out)"
    },
    {
      name: "Azure CLI failure without diagnostics",
      options: {
        runAz: () => Promise.resolve({ code: 1, stdout: "", stderr: "" })
      },
      message: "Azure federated credential lookup failed (unknown error)"
    },
    {
      name: "Azure CLI cancellation",
      options: {
        runAz: () => Promise.reject(new Error("command cancelled"))
      },
      message: "Azure federated credential lookup failed (command cancelled)"
    },
    {
      name: "malformed Azure JSON",
      options: {
        runAz: () => Promise.resolve({ ...OK, stdout: "not json" })
      },
      message: "returned malformed JSON"
    },
    {
      name: "empty Azure output",
      options: {
        runAz: () => Promise.resolve({ ...OK, stdout: "" })
      },
      message: "returned malformed JSON"
    },
    {
      name: "non-array Azure JSON",
      options: {
        runAz: () => Promise.resolve({ ...OK, stdout: '{"subject":"value"}' })
      },
      message: "returned an invalid subject list"
    },
    {
      name: "partially covered subject pair",
      options: {
        runAz: () =>
          Promise.resolve({
            ...OK,
            stdout: JSON.stringify([
              "repo:acme/widgets:environment:production",
              null
            ])
          })
      },
      // Null subjects come from flexible credentials and are skipped, leaving
      // only the mutable half of the pair — indeterminate, so a warning.
      message:
        'covers only part of the subject pair GitHub may mint (no credential for "repo:acme@101/widgets@202:environment:production")'
    }
  ])(
    "warns and still deploys when coverage cannot be verified: $name",
    async (scenario) => {
      const { input, state, logs } = request();
      input.provider = "azure";
      const gh = recordingGh();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ...azurePreflight(scenario.options)
        })
      );

      // `az` and Graph access are not otherwise required to deploy — the
      // workflow authenticates in Actions — so an unusable local check must not
      // become a deploy blocker.
      expect(await service.prepareAndDispatch(input)).toMatchObject({
        dispatched: true
      });
      expect(state.deployStatus).not.toBe("failed");
      const warning = logs.find((line) => line.startsWith("⚠ "));
      expect(warning).toContain(scenario.message);
      expect(warning).toContain("AADSTS700213");
      expect(gh.calls.some(({ args }) => args[0] === "workflow")).toBe(true);
    }
  );

  it("does not run Azure validation for another provider", async () => {
    const { input } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        runAz: () => {
          throw new Error("non-Azure deploy must not call az");
        },
        runGitHubJson: () => {
          throw new Error("non-Azure deploy must not query OIDC settings");
        }
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
  });
});

describe("deploy dispatch rad commands and secrets", () => {
  it.each(["read", "resolve", "partition", "command"] as const)(
    "stops before publication, secrets and dispatch when model %s fails",
    async (stage) => {
      const { input, state } = request();
      const events: string[] = [];
      const fail = () => {
        throw new Error(`failed ${stage}`);
      };
      const service = createDeployDispatchService(
        dependencies({
          ...(stage === "read" ? { fetchFileForSelection: fail } : {}),
          ...(stage === "resolve" ? { resolveDeployParams: fail } : {}),
          ...(stage === "partition" ? { partitionParams: fail } : {}),
          ...(stage === "command" ? { buildDeployRadCommand: fail } : {}),
          ensureDeployWorkflowsOnBranch: async () => {
            events.push("publish");
          },
          runGhWithStdin: async () => {
            events.push("secret");
            return OK;
          },
          runGh: async () => {
            events.push("dispatch");
            return OK;
          }
        })
      );
      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(state.deployErrorKind).toBe("model-preflight-failed");
      expect(events).toEqual([]);
    }
  );

  it("verifies the input contract before provisioning secrets", async () => {
    const { input, state } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        partitionParams: () => ({
          public: {},
          secret: { password: "generated" }
        }),
        verifyAppFileInput: async () => {
          throw new Error("old workflow contract");
        }
      })
    );
    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("workflow-preflight-failed");
    expect(state.deployError).toContain("old workflow contract");
    expect(gh.calls).toEqual([]);
  });

  // The real parse, generation, and partition, as production wires them.
  const realParamService = (
    github: ReturnType<typeof createGitHubEnvironmentFake>,
    model: string
  ) =>
    createDeployDispatchService(
      dependencies({
        ...github,
        fetchFileForSelection: async () => model,
        appParams,
        resolveDeployParams: (params) => resolveDeployParams(params),
        partitionParams
      })
    );
  const dispatched = (github: ReturnType<typeof createGitHubEnvironmentFake>) =>
    github.calls.some((args) => args[0] === "workflow");

  describe.each([
    {
      rule: "an odd hex length",
      decorators:
        "@minLength(33)\n@maxLength(33)\n@metadata({ format: 'hex' })",
      problem: "hex needs a length that is a multiple of 2"
    },
    {
      rule: "base64 without bytes",
      decorators:
        "@minLength(44)\n@maxLength(44)\n@metadata({ format: 'base64' })",
      problem:
        "base64 needs bytes metadata, the number of bytes the app decodes"
    }
  ])("a secure parameter with $rule", ({ decorators, problem }) => {
    const model = `@secure()\n${decorators}\nparam credsKey string`;

    it("stops before dispatch when the environment doesn't store it", async () => {
      const { input, state } = request();
      const github = createGitHubEnvironmentFake();

      expect(
        await realParamService(github, model).prepareAndDispatch(input)
      ).toEqual({ dispatched: false });
      expect(state.deployErrorKind).toBe("model-preflight-failed");
      expect(state.deployError).toContain(
        `Deploy can't generate a value for the secure parameter "credsKey": ${problem}`
      );
      expect(state.deployError).toContain("RADIUS_PARAM_CREDSKEY");
      expect(github.secrets.size).toBe(0);
      expect(dispatched(github)).toBe(false);
    });

    it("dispatches with the value the environment stores", async () => {
      const { input, state } = request();
      const github = createGitHubEnvironmentFake({
        secrets: { RADIUS_PARAM_CREDSKEY: "stored-by-hand" }
      });

      await realParamService(github, model).prepareAndDispatch(input);

      expect(state.deployError ?? "").toBe("");
      expect(github.secrets.get("RADIUS_PARAM_CREDSKEY")).toBe(
        "stored-by-hand"
      );
      expect(dispatched(github)).toBe(true);
    });
  });

  it("stores generated values for base64 with bytes, hex, and no format, and keeps a stored one", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_PARAM_KEPT: "stored-by-hand" }
    });

    await realParamService(
      github,
      `@secure()
@metadata({ format: 'base64', bytes: 32 })
param signingKey string
@secure()
@minLength(64)
@maxLength(64)
@metadata({ format: 'hex' })
param credsKey string
@secure()
@minLength(32)
param sessionSecret string
@secure()
@metadata({ format: 'base64', bytes: 32 })
param kept string`
    ).prepareAndDispatch(input);

    expect(state.deployError ?? "").toBe("");
    expect(dispatched(github)).toBe(true);
    const signingKey = github.secrets.get("RADIUS_PARAM_SIGNINGKEY") ?? "";
    expect(signingKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(signingKey, "base64")).toHaveLength(32);
    expect(github.secrets.get("RADIUS_PARAM_CREDSKEY")).toMatch(
      /^[0-9a-f]{64}$/
    );
    expect(github.secrets.get("RADIUS_PARAM_SESSIONSECRET")).toMatch(
      /^[A-Za-z0-9_-]{32}$/
    );
    expect(github.secrets.get("RADIUS_PARAM_KEPT")).toBe("stored-by-hand");
  });

  it("reports a thrown secret operation as preflight failure, not remote uncertainty", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      intercept: (args) => {
        if (args[0] === "secret") throw new Error("secret unavailable");
        return undefined;
      }
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        partitionParams: () => ({
          public: {},
          secret: { password: "generated" }
        })
      })
    );
    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("model-preflight-failed");
    expect(state.deployError).toContain("secret unavailable");
    // The write may have been sent, so the lock stays.
    expect(github.variables.get("RADIUS_PARAM_LOCK")).toBe("execution");
  });

  it("computes the rad commands from the branch's app.bicep and records the app name", async () => {
    const { input, state, logs } = request();
    const gh = recordingGh();
    const reads: string[] = [];
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        fetchFileForSelection: (_entry, _repo, _branch, repoPath) => {
          reads.push(repoPath);
          return Promise.resolve("bicep source");
        },
        appParams: () => [PUBLIC_PARAM],
        resolveDeployParams: () => ({ port: "8080" }),
        partitionParams: () => ({ public: { port: "8080" }, secret: {} }),
        extractAppName: () => "todo-app",
        buildDeployRadCommand: (appFile, environment, publicParams) =>
          `rad deploy ${appFile} -e ${environment} -p ${JSON.stringify(publicParams)}`,
        buildAppGraphRadCommand: (appName) => `rad app graph -a ${appName}`
      })
    );

    await service.prepareAndDispatch(input);

    expect(reads).toEqual([".radius/app.bicep"]);
    expect(state.deployAppName).toBe("todo-app");
    expect(gh.calls[0].args.slice(-2)).toEqual([
      "-f",
      'rad_commands=["rad deploy .radius/app.bicep -e production -p {\\"port\\":\\"8080\\"}","rad app graph -a todo-app"]'
    ]);
    expect(logs).toContain(
      'Deploying with rad commands: rad deploy .radius/app.bicep -e production -p {"port":"8080"}  |  rad app graph -a todo-app'
    );
  });

  it("uses an explicitly selected root app.bicep and discards an unverified previous name", async () => {
    const { input, state } = request({ deployAppName: "kept" });
    input.appFile = "app.bicep";
    const gh = recordingGh();
    const reads: string[] = [];
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        fetchFileForSelection: (_entry, _repo, _branch, repoPath) => {
          reads.push(repoPath);
          return Promise.resolve(
            repoPath === "app.bicep" ? "root bicep" : null
          );
        },
        buildDeployRadCommand: (appFile) => `rad deploy ${appFile}`,
        buildAppGraphRadCommand: () => {
          throw new Error("no app name means no graph command");
        }
      })
    );

    await service.prepareAndDispatch(input);

    expect(reads).toEqual(["app.bicep"]);
    expect(state.deployAppName).toBe("");
    expect(gh.calls[0].args.slice(-2)).toEqual([
      "-f",
      'rad_commands=["rad deploy app.bicep"]'
    ]);
  });

  it.each([null, "", " \n"])(
    "refuses an absent or blank selected model %j",
    async (source) => {
      const { input, state } = request();
      const gh = recordingGh();
      const service = createDeployDispatchService(
        dependencies({ ...gh, fetchFileForSelection: async () => source })
      );

      await service.prepareAndDispatch(input);

      expect(gh.calls).toEqual([]);
      expect(state.deployErrorKind).toBe("model-preflight-failed");
      expect(state.deployError).toContain("selected model");
    }
  );

  it("refuses deployment when the selected model cannot be parsed", async () => {
    const { input, state } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        fetchFileForSelection: () => Promise.resolve("bicep source"),
        appParams: () => {
          throw new Error("unbalanced braces");
        }
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("model-preflight-failed");
    expect(state.deployError).toContain("unbalanced braces");
    expect(gh.calls).toEqual([]);
  });

  it("never replaces a stored parameter secret", async () => {
    const { input } = request();
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: "{}", RADIUS_PARAM_DBPASSWORD: "kept" }
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("kept");
    expect(github.calls.some((args) => args[0] === "secret")).toBe(false);
    expect(github.variables.size).toBe(0);
  });

  it("adds a new secure parameter to an environment that already has others", async () => {
    // #1472: an environment deployed before a model added a password (MongoDB,
    // say) has to get the new parameter, without the stored ones changing.
    const { input, logs } = request();
    const github = createGitHubEnvironmentFake({
      secrets: {
        RADIUS_DEPLOY_PARAMS: '{"postgresPassword":"legacy"}',
        RADIUS_PARAM_POSTGRESPASSWORD: "kept"
      }
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { postgresPassword: "regenerated", mongoDbPassword: "new" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: '{"postgresPassword":"legacy"}',
      RADIUS_PARAM_POSTGRESPASSWORD: "kept",
      RADIUS_PARAM_MONGODBPASSWORD: "new"
    });
    const order = github.calls.map((args) => args.slice(0, 3).join(" "));
    expect(
      order.indexOf("secret set RADIUS_PARAM_MONGODBPASSWORD")
    ).toBeLessThan(order.findIndex((call) => call.startsWith("workflow run")));
    expect(github.variables.size).toBe(0);
    expect(logs).toContain(
      'Creating parameter secrets on "production" (mongoDbPassword)...'
    );
    expect(logs).toContain('✅ Parameter secrets are set on "production".');
  });

  it("writes RADIUS_DEPLOY_PARAMS when the branch's workflows can't read parameter secrets", async () => {
    // Nicole's #1477 finding: an Azure branch that declined the workflow update
    // still runs workflows that read only RADIUS_DEPLOY_PARAMS.
    const { input, logs } = request();
    input.branch = "protected";
    const github = createGitHubEnvironmentFake();
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        verifyAppFileInput: () => Promise.resolve({ parameterSecrets: false }),
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: '{"dbPassword":"generated"}'
    });
    expect(github.variables.size).toBe(0);
    expect(logs).toContain('✅ RADIUS_DEPLOY_PARAMS is set on "production".');
  });

  it("refuses an old-workflow branch that would give a stored parameter a second value", async () => {
    const { input, state } = request();
    input.branch = "protected";
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_PARAM_DBPASSWORD: "stored" }
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        verifyAppFileInput: () => Promise.resolve({ parameterSecrets: false }),
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("model-preflight-failed");
    expect(state.deployError).toContain(
      'The deploy workflows on branch "protected" can\'t read the secrets this environment stores for dbPassword. To deploy, update the Radius deploy workflows on branch "protected"'
    );
    expect(github.calls.some((args) => args[0] === "secret")).toBe(false);
    expect(github.calls.some((args) => args[0] === "workflow")).toBe(false);
  });

  it("provisions each secret parameter when the environment has none", async () => {
    const { input } = request();
    const github = createGitHubEnvironmentFake();
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(github.calls).toContainEqual([
      "secret",
      "set",
      "RADIUS_PARAM_DBPASSWORD",
      "--env",
      "production",
      "--repo",
      "acme/widgets"
    ]);
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: "{}",
      RADIUS_PARAM_DBPASSWORD: "generated"
    });
  });

  it("refuses two secure parameters that would share one secret", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake();
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [
          { ...SECRET_PARAM, name: "mongoDbPassword" },
          { ...SECRET_PARAM, name: "mongodbPassword" }
        ]
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("model-preflight-failed");
    expect(state.deployError).toContain(
      'The secure parameters "mongoDbPassword" and "mongodbPassword" both use the environment secret RADIUS_PARAM_MONGODBPASSWORD'
    );
    expect(github.calls).toEqual([]);
  });

  it("refuses to write when the stored secrets can't be listed", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "api" && args[1].includes("/secrets") ?
          { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" }
        : undefined
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployError).toContain(
      'Could not list the secrets on environment "production": gh: Server Error (HTTP 502). Retry the deploy.'
    );
    expect(github.calls.some((args) => args[0] === "secret")).toBe(false);
    expect(github.calls.some((args) => args[0] === "workflow")).toBe(false);
  });

  it("does not rewrite the secret as the machine-wide account when the first write is refused", async () => {
    // Writing a repository secret as whichever account is merely active is a
    // silent identity change for a credential-bearing write, so the refusal is
    // surfaced with account guidance instead of retried.
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "secret" ?
          { code: 1, stderr: "HTTP 403: Resource not accessible", stdout: "" }
        : undefined
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        readProcessEnv: () => ({ GH_TOKEN: "t", PATH: "/usr/bin" }),
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(github.calls.filter((args) => args[0] === "secret")).toHaveLength(1);
    expect(github.calls.some((args) => args[0] === "workflow")).toBe(false);
    expect(github.variables.size).toBe(0);
    expect(state.deployError).toContain("HTTP 403: Resource not accessible");
    expect(state.deployError).toContain(
      "pick the GitHub account to act as in the Create Environment dialog"
    );
  });

  it("refuses to start a run whose secret write failed", async () => {
    const { input, state, logs } = request();
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: "{}" },
      intercept: (args) =>
        args[0] === "secret" ?
          {
            code: 1,
            stderr: "  HTTP 403: forbidden (https://api.github.com/x)  ",
            stdout: ""
          }
        : undefined
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployStatus).toBe("failed");
    expect(state.deployError).toContain(
      'Could not create RADIUS_PARAM_DBPASSWORD on environment "production": HTTP 403: forbidden (https://api.github.com/x).'
    );
    expect(state.deployError).toContain("so it was not started");
    expect(state.deployError).not.toContain("Copilot session token");
    expect(github.calls.some((args) => args[0] === "workflow")).toBe(false);
    expect(logs.some((line) => line.startsWith("❌"))).toBe(true);
  });

  it("does not provision secrets when command construction throws", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake();
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        }),
        extractAppName: () => "invalid app",
        buildAppGraphRadCommand: () => {
          throw new Error("invalid application name");
        }
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployStatus).toBe("failed");
    expect(state.deployError).toContain("invalid application name");
    expect(state.deployErrorKind).toBe("model-preflight-failed");
    expect(github.calls).toEqual([]);
  });

  it("reports an unknown error when the secret write gives no reason", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "secret" ? { code: 1, stderr: "", stdout: "" } : undefined
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain("unknown error");
  });

  it("refuses when the accepted secret is still not present", async () => {
    const { input, state } = request();
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: "{}" },
      intercept: (args) => (args[0] === "secret" ? OK : undefined)
    });
    const service = createDeployDispatchService(
      dependencies({
        ...github,
        appParams: () => [SECRET_PARAM],
        partitionParams: () => ({
          public: {},
          secret: { dbPassword: "generated" }
        })
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployError).toContain(
      'Creating RADIUS_PARAM_DBPASSWORD on environment "production" did not finish cleanly (GitHub accepted the write but does not list the secret yet)'
    );
    expect(github.variables.get("RADIUS_PARAM_LOCK")).toBe("execution");
  });
});

describe("deploy dispatch workflow publication and dispatch", () => {
  it("publishes and synchronizes the workflow files before dispatching", async () => {
    const { input } = request();
    const gh = recordingGh();
    const order: string[] = [];
    const service = createDeployDispatchService(
      dependencies({
        runGh: (args, options) => {
          order.push("dispatch");
          return gh.runGh(args, options);
        },
        runGhWithStdin: gh.runGhWithStdin,
        ensureDeployWorkflowsOnBranch: (
          repo,
          branch,
          environment,
          _log,
          _onWorkflowWritten,
          provider
        ) => {
          order.push(`publish:${repo}:${branch}:${environment}:${provider}`);
          return Promise.resolve();
        },
        ensureWorkflowsCurrent: (
          repo,
          environment,
          provider,
          only,
          workingBranch
        ) => {
          order.push(
            `sync:${repo}:${environment}:${provider}:${only.join("+")}:${workingBranch}`
          );
          return Promise.resolve({ created: [], updated: [], failed: [] });
        }
      })
    );

    await service.prepareAndDispatch(input);

    expect(order).toEqual([
      "publish:acme/widgets:feat:production:aws",
      "sync:acme/widgets:production:aws:run-rad-commands.yml+run-rad-commands-azure.yml:feat",
      "dispatch"
    ]);
  });

  it("warns but still dispatches when publication fails", async () => {
    const { input, logs } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ensureDeployWorkflowsOnBranch: () =>
          Promise.reject(new Error("branch protected"))
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(logs).toContain(
      '⚠ Could not publish deploy workflows to branch "feat": branch protected. The dispatch below will fail if the branch has no run-rad-commands workflow.'
    );
  });

  it("invalidates the deployments listing only after a successful dispatch", async () => {
    const { input, logs } = request();
    const evictions: string[] = [];
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        invalidateDeployListCache: (repo) => evictions.push(repo)
      })
    );

    await service.prepareAndDispatch(input);

    expect(evictions).toEqual(["acme/widgets"]);
    expect(logs).toContain("✅ Run rad commands workflow dispatched.");
  });

  it("captures the newest run id before dispatch and returns it as the baseline", async () => {
    const { input } = request();
    const order: string[] = [];
    const baselineCalls: [string, string][] = [];
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        runGh: (args: string[], options: DeployCommandOptions = {}) => {
          order.push("dispatch");
          return gh.runGh(args, options);
        },
        runGhWithStdin: gh.runGhWithStdin,
        latestWorkflowRunId: (repo: string, workflowFile: string) => {
          order.push("baseline");
          baselineCalls.push([repo, workflowFile]);
          return Promise.resolve(88);
        }
      })
    );

    const outcome = await service.prepareAndDispatch(input);

    expect(outcome).toMatchObject({ dispatched: true, baselineRunId: 88 });
    expect(baselineCalls).toEqual([["acme/widgets", "run-rad-commands.yml"]]);
    expect(order).toEqual(["baseline", "dispatch"]);
  });

  it("falls back to a null baseline and warns when the run id read fails", async () => {
    const { input, logs } = request();
    const gh = recordingGh();
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        latestWorkflowRunId: () =>
          Promise.reject(new Error("run list unavailable"))
      })
    );

    const outcome = await service.prepareAndDispatch(input);

    expect(outcome).toMatchObject({ dispatched: true, baselineRunId: null });
    expect(logs).toContain(
      "⚠ Could not read the latest run id before dispatch (run list unavailable); run discovery will use the execution correlation."
    );
  });

  it("retries the dispatch with the injected token stripped", async () => {
    const { input } = request();
    const gh = recordingGh([
      { code: 1, stderr: "workflow scope", stdout: "" },
      OK
    ]);
    const evictions: string[] = [];
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        readProcessEnv: () => ({ GITHUB_TOKEN: "t", HOME: "/home/dev" }),
        invalidateDeployListCache: (repo) => evictions.push(repo)
      })
    );

    expect(await service.prepareAndDispatch(input)).toMatchObject({
      dispatched: true
    });
    expect(gh.calls).toHaveLength(2);
    expect(gh.calls[1].env).toEqual({ HOME: "/home/dev" });
    expect(evictions).toEqual(["acme/widgets"]);
  });

  it("keeps the first failure when the stripped-token retry also fails", async () => {
    const { input, state } = request();
    const gh = recordingGh([
      { code: 1, stderr: "first failure: missing workflow scope", stdout: "" },
      { code: 1, stderr: "second failure", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({ ...gh, readProcessEnv: () => ({ GH_TOKEN: "t" }) })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployError).toContain("first failure");
    expect(state.deployError).not.toContain("second failure");
  });

  it("does not retry when no token is injected", async () => {
    const { input } = request();
    const gh = recordingGh([
      { code: 1, stderr: "missing workflow scope", stdout: "" }
    ]);
    const service = createDeployDispatchService(dependencies({ ...gh }));

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(gh.calls).toHaveLength(1);
  });

  it("does not retry a dispatch failure the keyring credential cannot fix", async () => {
    // Re-running as the machine-wide active account cannot fix a disabled
    // Actions setting, and would deploy as an identity the user did not choose.
    const { input, state } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "HTTP 403: Actions are disabled for this repository",
        stdout: ""
      }
    ]);
    const service = createDeployDispatchService(
      dependencies({ ...gh, readProcessEnv: () => ({ GH_TOKEN: "t" }) })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(gh.calls).toHaveLength(1);
    expect(state.deployError).toContain("Actions are disabled");
  });

  it("does not re-dispatch a run whose first attempt timed out", async () => {
    // GitHub may already have accepted the timed-out dispatch, so a retry could
    // start a second deploy run.
    const { input } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "missing workflow scope",
        stdout: "",
        timedOut: true
      }
    ]);
    const service = createDeployDispatchService(
      dependencies({ ...gh, readProcessEnv: () => ({ GH_TOKEN: "t" }) })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(gh.calls).toHaveLength(1);
  });

  it("reports an unresolvable ref as a branch that was never pushed", async () => {
    const { input, state, logs } = request();
    const gh = recordingGh([
      { code: 1, stderr: "no ref found for: feat", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        classifyDeployDispatchFailure: () => "branch-not-pushed"
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployErrorKind).toBe("branch-not-pushed");
    expect(state.deployErrorBranch).toBe("feat");
    expect(state.deployStatus).toBe("failed");
    expect(state.deployError).toContain("git push -u origin feat");
    expect(logs).toContain("   Push it and redeploy:  git push -u origin feat");
  });

  it("also asks for a commit when an unresolvable ref meets an uncommitted model", async () => {
    const { input, state, logs } = request({ workspaceBranch: "feat" });
    const gh = recordingGh([
      { code: 1, stderr: "no ref found for: feat", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        classifyDeployDispatchFailure: () => "branch-not-pushed",
        uncommittedGeneratedPaths: () => Promise.resolve([".radius"])
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    // Both branch-not-pushed paths share one reporter, so the dispatch-failure
    // route cannot drift back into offering a bare push.
    expect(state.deployErrorPaths).toBe(".radius");
    expect(state.deployError).toContain("git add -- .radius");
    expect(logs).toContain(
      "   Generated files are not committed yet: .radius — pushing alone would not publish them."
    );
  });

  it("does not offer to commit generated files onto a different selected branch", async () => {
    const { input, state, logs } = request({
      workspaceBranch: "feature/worktree"
    });
    const service = createDeployDispatchService(
      dependencies({
        getBranchHeadSha: () => Promise.resolve(null),
        getDefaultBranch: () => Promise.resolve("main"),
        uncommittedGeneratedPaths: () => Promise.resolve([".radius"])
      })
    );

    expect(await service.prepareAndDispatch(input)).toEqual({
      dispatched: false
    });
    expect(state.deployError).not.toContain("git add");
    expect(state.deployError).toContain(
      "checked-out branch feature/worktree, not the selected branch feat"
    );
    expect(logs).toContain(
      "   The generated files are in the checked-out branch feature/worktree, not the selected branch feat. Select feature/worktree or commit the files yourself before pushing feat."
    );
  });

  it("hints at the missing workflow scope for a scope failure", async () => {
    const { input, state } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "the token is missing the workflow scope",
        stdout: ""
      }
    ]);
    const service = createDeployDispatchService(dependencies({ ...gh }));

    await service.prepareAndDispatch(input);

    expect(state.deployErrorKind).toBe("run-unconfirmed");
    expect(state.deployError).toContain(
      "gh auth refresh -h github.com -s workflow"
    );
  });

  it("uses the bundled GitHub CLI path for a stored-credential scope failure", async () => {
    const { input, state } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "the token is missing the workflow scope",
        stdout: ""
      }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        ghCommandPresentation: {
          kind: "absolute",
          shell: "powershell",
          executablePath: "C:\\Copilot Tools\\gh.exe",
          installationNote: "Install GitHub CLI system-wide."
        }
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain(
      "& 'C:\\Copilot Tools\\gh.exe' auth refresh"
    );
    expect(state.deployError).toContain("Install GitHub CLI system-wide.");
  });

  it("does not tell an injected session token to run gh auth refresh", async () => {
    const { input, state } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "the token is missing the workflow scope",
        stdout: ""
      },
      { code: 1, stderr: "stored credential also refused", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        readProcessEnv: () => ({ GH_TOKEN: "session-token" }),
        ghCredentialSource: () => "injected"
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain(
      'Copilot session token is missing the "workflow" scope'
    );
    expect(state.deployError).toContain("cannot change it");
    expect(state.deployError).not.toContain("Run `gh auth refresh");
  });

  it("gives refresh guidance when gh used the stored credential despite an ambient token", async () => {
    const { input, state } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "the token is missing the workflow scope",
        stdout: ""
      },
      { code: 1, stderr: "stored credential also refused", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        readProcessEnv: () => ({ GH_TOKEN: "ambient-token" }),
        ghCredentialSource: () => "keyring"
      })
    );

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain(
      "Your stored GitHub CLI credential is missing"
    );
    expect(state.deployError).toContain("gh auth refresh");
  });

  it("does not treat a whitespace-only injected token as a fallback credential", async () => {
    const { input } = request();
    const gh = recordingGh([
      {
        code: 1,
        stderr: "the token is missing the workflow scope",
        stdout: ""
      },
      { code: 0, stderr: "", stdout: "" }
    ]);
    const service = createDeployDispatchService(
      dependencies({
        ...gh,
        readProcessEnv: () => ({ GH_TOKEN: "   " })
      })
    );

    await service.prepareAndDispatch(input);

    expect(gh.calls).toHaveLength(1);
  });

  it("hints at the workflow file and Actions for any other failure", async () => {
    const { input, state } = request();
    const gh = recordingGh([{ code: 1, stderr: "", stdout: "" }]);
    const service = createDeployDispatchService(dependencies({ ...gh }));

    await service.prepareAndDispatch(input);

    expect(state.deployError).toContain("The dispatch request failed.");
    expect(state.deployError).toContain(
      'Ensure run-rad-commands.yml exists on branch "feat"'
    );
    expect(state.deployError).toContain(
      "GitHub Actions are enabled for acme/widgets"
    );
  });

  // #767: GitHub does not register a just-authored/updated workflow file
  // synchronously, so an immediate `gh workflow run` 404s even though the
  // file is genuinely on the branch it dispatches from.
  describe("workflow registration delay (#767)", () => {
    it.each(["correlation_id", "application"])(
      "retries a new %s input rejection using the same execution marker",
      async (field) => {
        const { input } = request();
        const gh = recordingGh([
          {
            code: 1,
            stdout: "",
            stderr: `HTTP 422: Unexpected inputs provided: [${field}]`
          },
          OK
        ]);
        let ids = 0;
        const service = createDeployDispatchService(
          dependencies({
            ...gh,
            id: () => `execution-${++ids}`,
            ensureWorkflowsCurrent: async () => ({
              created: [],
              updated: ["run-rad-commands.yml"],
              failed: []
            })
          })
        );
        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true,
          correlationId: "dep-execution-1"
        });
        expect(ids).toBe(1);
        expect(
          gh.calls.filter((call) => call.args[0] === "workflow")
        ).toHaveLength(2);
        for (const call of gh.calls.filter(
          (call) => call.args[0] === "workflow"
        ))
          expect(call.args).toContain("correlation_id=dep-execution-1");
      }
    );

    it("rejects an invalid correlation factory result before workflow changes", async () => {
      const { input } = request();
      let wrote = false;
      const service = createDeployDispatchService(
        dependencies({
          id: () => "invalid marker!",
          ensureWorkflowsCurrent: async () => {
            wrote = true;
            return { created: [], updated: [] };
          }
        })
      );
      await expect(service.prepareAndDispatch(input)).rejects.toThrow();
      expect(wrote).toBe(false);
    });

    it.each([false, true])(
      "refreshes discovery bounds after every wait when other runs start (last read fails: %s)",
      async (lastReadFails) => {
        const { input, logs } = request();
        const notFound = {
          code: 1,
          stderr: "HTTP 404: workflow not found",
          stdout: ""
        };
        const gh = recordingGh([notFound, notFound, OK]);
        const order: string[] = [];
        let latestRun = 41;
        let now = 1_700_000_000_000;
        const service = createDeployDispatchService(
          dependencies({
            ...gh,
            ensureWorkflowsCurrent: async () => ({
              created: [".github/workflows/run-rad-commands.yml"],
              updated: []
            }),
            sleep: async (ms) => {
              order.push(`wait:${ms}`);
              latestRun++;
              now += ms;
            },
            latestWorkflowRunId: async () => {
              order.push(`baseline:${latestRun}`);
              if (lastReadFails && latestRun === 44)
                throw new Error("run list unavailable");
              return latestRun;
            },
            runGh: (args, options) => {
              order.push("dispatch");
              return gh.runGh(args, options);
            },
            now: () => now
          })
        );

        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true,
          baselineRunId: lastReadFails ? null : 44,
          dispatchedAt: 1_700_000_010_000
        });
        expect(order).toEqual([
          "wait:3000",
          "baseline:42",
          "dispatch",
          "wait:2000",
          "baseline:43",
          "dispatch",
          "wait:5000",
          "baseline:44",
          "dispatch"
        ]);
        if (lastReadFails) {
          expect(logs).toContain(
            "⚠ Could not read the latest run id before dispatch (run list unavailable); run discovery will use the execution correlation."
          );
        }
      }
    );

    function sleepRecorder() {
      const calls: number[] = [];
      return {
        calls,
        sleep: (ms: number) => {
          calls.push(ms);
          return Promise.resolve();
        }
      };
    }

    it.each([false, true])(
      "retries a dispatcher published before synchronization, including a later publication failure (%s)",
      async (laterFailure) => {
        const { input, logs } = request();
        const gh = recordingGh([
          { code: 1, stderr: "HTTP 404: workflow not found", stdout: "" },
          OK
        ]);
        const recorder = sleepRecorder();
        const service = createDeployDispatchService(
          dependencies({
            ...gh,
            ensureDeployWorkflowsOnBranch: async (
              _repo,
              _branch,
              _environment,
              _log,
              onWorkflowWritten
            ) => {
              onWorkflowWritten("run-rad-commands.yml");
              if (laterFailure) throw new Error("provider publication failed");
            },
            sleep: recorder.sleep
          })
        );

        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true
        });
        expect(gh.calls).toHaveLength(2);
        expect(gh.calls[1].args).toEqual(gh.calls[0].args);
        expect(recorder.calls).toEqual([3000, 2000]);
        if (laterFailure) {
          expect(
            logs.some((log) => log.includes("provider publication failed"))
          ).toBe(true);
        }
      }
    );

    it("does not wait when only the provider workflow was published", async () => {
      const { input } = request();
      const gh = recordingGh();
      const recorder = sleepRecorder();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ensureDeployWorkflowsOnBranch: async (
            _repo,
            _branch,
            _environment,
            _log,
            onWorkflowWritten
          ) => {
            onWorkflowWritten("run-rad-commands-azure.yml");
          },
          sleep: recorder.sleep
        })
      );

      expect(await service.prepareAndDispatch(input)).toMatchObject({
        dispatched: true
      });
      expect(gh.calls).toHaveLength(1);
      expect(recorder.calls).toEqual([]);
    });

    it("does not retry or claim retries after a timed-out dispatch", async () => {
      const { input, state } = request();
      const gh = recordingGh([
        {
          code: 1,
          stderr: "HTTP 404: workflow not found",
          stdout: "",
          timedOut: true
        }
      ]);
      const recorder = sleepRecorder();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ensureWorkflowsCurrent: async () => ({
            created: [".github/workflows/run-rad-commands.yml"],
            updated: []
          }),
          sleep: recorder.sleep
        })
      );

      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(gh.calls).toHaveLength(1);
      expect(recorder.calls).toEqual([3000]);
      expect(state.deployError).not.toContain("already waited and retried");
    });

    it.each(["created", "updated"] as const)(
      "waits for a dispatcher %s by synchronization, then retries a not-found dispatch",
      async (change) => {
        const { input } = request();
        const gh = recordingGh([
          {
            code: 1,
            stderr:
              "HTTP 404: workflow run-rad-commands.yml not found on the default branch",
            stdout: ""
          },
          OK
        ]);
        const recorder = sleepRecorder();
        const service = createDeployDispatchService(
          dependencies({
            ...gh,
            ensureWorkflowsCurrent: () =>
              Promise.resolve({
                created:
                  change === "created" ?
                    [".github/workflows/run-rad-commands.yml"]
                  : [],
                updated:
                  change === "updated" ?
                    [".github/workflows/run-rad-commands.yml"]
                  : [],
                failed: []
              }),
            sleep: recorder.sleep
          })
        );

        expect(await service.prepareAndDispatch(input)).toMatchObject({
          dispatched: true
        });
        expect(gh.calls).toHaveLength(2);
        // The initial 3s registration wait, then the first retry delay; the
        // second attempt succeeded so the 5s delay was never reached.
        expect(recorder.calls).toEqual([3000, 2000]);
      }
    );

    it("does not wait or retry a not-found dispatch when the dispatcher was not just authored", async () => {
      const { input, state } = request();
      const gh = recordingGh([
        {
          code: 1,
          stderr:
            "HTTP 404: workflow run-rad-commands.yml not found on the default branch",
          stdout: ""
        }
      ]);
      const recorder = sleepRecorder();
      const service = createDeployDispatchService(
        dependencies({ ...gh, sleep: recorder.sleep })
      );

      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(gh.calls).toHaveLength(1);
      expect(recorder.calls).toEqual([]);
      expect(state.deployError).toContain(
        'Ensure run-rad-commands.yml exists on branch "feat"'
      );
      expect(state.deployError).not.toContain("has not finished registering");
      expect(state.deployError).not.toContain("already waited and retried");
    });

    it("explains the registration delay once the not-found retries are exhausted", async () => {
      const { input, state } = request();
      const notFound = {
        code: 1,
        stderr:
          "HTTP 404: workflow run-rad-commands.yml not found on the default branch",
        stdout: ""
      };
      const gh = recordingGh([notFound, notFound, notFound]);
      const recorder = sleepRecorder();
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ensureWorkflowsCurrent: () =>
            Promise.resolve({
              created: [".github/workflows/run-rad-commands.yml"],
              updated: [],
              failed: []
            }),
          sleep: recorder.sleep
        })
      );

      expect(await service.prepareAndDispatch(input)).toEqual({
        dispatched: false
      });
      expect(gh.calls).toHaveLength(3);
      expect(recorder.calls).toEqual([3000, 2000, 5000]);
      expect(state.deployError).toContain(
        "run-rad-commands.yml was committed to acme/widgets and GitHub may still be registering it"
      );
      expect(state.deployError).toContain("Radius already waited and retried");
    });

    it.each([
      "HTTP 403: Actions are disabled",
      "HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/widgets/actions/workflows/run-rad-commands.yml/dispatches)"
    ])(
      "does not retry a conclusive dispatch permission refusal: %s",
      async (diagnostic) => {
        const { input, state } = request();
        const gh = recordingGh([{ code: 1, stderr: diagnostic, stdout: "" }]);
        const recorder = sleepRecorder();
        const evictions: string[] = [];
        const service = createDeployDispatchService(
          dependencies({
            ...gh,
            readProcessEnv: () => ({ GH_TOKEN: "fixture-actions-read-token" }),
            invalidateDeployListCache: (repo) => evictions.push(repo),
            ensureWorkflowsCurrent: () =>
              Promise.resolve({
                created: [".github/workflows/run-rad-commands.yml"],
                updated: [],
                failed: []
              }),
            sleep: recorder.sleep
          })
        );

        expect(await service.prepareAndDispatch(input)).toEqual({
          dispatched: false
        });
        expect(gh.calls).toHaveLength(1);
        expect(gh.calls[0].args).toEqual([
          "workflow",
          "run",
          "run-rad-commands.yml",
          "--ref",
          "feat",
          "-f",
          "environment=production",
          "-f",
          "app_file=.radius/app.bicep",
          "-f",
          "correlation_id=dep-execution",
          "-f",
          "expected_provider=aws",
          "--repo",
          "acme/widgets",
          "-f",
          "application=unknown",
          "-f",
          'rad_commands=["rad deploy"]'
        ]);
        expect(gh.calls[0].env).toBeUndefined();
        expect(evictions).toEqual([]);
        // Only the initial registration wait runs; no per-retry delay follows a
        // failure that is not the not-found race.
        expect(recorder.calls).toEqual([3000]);
        expect(state.deployStatus).toBe("failed");
        expect(state.deployError).toContain(diagnostic);
        expect(state.deployError).not.toContain("auth refresh");
      }
    );
  });
});

// The dispatcher picks Azure first, and repository variables show through to
// the environment's jobs. Runs the real run-rad-commands.yml detect step with
// the inputs a deploy dispatches.
describe.skipIf(process.platform === "win32")(
  "deploy dispatch through the real dispatcher's provider detection",
  () => {
    async function selectedProvider(
      args: readonly string[],
      vars: { AZURE_CLIENT_ID: string; AWS_ROLE_ARN: string }
    ): Promise<string | null> {
      const dispatcher = await readFile(
        new URL(
          "../../../.github/extension/run-rad-commands.yml",
          import.meta.url
        ),
        "utf8"
      );
      const script: string = parse(dispatcher).jobs.detect.steps[0].run;
      const directory = await mkdtemp(join(tmpdir(), "radius-deploy-"));
      try {
        await writeFile(join(directory, "output"), "");
        const run = spawnSync("bash", ["-c", script], {
          cwd: directory,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            EXPECTED_PROVIDER:
              args
                .find((arg) => arg.startsWith("expected_provider="))
                ?.slice("expected_provider=".length) ?? "",
            ...vars,
            GITHUB_OUTPUT: "output"
          }
        });
        if (run.status !== 0) return null;
        const output = await readFile(join(directory, "output"), "utf8");
        return /^provider=(\w+)$/mu.exec(output)?.[1] ?? null;
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }

    async function dispatchedArgs(provider: string): Promise<string[]> {
      const { input } = request();
      input.provider = provider;
      const gh = recordingGh();
      const verified: string[] = [];
      const service = createDeployDispatchService(
        dependencies({
          ...gh,
          ...(provider === "azure" ? azurePreflight() : {}),
          verifyAppFileInput: (_repo, _branch, _environment, checked) => {
            verified.push(checked);
            return Promise.resolve({ parameterSecrets: true });
          }
        })
      );
      expect(await service.prepareAndDispatch(input)).toMatchObject({
        dispatched: true
      });
      // The dispatcher is checked for the input this provider sends.
      expect(verified).toEqual([provider]);
      const dispatch = gh.calls.find((call) => call.args[1] === "run");
      if (!dispatch) throw new Error("No deploy was dispatched.");
      return dispatch.args;
    }

    const AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/radius-deploy";

    it.each([
      ["AWS", "aws", { AZURE_CLIENT_ID: "", AWS_ROLE_ARN }, "aws"],
      [
        "AWS in a repository with AZURE_CLIENT_ID",
        "aws",
        { AZURE_CLIENT_ID: "repo-level", AWS_ROLE_ARN },
        null
      ],
      [
        "AWS that lost AWS_ROLE_ARN",
        "aws",
        { AZURE_CLIENT_ID: "", AWS_ROLE_ARN: "" },
        null
      ],
      [
        "Azure",
        "azure",
        { AZURE_CLIENT_ID: "client", AWS_ROLE_ARN: "" },
        "azure"
      ],
      [
        "Azure in a repository with AWS_ROLE_ARN",
        "azure",
        { AZURE_CLIENT_ID: "client", AWS_ROLE_ARN },
        "azure"
      ]
    ] as const)(
      "deploys %s to the right provider job or stops",
      async (_label, provider, vars, expected) => {
        const args = await dispatchedArgs(provider);
        expect(await selectedProvider(args, vars)).toBe(expected);
      }
    );
  }
);
