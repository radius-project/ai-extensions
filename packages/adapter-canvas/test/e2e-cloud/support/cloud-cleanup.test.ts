import { describe, expect, it } from "vitest";
import {
  selectExpiredApplications,
  selectNamedApplications,
  selectExpiredDirectoryObjects,
  selectExpiredDeployments,
  selectExpiredEnvironments,
  selectExpiredFallbackBranches,
  selectExpiredFallbackPullRequests,
  selectExpiredServicePrincipals,
  selectAppIdsWithUnprocessedServicePrincipals,
  selectExpectedRoleAssignments,
  selectLeakedClusterWorkloads,
  selectReclaimableGroupResources,
  selectOpenPullRequestHeadRefs,
  selectPrefixedEnvironments,
  selectUnfinishedDeleteRuns,
  selectStaleStatePackages,
  selectStatePackages,
  selectTestResourceGroups,
  AWS_ENVIRONMENT_NAME_PREFIX,
  SHARED_ENVIRONMENT_NAME_PREFIX
} from "./cloud-cleanup.js";
import {
  AWS_ENVIRONMENT_NAME_PREFIX as PINNED_AWS_ENVIRONMENT_NAME_PREFIX,
  ENVIRONMENT_NAME_PREFIX as PINNED_ENVIRONMENT_NAME_PREFIX
} from "./fixture-repository.js";

const CUTOFF = "2026-08-31T12:00:00Z";
const OLD = "2026-08-31T05:59:59Z";
const NEW = "2026-08-31T12:00:00Z";
const APP = "radius-deploy-fixture-owner-fixture-repo";
const REPOSITORY = "fixture-owner/fixture-repo";
const DEFAULT_BRANCH = "main";
const ENVIRONMENT_PREFIX = "radtest-";
const BRANCH_PREFIX = "radius/setup-";
const GENERATED_BRANCH = "radius/setup-radtestabc-workflows-1788177600000";
const APP_TAGS = [
  "radius-managed",
  `radius-repo:${REPOSITORY}`,
  "radius-environment:radtest-abc"
];

describe("selectExpiredDirectoryObjects", () => {
  it("selects only exact-name objects with a provably old creation time", () => {
    expect(
      selectExpiredDirectoryObjects(
        [
          { id: "old", displayName: APP, createdDateTime: OLD },
          { id: "new", displayName: APP, createdDateTime: NEW },
          { id: "other", displayName: `${APP}-other`, createdDateTime: OLD }
        ],
        APP,
        CUTOFF
      )
    ).toEqual([{ id: "old" }]);
  });

  it("accepts fractional-second timestamps (up to 7 digits)", () => {
    expect(
      selectExpiredDirectoryObjects(
        [
          {
            id: "fractional",
            displayName: APP,
            createdDateTime: "2026-08-31T05:59:59.1234567Z"
          }
        ],
        APP,
        CUTOFF
      )
    ).toEqual([{ id: "fractional" }]);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["malformed", "yesterday"],
    ["calendar-invalid", "2026-02-30T05:00:00Z"],
    ["excess fractional precision", "2026-08-31T05:59:59.12345678Z"]
  ])("fails closed when createdDateTime is %s", (_label, createdDateTime) => {
    expect(
      selectExpiredDirectoryObjects(
        [{ id: "unsafe", displayName: APP, createdDateTime }],
        APP,
        CUTOFF
      )
    ).toEqual([]);
  });

  it("rejects an unreadable listing or invalid cutoff", () => {
    expect(() => selectExpiredDirectoryObjects({}, APP, CUTOFF)).toThrow(
      "did not return a JSON array"
    );
    expect(() => selectExpiredDirectoryObjects([], APP, "invalid")).toThrow(
      "not a valid UTC timestamp"
    );
  });
});

describe("selectExpiredApplications", () => {
  it("selects only old applications with Radius provenance for the fixture repository", () => {
    expect(
      selectExpiredApplications(
        [
          {
            id: "object-old",
            appId: "client-old",
            displayName: APP,
            createdDateTime: OLD,
            tags: APP_TAGS
          },
          {
            id: "object-new",
            appId: "client-new",
            displayName: APP,
            createdDateTime: NEW,
            tags: APP_TAGS
          },
          {
            id: "object-unowned",
            appId: "client-unowned",
            displayName: APP,
            createdDateTime: OLD,
            tags: ["radius-managed", "radius-repo:other/repo"]
          },
          {
            id: "object-name-only",
            appId: "client-name-only",
            displayName: APP,
            createdDateTime: OLD
          }
        ],
        APP,
        REPOSITORY,
        ENVIRONMENT_PREFIX,
        CUTOFF
      )
    ).toEqual([{ id: "object-old", appId: "client-old" }]);
  });
});

describe("selectExpiredServicePrincipals", () => {
  it("selects only old service principals linked to a proven application", () => {
    expect(
      selectExpiredServicePrincipals(
        [
          {
            id: "principal-old",
            appId: "client-old",
            displayName: APP,
            createdDateTime: OLD
          },
          {
            id: "principal-new",
            appId: "client-old",
            displayName: APP,
            createdDateTime: NEW
          },
          {
            id: "principal-unlinked",
            appId: "client-other",
            displayName: APP,
            createdDateTime: OLD
          }
        ],
        APP,
        ["client-old"],
        CUTOFF
      )
    ).toEqual([{ id: "principal-old", appId: "client-old" }]);
  });
});

