import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CONCURRENT_EDIT_MESSAGE,
  CUSTOM_TYPE_STAGED_FILES,
  REPAIR_ATTEMPT_BUDGET,
  REPAIR_COMPILE_LIMIT,
  REPEATED_FAILURE_MESSAGE,
  REQUIRED_STAGED_FILES,
  STAGING_DIR_PREFIX,
  STAGING_IGNORE_PATTERN,
  STAGING_RUN_RECORD,
  STAGING_SELF_IGNORE_FILE,
  discardedFilesMessage,
  discardedStagedFiles,
  evaluateRepairAttempt,
  evaluateStagedRun,
  fingerprintCompilerOutput,
  isRepeatedFailure,
  isStagingDirName,
  nextRepairState,
  parseRepairState,
  publishableFiles,
  repairBudgetSpentMessage,
  requiredStagedFiles,
  sanitizeRunId,
  stagingDirName
} from "./app-staging.js";
import { normalizeAppBicep } from "./app-origin.js";

// The hasher core injects. Identical to the adapter's, which is what the
// promote script re-implements.
function hashAppBicep(content: string): string {
  return `sha256:${createHash("sha256").update(normalizeAppBicep(content), "utf8").digest("hex")}`;
}

const MODEL =
  "resource app 'Radius.Core/applications@2025-08-01-preview' = {}\n";

function origin(model = MODEL): string {
  return JSON.stringify({
    generatedAt: "2026-08-20T00:00:00.000Z",
    sourceCommit: "a".repeat(40),
    skillVersion: "1.0.0",
    appBicepHash: hashAppBicep(model)
  });
}

function stagedRun(
  overrides: Partial<Parameters<typeof evaluateStagedRun>[0]> = {}
) {
  return evaluateStagedRun({
    stagedFiles: [...REQUIRED_STAGED_FILES, STAGING_RUN_RECORD],
    appBicep: MODEL,
    originText: origin(),
    record: { baseline: {} },
    currentHashes: {},
    hashAppBicep,
    ...overrides
  });
}

describe("staging directory names", () => {
  it("prefixes a sanitized run id", () => {
    expect(stagingDirName("run-42")).toBe(`${STAGING_DIR_PREFIX}run-42`);
  });

  it.each([
    ["../escape", "escape"],
    ["a/b", "a-b"],
    ["..", ""],
    [".hidden", "hidden"],
    ["ok_ID.9", "ok_ID.9"]
  ])("sanitizes %s to %s", (input, expected) => {
    expect(sanitizeRunId(input)).toBe(expected);
  });

  it("truncates a very long run id", () => {
    expect(sanitizeRunId("x".repeat(200))).toHaveLength(64);
  });

  it("treats a non-string run id as empty", () => {
    expect(sanitizeRunId(42)).toBe("");
  });

  it("falls back to a fixed name when the id sanitizes away", () => {
    expect(stagingDirName("///")).toBe(`${STAGING_DIR_PREFIX}run`);
  });

  it.each([
    [`${STAGING_DIR_PREFIX}abc`, true],
    [STAGING_DIR_PREFIX, false],
    ["app.bicep", false],
    [42, false]
  ])("recognizes %s as a staging directory: %s", (name, expected) => {
    expect(isStagingDirName(name)).toBe(expected);
  });

  it("ignores staging directories only", () => {
    expect(STAGING_IGNORE_PATTERN).toBe(`${STAGING_DIR_PREFIX}*/`);
  });
});

describe("requiredStagedFiles", () => {
  it("requires the base set when no custom type was generated", () => {
    expect(requiredStagedFiles(["app.bicep"])).toEqual([
      ...REQUIRED_STAGED_FILES
    ]);
  });

  it.each(CUSTOM_TYPE_STAGED_FILES)(
    "requires both custom-type files once %s appears",
    (file) => {
      expect(requiredStagedFiles([file])).toEqual([
        ...REQUIRED_STAGED_FILES,
        ...CUSTOM_TYPE_STAGED_FILES
      ]);
    }
  );

  it("ignores a missing or non-string listing", () => {
    expect(requiredStagedFiles(null)).toEqual([...REQUIRED_STAGED_FILES]);
    expect(requiredStagedFiles([42, null])).toEqual([...REQUIRED_STAGED_FILES]);
  });
});

