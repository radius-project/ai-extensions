import { describe, expect, it } from "vitest";
import {
  DELETE_CONFLICT_PATH,
  DELETE_FAILED_STATUS,
  FORCED_DELETE_RESULT_PATH,
  FORCE_DELETE_ORPHAN_NOTICE,
  FORCE_DELETE_ORPHAN_WARNING,
  deleteConflictUrl,
  forceDeletePrompt,
  forcedDeleteSkipNotice,
  parseDeleteConflict,
  parseForcedDeleteResult,
  probeDeleteConflict,
  readForcedDeleteResult
} from "./force-delete.js";
import {
  createFakeBrowser,
  jsonResponse
} from "../../test/support/browser/fakes.js";

const TARGET = {
  repo: "octo/todo",
  environment: "dev",
  application: "todo-app"
};

const CONFLICT_URL = deleteConflictUrl(TARGET);

const NO_CONFLICT = {
  conflict: false,
  resourceState: "",
  cleanupInventoryUnavailable: false,
  unrecoverableDeployments: [],
  forced: false,
  detail: ""
};

const DEPLOYMENT =
  "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1";

const STUCK = {
  resourceState: "Updating",
  cleanupInventoryUnavailable: false,
  unrecoverableDeployments: [],
  forced: false
};

const UNRECOVERABLE = {
  resourceState: "",
  cleanupInventoryUnavailable: true,
  unrecoverableDeployments: [DEPLOYMENT],
  forced: false
};

describe("force delete conflict probe", () => {
  it("names the status a failed delete carries and the caution a forced one earns", () => {
    expect(DELETE_FAILED_STATUS).toBe("delete-failed");
    expect(FORCE_DELETE_ORPHAN_NOTICE).toContain("This delete was forced");
    expect(FORCE_DELETE_ORPHAN_NOTICE).toContain("manual cleanup");
  });

  it("encodes every identity segment into the probe URL", () => {
    expect(
      deleteConflictUrl({
        repo: "octo/to do",
        environment: "dev&prod",
        application: "a=b"
      })
    ).toBe(
      `${DELETE_CONFLICT_PATH}?repo=octo%2Fto%20do&environment=dev%26prod&application=a%3Db`
    );
  });

  it("carries the exact confirmed deployment, run URL, and account to the probe", () => {
    const approval = {
      deploymentId: "42",
      runUrl: "https://github.com/octo/todo/actions/runs/7",
      deleteLogin: "fixture-user"
    };
    const url = new URL(
      deleteConflictUrl({ ...TARGET, ...approval }),
      "http://localhost"
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...TARGET,
      ...approval
    });
  });

  describe("parsing the answer", () => {
    it("reads a proven conflict with the state that caused it", () => {
      expect(
        parseDeleteConflict({
          conflict: true,
          resourceState: "Updating",
          forced: true,
          detail: ""
        })
      ).toEqual({
        conflict: true,
        resourceState: "Updating",
        cleanupInventoryUnavailable: false,
        unrecoverableDeployments: [],
        forced: true,
        detail: ""
      });
    });

    it("reads an unrecoverable cleanup inventory with the deployments it names", () => {
      expect(
        parseDeleteConflict({
          conflict: true,
          resourceState: "",
          cleanupInventoryUnavailable: true,
          unrecoverableDeployments: [DEPLOYMENT, 7, null],
          forced: false,
          detail: ""
        })
      ).toEqual({ conflict: true, ...UNRECOVERABLE, detail: "" });
    });

    it("keeps an unrecoverable cleanup inventory that names no deployment", () => {
      expect(
        parseDeleteConflict({
          conflict: true,
          cleanupInventoryUnavailable: true,
          unrecoverableDeployments: "nope"
        })
      ).toMatchObject({
        conflict: true,
        cleanupInventoryUnavailable: true,
        unrecoverableDeployments: []
      });
    });

    it("ignores named deployments without the cleanup inventory failure", () => {
      expect(
        parseDeleteConflict({
          conflict: true,
          resourceState: "Updating",
          unrecoverableDeployments: [DEPLOYMENT]
        })
      ).toMatchObject({ conflict: true, unrecoverableDeployments: [] });
    });

    it("keeps the reason when the server reports no conflict", () => {
      expect(
        parseDeleteConflict({ conflict: false, detail: "artifact expired." })
      ).toEqual({ ...NO_CONFLICT, detail: "artifact expired." });
    });

    // The cause is the evidence, so a conflict asserted without one is not
    // enough to unlock the destructive path.
    it("refuses a conflict that names neither a resource state nor a cleanup failure", () => {
      expect(parseDeleteConflict({ conflict: true, detail: "why" })).toEqual({
        ...NO_CONFLICT,
        detail: "why"
      });
    });

    it.each([
      ["a non-object", "conflict"],
      ["null", null],
      ["an array", []],
      ["undefined", undefined]
    ])("reports no conflict for %s payload", (_case, payload) => {
      expect(parseDeleteConflict(payload)).toEqual(NO_CONFLICT);
    });

    it("ignores fields of the wrong type", () => {
      expect(
        parseDeleteConflict({
          conflict: "true",
          resourceState: 7,
          cleanupInventoryUnavailable: "true",
          forced: "yes",
          detail: 3
        })
      ).toEqual(NO_CONFLICT);
    });
  });

  describe("asking the server", () => {
    it("reports the conflict the server proved", async () => {
      const browser = createFakeBrowser();
      browser.net.handle(CONFLICT_URL, () =>
        jsonResponse({
          conflict: true,
          resourceState: "Updating",
          forced: false,
          detail: ""
        })
      );

      await expect(
        probeDeleteConflict(browser.context, TARGET)
      ).resolves.toEqual({
        conflict: true,
        ...STUCK,
        detail: ""
      });
      expect(browser.net.calls.map((call) => call.url)).toEqual([CONFLICT_URL]);
    });

    it("reports no conflict when the probe is refused", async () => {
      const browser = createFakeBrowser();
      browser.net.handle(CONFLICT_URL, () =>
        jsonResponse({ error: "bad request" }, false, 400)
      );

      await expect(
        probeDeleteConflict(browser.context, TARGET)
      ).resolves.toEqual(NO_CONFLICT);
    });

    // A delete click must never fail because the optional probe did.
    it("reports no conflict when the request itself fails", async () => {
      const browser = createFakeBrowser();

      await expect(
        probeDeleteConflict(browser.context, TARGET)
      ).resolves.toEqual(NO_CONFLICT);
      expect(browser.net.calls).toHaveLength(1);
    });

    it.each([
      ["repo", { ...TARGET, repo: "" }],
      ["environment", { ...TARGET, environment: "" }],
      ["application", { ...TARGET, application: "" }]
    ])("does not ask at all without a %s", async (_case, request) => {
      const browser = createFakeBrowser();

      await expect(
        probeDeleteConflict(browser.context, request)
      ).resolves.toEqual(NO_CONFLICT);
      expect(browser.net.calls).toEqual([]);
    });
  });
});