describe("selectAppIdsWithUnprocessedServicePrincipals", () => {
  const principals = [
    {
      id: "principal-old",
      appId: "client-old",
      displayName: APP,
      createdDateTime: OLD
    },
    {
      id: "principal-new",
      appId: "client-old",
      displayName: APP,
      createdDateTime: NEW
    }
  ];

  it("blocks an application whose matching principal was not selected", () => {
    expect(
      selectAppIdsWithUnprocessedServicePrincipals(
        principals,
        APP,
        ["client-old"],
        [{ id: "principal-old", appId: "client-old" }]
      )
    ).toEqual(["client-old"]);
  });

  it("blocks an application whose principal has no usable creation time", () => {
    expect(
      selectAppIdsWithUnprocessedServicePrincipals(
        [{ id: "principal-undated", appId: "client-old", displayName: APP }],
        APP,
        ["client-old"],
        []
      )
    ).toEqual(["client-old"]);
  });

  it("does not block when every matching principal was selected", () => {
    expect(
      selectAppIdsWithUnprocessedServicePrincipals(
        [principals[0]],
        APP,
        ["client-old"],
        [{ id: "principal-old", appId: "client-old" }]
      )
    ).toEqual([]);
  });

  it("ignores principals belonging to another application or display name", () => {
    expect(
      selectAppIdsWithUnprocessedServicePrincipals(
        [
          { id: "other-app", appId: "client-other", displayName: APP },
          {
            id: "other-name",
            appId: "client-old",
            displayName: "unrelated-app"
          }
        ],
        APP,
        ["client-old"],
        []
      )
    ).toEqual([]);
  });

  it("rejects a non-array service principal response", () => {
    expect(() =>
      selectAppIdsWithUnprocessedServicePrincipals(null, APP, [], [])
    ).toThrow("Microsoft Graph service principals");
  });
});

describe("selectExpiredEnvironments", () => {
  it("selects old prefixed environments from paginated API data", () => {
    expect(
      selectExpiredEnvironments(
        [
          {
            environments: [
              { name: "radtest-old", created_at: OLD },
              { name: "radtest-new", created_at: NEW },
              { name: "production", created_at: OLD }
            ]
          }
        ],
        "radtest-",
        CUTOFF
      )
    ).toEqual(["radtest-old"]);
  });

  it.each([
    ["missing", {}],
    ["null", { created_at: null }],
    ["malformed", { created_at: "not-a-date" }]
  ])(
    "does not select an environment with %s creation data",
    (_label, fields) => {
      expect(
        selectExpiredEnvironments(
          [{ environments: [{ name: "radtest-unsafe", ...fields }] }],
          "radtest-",
          CUTOFF
        )
      ).toEqual([]);
    }
  );

  it("rejects malformed pages and non-array responses", () => {
    expect(() => selectExpiredEnvironments([null], "radtest-", CUTOFF)).toThrow(
      "GitHub Environments page did not include an environments array"
    );
    expect(() => selectExpiredEnvironments(null, "radtest-", CUTOFF)).toThrow(
      "did not return a JSON array"
    );
  });

  it("refuses a blank prefix, which would select every environment", () => {
    expect(() =>
      selectExpiredEnvironments([{ environments: [] }], " ", CUTOFF)
    ).toThrow("An environment prefix is required");
  });
});

