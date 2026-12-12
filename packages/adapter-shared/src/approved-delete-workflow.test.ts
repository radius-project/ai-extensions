import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const env = {
  APPROVED_DEPLOYMENT_ID: "42",
  APPROVED_RUN_ID: "7",
  APPROVED_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "8",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: "octo/todo",
  TARGET_ENVIRONMENT: "dev"
};
const {
  verifyApprovedDeployment,
  readDeleteProofArchive
}: {
  verifyApprovedDeployment(
    environment: NodeJS.ProcessEnv,
    read: (path: string) => Promise<unknown>,
    downloadProof?: (path: string) => Promise<string>
  ): Promise<void>;
  readDeleteProofArchive(bytes: Buffer): Promise<string>;
} = createRequire(import.meta.url)(
  "../../../.github/extension/actions/validate-deployment-identity/approved-deployment.mjs"
);
const row = (id: number) => ({
  id,
  node_id: `deployment-${id}`,
  environment: "dev"
});

describe("application delete preflight in the provider workflow", () => {
  it.each([
    "unchanged",
    "intervening deployment",
    "unlinked own record",
    "wrong approved run",
    "changed reread",
    "rerun",
    "approved run queued",
    "approved run rerun",
    "valid force",
    "valid cleanup inventory force",
    "expired artifact",
    "missing artifact",
    "duplicate artifact",
    "changed artifact ID",
    "changed bytes",
    "non-conflict proof",
    "malformed proof",
    "expired during read",
    "status changed during read",
    "original rerun"
  ] as const)("handles %s before allowing cloud work", async (scenario) => {
    let historyReads = 0;
    let proofReads = 0;
    let statusReads = 0;
    const forced = [
      "valid force",
      "valid cleanup inventory force",
      "expired artifact",
      "missing artifact",
      "duplicate artifact",
      "changed artifact ID",
      "changed bytes",
      "non-conflict proof",
      "malformed proof",
      "expired during read",
      "status changed during read",
      "original rerun"
    ].includes(scenario);
    const source =
      scenario === "malformed proof" ? "{" : (
        JSON.stringify({
          resourceType: "application",
          name: "todo",
          outcome: "failed",
          output:
            scenario === "non-conflict proof" ? "Another failure"
            : scenario === "valid cleanup inventory force" ?
              'Code: RecipeCleanupInventoryUnavailable\ncannot confirm which resources failed deployment "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1" of recipe "default" created'
            : 'in progress state: "Updating"'
        })
      );
    const read = async (path: string) => {
      switch (path) {
        case "/repos/octo/todo/deployments?environment=dev&per_page=10":
          historyReads++;
          return (
              scenario === "intervening deployment" ||
                (scenario === "changed reread" && historyReads === 2)
            ) ?
              [row(100), row(43), row(42)]
            : [row(100), row(42)];
        case "/repos/octo/todo/actions/runs/8":
          return {
            id: 8,
            node_id: "run-8",
            run_attempt: 1,
            event: "workflow_dispatch",
            path: ".github/workflows/delete-application.yml",
            repository: { full_name: "octo/todo" }
          };
        case "/repos/octo/todo/actions/runs/8/attempts/1/jobs?per_page=30":
          return { total_count: 1, jobs: [{ node_id: "check-8" }] };
        case "/repos/octo/todo/actions/runs/7":
          return {
            id: 7,
            run_attempt:
              (
                scenario === "original rerun" ||
                scenario === "approved run rerun"
              ) ?
                2
              : 1,
            event: "workflow_dispatch",
            path:
              forced ?
                ".github/workflows/delete-application.yml"
              : ".github/workflows/run-rad-commands.yml",
            repository: { full_name: "octo/todo" },
            status: scenario === "approved run queued" ? "queued" : "completed",
            conclusion:
              scenario === "approved run queued" ? null
              : forced ? "failure"
              : "success"
          };
        case "/repos/octo/todo/actions/runs/7/artifacts?per_page=100": {
          proofReads++;
          const artifact = {
            id: scenario === "changed artifact ID" ? 10 : 9,
            name: "rad-delete-result",
            expired:
              scenario === "expired artifact" ||
              (scenario === "expired during read" && proofReads === 2),
            workflow_run: { id: 7 }
          };
          const artifacts =
            scenario === "missing artifact" ? []
            : scenario === "duplicate artifact" ?
              [artifact, { ...artifact, id: 10 }]
            : [artifact];
          return { artifacts, total_count: artifacts.length };
        }
        case "/graphql":
          return {
            data: {
              nodes: [
                {
                  id: "check-8",
                  checkSuite: { workflowRun: { id: "run-8" } },
                  deployment: {
                    id:
                      scenario === "unlinked own record" ? "deployment-101" : (
                        "deployment-100"
                      ),
                    environment: "dev"
                  }
                }
              ]
            }
          };
        case "/repos/octo/todo/deployments/42/statuses?per_page=1":
          statusReads++;
          return [
            {
              state:
                (
                  forced &&
                  !(
                    scenario === "status changed during read" &&
                    statusReads === 2
                  )
                ) ?
                  "failure"
                : "success",
              log_url: `https://github.com/octo/todo/actions/runs/${scenario === "wrong approved run" ? 70 : 7}/job/9`
            }
          ];
        default:
          throw new Error(`Unexpected request: ${path}`);
      }
    };
    const result = verifyApprovedDeployment(
      scenario === "rerun" ? { ...env, GITHUB_RUN_ATTEMPT: "2" }
      : forced ?
        {
          ...env,
          DECLARED_APPLICATION: "todo",
          FORCE_DELETE: "true",
          APPROVED_FORCE_PROOF: `9:${createHash("sha256").update(source).digest("hex")}`
        }
      : env,
      read,
      async (path) => {
        expect(path).toBe("/repos/octo/todo/actions/artifacts/9/zip");
        return scenario === "changed bytes" ? `${source} ` : source;
      }
    );
    if (
      scenario === "unchanged" ||
      scenario === "valid force" ||
      scenario === "valid cleanup inventory force"
    ) {
      await expect(result).resolves.toBeUndefined();
      expect(historyReads).toBe(2);
    } else {
      await expect(result).rejects.toThrow("No cloud work was started");
    }
  });

  it.each([
    { ...env, APPROVED_RUN_ATTEMPT: "" },
    { APPROVED_RUN_ATTEMPT: "1" },
    { ...env, FORCE_DELETE: "true" },
    {
      ...env,
      FORCE_DELETE: "false",
      APPROVED_FORCE_PROOF: `9:${"a".repeat(64)}`
    },
    { APPROVED_FORCE_PROOF: `9:${"a".repeat(64)}` }
  ])(
    "rejects incomplete or inconsistent guarded inputs before reading GitHub",
    async (inputs) => {
      await expect(
        verifyApprovedDeployment(inputs, async () => {
          throw new Error("Unapproved input caused a remote read");
        })
      ).rejects.toThrow("No cloud work was started");
    }
  );

  it
    .runIf(process.platform === "linux")
    .each([
      "exact",
      "unexpected entry",
      "invalid ZIP",
      "invalid UTF-8"
    ] as const)(
    "reads the fixed proof entry from an archive: %s",
    async (scenario) => {
      const directory = await mkdtemp(join(tmpdir(), "radius-proof-fixture-"));
      try {
        const file = "rad-delete-result.json";
        const source = '{"output":"conflict"}\n';
        const bytes =
          scenario === "invalid ZIP" ?
            Buffer.from("Not a ZIP")
          : await (async () => {
              await writeFile(
                join(directory, file),
                scenario === "invalid UTF-8" ? Buffer.from([0xff]) : source
              );
              await writeFile(join(directory, "extra.json"), "{}");
              execFileSync(
                "zip",
                [
                  "-q",
                  "proof.zip",
                  file,
                  ...(scenario === "unexpected entry" ? ["extra.json"] : [])
                ],
                { cwd: directory }
              );
              return await readFile(join(directory, "proof.zip"));
            })();
        const read = readDeleteProofArchive(bytes);
        if (scenario === "exact") await expect(read).resolves.toBe(source);
        else await expect(read).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
});
