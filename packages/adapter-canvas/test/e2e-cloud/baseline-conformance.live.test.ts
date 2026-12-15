// The conformance check against the real fixture repository.
//
// Opt-in, following the structure of the existing `.live.test.ts` files: it is
// collected on every run but skipped unless explicitly enabled. Unlike those
// files, this check is deliberately gated on `RADIUS_CLOUD_E2E` and is not run
// by `live-tests.yml`, because it needs the provisioned fixture repository, not
// only a live CLI. Provisioning placeholders keep the normal suite skipped too.
//
// The compile port is the product's own `buildGraphViaRad` rather than a second
// Bicep invocation, so a baseline this check accepts is one the product can
// actually compile, resolved against the same managed `rad` and the same Radius
// extension reference.
import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { buildGraphViaRad } from "@radius-project/adapter-shared";
import {
  assertBaselineConformance,
  compileBaselineWorkspace
} from "./support/baseline-conformance.js";
import {
  createNodeCloudFixturePorts,
  expectSuccess,
  type CloudCommandPort
} from "./support/cloud-command-port.js";
import {
  describeUnprovisionedFixtureRepository,
  FIXTURE_AWS_RECIPES_BASELINE_SHA,
  FIXTURE_RADIUS_DIRECTORY,
  isFixtureRepositoryProvisioned
} from "./support/fixture-repository.js";
import { prepareCloudRun, runGhSync } from "./support/github-sign-in.js";

const ENABLED =
  !!process.env.RADIUS_CLOUD_E2E && isFixtureRepositoryProvisioned();
// The pinned commits, or a developer's own copy and its commits. A local run
// against a copy signs in here, as the Playwright journey does, before any gh
// call reads the token.
const cloudRun = prepareCloudRun(runGhSync);
const FIXTURE = cloudRun.fixture;
// A developer's copy serves every AWS profile from its own AWS baseline, so
// only the shared fixture has a recipes baseline to check. The failed-deploy
// models must compile too: the failure they test is Kubernetes', not Bicep's.
const PINNED_COMMITS: ReadonlyArray<readonly [string, string]> = [
  ["Azure baseline", FIXTURE.baselineSha],
  ["AWS baseline", FIXTURE.awsBaselineSha],
  ["AWS failed deploy", FIXTURE.awsFailedDeploySha],
  ["AWS fixed deploy", FIXTURE.awsFixedDeploySha],
  ...(FIXTURE.overridden ?
    []
  : [["AWS recipes baseline", FIXTURE_AWS_RECIPES_BASELINE_SHA] as const])
];

async function listBaselineFiles(
  commands: CloudCommandPort,
  workspacePath: string,
  sha: string
): Promise<string[]> {
  const paths = expectSuccess(
    await commands.runGit(
      ["ls-tree", "-r", "--name-only", "HEAD", "--", FIXTURE_RADIUS_DIRECTORY],
      workspacePath
    ),
    `git ls-tree of ${FIXTURE.repository}@${sha}`
  )
    .stdout.split(/\r?\n/)
    .filter(Boolean);
  const prefix = `${FIXTURE_RADIUS_DIRECTORY}/`;
  return paths
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

describe.skipIf(!ENABLED)(`pinned commits of ${FIXTURE.repository}`, () => {
  it.each(PINNED_COMMITS)(
    "%s %s carries every required staged file and still compiles",
    async (_label, sha) => {
      if (cloudRun.failure) throw new Error(cloudRun.failure);
      const ports = createNodeCloudFixturePorts();
      const workspacePath = await ports.makeWorkspaceDir(
        "radtest-canvas-conformance"
      );
      let failure: unknown;
      try {
        expectSuccess(
          await ports.commands.runGh([
            "repo",
            "clone",
            FIXTURE.repository,
            workspacePath
          ]),
          `gh repo clone ${FIXTURE.repository}`
        );
        expectSuccess(
          await ports.commands.runGit(["reset", "--hard", sha], workspacePath),
          `git reset --hard ${sha}`
        );

        const result = await assertBaselineConformance({
          listBaselineFiles: () =>
            listBaselineFiles(ports.commands, workspacePath, sha),
          compileBaseline: () =>
            compileBaselineWorkspace(workspacePath, FIXTURE_RADIUS_DIRECTORY, {
              readTextFile: (file) => fs.readFile(file, "utf8"),
              buildGraph: buildGraphViaRad
            })
        });
        expect(result.ok).toBe(true);
      } catch (error) {
        failure = error;
      }

      try {
        await ports.removeDir(workspacePath);
      } catch (cleanupError) {
        if (failure)
          throw new AggregateError(
            [failure, cleanupError],
            `Baseline conformance and cleanup both failed for ${workspacePath}.`,
            { cause: cleanupError }
          );
        throw new Error(
          `Baseline conformance failed to remove ${workspacePath}: ${
            cleanupError instanceof Error ?
              cleanupError.message
            : String(cleanupError)
          }`,
          { cause: cleanupError }
        );
      }
      if (failure) throw failure;
    },
    300_000
  );
});

// Always runs, credentials or not: the guard that keeps a placeholder from
// masquerading as a passing cloud check is itself worth a test.
describe("live conformance gating", () => {
  it("stays disabled until the fixture repository is provisioned", () => {
    if (isFixtureRepositoryProvisioned()) {
      expect(describeUnprovisionedFixtureRepository()).toBe(
        "The fixture repository is provisioned."
      );
      return;
    }
    expect(ENABLED).toBe(false);
    expect(describeUnprovisionedFixtureRepository()).toContain(
      "not provisioned yet"
    );
  });
});
