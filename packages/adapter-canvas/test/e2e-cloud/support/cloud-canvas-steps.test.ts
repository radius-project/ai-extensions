import { describe, expect, it } from "vitest";
import {
  beginTrackedDispatch,
  createWorkflowRunLedger
} from "./cloud-canvas-steps.js";

// Every deploy, delete, and verify dispatch goes through these, and teardown
// keeps the fixture's state and lease while the ledger says untracked.
describe("beginTrackedDispatch", () => {
  it("records the run it finds, in the stage too, and clears the mark it set", async () => {
    const runs = createWorkflowRunLedger();
    const stage = new Set<string>();
    const dispatch = beginTrackedDispatch(runs, stage);
    expect(runs.untracked).toBe(true);

    await expect(dispatch.track(async () => "41")).resolves.toBe("41");
    expect(runs).toEqual({ owned: new Set(["41"]), untracked: false });
    expect(stage).toEqual(new Set(["41"]));
  });

  // The click's response failing, or a wait timing out, throws before the
  // run is found, so nothing calls track.
  it("stays untracked when the dispatch fails before its run is found", () => {
    const runs = createWorkflowRunLedger();
    beginTrackedDispatch(runs);
    expect(runs).toEqual({ owned: new Set(), untracked: true });
  });

  it("stays untracked, records nothing, and rethrows when finding the run fails", async () => {
    const runs = createWorkflowRunLedger();
    const stage = new Set<string>();
    const dispatch = beginTrackedDispatch(runs, stage);
    const failure = new Error("no new delete-application.yml run appeared");

    await expect(dispatch.track(() => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(runs).toEqual({ owned: new Set(), untracked: true });
    expect(stage).toEqual(new Set());
  });

  it("keeps an earlier dispatch untracked after a later one is found", async () => {
    const runs = createWorkflowRunLedger();
    beginTrackedDispatch(runs);
    const later = beginTrackedDispatch(runs);

    await later.track(() => "42");
    expect(runs).toEqual({ owned: new Set(["42"]), untracked: true });
  });

  it("stays tracked when a later read of the same run fails", async () => {
    const runs = createWorkflowRunLedger();
    const dispatch = beginTrackedDispatch(runs);
    await dispatch.track(() => "43");

    await expect(
      dispatch.track(() => {
        throw new Error("transient");
      })
    ).rejects.toThrow("transient");
    expect(runs).toEqual({ owned: new Set(["43"]), untracked: false });
  });
});
