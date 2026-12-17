import { describe, expect, it } from "vitest";
import {
  CHANGE_BOUNDARY_STEP,
  MAX_PREFLIGHT_RUN_ATTEMPTS,
  attemptStoppedBeforeChanges,
  preflightAttemptsToInspect,
  runStoppedBeforeChanges
} from "./workflow-preflight.js";

const step = (name: string, conclusion: string | null) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion
});
const job = (steps: unknown[], status = "completed") => ({ status, steps });
const page = (...jobs: unknown[]) => ({ total_count: jobs.length, jobs });
const detect = job([step("Determine provider", "success")]);
const stopped = job([
  step("Check AWS deployment inputs", "failure"),
  step(CHANGE_BOUNDARY_STEP, "skipped"),
  step("Teardown", "skipped")
]);

describe("attemptStoppedBeforeChanges", () => {
  it.each([
    ["a deploy job that failed before setup", page(detect, stopped), true],
    [
      "a skipped sibling job with no steps",
      page(detect, job([]), stopped),
      true
    ],
    [
      "setup that failed after starting",
      page(detect, job([step(CHANGE_BOUNDARY_STEP, "failure")])),
      false
    ],
    [
      "setup that succeeded",
      page(job([step(CHANGE_BOUNDARY_STEP, "success")])),
      false
    ],
    [
      "setup that was cancelled while running",
      page(job([step(CHANGE_BOUNDARY_STEP, "cancelled")])),
      false
    ],
    [
      "a second job that reached setup",
      page(stopped, job([step(CHANGE_BOUNDARY_STEP, "success")])),
      false
    ],
    ["no job with the boundary step", page(detect), false],
    [
      "a renamed boundary step",
      page(job([step("Set up the control plane", "skipped")])),
      false
    ],
    [
      "a job still running",
      page(detect, job(stopped.steps, "in_progress")),
      false
    ],
    ["a job without a step list", page({ status: "completed" }), false],
    ["a malformed job", page(null), false],
    [
      "a malformed step",
      page(job([null, step(CHANGE_BOUNDARY_STEP, "skipped")])),
      true
    ],
    [
      "an incomplete job list",
      { total_count: 3, jobs: [detect, stopped] },
      false
    ],
    ["an empty job list", page(), false],
    ["a missing job list", { total_count: 0 }, false],
    ["no page", null, false]
  ])("returns %s => %s", (_name, input, expected) => {
    expect(attemptStoppedBeforeChanges(input)).toBe(expected);
  });
});

describe("runStoppedBeforeChanges", () => {
  it("requires every attempt to have stopped before changes", () => {
    const reached = page(job([step(CHANGE_BOUNDARY_STEP, "failure")]));
    expect(runStoppedBeforeChanges([page(stopped)])).toBe(true);
    expect(runStoppedBeforeChanges([page(stopped), page(stopped)])).toBe(true);
    expect(runStoppedBeforeChanges([reached, page(stopped)])).toBe(false);
    expect(runStoppedBeforeChanges([])).toBe(false);
  });

  it("refuses more attempts than it inspects", () => {
    const attempts = Array.from(
      { length: MAX_PREFLIGHT_RUN_ATTEMPTS + 1 },
      () => page(stopped)
    );
    expect(runStoppedBeforeChanges(attempts.slice(1))).toBe(true);
    expect(runStoppedBeforeChanges(attempts)).toBe(false);
  });
});

describe("preflightAttemptsToInspect", () => {
  it.each([
    [{ status: "completed", conclusion: "failure", attempt: 1 }, 1],
    [{ status: "completed", conclusion: "cancelled", attempt: 2 }, 2],
    [{ status: "completed", conclusion: "timed_out", attempt: 10 }, 10],
    [{ status: "completed", conclusion: "failure", attempt: 11 }, 0],
    [{ status: "completed", conclusion: "failure", attempt: 0 }, 0],
    [{ status: "completed", conclusion: "failure", attempt: 1.5 }, 0],
    [{ status: "completed", conclusion: "failure", attempt: "1" }, 0],
    [{ status: "completed", conclusion: "failure" }, 0],
    [{ status: "completed", conclusion: "success", attempt: 1 }, 0],
    [{ status: "completed", conclusion: "", attempt: 1 }, 0],
    [{ status: "completed", conclusion: null, attempt: 1 }, 0],
    [{ status: "in_progress", conclusion: "failure", attempt: 1 }, 0]
  ])("maps %j to %i", (run, expected) => {
    expect(preflightAttemptsToInspect(run)).toBe(expected);
  });
});