describe("publishableFiles", () => {
  it.each([
    "emailCommunicationServices-recipe.bicep",
    "email-communication-services-recipe.bicep",
    "azureServiceBusNamespaces2-recipe.bicep",
    "a-recipe.bicep",
    "123-recipe.bicep"
  ])("publishes the authored recipe %s", (name) => {
    expect(publishableFiles([...REQUIRED_STAGED_FILES, name, name])).toEqual([
      ...REQUIRED_STAGED_FILES,
      name
    ]);
  });

  it("publishes the known supporting artifacts after the required set", () => {
    expect(
      publishableFiles([
        "custom-recipe-pack.bicep",
        "custom-recipe-pack-aws.bicep",
        ...REQUIRED_STAGED_FILES,
        ...CUSTOM_TYPE_STAGED_FILES,
        "widget-recipe.bicep",
        STAGING_RUN_RECORD
      ])
    ).toEqual([
      ...REQUIRED_STAGED_FILES,
      ...CUSTOM_TYPE_STAGED_FILES,
      "custom-recipe-pack-aws.bicep",
      "custom-recipe-pack.bicep",
      "widget-recipe.bicep"
    ]);
  });

  // The staging directory is written by an agent, so being present is not
  // enough to be published into the repository and staged in git.
  it.each([
    STAGING_RUN_RECORD,
    "notes.md",
    ".env",
    "scratch.bicep",
    "app.bicep.published-backup",
    "Widget-Recipe.bicep",
    "EmailCommunicationServices-recipe.bicep",
    "email_communication_services-recipe.bicep",
    "emailCommunicationServices-recipe.bicep.bak",
    "emailCommunicationServices-recipe.bicep\n",
    "../emailCommunicationServices-recipe.bicep",
    "nested/emailCommunicationServices-recipe.bicep",
    "nested\\emailCommunicationServices-recipe.bicep",
    "-recipe.bicep",
    "custom-recipe-pack-azure.bicep",
    "custom-recipe-pack-AWS.bicep",
    "custom-recipe-pack-gcp.bicep"
  ])("does not publish %s", (name) => {
    expect(publishableFiles([...REQUIRED_STAGED_FILES, name])).toEqual([
      ...REQUIRED_STAGED_FILES
    ]);
  });

  it("returns the required set for a missing listing", () => {
    expect(publishableFiles(undefined)).toEqual([...REQUIRED_STAGED_FILES]);
  });
});

describe("discardedStagedFiles", () => {
  it("lists every staged file the publish leaves behind, once and in order", () => {
    expect(
      discardedStagedFiles([
        ...REQUIRED_STAGED_FILES,
        "postgres_recipe.bicep",
        "notes.md",
        "custom-types.yml",
        ".env",
        "notes.md"
      ])
    ).toEqual([
      ".env",
      "custom-types.yml",
      "notes.md",
      "postgres_recipe.bicep"
    ]);
  });

  it("leaves out published files and the run's own bookkeeping", () => {
    expect(
      discardedStagedFiles([
        ...REQUIRED_STAGED_FILES,
        ...CUSTOM_TYPE_STAGED_FILES,
        "custom-recipe-pack.bicep",
        "emailCommunicationServices-recipe.bicep",
        STAGING_SELF_IGNORE_FILE,
        STAGING_RUN_RECORD,
        "resolved-types.json"
      ])
    ).toEqual([]);
  });

  it("ignores a missing or non-string listing", () => {
    expect(discardedStagedFiles(undefined)).toEqual([]);
    expect(discardedStagedFiles([42, null, "notes.md"])).toEqual(["notes.md"]);
  });
});

