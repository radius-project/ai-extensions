import { describe, expect, it } from "vitest";
import {
  DELETE_RESULT_ARTIFACT,
  findDeleteResultArtifact,
  evaluateDeleteConflictEvidence,
  evaluateEnvironmentDeleteFailure,
  evaluateForcedDeleteResult
} from "./delete-conflict-evidence.js";

const failed = {
  resourceType: "application",
  name: " Demo ",
  outcome: "failed",
  output: "The target resource is in progress state: Updating."
};

const deployment = (name: string) =>
  `/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/${name}`;

// The text radius-project/radius#13841 returns for the new error code, as `rad`
// prints it.
const inventoryError = (id: string) =>
  `Code: RecipeCleanupInventoryUnavailable\ncannot confirm which resources failed deployment "${id}" of recipe "default" created, so they may still exist. To delete anyway, check for leftover resources by hand, then delete again with force (--force in rad, or force=true on the DELETE request). Cause: deployment inventory can't be recovered: the deployment engine no longer has the deployment (HTTP 204)`;

// The warnings `rad` prints after a forced delete (radius-project/radius#13841).
const skippedWarning = (resource: string, ids: string[]) =>
  `  Warning: ${resource} was deleted, but Radius could not confirm which resources its failed recipe deployments created, so the forced delete skipped them: ${ids.join(", ")}. Check for leftover resources and remove them by hand.`;
const secretWarning = (resource: string, ids: string[]) =>
  `  Warning: managed secret ${resource} was deleted with force while Radius could not confirm which resources some of its failed recipe deployments created, so these may have been skipped: ${ids.join(", ")}. Check for leftover resources and remove them by hand.`;
const mayWarning = (resource: string, ids: string[]) =>
  `  Warning: ${resource} may have been deleted with force, and Radius could not confirm which resources some of its failed recipe deployments created, so these may have been skipped: ${ids.join(", ")}. If it no longer exists, check for leftover resources and remove them by hand.`;
const unlistedWarning =
  "  Warning: could not read the managed secret of /planes/radius/local/resourceGroups/default/providers/Radius.Data/redisCaches/cache before the forced delete, so Radius can't list recipe deployments whose resources it may have skipped: timeout. If the secret no longer exists, check for leftover resources by hand.";

function evaluate(overrides: Record<string, unknown> = {}) {
  return evaluateDeleteConflictEvidence(
    JSON.stringify({ ...failed, ...overrides }),
    " dEMo "
  );
}

