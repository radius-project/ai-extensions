import { describe, expect, it } from "vitest";
import { RADIUS_AUTHORED_WORKFLOW_PATHS } from "./authored.js";
import { generateDeleteWorkflow } from "./delete.js";
import { deployWorkflowFiles } from "./generated-policy.js";
import { VERIFY_WORKFLOW_PATH } from "../setup-workflow-publication.js";

describe("RADIUS_AUTHORED_WORKFLOW_PATHS", () => {
  it("includes every workflow file Radius commits", () => {
    // Answers any template file the generator asks for, so a new delete
    // workflow shows up here without this test naming it.
    const anyTemplate = new Proxy<Record<string, string>>(
      {},
      { get: () => "name: radius\n" }
    );
    const committed = [
      ...deployWorkflowFiles(true),
      ...Object.keys(generateDeleteWorkflow("prod", anyTemplate))
    ].map((file) => `.github/workflows/${file}`);

    expect(RADIUS_AUTHORED_WORKFLOW_PATHS).toEqual(
      expect.arrayContaining([VERIFY_WORKFLOW_PATH, ...committed])
    );
  });
});