describe("selectUnfinishedDeleteRuns", () => {
  const title = (environment: string) =>
    `Radius - Delete ${environment} [radius:v1 app=todo] azure-cleanup-1-1`;
  const page = (total: number, runs: unknown[]) => ({
    total_count: total,
    workflow_runs: runs
  });

  // An older cleanup can lose its watch, then delete the environment, so the
  // check must find its run from the run list, not from the environments.
  it("selects unfinished Azure delete runs from every page, once each", () => {
    expect(
      selectUnfinishedDeleteRuns(
        [
          page(6, [
            { id: 1, display_title: title("radtest-a"), status: "completed" },
            { id: 2, display_title: title("radtest-b"), status: "queued" },
            { id: 3, display_title: title("radtest-aws-c"), status: "queued" }
          ]),
          page(6, [
            { id: 2, display_title: title("radtest-b"), status: "queued" },
            { id: 4, display_title: title("radtest-gone"), status: "waiting" },
            { id: 5, display_title: title("production"), status: "queued" },
            { id: 7, display_title: title("radtest-d"), status: "in_progress" }
          ])
        ],
        "radtest-",
        1000
      )
    ).toEqual(["2", "4", "7"]);
  });

  it("selects only AWS runs for the AWS prefix", () => {
    expect(
      selectUnfinishedDeleteRuns(
        [
          page(2, [
            { id: 3, display_title: title("radtest-aws-c"), status: "queued" },
            { id: 4, display_title: title("radtest-b"), status: "queued" }
          ])
        ],
        "radtest-aws-",
        1000
      )
    ).toEqual(["3"]);
  });

  it("counts an unfinished run whose title or ID cannot be read", () => {
    expect(
      selectUnfinishedDeleteRuns(
        [
          page(3, [
            { id: 6, display_title: 42, status: "in_progress" },
            null,
            { id: 0, display_title: title("radtest-a"), status: "queued" }
          ])
        ],
        "radtest-",
        1000
      )
    ).toEqual(["6", "with no ID"]);
  });

  it("returns nothing when every run has finished or none is listed", () => {
    expect(
      selectUnfinishedDeleteRuns(
        [
          page(1, [
            { id: 1, display_title: title("radtest-a"), status: "completed" }
          ])
        ],
        "radtest-",
        1000
      )
    ).toEqual([]);
    expect(selectUnfinishedDeleteRuns([page(0, [])], "radtest-", 3)).toEqual(
      []
    );
  });

  // The runs API returns at most `limit` runs for a filtered query, and a
  // missing page would hide a run, so either gap must stop the reset.
  it("rejects an incomplete or capped listing", () => {
    const runs = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        display_title: title("radtest-aws-c"),
        status: "completed"
      }));
    expect(
      selectUnfinishedDeleteRuns([page(2, runs(2))], "radtest-", 3)
    ).toEqual([]);
    expect(() =>
      selectUnfinishedDeleteRuns([page(3, runs(3))], "radtest-", 3)
    ).toThrow("3 delete-application.yml runs are listed");
    expect(() =>
      selectUnfinishedDeleteRuns(
        [page(2, runs(1)), page(1, runs(1))],
        "radtest-",
        3
      )
    ).toThrow("Only 1 of 2 delete-application.yml runs were listed");
  });

  it("rejects malformed input and a blank prefix", () => {
    expect(() => selectUnfinishedDeleteRuns({}, "radtest-", 3)).toThrow(
      "The workflow run listing did not return a JSON array."
    );
    expect(() =>
      selectUnfinishedDeleteRuns([{ workflow_runs: [] }], "radtest-", 3)
    ).toThrow("A workflow run listing page has no valid total_count.");
    expect(() =>
      selectUnfinishedDeleteRuns([page(-1, [])], "radtest-", 3)
    ).toThrow("no valid total_count");
    expect(() =>
      selectUnfinishedDeleteRuns([{ total_count: 0 }], "radtest-", 3)
    ).toThrow("A workflow run listing page did not return a JSON array.");
    expect(() => selectUnfinishedDeleteRuns([], " ", 3)).toThrow(
      "An environment prefix is required"
    );
  });
});
describe("selectPrefixedEnvironments", () => {
  // A cleanup with max_age_hours=0 and the clean-slate check both need every
  // leaked environment, so age and unreadable timestamps must not hide one.
  it("selects every prefixed environment across pages, whatever its age", () => {
    expect(
      selectPrefixedEnvironments(
        [
          {
            environments: [
              { name: "radtest-old", created_at: OLD },
              { name: "radtest-new", created_at: NEW },
              { name: "production", created_at: OLD }
            ]
          },
          { environments: [{ name: "radtest-undated" }, { name: 42 }, null] }
        ],
        "radtest-"
      )
    ).toEqual(["radtest-old", "radtest-new", "radtest-undated"]);
  });

  it("rejects malformed input and a blank prefix", () => {
    expect(() => selectPrefixedEnvironments([{}], "radtest-")).toThrow(
      "GitHub Environments page did not include an environments array"
    );
    expect(() => selectPrefixedEnvironments({}, "radtest-")).toThrow(
      "did not return a JSON array"
    );
    expect(() => selectPrefixedEnvironments([], "")).toThrow(
      "An environment prefix is required"
    );
  });
});

describe("selectExpiredDeployments", () => {
  it("selects old prefixed deployment records from paginated API data", () => {
    expect(
      selectExpiredDeployments(
        [
          [
            { id: 1, environment: "radtest-old", created_at: OLD },
            { id: 2, environment: "radtest-new", created_at: NEW },
            { id: 3, environment: "production", created_at: OLD }
          ],
          [{ id: 4, environment: "radtest-older", created_at: OLD }]
        ],
        "radtest-",
        CUTOFF
      )
    ).toEqual([1, 4]);
  });

  it.each([
    ["missing", {}],
    ["null", { created_at: null }],
    ["malformed", { created_at: "not-a-date" }]
  ])("does not select a record with %s creation data", (_label, fields) => {
    expect(
      selectExpiredDeployments(
        [[{ id: 9, environment: "radtest-unsafe", ...fields }]],
        "radtest-",
        CUTOFF
      )
    ).toEqual([]);
  });

  // The id addresses the record for deletion, so anything that is not a whole
  // number is not something this may act on.
  it.each([
    ["absent", {}],
    ["a string", { id: "12" }],
    ["fractional", { id: 1.5 }]
  ])("does not select a record whose id is %s", (_label, fields) => {
    expect(
      selectExpiredDeployments(
        [[{ environment: "radtest-old", created_at: OLD, ...fields }]],
        "radtest-",
        CUTOFF
      )
    ).toEqual([]);
  });

  it("rejects a response that is not an array", () => {
    expect(() => selectExpiredDeployments(null, "radtest-", CUTOFF)).toThrow(
      "did not return a JSON array"
    );
  });
});

