import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeploymentMutationClaims } from "@radius-project/adapter-shared";
import { expect, it, vi } from "vitest";
import { createProductionApplicationDeleteRecovery } from "./production-application-delete.js";

it.each(
  process.platform === "win32" ? ["USERPROFILE"] : ["USERPROFILE", "HOME"]
)(
  "blocks a deployment on a pending delete in the production store under %s",
  async (homeVariable) => {
    const profile = mkdtempSync(join(tmpdir(), "radius-production-delete-"));
    vi.stubEnv("USERPROFILE", undefined);
    vi.stubEnv(homeVariable, profile);
    try {
      const target = {
        host: "github.com",
        repo: "octo/todo",
        repositoryId: 7,
        environment: "preview"
      };
      const existingStore = createDeploymentMutationClaims(
        join(profile, ".copilot", "radius", "deployment-claims")
      );
      const prepared = existingStore.prepareDelete(target);
      if (!prepared) throw new Error("Could not prepare the fixture claim.");
      let claim;
      try {
        claim = prepared.recordSend({
          environment: target.environment,
          application: "checkout",
          deploymentId: "9",
          sourceRunId: 3,
          sourceRunAttempt: 1,
          provider: "azure",
          workflowId: 11,
          ref: "refs/tags/release",
          commit: "a".repeat(40),
          correlationId: "dep-one",
          dispatchedAt: Date.now(),
          account: "operator",
          accountId: 17
        });
      } finally {
        prepared.close();
      }
      const github: Parameters<
        ReturnType<
          typeof createProductionApplicationDeleteRecovery
        >["reserveMutation"]
      >[1] = {
        async verifyIdentity() {},
        async file() {
          throw new Error("Unexpected workflow file read.");
        },
        async read(request) {
          if (request === `/repos/${target.repo}`)
            return {
              id: target.repositoryId,
              full_name: target.repo,
              default_branch: "main"
            };
          if (
            request.startsWith(
              `/repos/${target.repo}/actions/workflows/11/runs?`
            )
          )
            return { total_count: 0, workflow_runs: [] };
          throw new Error(`Unexpected GitHub read: ${request}`);
        }
      };
      const recovery = createProductionApplicationDeleteRecovery();
      await expect(
        recovery.reserveMutation(target, github)
      ).resolves.toBeNull();

      existingStore.releaseRejected(claim);
      const release = await recovery.reserveMutation(target, github);
      try {
        expect(release).toBeTypeOf("function");
      } finally {
        release?.();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(profile, { recursive: true, force: true });
    }
  }
);
