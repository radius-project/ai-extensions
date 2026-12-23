import { describe, expect, it } from "vitest";
import {
  RADIUS_CANVAS_ID,
  RADIUS_CANVAS_DISPLAY_NAME,
  RADIUS_CANVAS_DESCRIPTION,
  RADIUS_CANVAS_PAGES,
  RESERVED_DECLARATION_NAMES,
  buildRadiusCanvasInputSchema,
  RADIUS_ACTION_DECLARATIONS,
  RADIUS_SESSION_START_CONTEXT,
  RADIUS_TOOL_DECLARATIONS
} from "./declarations.js";

// Declared schemas are typed as Record<string, unknown> (JSON Schema is
// dynamically shaped), so tests read nested fields through this narrow,
// test-only accessor rather than sprinkling `as any` at every call site.
function props(schema: Record<string, unknown>): any {
  return (schema as { properties: any }).properties;
}

// RU-01: canvas metadata, the 7-page enum, repo/base/head fields, and schema
// immutability.
describe("RU-01: canvas metadata + input schema", () => {
  it("declares the canvas id/displayName/description", () => {
    expect(RADIUS_CANVAS_ID).toBe("radius");
    expect(RADIUS_CANVAS_DISPLAY_NAME).toBe("Radius");
    expect(RADIUS_CANVAS_DESCRIPTION).toMatch(/application modeling/i);
  });

  it("enumerates exactly the 7 current canvas pages", () => {
    expect([...RADIUS_CANVAS_PAGES]).toEqual([
      "credentials",
      "graph",
      "planned",
      "graph-diff",
      "deployed",
      "environment",
      "deploying"
    ]);
  });

  it("builds an input schema with the page enum, default, and repo/branch/baseBranch/headBranch fields", () => {
    const schema = buildRadiusCanvasInputSchema("graph");
    expect(schema.properties.page.enum).toEqual([...RADIUS_CANVAS_PAGES]);
    expect(schema.properties.page.default).toBe("graph");
    expect(schema.properties.repo.type).toBe("string");
    // The canvas reads input.branch when opening a non-workspace repository, so
    // it must be advertised or callers cannot know the branch can be chosen.
    expect(schema.properties.branch.type).toBe("string");
    expect(schema.properties.baseBranch.type).toBe("string");
    expect(schema.properties.headBranch.type).toBe("string");
  });

  it("respects the supplied default page", () => {
    const schema = buildRadiusCanvasInputSchema("planned");
    expect(schema.properties.page.default).toBe("planned");
  });

  it("is deeply frozen so a consumer cannot mutate the canonical schema", () => {
    const schema = buildRadiusCanvasInputSchema("graph");
    expect(Object.isFrozen(schema)).toBe(true);
    expect(Object.isFrozen(schema.properties)).toBe(true);
    expect(Object.isFrozen(schema.properties.page)).toBe(true);
    expect(() => {
      (schema.properties.page as { default: string }).default = "environment";
    }).toThrow();
  });

  it("freezes RADIUS_ACTION_DECLARATIONS and RADIUS_TOOL_DECLARATIONS", () => {
    expect(Object.isFrozen(RADIUS_ACTION_DECLARATIONS)).toBe(true);
    expect(Object.isFrozen(RADIUS_ACTION_DECLARATIONS[0])).toBe(true);
    expect(Object.isFrozen(RADIUS_ACTION_DECLARATIONS[0].inputSchema)).toBe(
      true
    );
    expect(Object.isFrozen(RADIUS_TOOL_DECLARATIONS)).toBe(true);
    expect(Object.isFrozen(RADIUS_TOOL_DECLARATIONS[0])).toBe(true);
    expect(Object.isFrozen(RADIUS_TOOL_DECLARATIONS[0].parameters)).toBe(true);
  });
});

