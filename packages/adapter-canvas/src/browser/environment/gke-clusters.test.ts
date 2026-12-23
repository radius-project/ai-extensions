import { describe, expect, it } from "vitest";
import {
  createDeferred,
  createFakeBrowser,
  createFakeElement,
  createFakeSelect,
  flushPromises,
  jsonResponse,
  textResponse
} from "../../../test/support/browser/fakes.js";
import type { HttpResponse } from "../ports.js";
import {
  DISCOVER_GKE_PATH,
  gkeClusterLabel,
  gkeClusterValue,
  gkeDiscoveryStatus,
  initializeGkeClusterPicker,
  parseGcpClusterChoice,
  parseGkeDiscovery
} from "./gke-clusters.js";

const PROFILE = {
  name: "gcp-dev",
  provider: "gcp",
  projectId: "contoso-dev",
  projectNumber: "123456789012",
  region: "us-central1"
};

describe("parseGcpClusterChoice", () => {
  it.each([
    ["kind", { gcpCluster: "kind" }],
    ["runner", { gcpCluster: "runner" }],
    [
      "gke:us-central1/demo",
      { gcpCluster: "gke", gkeLocation: "us-central1", gkeCluster: "demo" }
    ],
    ["gke:us-central1/", { gcpCluster: "kind" }],
    ["gke:/demo", { gcpCluster: "kind" }],
    ["gke:nothing", { gcpCluster: "kind" }],
    ["", { gcpCluster: "kind" }]
  ])("reads %j", (value, choice) => {
    expect(parseGcpClusterChoice(value)).toEqual(choice);
  });

  it("round-trips a GKE value", () => {
    expect(
      parseGcpClusterChoice(gkeClusterValue("us-central1-a", "demo"))
    ).toEqual({
      gcpCluster: "gke",
      gkeLocation: "us-central1-a",
      gkeCluster: "demo"
    });
  });
});

describe("parseGkeDiscovery", () => {
  it("keeps named clusters and drops malformed ones", () => {
    expect(
      parseGkeDiscovery({
        simulated: true,
        clusters: [
          {
            name: "demo",
            location: "us-central1",
            mode: "Autopilot",
            usable: true
          },
          {
            name: "std",
            location: "us-central1-a",
            usable: false,
            reason: "off"
          },
          { name: "", location: "us-central1" },
          { name: "x" },
          "bad"
        ]
      })
    ).toEqual({
      simulated: true,
      error: "",
      clusters: [
        {
          name: "demo",
          location: "us-central1",
          mode: "Autopilot",
          usable: true,
          reason: ""
        },
        {
          name: "std",
          location: "us-central1-a",
          mode: "Standard",
          usable: false,
          reason: "off"
        }
      ]
    });
    expect(parseGkeDiscovery(null)).toEqual({
      clusters: [],
      simulated: false,
      error: ""
    });
  });
});

describe("GKE picker text", () => {
  const cluster = {
    name: "demo",
    location: "us-central1",
    mode: "Autopilot",
    usable: true,
    reason: ""
  };

  it("names the cluster, its mode, and why it can't be used", () => {
    expect(gkeClusterLabel(cluster)).toBe("GKE: demo (Autopilot, us-central1)");
    expect(
      gkeClusterLabel({ ...cluster, usable: false, reason: "It is STOPPING." })
    ).toBe(
      "GKE: demo (Autopilot, us-central1), can't be used: It is STOPPING."
    );
  });

  it.each([
    [{ clusters: [cluster], simulated: false, error: "denied" }, "denied"],
    [{ clusters: [cluster], simulated: true, error: "" }, "simulated"],
    [
      { clusters: [], simulated: false, error: "" },
      "No GKE clusters in us-central1"
    ],
    [{ clusters: [cluster], simulated: false, error: "" }, ""]
  ])("says %j", (discovery, text) => {
    const status = gkeDiscoveryStatus(discovery, "us-central1");
    if (text === "") expect(status).toBe("");
    else expect(status).toContain(text);
  });
});

