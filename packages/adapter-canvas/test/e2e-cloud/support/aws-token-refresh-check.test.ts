import { describe, expect, it } from "vitest";
import {
  AWS_TOKEN_REFRESH_LINE,
  measureTokenRefreshGap,
  readJobLogLines,
  readKubernetesCreation
} from "./aws-token-refresh-check.js";

// A deploy job's log as the jobs API returns it: seven fractional digits,
// then the line. The refresher's watcher repeats its line every two minutes,
// and `rad deploy` prints its completion text some time after its last write.
function deployLog(completeAt: string, extra: string[] = []): string {
  return [
    "2026-11-17T05:00:00.1000000Z ##[group]Run rad commands",
    "2026-11-17T05:00:01.0000000Z Generating fresh EKS token...",
    `2026-11-17T05:00:02.5000000Z ${AWS_TOKEN_REFRESH_LINE}`,
    "2026-11-17T05:00:03.0000000Z ##[group]rad deploy .radius/app.bicep --environment radtest-aws-run1-main",
    "2026-11-17T05:00:04.0000000Z Building .radius/app.bicep...",
    "2026-11-17T05:00:05.0000000Z Deployment In Progress...",
    `2026-11-17T05:02:02.5000000Z ${AWS_TOKEN_REFRESH_LINE}`,
    ...extra,
    `${completeAt} Deployment Complete`,
    `${completeAt} ##[endgroup]`,
    "2026-11-17T05:30:00.0000000Z ✅ Deployment complete."
  ].join("\n");
}

describe("readJobLogLines", () => {
  it("reads API and `gh run view --log` lines, and skips lines without a timestamp", () => {
    expect(
      readJobLogLines(
        [
          "2026-11-17T05:00:02.5000000Z AWS tokens refreshed.\r",
          "deploy\tRun rad commands\t2026-11-17T05:00:03Z Deployment Complete",
          "a continuation line",
          ""
        ].join("\n")
      )
    ).toEqual([
      {
        at: Date.parse("2026-11-17T05:00:02.500Z"),
        timestamp: "2026-11-17T05:00:02Z",
        text: "AWS tokens refreshed."
      },
      {
        at: Date.parse("2026-11-17T05:00:03.000Z"),
        timestamp: "2026-11-17T05:00:03Z",
        text: "Deployment Complete"
      }
    ]);
  });
});

// What `kubectl get secrets -A -o json` lists for the fixture: the late
// write's Secret, created at `createdAt`, and the client's.
function secrets(
  createdAt: unknown,
  late: Record<string, unknown> = {}
): unknown {
  return {
    kind: "List",
    items: [
      {
        kind: "Secret",
        metadata: {
          name: "cloud-e2e-mysql-client",
          namespace: "default",
          creationTimestamp: "2026-11-17T05:03:00Z"
        }
      },
      {
        kind: "Secret",
        metadata: {
          name: "cloud-e2e-late-write",
          namespace: "default",
          creationTimestamp: createdAt,
          ...late
        }
      }
    ]
  };
}

// The stage's whole judgement: the first token from the log, the write from
// the API server.
function judge(log: string, listing: unknown) {
  return measureTokenRefreshGap(
    log,
    readKubernetesCreation(listing, "Secret", "default", "cloud-e2e-late-write")
  );
}