describe("selectTestResourceGroups", () => {
  it("selects tagged CI-owned resource groups with the fixture prefix without waiting for age", () => {
    expect(
      selectTestResourceGroups(
        [
          {
            name: "radtest-canvas-old",
            tags: {
              "github-run-id": "1234",
              "radius-canvas-e2e": "true"
            }
          },
          {
            name: "radtest-canvas-just-created",
            tags: {
              "github-run-id": "5678",
              "radius-canvas-e2e": "true"
            }
          },
          {
            name: "radtest-canvas-local",
            tags: {
              "radius-canvas-e2e": "true"
            }
          },
          {
            name: "radtest-other",
            tags: {
              "github-run-id": "9999",
              "radius-canvas-e2e": "true"
            }
          }
        ],
        "radtest-canvas"
      )
    ).toEqual([
      { name: "radtest-canvas-old", runId: "1234" },
      { name: "radtest-canvas-just-created", runId: "5678" }
    ]);
  });

  it("does not select untagged resource groups even with the fixture prefix", () => {
    expect(
      selectTestResourceGroups(
        [
          { name: "radtest-canvas-missing-tags" },
          {
            name: "radtest-canvas-wrong-tag",
            tags: { "github-run-id": "1234", "radius-canvas-e2e": "false" }
          },
          {
            name: "radtest-canvas-malformed-run",
            tags: { "github-run-id": "local", "radius-canvas-e2e": "true" }
          }
        ],
        "radtest-canvas"
      )
    ).toEqual([]);
  });

  it("never selects the configured shared resource group", () => {
    expect(
      selectTestResourceGroups(
        [
          {
            name: "radtest-canvas-shared",
            tags: {
              "github-run-id": "1234",
              "radius-canvas-e2e": "true"
            }
          },
          {
            name: "radtest-canvas-disposable",
            tags: {
              "github-run-id": "5678",
              "radius-canvas-e2e": "true"
            }
          }
        ],
        "radtest-canvas",
        "RADTEST-CANVAS-SHARED"
      )
    ).toEqual([{ name: "radtest-canvas-disposable", runId: "5678" }]);
  });

  it("rejects an unreadable listing", () => {
    expect(() => selectTestResourceGroups({}, "radtest-canvas")).toThrow(
      "did not return a JSON array"
    );
  });
});

describe("selectExpectedRoleAssignments", () => {
  const scope = "/subscriptions/sub/resourceGroups/shared";
  const clusterScope = `${scope}/providers/Microsoft.ContainerService/managedClusters/aks`;
  const expected = [
    { roleDefinitionName: "Contributor", scope },
    {
      roleDefinitionName: "Azure Kubernetes Service RBAC Cluster Admin",
      scope: clusterScope
    }
  ];

  it("selects only allowlisted assignments for the exact principal", () => {
    expect(
      selectExpectedRoleAssignments(
        [
          {
            id: "assignment-1",
            principalId: "SP-1",
            roleDefinitionName: "Contributor",
            scope
          },
          {
            id: "assignment-2",
            principalId: "sp-1",
            roleDefinitionName: "Azure Kubernetes Service RBAC Cluster Admin",
            scope: clusterScope
          },
          {
            id: "baseline",
            principalId: "cluster-identity",
            roleDefinitionName: "Contributor",
            scope
          }
        ],
        "sp-1",
        expected
      )
    ).toEqual([
      {
        id: "assignment-1",
        roleDefinitionName: "Contributor",
        scope
      },
      {
        id: "assignment-2",
        roleDefinitionName: "Azure Kubernetes Service RBAC Cluster Admin",
        scope: clusterScope
      }
    ]);
  });

  it("refuses an unexpected role for the target principal", () => {
    expect(() =>
      selectExpectedRoleAssignments(
        [
          {
            id: "assignment-owner",
            principalId: "sp-1",
            roleDefinitionName: "Owner",
            scope
          }
        ],
        "sp-1",
        expected
      )
    ).toThrow(/Refusing to delete unexpected role assignment "Owner"/);
  });

  it.each([
    ["missing principal", "", "service-principal id"],
    [
      "malformed assignment",
      "sp-1",
      "did not include id, roleDefinitionName, and scope"
    ]
  ])("rejects %s input", (_label, principalId, message) => {
    expect(() =>
      selectExpectedRoleAssignments(
        principalId ?
          [{ id: "", principalId, roleDefinitionName: "Contributor", scope }]
        : [],
        principalId,
        expected
      )
    ).toThrow(message);
  });
});