describe("forceDeletePrompt", () => {
  it("names the resource state the server proved", () => {
    const prompt = forceDeletePrompt("todo-app", "dev", STUCK);

    expect(prompt.title).toBe("Force delete this deployment?");
    expect(prompt.message).toContain('"todo-app"');
    expect(prompt.message).toContain('"dev"');
    expect(prompt.message).toContain('still in the "Updating" state');
    expect(prompt.usageLabel).toBe(FORCE_DELETE_ORPHAN_WARNING);
    expect(prompt.usage).toEqual([]);
    expect(prompt.confirmLabel).toBe("Force delete");
    expect(prompt.cancelLabel).toBe("Cancel");
  });

  it("opts the standalone caution into a block with no list", () => {
    expect(forceDeletePrompt("todo-app", "dev", STUCK)).toMatchObject({
      showUsageWithoutItems: true
    });
  });

  // Forcing again is still the only escape, so it stays offered — with the
  // warning that the provider may need a manual cleanup either way.
  it.each([STUCK, UNRECOVERABLE])(
    "warns when the delete it escalates was itself already forced %#",
    (conflict) => {
      const repeated = forceDeletePrompt("todo-app", "dev", {
        ...conflict,
        forced: true
      });
      const first = forceDeletePrompt("todo-app", "dev", conflict);

      expect(repeated.message).toContain("previous delete was already forced");
      expect(repeated.message).toContain("leftover resources");
      expect(repeated.confirmLabel).toBe("Force delete");
      expect(first.message).not.toContain("already forced");
    }
  );

  it("falls back to a generic state when the server named none", () => {
    const prompt = forceDeletePrompt("todo-app", "dev", {
      ...STUCK,
      resourceState: ""
    });

    expect(prompt.message).toContain("still in a non-terminal state");
    expect(prompt.message).not.toContain('""');
  });

  it("lists the recipe deployments Radius can't inventory and what to check", () => {
    const prompt = forceDeletePrompt("todo-app", "dev", UNRECOVERABLE);

    expect(prompt.message).toContain(
      "Radius can't confirm which resources a failed recipe deployment created"
    );
    expect(prompt.message).toContain("skips cleanup for that deployment");
    expect(prompt.message).toContain("remove them by hand");
    expect(prompt.message).not.toContain("state");
    expect(prompt.usageLabel).toBe(
      "Radius can't confirm what these recipe deployments created:"
    );
    expect(prompt.usage).toEqual([DEPLOYMENT]);
  });

  it("keeps the caution when Radius named no deployment", () => {
    const prompt = forceDeletePrompt("todo-app", "dev", {
      ...UNRECOVERABLE,
      unrecoverableDeployments: []
    });

    expect(prompt.usageLabel).toBe(FORCE_DELETE_ORPHAN_WARNING);
    expect(prompt.usage).toEqual([]);
  });

  it("mentions a stuck resource alongside an unrecoverable inventory", () => {
    const prompt = forceDeletePrompt("todo-app", "dev", {
      ...UNRECOVERABLE,
      resourceState: "Deleting"
    });

    expect(prompt.message).toContain(
      'A resource is also still in the "Deleting" state'
    );
    expect(prompt.usage).toEqual([DEPLOYMENT]);
  });
});