describe("measureTokenRefreshGap", () => {
  it("fails a deploy that finished past 15 minutes when its late write came before", () => {
    const gap = judge(
      deployLog("2026-11-17T05:16:20.5000000Z"),
      secrets("2026-11-17T05:14:00Z")
    );
    expect(gap).toEqual({
      firstRefreshAt: "2026-11-17T05:00:02Z",
      writeAt: "2026-11-17T05:14:00Z",
      write: "Secret default/cloud-e2e-late-write",
      gapMinutes: 14,
      exceedsTokenLifetime: false,
      report:
        "The API server created Secret default/cloud-e2e-late-write at 2026-11-17T05:14:00Z, 14 minutes after the first AWS token refresh (2026-11-17T05:00:02Z), not past the 15-minute EKS token lifetime and the API server's 2-minute token review cache, so this deploy doesn't prove token refresh. The fixture app needs a Kubernetes write later in the deploy."
    });
  });

  it("passes a late write the API server created past 17 minutes, whatever the log's completion line says", () => {
    const log = deployLog("2026-11-17T05:16:30.0000000Z")
      .split("\n")
      .filter((line) => !line.endsWith("Deployment Complete"))
      .join("\n");
    expect(judge(log, secrets("2026-11-17T05:18:20Z"))).toMatchObject({
      writeAt: "2026-11-17T05:18:20Z",
      gapMinutes: 18.3,
      exceedsTokenLifetime: true,
      report:
        "The API server created Secret default/cloud-e2e-late-write at 2026-11-17T05:18:20Z, 18.3 minutes after the first AWS token refresh (2026-11-17T05:00:02Z), past the 15-minute EKS token lifetime and the API server's 2-minute token review cache, so the refreshed token kept the deploy signed in."
    });
  });

  it("fails a write past the token's 15 minutes but inside the API server's token review cache", () => {
    // The original token, reviewed at 14:59, can still be accepted at 16:30.
    expect(
      judge(
        deployLog("2026-11-17T05:20:00.0000000Z"),
        secrets("2026-11-17T05:16:30Z")
      ).exceedsTokenLifetime
    ).toBe(false);
  });

  it("starts the clock at the refresher's first line to the millisecond, and passes only past 17 minutes", () => {
    // The first line is at 05:00:02.5, so 05:17:02 is half a second short.
    const log = deployLog("2026-11-17T05:20:00.0000000Z");
    expect(
      judge(log, secrets("2026-11-17T05:17:02Z")).exceedsTokenLifetime
    ).toBe(false);
    expect(
      judge(log, secrets("2026-11-17T05:17:03Z")).exceedsTokenLifetime
    ).toBe(true);
  });

  it("fails when the refresher never started", () => {
    expect(() =>
      judge(
        "2026-11-17T05:20:00.0000000Z Deployment Complete",
        secrets("2026-11-17T05:20:00Z")
      )
    ).toThrow(
      'The deploy log has no "AWS tokens refreshed." line, so the AWS token refresher never started.'
    );
  });
});

describe("readKubernetesCreation", () => {
  const log = deployLog("2026-11-17T05:30:00.0000000Z");

  it("reads the API server's time, with or without fractional seconds", () => {
    expect(
      readKubernetesCreation(
        secrets("2026-11-17T05:16:20.250Z"),
        "Secret",
        "default",
        "cloud-e2e-late-write"
      )
    ).toEqual({
      object: "Secret default/cloud-e2e-late-write",
      at: Date.parse("2026-11-17T05:16:20.250Z"),
      timestamp: "2026-11-17T05:16:20.250Z"
    });
  });

  it.each([
    ["is missing", undefined, "no readable creationTimestamp (null)"],
    ["is null", null, "no readable creationTimestamp (null)"],
    ["is a number", 1763356580, "no readable creationTimestamp (1763356580)"],
    ["is empty", "", 'no readable creationTimestamp ("")'],
    [
      "is not UTC",
      "2026-11-17T06:16:20+01:00",
      'no readable creationTimestamp ("2026-11-17T06:16:20+01:00")'
    ],
    [
      "is not a time",
      "2026-11-17T25:61:00Z",
      'no readable creationTimestamp ("2026-11-17T25:61:00Z")'
    ]
  ])(
    "fails closed when the late write's creationTimestamp %s",
    (_label, createdAt, message) => {
      expect(() => judge(log, secrets(createdAt))).toThrow(
        `Secret default/cloud-e2e-late-write has ${message}, so its write time is unknown.`
      );
    }
  );

  it.each([
    [
      "a listing with no items",
      {},
      'The Secret listing carried no "items" array'
    ],
    ["no listing", null, 'The Secret listing carried no "items" array'],
    [
      "a listing without the late write",
      { items: [] },
      "Secret default/cloud-e2e-late-write isn't on the cluster"
    ],
    [
      "the late write only in another namespace",
      secrets("2026-11-17T05:16:20Z", { namespace: "default-cloud-e2e" }),
      "Secret default/cloud-e2e-late-write isn't on the cluster"
    ],
    [
      "two entries for the late write",
      {
        items: [
          ...(secrets("2026-11-17T05:16:20Z") as { items: unknown[] }).items,
          ...(secrets("2026-11-17T05:17:20Z") as { items: unknown[] }).items
        ]
      },
      "The listing has 2 entries for Secret default/cloud-e2e-late-write."
    ]
  ])("fails closed on %s", (_label, listing, message) => {
    expect(() => judge(log, listing)).toThrow(message);
  });
});
