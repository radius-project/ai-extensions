import { describe, expect, it } from "vitest";
import type { CanvasState } from "../shared.js";
import { browserEntryMarker } from "../browser/scripts.js";
import type { BrowserEntryName } from "../browser/scripts.js";
import { deployedGraphPage } from "./deployed-graph-page.js";
import { deployingPage } from "./deploying-page.js";
import { environmentPage } from "./environment-page.js";
import { graphDiffPage } from "./graph-diff-page.js";
import { graphPage } from "./graph-page.js";
import { RESTORING_REPOSITORY_NOTICE_ID } from "./restoring-repository-id.js";
import {
  MISSING_REPOSITORY_NOTICE_ID,
  missingRepositoryPage
} from "./missing-repository.js";
import { plannedGraphPage } from "./planned-graph-page.js";

const RENDERERS: Array<
  [string, (state: CanvasState) => string, BrowserEntryName, string]
> = [
  ["graph", graphPage, "graph-page", "deploy-app-btn"],
  ["planned", plannedGraphPage, "planned-graph-page", "plan-btn"],
  ["graph diff", graphDiffPage, "graph-diff-page", "diff-app"],
  [
    "graph diff with resources",
    (state) =>
      graphDiffPage({
        ...state,
        diffResources: [{ id: "a", name: "a", type: "Radius.Data/redis" }]
      }),
    "graph-diff-page",
    "diff-app"
  ],
  ["deployed", deployedGraphPage, "deployed-graph-page", "deployed-delete-btn"],
  ["environments", environmentPage, "environment-page", "env-subtabs"],
  [
    "credentials",
    (state) => environmentPage({ ...state, activeSubtab: "credentials" }),
    "environment-page",
    "env-subtabs"
  ],
  ["deployments", deployingPage, "deploying-page", "deploy-now-btn"]
];

describe("repository-scoped pages without a repository", () => {
  it.each(RENDERERS)(
    "%s explains how to recover and offers no repository actions",
    (_name, render, entry, controlId) => {
      const html = render({});

      expect(html).toContain(`id="${MISSING_REPOSITORY_NOTICE_ID}"`);
      expect(html).toContain('role="alert"');
      expect(html).toContain(
        "Ask Copilot in this session to reopen the Radius panel for your repository."
      );
      expect(html).not.toContain(`id="${controlId}"`);
      expect(html).not.toContain(`\n${browserEntryMarker(entry)}\n`);
      expect(html).not.toContain(`id="${RESTORING_REPOSITORY_NOTICE_ID}"`);
    }
  );

  it.each(
    RENDERERS.flatMap(([name, render, entry, controlId]) => [
      [`${name} before`, render, entry, controlId, ""],
      [`${name} after`, render, entry, controlId, "acme/widgets"]
    ])
  )(
    "%s the restoring panel resolves its repository waits for the restore to finish",
    (_name, render, _entry, controlId, contextRepo) => {
      const html = render({ contextRestoring: true, contextRepo });

      expect(html).toContain(
        `<div id="${RESTORING_REPOSITORY_NOTICE_ID}" class="status info" role="status">Restoring this panel's repository…</div>`
      );
      expect(html).toContain(`\n${browserEntryMarker("heartbeat")}\n`);
      expect(html).not.toContain(`id="${MISSING_REPOSITORY_NOTICE_ID}"`);
      expect(html).not.toContain(`id="${controlId}"`);
    }
  );

  it.each(RENDERERS)(
    "%s renders normally once the repository is known",
    (_name, render, entry, controlId) => {
      const html = render({ contextRepo: "acme/widgets" });

      expect(html).not.toContain(`id="${MISSING_REPOSITORY_NOTICE_ID}"`);
      expect(html).toContain(`id="${controlId}"`);
      expect(html).toContain(`\n${browserEntryMarker(entry)}\n`);
    }
  );

  it("keeps the deployment result view, which needs no repository", () => {
    const html = environmentPage({
      deployResult: { message: "Started", workflowUrl: "" }
    });

    expect(html).not.toContain(`id="${MISSING_REPOSITORY_NOTICE_ID}"`);
    expect(html).toContain("Deployment Initiated");
  });

  it("highlights the navigation section the page belongs to", () => {
    expect(missingRepositoryPage("Deployments", {}, "deployments")).toContain(
      '<a href="/?page=deploying" class="rad-topnav__tab rad-topnav__tab--active"'
    );
  });
});
