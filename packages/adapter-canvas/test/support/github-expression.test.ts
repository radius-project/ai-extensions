import { describe, expect, it } from "vitest";
import {
  evaluateExpression,
  evaluateWorkflowValue
} from "./github-expression.js";

const CONTEXT = {
  inputs: { "aws-s3-case": true, "canvas-host": "" },
  github: { event_name: "schedule", event: { schedule: "32 3 * * 1" } },
  needs: { "cloud-e2e": { result: "success", outputs: { aws: "skipped" } } }
};

describe("evaluateExpression", () => {
  it.each([
    ["'it''s'", "it's"],
    ["42", 42],
    ["-1.5", -1.5],
    ["true", true],
    ["false", false],
    ["null", null],
    ["inputs.aws-s3-case", true],
    ["needs.cloud-e2e.outputs.aws", "skipped"],
    ["github.event.schedule", "32 3 * * 1"],
    ["inputs.missing", null],
    ["github.event_name.deeper", null]
  ] as const)("reads %s as %j", (source, value) => {
    expect(evaluateExpression(source, CONTEXT)).toBe(value);
  });

  it.each([
    // `||` gives its first truthy operand, or its last.
    ["inputs.canvas-host || 'harness'", "harness"],
    ["'' || 0 || null", null],
    // `&&` gives its first falsy operand, or its last.
    ["inputs.aws-s3-case && 'on'", "on"],
    ["inputs.canvas-host && 'on'", ""],
    // `&&` binds tighter than `||`.
    ["false && 'a' || 'b'", "b"],
    ["true || false && false", true],
    ["(true || false) && false", false],
    ["!inputs.canvas-host", true],
    ["!(inputs.aws-s3-case)", false]
  ] as const)("evaluates %s as %j", (source, value) => {
    expect(evaluateExpression(source, CONTEXT)).toBe(value);
  });

  it.each([
    ["github.event.schedule == '32 3 * * 1'", true],
    ["github.event.schedule != '32 3 * * 1'", false],
    ["'SUCCESS' == needs.cloud-e2e.result", true],
    ["inputs.missing == ''", true],
    ["inputs.missing == 'x'", false],
    ["true == 1", true],
    ["'1' == 1", true],
    ["inputs.missing != '23 4 * * *' && 'weekly'", "weekly"]
  ] as const)("compares %s as %j", (source, value) => {
    expect(evaluateExpression(source, CONTEXT)).toBe(value);
  });

  it.each([
    ["contains(github.event_name, 'x')", "Unsupported expression syntax"],
    ["true false", "Unexpected trailing tokens"],
    ["a > b", "Unsupported expression syntax"],
    ["(true", 'Expected ")"'],
    ["true &&", "Unexpected end of"],
    ["== 'x'", 'Unexpected "=="'],
    ["needs.cloud-e2e", "needs.cloud-e2e is not a single value."]
  ])("refuses %s rather than guess", (source, message) => {
    expect(() => evaluateExpression(source, CONTEXT)).toThrow(message);
  });
});

describe("evaluateWorkflowValue", () => {
  it("gives a whole expression its own value", () => {
    expect(
      evaluateWorkflowValue("${{ inputs.aws-s3-case && 'on' }}", CONTEXT)
    ).toBe("on");
    expect(evaluateWorkflowValue("${{ inputs.aws-s3-case }}", CONTEXT)).toBe(
      true
    );
  });

  it("replaces each expression inside text, and null with nothing", () => {
    expect(
      evaluateWorkflowValue(
        "cloud-e2e=${{ needs.cloud-e2e.result }} (AWS ${{ needs.cloud-e2e.outputs.aws }}${{ inputs.missing }})",
        CONTEXT
      )
    ).toBe("cloud-e2e=success (AWS skipped)");
  });

  it("leaves text without expressions as it is", () => {
    expect(evaluateWorkflowValue("Cloud E2E", CONTEXT)).toBe("Cloud E2E");
  });
});
