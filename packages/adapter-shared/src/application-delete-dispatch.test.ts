import { describe, expect, it, vi } from "vitest";
import {
  applicationDeleteRunTitle,
  dispatchApprovedApplicationDelete,
  dispatchWasRejected,
  readDispatchResponse
} from "./application-delete-dispatch.js";

describe("delete dispatch transport", () => {
  it("uses the workflow's exact correlation title", () => {
    expect(
      applicationDeleteRunTitle(
        { environment: "Sales-East", application: "checkout" },
        "dep-confirmed"
      )
    ).toBe("Radius - Delete Sales-East [radius:v1 app=checkout] dep-confirmed");
  });

  it("preserves structured single responses across supported HTTP versions", () => {
    expect(readDispatchResponse("HTTP/2 204 No Content\n\n")).toEqual({
      status: "204",
      headers: "",
      body: ""
    });
    expect(
      readDispatchResponse(
        'HTTP/1.1 429 Too Many Requests\r\nRetry-After: 30\r\n\r\n{"message":"Wait"}'
      )
    ).toEqual({
      status: "429",
      headers: "Retry-After: 30\r\n",
      body: '{"message":"Wait"}'
    });
  });

  it.each([
    "gh: Forbidden (HTTP 403)",
    "HTTP/2 429\n Retry-After: 30\n\n",
    "HTTP/2 429\n\nHTTP/2 502\n\n"
  ])("does not accept an ambiguous transport response %#", (response) => {
    expect(readDispatchResponse(response)).toBeNull();
  });

  it.each([
    ["422", true],
    ["429", true],
    ["504", false],
    ["409", false]
  ] as const)(
    "classifies dispatch acknowledgement status %s",
    (status, rejected) => {
      expect(dispatchWasRejected(status)).toBe(rejected);
    }
  );

  it.each([
    [true, [], "no verifiable conflict artifact"],
    [false, [null], "invalid application deletion evidence"]
  ] as const)(
    "does not send with insufficient dispatch evidence (force=%s)",
    async (force, history, expected) => {
      const send = vi.fn();
      await expect(
        dispatchApprovedApplicationDelete({
          target: {
            repo: "fixture/app",
            application: "checkout",
            environment: "staging"
          },
          identity: {
            deploymentId: "7",
            runId: 12,
            runAttempt: 1,
            runUrl: "https://github.com/fixture/app/actions/runs/12",
            provider: "azure"
          },
          force,
          ref: "refs/tags/verified",
          workflowId: 1,
          read: async () => history,
          send,
          redact: (value) => value,
          now: () => 1,
          id: () => "one",
          assertCurrent() {},
          async verifyApproval() {}
        })
      ).rejects.toThrow(expected);
      expect(send).not.toHaveBeenCalled();
    }
  );
});
