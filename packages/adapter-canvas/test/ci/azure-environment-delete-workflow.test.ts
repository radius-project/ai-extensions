import { readFile } from "node:fs/promises";
import { DELETE_ENV_GUARD_STEP_NAME } from "@radius-project/core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  uses?: string;
}

describe("Azure environment deletion workflow contract", () => {
  it("binds inventory outputs and skips the guard and delete on validation failure", async () => {
    const source = await readFile(
      new URL(
        "../../../../.github/extension/delete-environment-azure.yml",
        import.meta.url
      ),
      "utf8"
    );
    const { jobs } = parse(source) as { jobs: { delete: { steps: Step[] } } };
    const { steps } = jobs.delete;
    // The shell harness executes the real listing, validation, and guard scripts.
    const names = [
      "List applications in the environment",
      "Validate application inventory",
      DELETE_ENV_GUARD_STEP_NAME,
      "Delete Radius resource",
      "Teardown"
    ];
    const indices = names.map((name) =>
      steps.findIndex((step) => step.name === name)
    );
    expect(
      indices.every(
        (index, i) => index >= 0 && (i === 0 || index > indices[i - 1])
      )
    ).toBe(true);
    const [list, validate, guard, remove, teardown] = indices.map(
      (index) => steps[index]
    );
    const environmentOnly = "${{ inputs.resource_type == 'environment' }}";
    const count = "${{ steps.list_apps.outputs.app_count }}";
    expect(list).toMatchObject({ id: "list_apps", if: environmentOnly });
    expect(validate).toMatchObject({
      if: environmentOnly,
      env: { APP_COUNT: count }
    });
    expect(guard).toMatchObject({
      if: environmentOnly,
      env: {
        APP_COUNT: count,
        APP_NAMES: "${{ steps.list_apps.outputs.app_names }}"
      }
    });
    // With no explicit status override, Actions applies success() to each step.
    for (const step of [list, validate, guard, remove])
      expect(step).not.toHaveProperty("continue-on-error");
    expect(remove.uses).toMatch(/\/actions\/delete-resource@/u);
    expect(remove).not.toHaveProperty("if");
    expect(teardown).toMatchObject({ if: "always()" });
  });
});