// RU-02: action names/descriptions/required/enums/reserved exclusion.
describe("RU-02: action declarations", () => {
  it("declares exactly the retained 2 action names, in order", () => {
    expect(RADIUS_ACTION_DECLARATIONS.map((a) => a.name)).toEqual([
      "get_graph_resources",
      "update_source_refs"
    ]);
  });

  it("gives every action a non-empty, distinct description", () => {
    const descriptions = RADIUS_ACTION_DECLARATIONS.map((a) => a.description);
    expect(
      descriptions.every((d) => typeof d === "string" && d.length > 0)
    ).toBe(true);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it("requires contextToken + refs on update_source_refs, with nested id/codeReference required", () => {
    const decl = RADIUS_ACTION_DECLARATIONS.find(
      (a) => a.name === "update_source_refs"
    )!;
    expect(decl.inputSchema.required).toEqual(["contextToken", "refs"]);
    expect(props(decl.inputSchema).refs.items.required).toEqual([
      "id",
      "codeReference"
    ]);
  });

  it("constrains get_graph_resources' view enum to graph/planned/diff", () => {
    const decl = RADIUS_ACTION_DECLARATIONS.find(
      (a) => a.name === "get_graph_resources"
    )!;
    expect(props(decl.inputSchema).view.enum).toEqual([
      "graph",
      "planned",
      "diff"
    ]);
  });

  it("never declares an action name that collides with a reserved/built-in name", () => {
    const reserved = new Set<string>(RESERVED_DECLARATION_NAMES);
    for (const action of RADIUS_ACTION_DECLARATIONS) {
      expect(reserved.has(action.name)).toBe(false);
    }
  });
});

// RU-03: tool names/schemas/descriptions/unique.
describe("RU-03: tool declarations", () => {
  it("declares the retained tools followed by the approved environment tools", () => {
    expect(RADIUS_TOOL_DECLARATIONS.map((t) => t.name)).toEqual([
      "radius_generate_app",
      "radius_report_modeling_failure",
      "radius_generate_pr_diff_markdown",
      "radius_complete_app_authoring",
      "radius_publish_custom_type_extension",
      "radius_publish_recipe",
      "radius_deploy",
      "radius_deploy_status",
      "radius_setup_environment",
      "radius_environment_status",
      "radius_environment_control"
    ]);
  });

  it("gives every tool a unique name", () => {
    const names = RADIUS_TOOL_DECLARATIONS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives every tool a non-empty, distinct description", () => {
    const descriptions = RADIUS_TOOL_DECLARATIONS.map((t) => t.description);
    expect(
      descriptions.every((d) => typeof d === "string" && d.length > 0)
    ).toBe(true);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it("gives every tool an object-typed parameters schema", () => {
    for (const tool of RADIUS_TOOL_DECLARATIONS) {
      expect(tool.parameters.type).toBe("object");
      expect(typeof tool.parameters.properties).toBe("object");
      expect(tool.parameters.properties).not.toEqual({});
      for (const keyword of ["oneOf", "anyOf", "allOf", "enum", "not"])
        expect(tool.parameters).not.toHaveProperty(keyword);
    }
  });
  it("advertises all environment inputs in flat provider-compatible schemas", () => {
    const setup = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_setup_environment"
    );
    const control = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_environment_control"
    );
    expect(setup?.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["repo", "environment", "provider"],
      properties: {
        repo: { type: "string" },
        environment: { type: "string" },
        provider: { type: "string", enum: ["azure", "aws"] },
        tenantId: { type: "string" },
        subscriptionId: { type: "string" },
        resourceGroup: { type: "string" },
        cluster: { type: "string" },
        roleName: { type: "string" },
        existingRoleArn: { type: "string" },
        accountId: { type: "string" },
        region: { type: "string" },
        vpcId: { type: "string" },
        subnetIds: { type: "string" }
      }
    });
    expect(control?.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["operationId", "repo", "environment", "action"],
      properties: {
        action: {
          type: "string",
          enum: expect.arrayContaining(["continue", "resume"])
        },
        provider: { type: "string", enum: ["azure"] },
        interactionId: { type: "string" },
        checkpoint: { type: "string" },
        answer: { anyOf: expect.any(Array) }
      }
    });
  });

  it("documents both generate-app response shapes", () => {
    const declaration = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_generate_app"
    )!;

    expect(declaration.description).toContain("returns one JSON object");
    expect(declaration.description).toContain("optional ambiguity brief");
    expect(declaration.description).toContain("returns a Markdown refusal");
  });

  it("documents the node runtime the generate-app handoff supplies", () => {
    const declaration = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_generate_app"
    )!;

    expect(declaration.description).toContain("(nodeCommand)");
    expect(declaration.description).toContain("nodeCommand set to null");
    expect(declaration.description).toContain(
      "never to download or install a runtime"
    );
  });

  it("requires the complete fenced modeling-failure report", () => {
    const declaration = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_report_modeling_failure"
    )!;

    expect(declaration.parameters.required).toEqual([
      "instanceId",
      "repo",
      "branch",
      "attemptToken",
      "error"
    ]);
    expect(
      (
        declaration.parameters.properties as Record<
          string,
          { maxLength?: number }
        >
      ).error.maxLength
    ).toBe(4000);
  });

  it("requires repo/baseBranch/headBranch on radius_generate_pr_diff_markdown", () => {
    const decl = RADIUS_TOOL_DECLARATIONS.find(
      (t) => t.name === "radius_generate_pr_diff_markdown"
    )!;
    expect(decl.parameters.required).toEqual([
      "repo",
      "baseBranch",
      "headBranch"
    ]);
  });

  it("makes PR embedding conditional on a successful graph diff", () => {
    const decl = RADIUS_TOOL_DECLARATIONS.find(
      (tool) => tool.name === "radius_generate_pr_diff_markdown"
    )!;

    expect(decl.description).toContain("only when the result contains a diff");
    expect(decl.description).toContain(
      "create the PR without a graph diff section"
    );
    expect(decl.description).toContain("report the reason in chat");
  });

  it("requires file/target on radius_publish_recipe", () => {
    const decl = RADIUS_TOOL_DECLARATIONS.find(
      (t) => t.name === "radius_publish_recipe"
    )!;
    expect(decl.parameters.required).toEqual(["file", "target"]);
  });

  describe("RU-19: session start guidance", () => {
    it("requires review and separate submission permission for terminal failure reports", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "use the radius-report-issue skill"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Collect extra diagnostics only after they agree"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "remove personal data and secrets"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "known session type, model and reasoning level"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Show the complete draft and require separate explicit permission before submitting to radius-project/ai-extensions"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Do not offer reports for active retries, pending input, deliberate cancellation, or expected unsupported features"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "do not ask twice for the same failed operation"
      );
    });

    // The stage skills do not repeat this boundary, so every session gets it here.
    it("gives every session the no-install Node runtime boundary", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Run the Radius modeling skills' scripts with nodeCommand from a Radius skill handoff in place of node."
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Never download, install, or otherwise obtain a Node.js runtime"
      );
    });

    it("opens the graph first and leaves starting missing-model authoring to the user", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "without explicitly requesting model creation or updates"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        '1. Open the graph Canvas first, without checking for or generating app.bicep: open_canvas({ canvasId: "radius", instanceId: "<radius-instance>", input: { page: "graph", repo: "<current-repo>" } }).'
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "If the branch has no app.bicep, the Canvas does not start modeling on its own. It shows a Generate model button, and modeling starts when the user selects it."
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "do not ask the user whether to generate one, and do not start missing-model generation through radius_generate_app, the radius-app-model skill, or a delegated agent."
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "automatic radius-app-model authoring handoff"
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "First, check whether"
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "Only AFTER the skill has written"
      );
    });

    it("allows remaining work such as deployment after opening the graph without waiting for a model", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "After opening, do not wait for the model. Continue with any other part of the user's request, or end the turn."
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "After opening, end the current turn"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        'When the user asks to "deploy my app", "create environment": open_canvas({ canvasId: "radius", instanceId: "<radius-instance>", input: { page: "environment", repo: "<current-repo>" } }).'
      );
    });

    it("keeps explicitly requested model authoring available", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "When the user explicitly asks to create or update the application model, use radius_generate_app and follow the radius-app-model skill to completion."
      );
    });

    it("preserves source-reference repair without polling an unready graph", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "For that check, call get_graph_resources at most once; if ready is false, stop the reference check without waiting or retrying."
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Repair missing source references on a ready graph through the radius-app-graph skill's radius-app-model repair workflow."
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "poll for a missing model, call radius_generate_app or the radius-app-model skill"
      );
    });

    it("finishes explicit model authoring before a combined request's graph open", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        'For a combined request such as "generate the model and show me the graph", this explicit-authoring instruction takes precedence over the graph-only flow below: complete authoring successfully, then open the requested graph.'
      );
    });

    it("does not ask the agent to generate a graph diff before pull requests", () => {
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        "radius_generate_pr_diff_markdown"
      );
      expect(RADIUS_SESSION_START_CONTEXT).not.toMatch(/pull request/i);
    });

    it("tells the PR diff tool not to run automatically before pull requests", () => {
      const decl = RADIUS_TOOL_DECLARATIONS.find(
        (t) => t.name === "radius_generate_pr_diff_markdown"
      );
      expect(decl?.description).toContain(
        "do not call it automatically before creating a pull request"
      );
      expect(decl?.description).not.toContain("BEFORE creating the PR");
    });

    it("never requires publishing the current worktree for a graph diff", () => {
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "Do not commit or push the current worktree merely to compare it."
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "whichever side exactly matches the current workspace repo and branch"
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "report that the diff is unavailable rather than publishing the worktree"
      );
    });

    it("uses the existing Radius instance in every concrete open example", () => {
      expect(RADIUS_SESSION_START_CONTEXT).not.toContain(
        'open_canvas({ canvasId: "radius", instanceId: "radius-panel"'
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        'instanceId: "<radius-instance>"'
      );
      expect(RADIUS_SESSION_START_CONTEXT).toContain(
        "always use its actual instanceId"
      );
    });

    it("keeps numbered instructions flush-left", () => {
      for (const line of RADIUS_SESSION_START_CONTEXT.split("\n")) {
        expect(line).not.toMatch(/^\s{4,}\d\./);
      }
    });
  });

  it("constrains cloud providers and keeps input resume Azure-only", () => {
    for (const tool of RADIUS_TOOL_DECLARATIONS) {
      const provider = props(tool.parameters).provider as
        { enum?: string[] } | undefined;
      if (provider?.enum) {
        expect(provider.enum).toEqual(
          tool.name === "radius_environment_control" ?
            ["azure"]
          : ["azure", "aws"]
        );
      }
    }
  });

  it("never declares a tool name that collides with a reserved/built-in name", () => {
    const reserved = new Set<string>(RESERVED_DECLARATION_NAMES);
    for (const tool of RADIUS_TOOL_DECLARATIONS) {
      expect(reserved.has(tool.name)).toBe(false);
    }
  });

  it("never declares a tool name that collides with an action name", () => {
    const actionNames = new Set(RADIUS_ACTION_DECLARATIONS.map((a) => a.name));
    for (const tool of RADIUS_TOOL_DECLARATIONS) {
      expect(actionNames.has(tool.name)).toBe(false);
    }
  });
});