describe("selectExpiredFallbackPullRequests", () => {
  it("selects only old fixture pull requests whose head uses the generated fallback shape", () => {
    expect(
      selectExpiredFallbackPullRequests(
        [
          [
            pull({ number: 7, createdAt: OLD, headRef: GENERATED_BRANCH }),
            pull({ number: 8, createdAt: NEW, headRef: GENERATED_BRANCH }),
            pull({
              number: 9,
              createdAt: OLD,
              headRef: "radius/setup-dev"
            }),
            pull({
              number: 10,
              createdAt: OLD,
              headRef: GENERATED_BRANCH,
              headRepository: "fork/repo"
            }),
            pull({
              number: 11,
              createdAt: OLD,
              headRef: GENERATED_BRANCH,
              baseRef: "feature"
            })
          ]
        ],
        BRANCH_PREFIX,
        REPOSITORY,
        DEFAULT_BRANCH,
        CUTOFF
      )
    ).toEqual([{ number: 7, headRef: GENERATED_BRANCH }]);
  });

  it("fails closed on malformed pull request identity or creation data", () => {
    expect(
      selectExpiredFallbackPullRequests(
        [
          { number: 0, created_at: OLD, head: { ref: GENERATED_BRANCH } },
          {
            number: 1,
            created_at: null,
            head: { ref: GENERATED_BRANCH }
          },
          { number: 2, created_at: OLD, head: null }
        ],
        BRANCH_PREFIX,
        REPOSITORY,
        DEFAULT_BRANCH,
        CUTOFF
      )
    ).toEqual([]);
  });
});

describe("selectOpenPullRequestHeadRefs", () => {
  it("selects open head refs from the fixture repository", () => {
    expect(
      selectOpenPullRequestHeadRefs(
        [
          [
            pull({ number: 1, createdAt: NEW, headRef: GENERATED_BRANCH }),
            pull({
              number: 2,
              createdAt: NEW,
              headRef: "radius/setup-fork-workflows-1",
              headRepository: "fork/repo"
            })
          ]
        ],
        REPOSITORY
      )
    ).toEqual([GENERATED_BRANCH]);
  });
});

describe("selectExpiredFallbackBranches", () => {
  it("selects exact old fallback refs and normalizes the refs/heads prefix", () => {
    expect(
      selectExpiredFallbackBranches(
        [
          [
            { ref: `refs/heads/${GENERATED_BRANCH}`, created_at: OLD },
            {
              ref: "refs/heads/radius/setup-new-workflows-1788177600000",
              created_at: NEW
            },
            { ref: "refs/heads/radius/setup-dev", created_at: OLD },
            { ref: "refs/heads/feature/other", created_at: OLD }
          ]
        ],
        BRANCH_PREFIX,
        CUTOFF
      )
    ).toEqual([GENERATED_BRANCH]);
  });

  it("does not select fallback refs without a valid commit creation time", () => {
    expect(
      selectExpiredFallbackBranches(
        [
          null,
          { ref: 42, created_at: OLD },
          { ref: `refs/heads/${GENERATED_BRANCH}` },
          { ref: `refs/heads/${GENERATED_BRANCH}`, created_at: "invalid" }
        ],
        BRANCH_PREFIX,
        CUTOFF
      )
    ).toEqual([]);
  });

  it("does not select fallback branches referenced by an open pull request", () => {
    expect(
      selectExpiredFallbackBranches(
        [{ ref: `refs/heads/${GENERATED_BRANCH}`, created_at: OLD }],
        BRANCH_PREFIX,
        CUTOFF,
        [GENERATED_BRANCH]
      )
    ).toEqual([]);
  });
});

function pull({
  number,
  createdAt,
  headRef,
  headRepository = REPOSITORY,
  baseRef = DEFAULT_BRANCH
}: {
  readonly number: number;
  readonly createdAt: string;
  readonly headRef: string;
  readonly headRepository?: string;
  readonly baseRef?: string;
}): unknown {
  return {
    number,
    created_at: createdAt,
    head: {
      ref: headRef,
      repo: { full_name: headRepository }
    },
    base: {
      ref: baseRef,
      repo: { full_name: REPOSITORY }
    }
  };
}