describe("discardedFilesMessage", () => {
  it("says nothing when nothing was discarded", () => {
    expect(discardedFilesMessage([])).toBe("");
  });

  it("names every discarded file and how to recover one the model needed", () => {
    const message = discardedFilesMessage([
      "notes.md",
      "postgres_recipe.bicep"
    ]);

    expect(message).toMatch(
      /^Not published: notes\.md, postgres_recipe\.bicep\. /u
    );
    expect(message).toContain(
      "the published model is missing it: rename it to a listed name and re-run modeling."
    );
  });
});

describe("evaluateStagedRun", () => {
  it("publishes a complete, compiled run over an empty .radius", () => {
    const result = stagedRun();
    expect(result.status).toBe("ready");
    expect(result.publishable).toBe(true);
    expect(result.files).toEqual([...REQUIRED_STAGED_FILES]);
  });

  it("publishes over an untouched existing model", () => {
    const previous = hashAppBicep(
      "resource old 'Radius.Core/applications@2025-08-01-preview' = {}\n"
    );
    const result = stagedRun({
      record: { baseline: { "app.bicep": previous } },
      currentHashes: { "app.bicep": previous }
    });
    expect(result.status).toBe("ready");
  });

  // Without the run record there is no evidence of what `.radius/` held when
  // the run started, so a directory an agent assembled by hand — skipping
  // `--begin` entirely — cannot publish.
  it("refuses a staged run that never went through --begin", () => {
    const result = stagedRun({ record: null });
    expect(result.status).toBe("unrecorded");
    expect(result.publishable).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.reason).toContain("--begin");
  });

  it("refuses a run whose supporting file changed during the run", () => {
    const result = stagedRun({
      record: { baseline: { "bicepconfig.json": "sha256:before" } },
      currentHashes: { "bicepconfig.json": "sha256:after" }
    });
    expect(result.status).toBe("concurrent-edit");
    expect(result.reason).toContain(".radius/bicepconfig.json");
  });

  // A file this run does not publish is not this run's business, even if it
  // changed while the run was going.
  it("ignores a change to a file this run would not publish", () => {
    const result = stagedRun({
      record: { baseline: { "custom-types.yaml": null } },
      currentHashes: { "custom-types.yaml": "sha256:appeared" }
    });
    expect(result.status).toBe("ready");
  });

  it.each(REQUIRED_STAGED_FILES)("refuses a run missing %s", (missing) => {
    const result = stagedRun({
      stagedFiles: REQUIRED_STAGED_FILES.filter((file) => file !== missing)
    });
    expect(result.status).toBe("incomplete");
    expect(result.publishable).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.reason).toContain(missing);
  });

  it("refuses a custom-type run whose published package never arrived", () => {
    const result = stagedRun({
      stagedFiles: [...REQUIRED_STAGED_FILES, "custom-types.yaml"]
    });
    expect(result.status).toBe("incomplete");
    expect(result.reason).toContain("custom-types.tgz");
  });

  it("publishes a complete custom-type run", () => {
    const result = stagedRun({
      stagedFiles: [...REQUIRED_STAGED_FILES, ...CUSTOM_TYPE_STAGED_FILES]
    });
    expect(result.status).toBe("ready");
    expect(result.files).toEqual([
      ...REQUIRED_STAGED_FILES,
      ...CUSTOM_TYPE_STAGED_FILES
    ]);
  });

  it.each([["" as const], [null], [undefined], ["   "]])(
    "refuses an empty staged model (%s)",
    (appBicep) => {
      const result = stagedRun({ appBicep });
      expect(result.status).toBe("incomplete");
      expect(result.reason).toContain("empty");
    }
  );

  it.each([
    ["a missing record", null],
    ["blank text", "   "],
    ["malformed JSON", "{"],
    ["a JSON array", "[]"],
    ["a non-object", '"nope"'],
    ["a record with no hash", '{"generatedAt":"now"}'],
    ["a record with a blank hash", '{"appBicepHash":"  "}']
  ])("refuses a run whose origin record is %s", (_label, originText) => {
    const result = stagedRun({ originText });
    expect(result.status).toBe("unverified");
    expect(result.publishable).toBe(false);
  });

  // The origin record is only written after the Bicep checker passes, so a
  // record that does not describe the staged model is the same evidence as no
  // record at all: these bytes were never proven to compile.
  it("refuses a run whose model changed after it was recorded", () => {
    const result = stagedRun({ originText: origin("something else\n") });
    expect(result.status).toBe("unverified");
    expect(result.reason).toContain("Bicep checker");
  });

  it("refuses when the model on disk changed during the run", () => {
    const result = stagedRun({
      record: { baseline: { "app.bicep": hashAppBicep("as it was\n") } },
      currentHashes: { "app.bicep": hashAppBicep("hand edited\n") }
    });
    expect(result.status).toBe("concurrent-edit");
    expect(result.publishable).toBe(false);
    expect(result.reason).toBe(CONCURRENT_EDIT_MESSAGE);
    expect(result.reason).toContain("intact");
  });

  it("refuses when a model appeared during a run that started with none", () => {
    const result = stagedRun({
      record: { baseline: { "app.bicep": null } },
      currentHashes: { "app.bicep": hashAppBicep("written mid-run\n") }
    });
    expect(result.status).toBe("concurrent-edit");
  });

  it("refuses when the model the run started from was deleted", () => {
    const result = stagedRun({
      record: { baseline: { "app.bicep": hashAppBicep(MODEL) } },
      currentHashes: {}
    });
    expect(result.status).toBe("concurrent-edit");
  });

  // The authored-recipe name is a pattern, so a baseline taken before the run
  // may not mention one. An uncovered file carries no evidence and must not be
  // read as having appeared mid-run.
  it("ignores a publishable file the baseline never covered", () => {
    const result = stagedRun({
      stagedFiles: [...REQUIRED_STAGED_FILES, "postgres-recipe.bicep"],
      record: { baseline: { "app.bicep": null } },
      currentHashes: {
        "app.bicep": null,
        "postgres-recipe.bicep": "sha256:already-on-disk"
      }
    });
    expect(result.status).toBe("ready");
    expect(result.files).toContain("postgres-recipe.bicep");
  });

  it("still refuses when a covered authored recipe changed", () => {
    const result = stagedRun({
      stagedFiles: [...REQUIRED_STAGED_FILES, "postgres-recipe.bicep"],
      record: { baseline: { "postgres-recipe.bicep": "sha256:before" } },
      currentHashes: { "postgres-recipe.bicep": "sha256:after" }
    });
    expect(result.status).toBe("concurrent-edit");
    expect(result.reason).toContain(".radius/postgres-recipe.bicep");
  });

  it("names every file that changed", () => {
    const result = stagedRun({
      record: {
        baseline: { "app.bicep": "sha256:a", "bicepconfig.json": "sha256:b" }
      },
      currentHashes: {
        "app.bicep": "sha256:x",
        "bicepconfig.json": "sha256:y"
      }
    });
    expect(result.reason).toContain(".radius/app.bicep");
    expect(result.reason).toContain(".radius/bicepconfig.json");
  });

  it("refuses a run with no listing at all", () => {
    const result = stagedRun({ stagedFiles: null, record: { baseline: {} } });
    expect(result.status).toBe("incomplete");
    expect(result.reason).toContain("app.bicep");
  });

  it("checks completeness before validity and validity before the edit check", () => {
    const result = stagedRun({
      stagedFiles: ["app.bicep"],
      originText: null,
      record: { baseline: { "app.bicep": "sha256:a" } },
      currentHashes: { "app.bicep": "sha256:b" }
    });
    expect(result.status).toBe("incomplete");
  });
});

