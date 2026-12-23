import { describe, expect, it } from "vitest";
import {
  runSetupCoordinator,
  type SetupCoordinatorOperation,
  type SetupCoordinatorPorts,
  type SetupCoordinatorTarget
} from "./setup-coordinator.js";
import { runAzureSetup } from "./setup-azure.js";
import { configureSetupEnvironment } from "./setup-environment.js";
import { ensureGitHubEnvironment } from "./setup-github-environment.js";
import { ProviderMutationRecoveryError } from "./setup-recovery-error.js";
import { setupEnvironmentHarness } from "../test/support/setup-environment.js";
import {
  azurePorts,
  existingIdentityAz,
  request as azureRequest
} from "../test/support/azure-setup.js";

const ROLE_ARN = "arn:aws:iam::111111111111:role/radius-deploy";
const GCP_PROVIDER =
  "projects/123456789012/locations/global/workloadIdentityPools/radius-github/providers/github";
const BOUNDARY_ARN =
  "arn:aws:iam::111111111111:policy/radius/apps/42/dev/radius-app-boundary-42-dev";
const SUBJECTS = [
  "repo:owner/repo:environment:dev",
  "repository_owner_id:1:repository_id:2:environment:dev"
];

function harness(overrides: Partial<SetupCoordinatorPorts> = {}) {
  const target: SetupCoordinatorTarget = {
    operationId: "op_setup",
    repo: "owner/repo",
    environment: "dev",
    provider: "azure"
  };
  const operation: SetupCoordinatorOperation = {
    state: "running",
    context: {},
    request: {
      needsAzureCredentials: true,
      azure: azureRequest,
      environment: {}
    }
  };
  const transcript: unknown[] = [];
  const mutations: Array<{ mutationId: string; kind: string }> = [];
  const ports: SetupCoordinatorPorts = {
    operation: () => operation,
    currentOperation: () => operation,
    unresolved: () => mutations,
    preflightRepository: async () => true,
    preflightPackages: async () => true,
    stopBoundary: async (boundary) => {
      transcript.push(["stop", boundary]);
      return true;
    },
    readEnsuredEnvironment: () => null,
    ensureEnvironment: (beforeCreate) =>
      ensureGitHubEnvironment({
        repo: target.repo,
        requestedName: target.environment,
        beforeCreate,
        now: () => 100,
        sleep: async () => {
          throw new Error("Unexpected retry");
        },
        readGitHubJson: async () => ({
          ok: true,
          json: { name: target.environment, id: 17 }
        }),
        runGh: async () => {
          throw new Error("Existing environment must not be written");
        }
      }),
    setCanonicalEnvironment: (name) => {
      operation.context = { ...operation.context, canonicalEnvironment: name };
    },
    recordEnvironment: (patch) => {
      transcript.push(["record", patch]);
    },
    promoteCreatedEnvironment: () => false,
    report: (event) => {
      transcript.push(["event", event]);
    },
    checkpoint: async () => {
      transcript.push(["checkpoint"]);
      return true;
    },
    finalizeFailure: async (failure) => {
      transcript.push(["failure", failure]);
    },
    reconcileFailure: async (_mutation, error) => {
      throw error;
    },
    authorizeAzure: async (request) => {
      transcript.push(["azure", request]);
      return { kind: "completed", clientId: "selected-client" };
    },
    authorizeAws: async (request) => {
      transcript.push(["aws", request]);
      return {
        kind: "completed",
        roleArn: ROLE_ARN,
        trustSubjects: SUBJECTS,
        appBoundaryArn: BOUNDARY_ARN
      };
    },
    releaseAws: async () => {
      transcript.push(["release-aws"]);
    },
    authorizeGcp: async (request) => {
      transcript.push(["gcp", request]);
      return { kind: "completed", workloadIdentityProvider: GCP_PROVIDER };
    },
    configureEnvironment: async (request) => {
      transcript.push(["configure", request]);
      return { kind: "completed" };
    },
    raiseReconciling: (_stage, message) => {
      throw new ProviderMutationRecoveryError(
        String(message),
        "provider-mutation-outcome-unknown"
      );
    },
    ...overrides
  };
  return { target, operation, transcript, mutations, ports };
}