describe("evaluateDeleteConflictEvidence", () => {
  it.each([undefined, "", "  ", "{oops", "null", "[]", "123", '"text"'])(
    "reports unreadable evidence for %j",
    (source) => {
      expect(evaluateDeleteConflictEvidence(source, "demo")).toEqual({
        state: "unreadable"
      });
    }
  );

  it.each([
    { name: undefined },
    { name: "other" },
    { resourceType: "container" },
    { resourceType: "environment" }
  ])("checks application identity before the outcome: %j", (identity) => {
    expect(evaluate({ ...identity, outcome: "succeeded" })).toEqual({
      state: "wrong-application"
    });
  });

  it.each([
    { outcome: undefined },
    { outcome: "Failed" },
    { outcome: "succeeded" },
    { outcome: "succeeded", output: inventoryError(deployment("recipe1")) },
    { output: 409 },
    { output: undefined },
    { output: "" },
    { output: "Error: recipe execution failed for 'db'." },
    { output: "The target resource is in progress state:" },
    { output: "Code: RecipeCleanupInventoryUnavailableX" },
    {
      output:
        "Deleting /planes/radius/local/resourceGroups/default/providers/Radius.Security/secrets/RecipeCleanupInventoryUnavailable\nError: timed out"
    },
    { output: "Error: RecipeCleanupInventoryUnavailable" },
    {
      output: "Code: RecipeDeletionFailed\nfailed to recover cleanup inventory"
    }
  ])(
    "returns clear for matching evidence without a proven conflict: %j",
    (overrides) => {
      expect(evaluate(overrides)).toEqual({ state: "clear" });
    }
  );

  it.each([
    [failed.output, "Updating"],
    ['The target resource is in progress state: "Deleting".', "Deleting"],
    ["IN PROGRESS STATE: accepted", "accepted"]
  ])("keeps the state spelling in %s", (output, resourceState) => {
    expect(evaluate({ output, forced: true })).toEqual({
      state: "conflict",
      resourceState,
      cleanupInventoryUnavailable: false,
      unrecoverableDeployments: [],
      forced: true
    });
  });

  it.each([undefined, false, "true", 1])(
    "does not report forced for %j",
    (forced) => {
      expect(evaluate({ forced })).toMatchObject({
        state: "conflict",
        resourceState: "Updating",
        forced: false
      });
    }
  );

  it("names the deployment an unrecoverable cleanup inventory blocks", () => {
    expect(evaluate({ output: inventoryError(deployment("recipe1")) })).toEqual(
      {
        state: "conflict",
        resourceState: "",
        cleanupInventoryUnavailable: true,
        unrecoverableDeployments: [deployment("recipe1")],
        forced: false
      }
    );
  });

  // `rad` pretty-prints an unfolded Radius error as indented JSON.
  it("reads deployment IDs from an error printed as a JSON response body", () => {
    const body = JSON.stringify(
      {
        code: "ResourceDeletionFailed",
        details: [
          {
            code: "RecipeCleanupInventoryUnavailable",
            message: inventoryError(deployment("recipe2")).split("\n")[1]
          }
        ]
      },
      null,
      2
    );
    expect(evaluate({ output: `Error: ${body}` })).toMatchObject({
      cleanupInventoryUnavailable: true,
      unrecoverableDeployments: [deployment("recipe2")]
    });
  });

  it("lists each named deployment once, in order, across a cascade", () => {
    const output = [
      inventoryError(deployment("b")),
      inventoryError(deployment("a")),
      inventoryError(deployment("b"))
    ].join("\n");
    expect(evaluate({ output })).toMatchObject({
      unrecoverableDeployments: [deployment("b"), deployment("a")]
    });
  });

  it("reports both causes when one resource is stuck and another is unrecoverable", () => {
    expect(
      evaluate({
        output: `${failed.output}\n${inventoryError(deployment("c"))}`
      })
    ).toMatchObject({
      resourceState: "Updating",
      cleanupInventoryUnavailable: true,
      unrecoverableDeployments: [deployment("c")]
    });
  });

  it.each([
    ["ERROR CODE: RecipeCleanupInventoryUnavailable"],
    ['{\\"code\\":\\"RecipeCleanupInventoryUnavailable\\"}'],
    ['"code":"recipecleanupinventoryunavailable"']
  ])("recognizes the code printed as %s", (output) => {
    expect(evaluate({ output })).toMatchObject({
      state: "conflict",
      cleanupInventoryUnavailable: true
    });
  });

  it.each([
    ["no deployment named", "Code: RecipeCleanupInventoryUnavailable"],
    [
      "a malformed ID",
      inventoryError("/planes/radius/local/<script>/deployments/x")
    ],
    [
      "an ID that is not a deployment",
      inventoryError("/planes/radius/local/resourceGroups/default")
    ],
    ["an over-long ID", inventoryError(deployment("x".repeat(1024)))]
  ])("still offers the conflict, without a name, for %s", (_case, output) => {
    expect(evaluate({ output })).toMatchObject({
      state: "conflict",
      cleanupInventoryUnavailable: true,
      unrecoverableDeployments: []
    });
  });

  it("caps the named deployments at 50", () => {
    const output = Array.from({ length: 60 }, (_, i) =>
      inventoryError(deployment(`recipe${i}`))
    ).join("\n");
    const result = evaluate({ output });
    expect(result).toMatchObject({ state: "conflict" });
    if (result.state !== "conflict") throw new Error("expected a conflict");
    expect(result.unrecoverableDeployments).toHaveLength(50);
    expect(result.unrecoverableDeployments.at(-1)).toBe(deployment("recipe49"));
  });
});