describe("parseRepairState", () => {
  it("reads a recorded state", () => {
    expect(parseRepairState({ attempts: 2, fingerprint: "abc" })).toEqual({
      attempts: 2,
      fingerprint: "abc"
    });
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["an array", []],
    ["a string", "2"],
    ["an object with no fields", {}]
  ])("reads %s as no attempts yet", (_name, value) => {
    expect(parseRepairState(value)).toEqual({ attempts: 0, fingerprint: null });
  });

  it.each([
    ["a negative count", -1],
    ["zero", 0],
    ["a fractional count", 1.5],
    ["a numeric string", "2"],
    ["NaN", Number.NaN]
  ])("ignores %s", (_name, attempts) => {
    expect(parseRepairState({ attempts }).attempts).toBe(0);
  });

  // A fingerprint describes what the previous attempt failed with, so an
  // unusable count leaves it describing nothing. Keeping it would report the
  // run's first compile as a repeat and tell the agent to change a fix it has
  // not made yet.
  it.each([
    ["a negative count", -1],
    ["zero", 0],
    ["a fractional count", 1.5],
    ["a numeric string", "2"],
    ["NaN", Number.NaN],
    ["a missing count", undefined]
  ])("drops the fingerprint alongside %s", (_name, attempts) => {
    expect(parseRepairState({ attempts, fingerprint: "abc" })).toEqual({
      attempts: 0,
      fingerprint: null
    });
  });

  it("does not call the first compile a repeat after a malformed record", () => {
    const state = parseRepairState({ attempts: "many", fingerprint: "abc" });

    expect(isRepeatedFailure(state, "abc")).toBe(false);
  });

  it.each([
    ["an empty fingerprint", ""],
    ["a blank fingerprint", "   "],
    ["a non-string fingerprint", 7]
  ])("ignores %s", (_name, fingerprint) => {
    expect(parseRepairState({ attempts: 1, fingerprint }).fingerprint).toBe(
      null
    );
  });

  it("trims a recorded fingerprint", () => {
    expect(
      parseRepairState({ attempts: 1, fingerprint: " abc " }).fingerprint
    ).toBe("abc");
  });
});