describe("initializeGkeClusterPicker", () => {
  function page() {
    const browser = createFakeBrowser();
    const select = createFakeSelect("gcp-cluster-select");
    for (const [value, label] of [
      ["kind", "Local kind cluster (self-hosted runner)"],
      ["runner", "The deploy runner's own cluster"]
    ] as const) {
      select.appendChild(browser.context.dom.createOption({ value, label }));
    }
    const status = createFakeElement("gcp-cluster-status");
    status.hidden = true;
    browser.document.add(select);
    browser.document.add(status);
    const picker = initializeGkeClusterPicker(browser.context);
    if (!picker) throw new Error("expected a picker");
    return { browser, select, status, picker };
  }

  const values = (select: ReturnType<typeof createFakeSelect>) =>
    Array.from(select.options).map((option) => option.value);

  it("needs its select and status", () => {
    expect(initializeGkeClusterPicker(createFakeBrowser().context)).toBeNull();
  });

  it("lists the discovered clusters before kind and runner and picks the first usable one", async () => {
    const { browser, select, status, picker } = page();
    browser.net.handle(DISCOVER_GKE_PATH, (init) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        projectId: "contoso-dev",
        region: "us-central1"
      });
      expect(status.textContent).toContain("Looking for GKE clusters");
      return jsonResponse({
        simulated: false,
        clusters: [
          {
            name: "busy",
            location: "us-central1",
            usable: false,
            reason: "It is PROVISIONING."
          },
          {
            name: "demo",
            location: "us-central1",
            mode: "Autopilot",
            usable: true
          }
        ]
      });
    });
    await picker.load(PROFILE);
    expect(values(select)).toEqual([
      "gke:us-central1/busy",
      "gke:us-central1/demo",
      "kind",
      "runner"
    ]);
    expect(select.value).toBe("gke:us-central1/demo");
    expect(select.children[0]?.getAttribute("disabled")).toBe("true");
    expect(select.children[2]?.textContent).toBe(
      "Local kind cluster (self-hosted runner)"
    );
    expect(status.hidden).toBe(true);
  });

  it("replaces the last load's clusters and falls back to kind when none can be used", async () => {
    const { browser, select, status, picker } = page();
    browser.net.handle(DISCOVER_GKE_PATH, () =>
      jsonResponse({
        clusters: [{ name: "demo", location: "us-central1", usable: true }]
      })
    );
    await picker.load(PROFILE);
    browser.net.handle(DISCOVER_GKE_PATH, () => jsonResponse({ clusters: [] }));
    await picker.load(PROFILE);
    expect(values(select)).toEqual(["kind", "runner"]);
    expect(select.value).toBe("kind");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toContain("scripts/gke-up.sh");
  });

  it("says a fake cluster is simulated", async () => {
    const { browser, status, picker } = page();
    browser.net.handle(DISCOVER_GKE_PATH, () =>
      jsonResponse({
        simulated: true,
        clusters: [
          { name: "radius-demo", location: "us-central1", usable: true }
        ]
      })
    );
    await picker.load(PROFILE);
    expect(status.textContent).toContain("simulated");
  });

  it("keeps kind available when discovery fails", async () => {
    const { browser, select, status, picker } = page();
    browser.net.handle(DISCOVER_GKE_PATH, () => textResponse("boom", false));
    await picker.load({ ...PROFILE, projectId: undefined, region: undefined });
    expect(values(select)).toEqual(["kind", "runner"]);
    expect(status.textContent).toContain(
      "You can still use the local kind cluster"
    );
  });

  it("copes with a select that has no fixed options, or one without text", async () => {
    const browser = createFakeBrowser();
    const select = createFakeSelect("gcp-cluster-select");
    const status = createFakeElement("gcp-cluster-status");
    browser.document.add(select);
    browser.document.add(status);
    const picker = initializeGkeClusterPicker(browser.context);
    browser.net.handle(DISCOVER_GKE_PATH, () => jsonResponse({ clusters: [] }));
    await picker?.load(PROFILE);
    expect(select.value).toBe("");
    select.options.push({ value: "kind", textContent: null, selected: false });
    await picker?.load(PROFILE);
    expect(select.children[0]?.textContent).toBe("kind");
  });

  it("drops a response for an earlier profile", async () => {
    const { browser, select, picker } = page();
    const slow = createDeferred<HttpResponse>();
    browser.net.handle(DISCOVER_GKE_PATH, () => slow.promise);
    const first = picker.load(PROFILE);
    browser.net.handle(DISCOVER_GKE_PATH, () =>
      jsonResponse({
        clusters: [{ name: "second", location: "us-central1", usable: true }]
      })
    );
    await picker.load(PROFILE);
    slow.resolve(
      jsonResponse({
        clusters: [{ name: "first", location: "us-central1", usable: true }]
      })
    );
    await first;
    await flushPromises();
    expect(values(select)).toEqual([
      "gke:us-central1/second",
      "kind",
      "runner"
    ]);
  });
});
