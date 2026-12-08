import { describe, expect, it } from "vitest";
import {
  describeLocalSleepRisks,
  readLocalSleepRisks
} from "./local-sleep-warning.js";

const AC = "Now drawing from 'AC Power'\n -InternalBattery-0\t78%; AC attached";
const BATTERY =
  "Now drawing from 'Battery Power'\n -InternalBattery-0\t64%; discharging";
const CAFFEINATED = [
  "Listed by owning process:",
  '   pid 20898(caffeinate): [0x0002] 00:00:10 PreventUserIdleSystemSleep named: "caffeinate command-line tool"'
].join("\n");
const UNGUARDED = [
  "Listed by owning process:",
  '   pid 554(powerd): [0x0001] 00:00:05 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"'
].join("\n");

const local = {
  platform: "darwin" as const,
  continuousIntegration: false
};

describe("describeLocalSleepRisks", () => {
  it("warns nothing when plugged in and under caffeinate", () => {
    expect(
      describeLocalSleepRisks({
        ...local,
        battery: AC,
        assertions: CAFFEINATED
      })
    ).toEqual([]);
  });

  it("warns about battery power", () => {
    expect(
      describeLocalSleepRisks({
        ...local,
        battery: BATTERY,
        assertions: CAFFEINATED
      })
    ).toEqual([
      "This Mac is on battery power and may sleep during the run. Plug it in."
    ]);
  });

  it("warns when only another process holds a sleep assertion", () => {
    expect(
      describeLocalSleepRisks({ ...local, battery: AC, assertions: UNGUARDED })
    ).toEqual([expect.stringContaining("Run it under `caffeinate -dims`")]);
  });

  it("warns about both when pmset can't be read", () => {
    expect(
      describeLocalSleepRisks({ ...local, battery: null, assertions: null })
    ).toHaveLength(2);
  });

  it.each([
    ["in CI", { platform: "darwin" as const, continuousIntegration: true }],
    ["off macOS", { platform: "linux" as const, continuousIntegration: false }]
  ])("warns nothing %s", (_label, where) => {
    expect(
      describeLocalSleepRisks({ ...where, battery: BATTERY, assertions: null })
    ).toEqual([]);
  });
});

describe("readLocalSleepRisks", () => {
  it("reads both pmset outputs on a local Mac", async () => {
    const calls: string[] = [];
    const warnings = await readLocalSleepRisks(
      async (command, args) => {
        calls.push([command, ...args].join(" "));
        return {
          code: 0,
          stdout: args[1] === "batt" ? BATTERY : CAFFEINATED,
          stderr: ""
        };
      },
      "darwin",
      false
    );
    expect(calls).toEqual(["pmset -g batt", "pmset -g assertions"]);
    expect(warnings).toHaveLength(1);
  });

  it("treats a failed or missing pmset as unreadable", async () => {
    let first = true;
    const warnings = await readLocalSleepRisks(
      async () => {
        if (first) {
          first = false;
          throw new Error("ENOENT");
        }
        return { code: 1, stdout: "", stderr: "denied" };
      },
      "darwin",
      false
    );
    expect(warnings).toHaveLength(2);
  });

  it("runs nothing in CI", async () => {
    const calls: string[] = [];
    expect(
      await readLocalSleepRisks(
        async (command) => {
          calls.push(command);
          return { code: 0, stdout: "", stderr: "" };
        },
        "darwin",
        true
      )
    ).toEqual([]);
    expect(calls).toEqual([]);
  });
});