describe("forced delete result", () => {
  const REQUEST = {
    repo: "octo/todo",
    application: "todo-app",
    runUrl: "https://github.com/octo/todo/actions/runs/9",
    deleteLogin: "fixture-user"
  };
  const RESULT_URL = `${FORCED_DELETE_RESULT_PATH}?repo=octo%2Ftodo&application=todo-app&runUrl=${encodeURIComponent(REQUEST.runUrl)}&deleteLogin=fixture-user`;
  const NOTHING = {
    read: false,
    skippedDeployments: [],
    skippedListIncomplete: false
  };

  it.each([
    ["a non-object", "read"],
    ["an unread result", { read: false, skippedDeployments: [DEPLOYMENT] }],
    ["a wrongly typed flag", { read: "true" }]
  ])("reads nothing from %s", (_case, payload) => {
    expect(parseForcedDeleteResult(payload)).toEqual(NOTHING);
  });

  it("keeps only string deployment IDs", () => {
    expect(
      parseForcedDeleteResult({
        read: true,
        skippedDeployments: [DEPLOYMENT, 3],
        skippedListIncomplete: true
      })
    ).toEqual({
      read: true,
      skippedDeployments: [DEPLOYMENT],
      skippedListIncomplete: true
    });
  });

  it("asks the server about the forced delete's own run", async () => {
    const browser = createFakeBrowser();
    browser.net.handle(RESULT_URL, () =>
      jsonResponse({ read: true, skippedDeployments: [DEPLOYMENT] })
    );

    await expect(
      readForcedDeleteResult(browser.context, REQUEST)
    ).resolves.toEqual({
      read: true,
      skippedDeployments: [DEPLOYMENT],
      skippedListIncomplete: false
    });
    expect(browser.net.calls.map((call) => call.url)).toEqual([RESULT_URL]);
  });

  it("leaves the account out when the page has none", async () => {
    const browser = createFakeBrowser();
    const url = RESULT_URL.replace("&deleteLogin=fixture-user", "");
    browser.net.handle(url, () => jsonResponse({ read: true }));

    await expect(
      readForcedDeleteResult(browser.context, {
        ...REQUEST,
        deleteLogin: undefined
      })
    ).resolves.toMatchObject({ read: true });
    expect(browser.net.calls.map((call) => call.url)).toEqual([url]);
  });

  it.each([
    ["a refused read", () => jsonResponse({ error: "bad" }, false, 400)],
    ["a failed request", undefined]
  ])("reads nothing after %s", async (_case, handler) => {
    const browser = createFakeBrowser();
    if (handler) browser.net.handle(RESULT_URL, handler);

    await expect(
      readForcedDeleteResult(browser.context, REQUEST)
    ).resolves.toEqual(NOTHING);
  });

  it.each([
    ["repo", { ...REQUEST, repo: "" }],
    ["application", { ...REQUEST, application: "" }],
    ["run URL", { ...REQUEST, runUrl: "" }]
  ])("does not ask at all without a %s", async (_case, request) => {
    const browser = createFakeBrowser();

    await expect(
      readForcedDeleteResult(browser.context, request)
    ).resolves.toEqual(NOTHING);
    expect(browser.net.calls).toEqual([]);
  });

  it.each([
    [
      "names the skipped deployments",
      {
        read: true,
        skippedDeployments: [DEPLOYMENT, `${DEPLOYMENT}2`],
        skippedListIncomplete: false
      },
      `Radius skipped, or may have skipped, cleanup for these failed recipe deployments, so resources they created may remain: ${DEPLOYMENT}, ${DEPLOYMENT}2. Check your cloud provider for them and remove them by hand.`
    ],
    [
      "says when the list may be incomplete",
      { read: true, skippedDeployments: [], skippedListIncomplete: true },
      "Not every recipe deployment Radius may have skipped is listed here. Check the delete workflow run for the full list."
    ],
    [
      "adds nothing when Radius skipped nothing",
      { read: true, skippedDeployments: [], skippedListIncomplete: false },
      ""
    ],
    [
      "points to the run when nothing could be read",
      NOTHING,
      "Check the delete workflow run for recipe deployments Radius skipped."
    ]
  ])("%s", (_case, result, notice) => {
    expect(forcedDeleteSkipNotice(result)).toBe(notice);
  });

  it("combines a named list with an incomplete one", () => {
    expect(
      forcedDeleteSkipNotice({
        read: true,
        skippedDeployments: [DEPLOYMENT],
        skippedListIncomplete: true
      })
    ).toMatch(/remove them by hand\. Not every recipe deployment/u);
  });
});