describe("evaluateForcedDeleteResult", () => {
  const succeeded = {
    resourceType: "application",
    name: "demo",
    outcome: "succeeded",
    forced: true,
    output: ""
  };
  const read = (overrides: Record<string, unknown> = {}) =>
    evaluateForcedDeleteResult(
      JSON.stringify({ ...succeeded, ...overrides }),
      "Demo"
    );
  const secret =
    "/planes/radius/local/resourceGroups/default/providers/Radius.Security/secrets/rejected";

  it.each([undefined, "", "{oops", "[]"])(
    "reports unreadable evidence for %j",
    (source) => {
      expect(evaluateForcedDeleteResult(source, "demo")).toEqual({
        state: "unreadable"
      });
    }
  );

  it.each([{ name: "other" }, { resourceType: "environment" }])(
    "refuses another resource's result: %j",
    (identity) => {
      expect(read(identity)).toEqual({ state: "wrong-application" });
    }
  );

  it.each([
    { forced: false },
    { forced: "true" },
    { outcome: "failed" },
    { outcome: undefined }
  ])("ignores a result that is not a forced success: %j", (overrides) => {
    expect(
      read({ ...overrides, output: skippedWarning(secret, [deployment("x")]) })
    ).toEqual({ state: "not-forced-success" });
  });

  it("reports no skipped deployments when rad printed no warning", () => {
    expect(read({ output: "Application demo deleted" })).toEqual({
      state: "forced-success",
      skippedDeployments: [],
      skippedListIncomplete: false
    });
  });

  it("collects every skipped and possibly skipped deployment once", () => {
    const output = [
      "Deleting application demo...",
      skippedWarning(secret, [deployment("a"), deployment("b")]),
      secretWarning(secret, [deployment("c")]),
      mayWarning(secret, [deployment("a"), deployment("d")]),
      "Application demo deleted"
    ].join("\n");
    expect(read({ output })).toEqual({
      state: "forced-success",
      skippedDeployments: [
        deployment("a"),
        deployment("b"),
        deployment("c"),
        deployment("d")
      ],
      skippedListIncomplete: false
    });
  });

  it("drops malformed IDs from a skipped list", () => {
    expect(
      read({
        output: skippedWarning(secret, ["<b>x</b>", deployment("ok")])
      })
    ).toMatchObject({ skippedDeployments: [deployment("ok")] });
  });

  it("lists the first 50 skipped deployments and says the rest are left out", () => {
    const ids = Array.from({ length: 51 }, (_, i) => deployment(`r${i}`));
    const result = read({ output: skippedWarning(secret, ids) });
    expect(result).toMatchObject({
      state: "forced-success",
      skippedDeployments: ids.slice(0, 50),
      skippedListIncomplete: true
    });
  });

  it("keeps exactly 50 skipped deployments complete", () => {
    const ids = Array.from({ length: 50 }, (_, i) => deployment(`r${i}`));
    expect(read({ output: skippedWarning(secret, ids) })).toMatchObject({
      skippedDeployments: ids,
      skippedListIncomplete: false
    });
  });

  it("ignores a skip list with no ending, and scans a huge one quickly", () => {
    const output = `skipped them: ${deployment("x")}, `.repeat(40_000);
    const started = performance.now();
    expect(read({ output })).toMatchObject({ skippedDeployments: [] });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("says when rad couldn't list what the delete may have skipped", () => {
    expect(read({ output: unlistedWarning })).toEqual({
      state: "forced-success",
      skippedDeployments: [],
      skippedListIncomplete: true
    });
  });
});

describe("evaluateEnvironmentDeleteFailure", () => {
  const envFailed = {
    resourceType: "environment",
    name: "prod",
    outcome: "failed",
    output: inventoryError(deployment("recipe9"))
  };
  const read = (overrides: Record<string, unknown> = {}) =>
    evaluateEnvironmentDeleteFailure(
      JSON.stringify({ ...envFailed, ...overrides }),
      " PROD "
    );

  it("names the deployments an environment delete is blocked on", () => {
    expect(read()).toEqual({
      state: "cleanup-inventory-unavailable",
      unrecoverableDeployments: [deployment("recipe9")]
    });
  });

  it("reports the code even when no deployment could be named", () => {
    expect(read({ output: "Code: RecipeCleanupInventoryUnavailable" })).toEqual(
      {
        state: "cleanup-inventory-unavailable",
        unrecoverableDeployments: []
      }
    );
  });

  it.each([
    ["an unreadable result", undefined],
    ["another environment", { name: "dev" }],
    ["an application result", { resourceType: "application" }],
    ["a successful delete", { outcome: "succeeded" }],
    ["another failure", { output: "Code: RecipeDeletionFailed" }],
    ["a missing output", { output: undefined }]
  ])("is unknown for %s", (_case, overrides) => {
    expect(
      overrides === undefined ?
        evaluateEnvironmentDeleteFailure("{", "prod")
      : read(overrides)
    ).toEqual({ state: "unknown" });
  });
});

describe("findDeleteResultArtifact", () => {
  const result = {
    id: 9,
    name: DELETE_RESULT_ARTIFACT,
    workflow_run: { id: 4 }
  };

  it("picks the run's one result among other artifacts", () => {
    expect(
      findDeleteResultArtifact([{ id: 1, name: "radius-logs" }, result], 4)
    ).toBe(result);
  });

  it("accepts a result the listing does not tie to a run", () => {
    const bare = { id: 9, name: DELETE_RESULT_ARTIFACT };
    expect(findDeleteResultArtifact([bare], 4)).toBe(bare);
  });

  it.each([
    ["no result", []],
    ["two results", [result, { ...result, id: 10 }]],
    ["an expired result", [{ ...result, expired: true }]],
    ["another run's result", [{ ...result, workflow_run: { id: 5 } }]]
  ])("finds nothing with %s", (_case, artifacts) => {
    expect(findDeleteResultArtifact(artifacts, 4)).toBeNull();
  });
});
