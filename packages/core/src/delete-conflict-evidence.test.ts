import { describe, expect, it } from "vitest";
import { evaluateDeleteConflictEvidence } from "./delete-conflict-evidence.js";

const failed = {
  resourceType: "application",
  name: " Demo ",
  outcome: "failed",
  output: "The target resource is in progress state: Updating."
};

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
    { resourceType: "container" }
  ])("checks application identity before the outcome: %j", (identity) => {
    expect(evaluate({ ...identity, outcome: "succeeded" })).toEqual({
      state: "wrong-application"
    });
  });

  it.each([
    { outcome: undefined },
    { outcome: "Failed" },
    { outcome: "succeeded" },
    { output: 409 },
    { output: undefined },
    { output: "" },
    { output: "Error: recipe execution failed for 'db'." },
    { output: "The target resource is in progress state:" }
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
      forced: true
    });
  });

  it.each([undefined, false, "true", 1])(
    "does not report forced for %j",
    (forced) => {
      expect(evaluate({ forced })).toEqual({
        state: "conflict",
        resourceState: "Updating",
        forced: false
      });
    }
  );
});