describe("evaluateRepairAttempt", () => {
  it.each([0, 1, REPAIR_COMPILE_LIMIT - 1])(
    "allows a compile after %i attempts",
    (attempts) => {
      const decision = evaluateRepairAttempt({ attempts, fingerprint: null });
      expect(decision).toMatchObject({
        verdict: "allowed",
        allowed: true,
        attempt: attempts + 1,
        reason: ""
      });
    }
  );

  it("refuses the compile after the budget is spent", () => {
    const decision = evaluateRepairAttempt({
      attempts: REPAIR_COMPILE_LIMIT,
      fingerprint: "abc"
    });
    expect(decision.verdict).toBe("exhausted");
    expect(decision.allowed).toBe(false);
    expect(decision.attempt).toBe(REPAIR_COMPILE_LIMIT + 1);
    expect(decision.reason).toContain(
      `limit of ${REPAIR_COMPILE_LIMIT} has been reached`
    );
    expect(decision.reason).toContain("No new validation was run");
    expect(decision.reason).toContain("no application definition was written");
    expect(decision.reason).not.toMatch(
      /still does not build|compiler rejected|last compiler output/u
    );
  });

  it("stays refused beyond the budget", () => {
    expect(
      evaluateRepairAttempt({
        attempts: REPAIR_COMPILE_LIMIT + 5,
        fingerprint: null
      }).allowed
    ).toBe(false);
  });

  it("is the budget the deploy-failure repair loop uses", () => {
    expect(REPAIR_ATTEMPT_BUDGET).toBe(5);
  });

  // The budget counts repairs, so a run gets one more compile than that: the
  // first compile is what reveals the problem rather than an attempt to fix it.
  it("allows one compile beyond the repair budget", () => {
    expect(REPAIR_COMPILE_LIMIT).toBe(REPAIR_ATTEMPT_BUDGET + 1);
    expect(
      evaluateRepairAttempt({
        attempts: REPAIR_ATTEMPT_BUDGET,
        fingerprint: null
      }).allowed
    ).toBe(true);
  });
});