describe("runSetupCoordinator", () => {
  it.each(["azure_application.create", "github_environment_variable.put"])(
    "preserves interruption without counting a failed reread of %s",
    async (kind) => {
      const interruption = new ProviderMutationRecoveryError(
        "Runtime stopped",
        "setup-execution-interrupted"
      );
      const test = harness({
        reconcileFailure: async () => {
          throw new Error("No provider read occurred");
        },
        authorizeAzure: async () => {
          throw interruption;
        },
        configureEnvironment: async () => {
          throw interruption;
        }
      });
      test.mutations.push({ mutationId: "pending", kind });
      await expect(runSetupCoordinator(test.target, test.ports)).rejects.toBe(
        interruption
      );
    }
  );

  it.each(["azure_application.create", "github_environment_variable.put"])(
    "still accounts for genuine read failure while reconciling %s",
    async (kind) => {
      const failure = new Error("Provider read failed");
      const reported = new ProviderMutationRecoveryError(
        "Recovery remains unresolved",
        "provider-mutation-outcome-unknown"
      );
      const calls: unknown[] = [];
      const test = harness({
        reconcileFailure: async (mutationId, error) => {
          calls.push([mutationId, error]);
          throw reported;
        },
        authorizeAzure: async () => {
          throw failure;
        },
        configureEnvironment: async () => {
          throw failure;
        }
      });
      test.mutations.push({ mutationId: "pending", kind });
      await expect(runSetupCoordinator(test.target, test.ports)).rejects.toBe(
        reported
      );
      expect(calls).toEqual([["pending", failure]]);
    }
  );

  it("stops after the canonical environment checkpoint without invoking a provider", async () => {
    const test = harness({
      stopBoundary: async (boundary) => boundary !== "after-github-environment"
    });
    expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
      shouldMonitor: false
    });
    expect(test.transcript.at(-1)).toEqual(["checkpoint"]);
  });

  it("never releases an AWS lock for an Azure setup", async () => {
    const test = harness();
    await runSetupCoordinator(test.target, test.ports);
    expect(test.transcript).toContainEqual(
      expect.arrayContaining(["configure"])
    );
    expect(test.transcript).not.toContainEqual(["release-aws"]);
  });

  it("uses the saved resume request only when the original request is undefined", async () => {
    const test = harness();
    test.operation.resumeRequest = {
      needsAzureCredentials: false,
      environment: { clientId: "resume-client" }
    };
    test.operation.request = undefined;
    expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
      shouldMonitor: true
    });
    expect(test.transcript).toContainEqual([
      "configure",
      { ...test.target, operationEnvironment: "dev", clientId: "resume-client" }
    ]);
  });

  it.each(["azure", "aws"])(
    "composes the shared %s setup entry points against one live record without HTTP",
    async (provider) => {
      const test = harness();
      test.target.provider = provider;
      const environment = setupEnvironmentHarness();
      const azure = azurePorts(existingIdentityAz);
      azure.application.operationId = test.target.operationId;
      azure.credentials.operationId = test.target.operationId;
      azure.application.recovery = environment.ports.recovery;
      azure.credentials.recovery = environment.ports.recovery;
      environment.ports.azureCredential = () => test.operation.context ?? {};
      test.ports.unresolved = () => environment.ports.recovery.unresolved();
      test.ports.authorizeAzure = async (forwarded) => {
        const result = await runAzureSetup(
          {
            request: {
              ...azureRequest,
              repo: forwarded.repo,
              environment: forwarded.environment,
              operationEnvironment: forwarded.operationEnvironment
            },
            serviceManagementReference: "",
            continuation: null
          },
          {
            ...azure,
            identityProgress: (event) =>
              test.transcript.push(["identity", event]),
            finalizeIdentityFailure: async (failure) => {
              throw new Error(`Unexpected identity failure: ${failure.kind}`);
            },
            prepareContinuation: (resolved) => {
              test.operation.context = {
                ...test.operation.context,
                tenantId: resolved.tenantId,
                subscriptionId: resolved.subscriptionId
              };
            }
          }
        );
        if (result.kind !== "completed") {
          throw new Error(`Unexpected Azure result: ${result.kind}`);
        }
        test.operation.context = {
          ...test.operation.context,
          clientId: result.application.clientId
        };
        return { kind: "completed", clientId: result.application.clientId };
      };
      test.ports.configureEnvironment = async (forwarded) => {
        const result = await configureSetupEnvironment(
          {
            ...environment.input,
            operationId: forwarded.operationId,
            targetRepo: forwarded.repo,
            envName: forwarded.environment,
            provider,
            data: {
              clientId: forwarded.clientId,
              roleArn: forwarded.roleArn === undefined ? undefined : "role"
            }
          },
          environment.ports
        );
        expect(result.kind).toBe("configured");
        return { kind: "completed" };
      };
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: true
      });
      expect(
        environment.mutations.every((entry) => entry.status === "confirmed")
      ).toBe(true);
      expect(environment.transcript).toContainEqual([
        "variable",
        provider === "azure" ? "AZURE_CLIENT_ID" : "AWS_ROLE_ARN",
        provider === "azure" ? azureRequest.requestedClientId : "role"
      ]);
      expect(test.operation.context?.canonicalEnvironment).toBe("dev");
      expect(azure.events.length > 0).toBe(provider === "azure");
      expect(environment.transcript).not.toContain("deploy");
    }
  );

  it.each(["input_required", "failed"])(
    "re-reads the registry after Azure changes the live operation to %s",
    async (state) => {
      const test = harness();
      test.ports.authorizeAzure = async () => {
        test.operation.state = state;
        test.operation.endedAt = state === "failed" ? "finished" : undefined;
        return { kind: "completed" };
      };
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "configure"
        )
      ).toBe(false);
    }
  );

  it("uses a client id written to live context by Azure when its result has no id", async () => {
    const test = harness();
    test.ports.authorizeAzure = async () => {
      test.operation.context = { clientId: "live-client" };
      return { kind: "completed" };
    };
    await runSetupCoordinator(test.target, test.ports);
    expect(test.transcript).toContainEqual([
      "configure",
      {
        ...test.target,
        operationEnvironment: "dev",
        clientId: "live-client"
      }
    ]);
  });

  it("does not reconcile an already settled mutation when a later transport fails", async () => {
    const test = harness();
    test.mutations.push({ mutationId: "pending", kind: "azure_app.create" });
    const failure = new Error("connection failed");
    test.ports.authorizeAzure = async () => {
      test.mutations.length = 0;
      throw failure;
    };
    test.ports.reconcileFailure = async () => {
      throw new Error("Already-settled journal must not be counted again");
    };
    await expect(runSetupCoordinator(test.target, test.ports)).rejects.toBe(
      failure
    );
  });

  it("does not count a reconciling result as another failed provider read", async () => {
    const test = harness();
    test.mutations.push({ mutationId: "pending", kind: "azure_app.create" });
    test.ports.authorizeAzure = async () => ({
      kind: "reconciling",
      message: "read already recorded"
    });
    test.ports.reconcileFailure = async () => {
      throw new Error("The reconciling result must not be recounted");
    };
    await expect(
      runSetupCoordinator(test.target, test.ports)
    ).rejects.toMatchObject({
      code: "provider-mutation-outcome-unknown",
      message: "read already recorded"
    });
  });

  describe("AWS", () => {
    function awsHarness(overrides: Partial<SetupCoordinatorPorts> = {}) {
      const test = harness(overrides);
      test.target.provider = "aws";
      test.operation.request = {
        environment: { accountId: "111111111111", cluster: "dev-cluster" }
      };
      return test;
    }

    it("authorizes the deploy identity before configuring the environment with its role", async () => {
      const test = awsHarness();
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: true
      });
      const stages = test.transcript.filter(
        (entry) =>
          Array.isArray(entry) &&
          (entry[0] === "aws" || entry[0] === "configure")
      );
      expect(stages).toEqual([
        [
          "aws",
          {
            accountId: "111111111111",
            cluster: "dev-cluster",
            repo: "owner/repo",
            environment: "dev",
            reused: true
          }
        ],
        [
          "configure",
          {
            accountId: "111111111111",
            cluster: "dev-cluster",
            ...test.target,
            operationEnvironment: "dev",
            roleArn: ROLE_ARN,
            trustSubjects: SUBJECTS,
            appBoundaryArn: BOUNDARY_ARN,
            clientId: ""
          }
        ]
      ]);
    });

    it("holds the deploy identity lock until the environment is configured", async () => {
      const test = awsHarness();
      await runSetupCoordinator(test.target, test.ports);
      const order = test.transcript
        .filter(
          (entry) =>
            Array.isArray(entry) &&
            ["aws", "configure", "release-aws"].includes(String(entry[0]))
        )
        .map((entry) => (entry as unknown[])[0]);
      expect(order).toEqual(["aws", "configure", "release-aws"]);
    });

    it.each([
      [
        "AWS authorization fails",
        { authorizeAws: async () => ({ kind: "failed" as const, error: "x" }) }
      ],
      [
        "AWS setup is paused",
        { authorizeAws: async () => ({ kind: "stopped" as const }) }
      ],
      [
        "the stop boundary declines after an AWS failure",
        {
          authorizeAws: async () => ({ kind: "failed" as const, error: "x" }),
          stopBoundary: async (boundary: string) =>
            boundary !== "before-setup-failure-cleanup"
        }
      ]
    ])("releases the lock when %s", async (_label, overrides) => {
      const test = awsHarness(overrides);
      await runSetupCoordinator(test.target, test.ports);
      expect(test.transcript.at(-1)).toEqual(["release-aws"]);
      expect(
        test.transcript.filter(
          (entry) => Array.isArray(entry) && entry[0] === "release-aws"
        )
      ).toHaveLength(1);
    });

    it("releases the lock when configuring the environment throws", async () => {
      const test = awsHarness({
        configureEnvironment: async () => {
          throw new Error("GitHub is down");
        }
      });
      await expect(
        runSetupCoordinator(test.target, test.ports)
      ).rejects.toThrow("GitHub is down");
      expect(test.transcript.at(-1)).toEqual(["release-aws"]);
    });

    it("releases the lock when configuring the environment is still reconciling", async () => {
      const test = awsHarness({
        configureEnvironment: async () => ({
          kind: "reconciling",
          message: "A variable write is unconfirmed."
        })
      });
      await expect(
        runSetupCoordinator(test.target, test.ports)
      ).rejects.toThrow("A variable write is unconfirmed.");
      expect(test.transcript.at(-1)).toEqual(["release-aws"]);
    });

    it("marks a newly created GitHub environment as not reused", async () => {
      const test = awsHarness({
        ensureEnvironment: async () => ({
          name: "dev",
          state: "created",
          providerId: "17"
        })
      });
      await runSetupCoordinator(test.target, test.ports);
      expect(test.transcript).toContainEqual([
        "aws",
        expect.objectContaining({ reused: false })
      ]);
    });

    it("finalizes an AWS authorization failure without configuring the environment", async () => {
      const error = { status: 409, message: "conflict", code: "conflict" };
      const test = awsHarness({
        authorizeAws: async () => ({ kind: "failed", error })
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(test.transcript.slice(-3)).toEqual([
        ["stop", "before-setup-failure-cleanup"],
        ["failure", { kind: "aws-authorization", error }],
        ["release-aws"]
      ]);
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "configure"
        )
      ).toBe(false);
    });

    it("honors a pause from AWS setup without configuring the environment", async () => {
      const test = awsHarness({
        authorizeAws: async () => ({ kind: "stopped" }),
        stopBoundary: async (boundary) => {
          test.transcript.push(["stop", boundary]);
          return boundary !== "after-aws-deploy-identity";
        }
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(test.transcript.slice(-2)).toEqual([
        ["stop", "after-aws-deploy-identity"],
        ["release-aws"]
      ]);
      expect(
        test.transcript.some(
          (entry) =>
            Array.isArray(entry) &&
            (entry[0] === "configure" || entry[0] === "failure")
        )
      ).toBe(false);
    });

    it("fails rather than configures when a paused AWS setup is not stopped", async () => {
      const test = awsHarness({
        authorizeAws: async () => ({ kind: "stopped" })
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(test.transcript.at(-2)).toEqual([
        "failure",
        {
          kind: "aws-authorization",
          error: expect.objectContaining({ code: "aws-setup-interrupted" })
        }
      ]);
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "configure"
        )
      ).toBe(false);
    });

    it("stops without finalizing when the stop boundary declines after an AWS failure", async () => {
      const test = awsHarness({
        authorizeAws: async () => ({ kind: "failed", error: "denied" }),
        stopBoundary: async (boundary) =>
          boundary !== "before-setup-failure-cleanup"
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "failure"
        )
      ).toBe(false);
    });

    it("authorizes again under the lock before reconciling a GitHub write", async () => {
      const test = awsHarness({
        readEnsuredEnvironment: (name) => ({
          name,
          state: "created",
          providerId: "17"
        })
      });
      test.mutations.push({
        mutationId: "pending",
        kind: "github_environment_variable.put"
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: true
      });
      const order = test.transcript
        .filter(
          (entry) =>
            Array.isArray(entry) &&
            ["aws", "configure", "release-aws"].includes(String(entry[0]))
        )
        .map((entry) => (entry as unknown[])[0]);
      expect(order).toEqual(["aws", "configure", "release-aws"]);
      expect(test.transcript).toContainEqual([
        "aws",
        expect.objectContaining({ reused: false })
      ]);
      expect(test.transcript).toContainEqual([
        "configure",
        expect.objectContaining({
          roleArn: ROLE_ARN,
          trustSubjects: SUBJECTS,
          appBoundaryArn: BOUNDARY_ARN
        })
      ]);
    });

    it("does not configure a reconciling setup whose AWS authorization fails", async () => {
      const error = { status: 409, message: "busy", code: "aws-lock-busy" };
      const test = awsHarness({
        authorizeAws: async () => ({ kind: "failed", error }),
        readEnsuredEnvironment: (name) => ({
          name,
          state: "created",
          providerId: "17"
        })
      });
      test.mutations.push({
        mutationId: "pending",
        kind: "github_environment_variable.put"
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(test.transcript.slice(-2)).toEqual([
        ["failure", { kind: "aws-authorization", error }],
        ["release-aws"]
      ]);
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "configure"
        )
      ).toBe(false);
    });

    it("configures an Azure setup without AWS fields from a stale context", async () => {
      const test = harness();
      test.operation.context = {
        awsRoleArn: ROLE_ARN,
        awsTrustSubjects: SUBJECTS
      };
      await runSetupCoordinator(test.target, test.ports);
      const configure = test.transcript.find(
        (entry) => Array.isArray(entry) && entry[0] === "configure"
      );
      expect(Array.isArray(configure) && configure[1]).not.toHaveProperty(
        "roleArn"
      );
      expect(Array.isArray(configure) && configure[1]).not.toHaveProperty(
        "trustSubjects"
      );
      expect(
        Array.isArray(configure) && configure[1].appBoundaryArn
      ).toBeUndefined();
    });
  });

  describe("GCP", () => {
    function gcpHarness(overrides: Partial<SetupCoordinatorPorts> = {}) {
      const test = harness(overrides);
      test.target.provider = "gcp";
      test.operation.request = {
        environment: { projectId: "contoso-dev", namespace: "demo" }
      };
      return test;
    }

    it("trusts the deploys in GCP before configuring the environment with the provider", async () => {
      const test = gcpHarness();
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: true
      });
      const stages = test.transcript.filter(
        (entry) =>
          Array.isArray(entry) &&
          ["gcp", "aws", "release-aws", "configure"].includes(String(entry[0]))
      );
      expect(stages).toEqual([
        [
          "gcp",
          {
            projectId: "contoso-dev",
            namespace: "demo",
            repo: "owner/repo",
            environment: "dev"
          }
        ],
        [
          "configure",
          {
            projectId: "contoso-dev",
            namespace: "demo",
            ...test.target,
            operationEnvironment: "dev",
            appBoundaryArn: undefined,
            workloadIdentityProvider: GCP_PROVIDER,
            clientId: ""
          }
        ]
      ]);
    });

    it("configures the environment with the grants GCP setup recorded", async () => {
      const test = gcpHarness({
        authorizeGcp: async () => ({
          kind: "completed",
          workloadIdentityProvider: GCP_PROVIDER,
          gcpAccess: '{"version":1,"projectBindings":[]}',
          gkeRbacUser: "principal://user"
        })
      });
      await runSetupCoordinator(test.target, test.ports);
      const configured = test.transcript.find(
        (entry): entry is unknown[] =>
          Array.isArray(entry) && entry[0] === "configure"
      );
      expect(configured?.[1]).toMatchObject({
        workloadIdentityProvider: GCP_PROVIDER,
        gcpAccess: '{"version":1,"projectBindings":[]}',
        gkeRbacUser: "principal://user"
      });
    });

    it("finalizes a GCP authorization failure without configuring the environment", async () => {
      const test = gcpHarness({
        authorizeGcp: async () => ({ kind: "failed", error: "denied" })
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(test.transcript).toContainEqual([
        "failure",
        { kind: "gcp-authorization", error: "denied" }
      ]);
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "configure"
        )
      ).toBe(false);
    });

    it("stops without finalizing when the stop boundary declines after a GCP failure", async () => {
      const test = gcpHarness({
        authorizeGcp: async () => ({ kind: "failed", error: "denied" }),
        stopBoundary: async (boundary) =>
          boundary !== "before-setup-failure-cleanup"
      });
      expect(await runSetupCoordinator(test.target, test.ports)).toEqual({
        shouldMonitor: false
      });
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "failure"
        )
      ).toBe(false);
    });

    it("never asks GCP for an Azure setup", async () => {
      const test = harness();
      await runSetupCoordinator(test.target, test.ports);
      expect(
        test.transcript.some(
          (entry) => Array.isArray(entry) && entry[0] === "gcp"
        )
      ).toBe(false);
    });
  });
});
