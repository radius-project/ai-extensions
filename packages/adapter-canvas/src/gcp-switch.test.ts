import { describe, expect, it } from "vitest";
import { readGcpSwitch } from "./gcp-switch.js";

describe("GCP switch", () => {
  it.each([
    [{}, false, false],
    [{ RADIUS_CANVAS_GCP: "0" }, false, false],
    [{ RADIUS_CANVAS_GCP: "true" }, false, false],
    [{ RADIUS_CANVAS_GCP_FAKE: "1" }, false, false],
    [{ RADIUS_CANVAS_GCP: "1" }, true, false],
    [{ RADIUS_CANVAS_GCP: "1", RADIUS_CANVAS_GCP_FAKE: "yes" }, true, false],
    [{ RADIUS_CANVAS_GCP: "1", RADIUS_CANVAS_GCP_FAKE: "1" }, true, true]
  ])("reads %j as enabled=%s fake=%s", (environment, enabled, fake) => {
    expect(readGcpSwitch(environment)).toEqual({ enabled, fake });
  });
});
