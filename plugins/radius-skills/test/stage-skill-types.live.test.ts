// Opt-in compatibility test for the latest stable Radius release. The stage
// skill tests serve synthetic type definitions, so they cannot show an upstream
// change to the generated index or types files. This test runs types.mjs, as
// the skills do, against a real rad binary: types.mjs asks rad for its release
// commit and reads the definitions that Radius generated at that commit.
//
// The live-upstream workflow enables this test only on scheduled and manual
// runs, with RADIUS_RAD_BINARY set to the latest stable rad. It does not run in
// the default pull-request suite because it downloads a released CLI and the
// definitions from public GitHub endpoints.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assembleSkills } from "../assemble.mjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LIVE = process.env.RUN_LIVE_RADIUS_TYPE_DEFINITION_TESTS === "1";
const REPRESENTATIVE_TYPES = [
  "Radius.Core/applications",
  "Radius.Compute/containers",
  "Radius.Data/redisCaches",
  "Radius.AI/models"
];
// The radius-app-deploy check passes a @secure() parameter only to a property
// that the types mark sensitive, and its guidance writes the database username
// and password, so these facts must hold upstream.
const DATABASE_TYPES = [
  "Radius.Data/mySqlDatabases",
  "Radius.Data/postgreSqlDatabases",
  "Radius.Data/sqlServerDatabases"
];

let skillsRoot = "";
function runTypes(home: string, args: string[]) {
  const app = path.join(home, "app");
  mkdirSync(app, { recursive: true });
  const types = path.join(
    skillsRoot,
    "radius-app-model",
    "scripts",
    "types.mjs"
  );
  const result = spawnSync(process.execPath, [types, ...args], {
    cwd: app,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: "utf8",
    timeout: 120_000
  });
  if (result.error) throw result.error;
  return result;
}

describe.skipIf(!LIVE)("live generated Radius type definitions", () => {
  beforeAll(() => {
    skillsRoot = mkdtempSync(path.join(os.tmpdir(), "radius-types-skills-"));
    assembleSkills(skillsRoot);
  });
  afterAll(() => rmSync(skillsRoot, { recursive: true, force: true }));

  it("lists and describes representative types of the installed release", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "radius-types-live-"));
    try {
      const list = runTypes(home, []);
      expect(list.status, list.stdout).toBe(0);
      expect(list.stdout).toMatch(
        /^Radius resource types in br:(?:biceptypes\.azurecr\.io\/radius|ghcr\.io\/radius-project\/bicep-types-radius):\d+\.\d+:$/mu
      );
      for (const type of REPRESENTATIVE_TYPES)
        expect(list.stdout).toMatch(
          new RegExp(`^ {2}${type}@\\d{4}-\\d{2}-\\d{2}`, "mu")
        );

      const cards = runTypes(home, REPRESENTATIVE_TYPES);
      expect(cards.status, cards.stdout).toBe(0);
      expect(
        cards.stdout.match(/^ {2}name: string \(required\)$/gmu)
      ).toHaveLength(REPRESENTATIVE_TYPES.length);

      const cache = path.join(
        home,
        ".radius",
        "ai-extensions",
        "cache",
        "radius-resource-types",
        "v1"
      );
      expect(readdirSync(cache)).toEqual([
        expect.stringMatching(/^[0-9a-f]{40}$/u)
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);

  it("keeps the database credential facts that the deploy check relies on", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "radius-types-live-"));
    try {
      const result = runTypes(home, DATABASE_TYPES);

      expect(result.status, result.stdout).toBe(0);
      const cards = result.stdout.split(/\n(?=Radius\.)/u);
      expect(cards).toHaveLength(DATABASE_TYPES.length);
      for (const card of cards) {
        expect(
          card,
          "the deploy check passes the password a @secure() parameter"
        ).toMatch(/^ {4}password: string \([^)]*\bsensitive\b[^)]*\)/mu);
        expect(card, "the deploy guidance writes the username").toMatch(
          /^ {4}username: string(?! \([^)]*\b(?:read-only|sensitive)\b)/mu
        );
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);
});
