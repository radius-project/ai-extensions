import { describe, expect, it, vi } from "vitest";
import {
  applicationDeleteRunTitle,
  dispatchApprovedApplicationDelete,
  dispatchWasRejected,
  readDispatchResponse
} from "./application-delete-dispatch.js";

type Dispatch = Parameters<typeof dispatchApprovedApplicationDelete>[0];

function fixture() {
  const send = vi.fn<Dispatch["send"]>(async (_args, options) => {
    options.beforeExecute();
    return { code: 0, stdout: "HTTP/2 204\n\n", stderr: "" };
  });
  const read = vi.fn<Dispatch["read"]>(async () => [
    { id: 7, environment: "staging" }
  ]);
  const input: Dispatch = {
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
    force: false,
    ref: "refs/tags/verified",
    workflowId: 1,
    read,
    send,
    redact: (value) => value.replace("opaque-witness", "[redacted]"),
    now: () => 1,
    id: () => "one",
    assertCurrent() {},
    async verifyApproval() {}
  };
  return { input, read, send };
}

describe("delete dispatch transport", () => {
  it("journals the time at the send boundary, even when confirmation takes a while", async () => {
    const { input, send } = fixture();
    let time = 1;
    const journal = {
      verifyAccount: vi.fn(async () => {}),
      beforeSend: vi.fn(),
      noSend: vi.fn(),
      rejected: vi.fn(),
      received: vi.fn()
    };
    input.now = () => time;
    input.verifyApproval = async () => {
      time = 2_000_000;
    };
    input.journal = journal;
    send.mockImplementationOnce(async (_args, options) => {
      expect(journal.beforeSend).toHaveBeenCalledExactlyOnceWith({
        correlationId: "dep-one",
        dispatchedAt: 2_000_000
      });
      options.beforeExecute();
      return {
        code: 0,
        stdout: 'HTTP/2 200\n\n{"workflow_run_id":42}',
        stderr: ""
      };
    });
    await expect(
      dispatchApprovedApplicationDelete(input)
    ).resolves.toMatchObject({
      kind: "accepted",
      dispatchedAt: 2_000_000
    });
    expect(journal.received).toHaveBeenCalledExactlyOnceWith(42);
  });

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
    [
      "accepted run",
      'HTTP/2 200\n\n{"workflow_run_id":8}',
      0,
      false,
      { kind: "accepted", runId: 8 }
    ],
    [
      "no run details",
      "HTTP/2 204\n\n",
      0,
      false,
      { kind: "accepted", runId: null }
    ],
    [
      "rate limited",
      "HTTP/2 429\nRetry-After: 30\n\n",
      1,
      false,
      {
        kind: "refused",
        error: expect.stringContaining("Wait at least 30 seconds")
      }
    ],
    [
      "invalid retry delay",
      "HTTP/2 429\nRetry-After: -1\n\n",
      1,
      false,
      {
        kind: "refused",
        error: expect.stringContaining("Wait before retrying")
      }
    ],
    [
      "missing retry delay",
      "HTTP/2 429\n\n",
      1,
      false,
      {
        kind: "refused",
        error: expect.stringContaining("Wait before retrying")
      }
    ],
    [
      "conflicting retry delays",
      "HTTP/2 429\nRetry-After: 30\nRetry-After: 60\n\n",
      1,
      false,
      {
        kind: "refused",
        error: expect.stringContaining("Wait before retrying")
      }
    ],
    [
      "ambiguous rate limit",
      "HTTP/2 429\n\nHTTP/2 502\n\n",
      1,
      false,
      { kind: "uncertain" }
    ],
    [
      "definitive rejection",
      "HTTP/2 403\n\n",
      1,
      false,
      { kind: "refused", error: expect.stringContaining("[redacted]") }
    ],
    ["server failure", "HTTP/2 503\n\n", 1, false, { kind: "uncertain" }],
    [
      "invalid run ID",
      'HTTP/2 200\n\n{"workflow_run_id":"8"}',
      0,
      false,
      { kind: "uncertain" }
    ],
    [
      "malformed JSON",
      'HTTP/2 200\n\n{"workflow_run_id":',
      0,
      false,
      { kind: "uncertain" }
    ],
    [
      "timeout despite a response",
      "HTTP/2 204\n\n",
      0,
      true,
      { kind: "uncertain" }
    ],
    [
      "nonzero exit despite a response",
      "HTTP/2 204\n\n",
      1,
      false,
      { kind: "uncertain" }
    ]
  ] as const)(
    "classifies %s without resending",
    async (_name, stdout, code, timedOut, expected) => {
      const { input, send } = fixture();
      send.mockImplementationOnce(async (_args, options) => {
        options.beforeExecute();
        return { stdout, code, timedOut, stderr: "opaque-witness" };
      });
      const result = await dispatchApprovedApplicationDelete(input);
      expect(result).toMatchObject(expected);
      if (result.kind === "refused")
        expect(result.error).not.toContain("opaque-witness");
      else
        expect(result).toMatchObject({
          correlationId: "dep-one",
          dispatchedAt: 1
        });
      expect(send).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { history: [{ id: 8, environment: "staging" }] },
    { history: [{ id: 7, environment: "different" }] },
    { history: [{ id: "7", environment: "staging" }] },
    { history: [] },
    { history: {} }
  ])(
    "refuses when newest deployment evidence is $history",
    async ({ history }) => {
      const { input, read, send } = fixture();
      read.mockResolvedValueOnce(history);
      await expect(
        dispatchApprovedApplicationDelete(input)
      ).resolves.toMatchObject({
        kind: "refused",
        error: expect.stringContaining("not the newest")
      });

      expect(send).not.toHaveBeenCalled();
    }
  );

  it("reports a lost response after send as uncertain without resending", async () => {
    const { input, send } = fixture();
    send.mockImplementationOnce(async (_args, options) => {
      options.beforeExecute();
      throw new Error("Lost response");
    });
    await expect(
      dispatchApprovedApplicationDelete(input)
    ).resolves.toMatchObject({
      kind: "uncertain",
      correlationId: "dep-one",
      error: expect.stringContaining("did not resend")
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([256, 257])(
    "enforces the workflow title limit at length %i",
    async (length) => {
      const { input, read, send } = fixture();
      const overhead = applicationDeleteRunTitle(
        { ...input.target, application: "" },
        "dep-one"
      ).length;
      input.target.application = "a".repeat(length - overhead);
      const result = dispatchApprovedApplicationDelete(input);
      if (length === 256) {
        await expect(result).resolves.toMatchObject({ kind: "accepted" });
        expect(send).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toThrow("supported workflow run title");
        expect(read).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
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
