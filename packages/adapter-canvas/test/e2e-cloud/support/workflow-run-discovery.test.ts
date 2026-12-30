import { describe, expect, it } from "vitest";

import {
  findNewWorkflowRunId,
  findRunByTitle,
  readWorkflowRunIds
} from "./workflow-run-discovery.js";

describe("workflow run discovery", () => {
  it("reads exact positive workflow run database ids", () => {
    expect(
      readWorkflowRunIds([{ databaseId: 11 }, { databaseId: 12 }])
    ).toEqual(new Set(["11", "12"]));
  });

  it.each([
    null,
    {},
    [null],
    [{}],
    [{ databaseId: 0 }],
    [{ databaseId: -1 }],
    [{ databaseId: 1.5 }],
    [{ databaseId: "11" }]
  ])("rejects malformed workflow run listing %#", (payload) => {
    expect(() => readWorkflowRunIds(payload)).toThrow();
  });

  it("finds the only run added after dispatch", () => {
    expect(findNewWorkflowRunId(new Set(["10"]), new Set(["12", "10"]))).toBe(
      "12"
    );
    expect(
      findNewWorkflowRunId(new Set(["10"]), new Set(["10"]))
    ).toBeUndefined();
  });

  it("rejects ambiguous concurrent workflow dispatches", () => {
    expect(() =>
      findNewWorkflowRunId(new Set(["10"]), new Set(["12", "11", "10"]))
    ).toThrow(/cannot prove/);
  });
});

describe("findRunByTitle", () => {
  const title =
    "Radius - Delete radtest-a [radius:v1 app=todo] azure-cleanup-1-1";

  it("finds the one run with the title and ignores other runs", () => {
    expect(
      findRunByTitle(
        [
          {
            databaseId: 12,
            displayTitle:
              "Radius - Delete radtest-aws-b [radius:v1 app=todo] aws-1"
          },
          { databaseId: 11, displayTitle: title },
          null
        ],
        title
      )
    ).toBe("11");
  });

  it("returns undefined while no run has the title", () => {
    expect(
      findRunByTitle([{ databaseId: 12, displayTitle: "other" }], title)
    ).toBeUndefined();
  });

  it("rejects duplicate titles, an invalid ID, and a listing that is not an array", () => {
    expect(() =>
      findRunByTitle(
        [
          { databaseId: 11, displayTitle: title },
          { databaseId: 12, displayTitle: title }
        ],
        title
      )
    ).toThrow("2 delete-application.yml runs are titled");
    expect(() =>
      findRunByTitle([{ databaseId: 0, displayTitle: title }], title)
    ).toThrow("has no valid database id");
    expect(() => findRunByTitle({}, title)).toThrow("was not a JSON array");
  });
});