describe("selectStaleStatePackages", () => {
  const prefix = "ai-extensions-fixture-radius-state-";
  const cutoff = "2026-09-17T12:00:00Z";
  const stale = "2026-09-17T07:54:10Z";
  const fresh = "2026-09-17T17:30:33Z";

  it("selects every state package the fixture has left behind", () => {
    // Cleanup restores a pristine fixture and nothing shares it, so a package
    // whose environment is long gone is reclaimed rather than stranded.
    const packages = [
      [
        {
          name: `${prefix}radtest-6fe9780807f4-53cf5e9d4628`,
          updated_at: stale
        },
        {
          name: `${prefix}radtest-f471e24d92f0-181627bff61c`,
          updated_at: stale
        }
      ]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([
      `${prefix}radtest-6fe9780807f4-53cf5e9d4628`,
      `${prefix}radtest-f471e24d92f0-181627bff61c`
    ]);
  });

  it("leaves a package that is younger than the cutoff", () => {
    // The age check is the only thing standing between this sweep and a run
    // that is still writing its state.
    const packages = [
      [
        {
          name: `${prefix}radtest-f471e24d92f0-181627bff61c`,
          updated_at: fresh
        }
      ]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([]);
  });

  it("ignores packages outside the fixture's state prefix", () => {
    const packages = [
      [
        { name: "radius-project-canvas", updated_at: stale },
        {
          name: "some-other-repo-radius-state-radtest-1-aaaaaaaaaaaa",
          updated_at: stale
        }
      ]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([]);
  });

  it("ignores a package that shares the prefix but is not state", () => {
    // The writer always appends an environment slug and twelve hex characters,
    // so a package that merely starts with the prefix belongs to someone else.
    const packages = [
      [
        { name: `${prefix}radtest-1-not-hex-here`, updated_at: stale },
        { name: `${prefix}radtest-1-53cf5e9d462`, updated_at: stale },
        { name: `${prefix}53cf5e9d4628`, updated_at: stale }
      ]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([]);
  });

  it("keeps a package whose timestamp cannot be read", () => {
    // An unreadable timestamp must fail towards keeping data, never towards
    // deleting state that might still be in use.
    const packages = [
      [
        {
          name: `${prefix}radtest-1-aaaaaaaaaaaa`,
          updated_at: "not-a-timestamp"
        },
        { name: `${prefix}radtest-2-bbbbbbbbbbbb` }
      ]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([]);
  });

  it("flattens paginated pages", () => {
    const packages = [
      [{ name: `${prefix}radtest-1-aaaaaaaaaaaa`, updated_at: stale }],
      [{ name: `${prefix}radtest-2-bbbbbbbbbbbb`, updated_at: stale }]
    ];

    expect(selectStaleStatePackages(packages, prefix, cutoff)).toEqual([
      `${prefix}radtest-1-aaaaaaaaaaaa`,
      `${prefix}radtest-2-bbbbbbbbbbbb`
    ]);
  });

  it("refuses an empty prefix rather than matching every package", () => {
    expect(() => selectStaleStatePackages([], "  ", cutoff)).toThrow(
      /state package prefix is required/
    );
  });

  it("refuses a payload that is not an array", () => {
    expect(() =>
      selectStaleStatePackages({ packages: [] }, prefix, cutoff)
    ).toThrow(/GHCR packages did not return a JSON array/);
  });
});

describe("selectLeakedClusterWorkloads", () => {
  const prefix = "radtest-";
  const application = "cloud-e2e";
  const cutoff = "2026-09-17T12:00:00Z";
  const stale = "2026-09-16T21:41:02Z";
  const fresh = "2026-09-17T17:30:33Z";

  const workload = (
    kind: string,
    name: string,
    namespace: string,
    environment: string,
    creationTimestamp = stale
  ) => ({
    kind,
    metadata: {
      name,
      namespace,
      creationTimestamp,
      labels: {
        "radapp.io/application": application,
        "radapp.io/environment": environment
      }
    }
  });

  it("reclaims a workload the fixture left running", () => {
    // Observed leak: a Deployment still running 14 hours after its run, rolled
    // by every later run instead of being noticed as new.
    const payload = {
      items: [
        workload("Deployment", "sleeper", "default", "radtest-f471e24d92f0")
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([
      {
        kind: "Deployment",
        name: "sleeper",
        namespace: "default",
        environment: "radtest-f471e24d92f0"
      }
    ]);
  });

  it("leaves a workload a run may still be using", () => {
    // A reused object keeps the creation timestamp of the run that first
    // rendered it, so only a genuinely new object is protected here.
    const payload = {
      items: [
        workload("Deployment", "sleeper", "default", "radtest-live", fresh)
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([]);
  });

  it("keeps a workload whose creation timestamp cannot be read", () => {
    const payload = {
      items: [
        workload("Deployment", "sleeper", "default", "radtest-1", "not-a-time"),
        {
          kind: "Deployment",
          metadata: {
            name: "undated",
            namespace: "default",
            labels: {
              "radapp.io/application": application,
              "radapp.io/environment": "radtest-2"
            }
          }
        }
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([]);
  });

  it("ignores objects that carry no fixture environment label", () => {
    const payload = {
      items: [
        workload("Deployment", "someone-else", "default", "prod-environment"),
        {
          kind: "Deployment",
          metadata: { name: "bare", namespace: "default" }
        }
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([]);
  });

  it("ignores an object belonging to a different application", () => {
    // The environment prefix alone does not make somebody else's workload ours
    // to delete.
    const payload = {
      items: [workload("Deployment", "theirs", "default", "radtest-1")]
    };
    payload.items[0].metadata.labels["radapp.io/application"] = "other-app";

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([]);
  });

  it("ignores an object carrying no application label", () => {
    const payload = {
      items: [
        {
          kind: "Deployment",
          metadata: {
            name: "unlabelled",
            namespace: "default",
            creationTimestamp: stale,
            labels: { "radapp.io/environment": "radtest-1" }
          }
        }
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toEqual([]);
  });

  it("collects every kind the sweep is given", () => {
    const payload = {
      items: [
        workload("Deployment", "sleeper", "default", "radtest-1"),
        workload("HorizontalPodAutoscaler", "sleeper", "default", "radtest-1"),
        workload("Service", "sleeper", "default", "radtest-1")
      ]
    };

    expect(
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff).map(
        (item) => item.kind
      )
    ).toEqual(["Deployment", "HorizontalPodAutoscaler", "Service"]);
  });

  it("refuses the control-plane namespace as well as Kubernetes' own", () => {
    // Nothing this suite creates belongs in one, so a match there means the
    // label is being misread and deleting would be destructive.
    for (const namespace of [
      "kube-system",
      "kube-public",
      "kube-node-lease",
      "radius-system"
    ]) {
      const payload = {
        items: [workload("Deployment", "sleeper", namespace, "radtest-1")]
      };

      expect(() =>
        selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
      ).toThrow(new RegExp(`system namespace "${namespace}"`));
    }
  });

  it("refuses an object that is missing its identity", () => {
    const payload = {
      items: [
        {
          kind: "Deployment",
          metadata: {
            creationTimestamp: stale,
            labels: {
              "radapp.io/environment": "radtest-1",
              "radapp.io/application": application
            }
          }
        }
      ]
    };

    expect(() =>
      selectLeakedClusterWorkloads(payload, prefix, application, cutoff)
    ).toThrow(/is missing a kind, name or namespace/);
  });

  it("refuses an empty prefix rather than matching every environment", () => {
    expect(() =>
      selectLeakedClusterWorkloads({ items: [] }, " ", application, cutoff)
    ).toThrow(/environment prefix is required/);
  });

  it("refuses an empty application rather than matching every workload", () => {
    expect(() =>
      selectLeakedClusterWorkloads({ items: [] }, prefix, " ", cutoff)
    ).toThrow(/application name is required/);
  });

  it("refuses a payload that is not a kubectl list", () => {
    expect(() =>
      selectLeakedClusterWorkloads([], prefix, application, cutoff)
    ).toThrow(/Kubernetes objects did not return a JSON array/);
  });
});

describe("selectReclaimableGroupResources", () => {
  const cluster = "ai_extensions_aks";
  const clusterResource = {
    id: "/subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/ai_extensions_aks",
    name: cluster,
    type: "Microsoft.ContainerService/managedClusters"
  };
  const postgres = {
    id: "/subscriptions/s/resourceGroups/g/providers/Microsoft.DBforPostgreSQL/flexibleServers/pgsql-8278c35f7a31c8f7",
    name: "pgsql-8278c35f7a31c8f7",
    type: "Microsoft.DBforPostgreSQL/flexibleServers"
  };

  it("reclaims a recipe-created resource the application delete left behind", () => {
    expect(
      selectReclaimableGroupResources([clusterResource, postgres], cluster)
    ).toEqual([{ id: postgres.id, name: postgres.name, type: postgres.type }]);
  });

  it("keeps the cluster the suite deploys to", () => {
    expect(selectReclaimableGroupResources([clusterResource], cluster)).toEqual(
      []
    );
  });

  it("keeps a managed cluster it was not pointed at, rather than stranding its node group", () => {
    const other = {
      id: "/subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/other",
      name: "other",
      type: "Microsoft.ContainerService/managedClusters"
    };
    expect(
      selectReclaimableGroupResources([clusterResource, other], cluster)
    ).toEqual([]);
  });

  it("matches the cluster type however Azure cases it", () => {
    expect(
      selectReclaimableGroupResources(
        [
          {
            ...clusterResource,
            type: "microsoft.containerservice/managedClusters"
          }
        ],
        cluster
      )
    ).toEqual([]);
  });

  it("refuses a group that does not hold the configured cluster", () => {
    expect(() => selectReclaimableGroupResources([postgres], cluster)).toThrow(
      /does not contain cluster "ai_extensions_aks"/
    );
  });

  it("refuses an empty group, which cannot be the shared one", () => {
    expect(() => selectReclaimableGroupResources([], cluster)).toThrow(
      /refusing to delete any of its contents/
    );
  });

  it("refuses a resource missing an id, name or type", () => {
    expect(() =>
      selectReclaimableGroupResources(
        [clusterResource, { ...postgres, id: "" }],
        cluster
      )
    ).toThrow(/missing an id, name or type/);
  });

  it("refuses a payload that is not a resource list", () => {
    expect(() =>
      selectReclaimableGroupResources({ value: [] }, cluster)
    ).toThrow(/Azure resources did not return a JSON array/);
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "]
  ])("refuses a %s cluster name", (_label, name) => {
    expect(() =>
      selectReclaimableGroupResources([clusterResource], name)
    ).toThrow(/A cluster name is required/);
  });
});

describe("selectNamedApplications", () => {
  it("reports every application with the name, with or without tags", () => {
    // Setup can stop before it tags the application. The gate must still see it.
    expect(
      selectNamedApplications(
        [
          { id: "tagged", appId: "a1", displayName: APP, tags: APP_TAGS },
          { id: "untagged", appId: "a2", displayName: APP, tags: [] },
          { id: "bare", displayName: APP },
          { id: "other", appId: "a3", displayName: "unrelated" },
          "not an object"
        ],
        APP
      )
    ).toEqual([
      { id: "tagged", appId: "a1" },
      { id: "untagged", appId: "a2" },
      { id: "bare", appId: "(no appId)" }
    ]);
  });

  it("names an entry that has no id", () => {
    expect(selectNamedApplications([{ displayName: APP }], APP)).toEqual([
      { id: "(no id)", appId: "(no appId)" }
    ]);
  });

  it("requires a display name and an array", () => {
    expect(() => selectNamedApplications([], " ")).toThrow(
      /display name is required/
    );
    expect(() => selectNamedApplications({}, APP)).toThrow();
  });
});

describe("selectStatePackages", () => {
  const prefix = "ai-extensions-fixture-radius-state-";

  it("reports every state package, whatever its age or timestamp", () => {
    // A package without a readable `updated_at` is state that remains.
    expect(
      selectStatePackages(
        [
          [
            {
              name: `${prefix}radtest-6fe9780807f4-53cf5e9d4628`,
              updated_at: "2026-09-17T17:30:33Z"
            },
            { name: `${prefix}radtest-f471e24d92f0-181627bff61c` },
            {
              name: `${prefix}radtest-0123456789ab-aaaaaaaaaaaa`,
              updated_at: "not a date"
            }
          ]
        ],
        prefix
      )
    ).toEqual([
      `${prefix}radtest-6fe9780807f4-53cf5e9d4628`,
      `${prefix}radtest-f471e24d92f0-181627bff61c`,
      `${prefix}radtest-0123456789ab-aaaaaaaaaaaa`
    ]);
  });

  it("ignores packages outside the fixture's state prefix", () => {
    expect(
      selectStatePackages(
        [
          [
            { name: "radius-project-canvas" },
            { name: `${prefix}not-a-state-package` },
            { name: "some-other-repo-radius-state-radtest-1-aaaaaaaaaaaa" }
          ]
        ],
        prefix
      )
    ).toEqual([]);
  });

  it("requires a prefix", () => {
    expect(() => selectStatePackages([[]], " ")).toThrow(/prefix is required/);
  });
});

describe("each cloud's sweep selects only its own environments", () => {
  const azure = ENVIRONMENT_PREFIX;
  const aws = AWS_ENVIRONMENT_NAME_PREFIX;
  const statePrefix = "ai-extensions-fixture-radius-state-";
  const environmentNames = [
    "radtest-6fe9780807f4",
    "radtest-aws-6fe9780807f4",
    // Look-alikes: neither is an AWS environment.
    "radtest-aws6fe9780807",
    "radtest-awsx-1"
  ];
  const environments = [
    {
      environments: environmentNames.map((name) => ({ name, created_at: OLD }))
    }
  ];
  const expectedByCloud = {
    azure: ["radtest-6fe9780807f4", "radtest-aws6fe9780807", "radtest-awsx-1"],
    aws: ["radtest-aws-6fe9780807f4"]
  };

  it("keeps the AWS prefix in step with the suite's pin", () => {
    expect(SHARED_ENVIRONMENT_NAME_PREFIX).toBe(PINNED_ENVIRONMENT_NAME_PREFIX);
    expect(AWS_ENVIRONMENT_NAME_PREFIX).toBe(
      PINNED_AWS_ENVIRONMENT_NAME_PREFIX
    );
  });

  it.each([
    ["azure", azure],
    ["aws", aws]
  ] as const)("selects only %s environments", (cloud, prefix) => {
    expect(selectPrefixedEnvironments(environments, prefix)).toEqual(
      expectedByCloud[cloud]
    );
    expect(selectExpiredEnvironments(environments, prefix, CUTOFF)).toEqual(
      expectedByCloud[cloud]
    );
  });

  it.each([
    ["azure", azure],
    ["aws", aws]
  ] as const)("selects only %s deployment records", (cloud, prefix) => {
    const records = [
      environmentNames.map((environment, index) => ({
        id: index + 1,
        environment,
        created_at: OLD
      }))
    ];
    expect(
      selectExpiredDeployments(records, prefix, CUTOFF).map(
        (id) => environmentNames[id - 1]
      )
    ).toEqual(expectedByCloud[cloud]);
  });

  it.each([
    ["azure", azure],
    ["aws", aws]
  ] as const)("selects only %s state packages", (cloud, prefix) => {
    const packages = [
      environmentNames.map((environment) => ({
        name: `${statePrefix}${environment}-53cf5e9d4628`,
        updated_at: OLD
      }))
    ];
    const expected = expectedByCloud[cloud].map(
      (environment) => `${statePrefix}${environment}-53cf5e9d4628`
    );
    expect(
      selectStaleStatePackages(packages, `${statePrefix}${prefix}`, CUTOFF)
    ).toEqual(expected);
    expect(selectStatePackages(packages, `${statePrefix}${prefix}`)).toEqual(
      expected
    );
  });

  it.each([
    ["azure", azure],
    ["aws", aws]
  ] as const)("selects only %s cluster workloads", (cloud, prefix) => {
    const payload = {
      items: environmentNames.map((environment) => ({
        kind: "Deployment",
        metadata: {
          name: environment,
          namespace: "default",
          creationTimestamp: OLD,
          labels: {
            "radapp.io/application": "cloud-e2e",
            "radapp.io/environment": environment
          }
        }
      }))
    };
    expect(
      selectLeakedClusterWorkloads(payload, prefix, "cloud-e2e", CUTOFF).map(
        (entry) => entry.environment
      )
    ).toEqual(expectedByCloud[cloud]);
  });

  it("selects every package when the prefix names no environment", () => {
    // The prefix that stops at the repository is not scoped to a cloud.
    expect(
      selectStatePackages(
        [
          [
            { name: `${statePrefix}radtest-1-aaaaaaaaaaaa` },
            { name: `${statePrefix}radtest-aws-1-aaaaaaaaaaaa` }
          ]
        ],
        statePrefix
      )
    ).toHaveLength(2);
  });
});