describe("nextRepairState", () => {
  it("counts the attempt and stores the supplied failure fingerprint", () => {
    expect(nextRepairState({ attempts: 1, fingerprint: "old" }, "new")).toEqual(
      {
        attempts: 2,
        fingerprint: "new"
      }
    );
  });

  it("retains the fingerprint when unavailable validation supplies it again", () => {
    expect(nextRepairState({ attempts: 2, fingerprint: "old" }, "old")).toEqual(
      {
        attempts: 3,
        fingerprint: "old"
      }
    );
  });

  it("clears the fingerprint when successful validation supplies null", () => {
    expect(nextRepairState({ attempts: 2, fingerprint: "old" }, null)).toEqual({
      attempts: 3,
      fingerprint: null
    });
  });
});

describe("isRepeatedFailure", () => {
  it("reports a failure identical to the previous one", () => {
    expect(isRepeatedFailure({ attempts: 1, fingerprint: "abc" }, "abc")).toBe(
      true
    );
  });

  it("does not report a changed failure", () => {
    expect(isRepeatedFailure({ attempts: 1, fingerprint: "abc" }, "xyz")).toBe(
      false
    );
  });

  it("does not report the first failure of a run", () => {
    expect(isRepeatedFailure({ attempts: 0, fingerprint: null }, "abc")).toBe(
      false
    );
  });

  it("does not report a passing compile", () => {
    expect(isRepeatedFailure({ attempts: 1, fingerprint: null }, null)).toBe(
      false
    );
  });
});

describe("fingerprintCompilerOutput", () => {
  it("ignores line and column numbers that shifted", () => {
    expect(
      fingerprintCompilerOutput("/repo/app.bicep:12:5: error BCP057: missing")
    ).toBe(
      fingerprintCompilerOutput("/repo/app.bicep:40:9: error BCP057: missing")
    );
  });

  it("ignores a prose line reference", () => {
    expect(fingerprintCompilerOutput("line 12: error BCP057: missing")).toBe(
      fingerprintCompilerOutput("line 90: error BCP057: missing")
    );
  });

  it("ignores diagnostic ordering and whitespace", () => {
    expect(fingerprintCompilerOutput("b: error one\na:  error   two\n")).toBe(
      fingerprintCompilerOutput("a: error two\r\nb: error one")
    );
  });

  it("distinguishes a different failure", () => {
    expect(
      fingerprintCompilerOutput("app.bicep:1:1: error BCP057: a")
    ).not.toBe(fingerprintCompilerOutput("app.bicep:1:1: error BCP062: b"));
  });

  it.each([
    ["empty output", ""],
    ["blank lines only", "\n\n   \n"],
    ["non-string output", null]
  ])("fingerprints %s as empty", (_name, output) => {
    expect(fingerprintCompilerOutput(output)).toBe("");
  });

  it("collapses a diagnostic repeated within one run", () => {
    expect(fingerprintCompilerOutput("a: error one\na: error one")).toBe(
      fingerprintCompilerOutput("a: error one")
    );
  });
});

describe("repair messages", () => {
  it("reports a history-neutral validation refusal", () => {
    const message = repairBudgetSpentMessage(REPAIR_COMPILE_LIMIT);

    expect(message).toContain(
      `reserved ${REPAIR_COMPILE_LIMIT} validation attempts`
    );
    expect(message).toContain(
      `limit of ${REPAIR_COMPILE_LIMIT} has been reached`
    );
    expect(message).toContain("No new validation was run");
    expect(message).toContain("Abort the staged run");
    expect(message).toContain("do not write the origin record");
    expect(message).toContain("do not publish the run");
    expect(message).toContain("Report this exact refusal");
    expect(message).not.toMatch(
      /compiled|still does not build|compiler rejected|last compiler output/u
    );
  });

  it("tells the agent to make a materially different fix", () => {
    expect(REPEATED_FAILURE_MESSAGE).toContain("materially different fix");
  });
});
