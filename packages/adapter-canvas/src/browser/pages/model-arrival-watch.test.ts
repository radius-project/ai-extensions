import { describe, expect, it, vi } from "vitest";
import {
  createDeferred,
  createFakeBrowser,
  flushPromises,
  jsonResponse
} from "../../../test/support/browser/fakes.js";
import { beginEntry } from "../lifecycle.js";
import type { HttpResponse } from "../ports.js";
import {
  MODEL_MISSING_RECHECK_MS,
  watchForModelArrival
} from "./model-arrival-watch.js";

const BODY =
  '{"repo":"octo/app","branch":"main","followWorkspaceBranch":true,"probeModel":true}';

function start(responses: Array<() => Promise<HttpResponse>>) {
  const browser = createFakeBrowser();
  const scope = beginEntry(browser.context, "model-arrival-test");
  if (!scope) throw new Error("Missing entry scope");
  const bodies: unknown[] = [];
  browser.net.handle("/api/load-graph", (init) => {
    bodies.push(init?.body);
    const next = responses.shift();
    if (!next) throw new Error("Unexpected recheck");
    return next();
  });
  const onChange = vi.fn();
  const watch = watchForModelArrival(browser.context, scope, {
    repo: "octo/app",
    branch: "main",
    followWorkspaceBranch: true,
    onChange
  });
  const tick = async (): Promise<void> => {
    browser.clock.tick(MODEL_MISSING_RECHECK_MS);
    await flushPromises();
  };
  return { browser, scope, bodies, onChange, watch, tick };
}

const missing = () =>
  Promise.resolve(jsonResponse({ modelMissing: "No model." }));

describe("watchForModelArrival", () => {
  it("asks a read-only question until the answer changes", async () => {
    const h = start([
      missing,
      missing,
      () => Promise.resolve(jsonResponse({ modelChanged: true }))
    ]);

    h.browser.clock.tick(MODEL_MISSING_RECHECK_MS - 1);
    await flushPromises();
    expect(h.bodies).toEqual([]);
    h.browser.clock.tick(1);
    await flushPromises();
    await h.tick();
    expect(h.onChange).not.toHaveBeenCalled();
    await h.tick();

    expect(h.bodies).toEqual([BODY, BODY, BODY]);
    expect(h.onChange).toHaveBeenCalledOnce();
    await h.tick();
    expect(h.bodies).toHaveLength(3);
  });

  it.each([
    ["a changed model", { modelChanged: true }],
    ["an unexpected answer", { error: "Canvas server state is unavailable." }]
  ])("hands %s back to the page", async (_case, payload) => {
    const h = start([() => Promise.resolve(jsonResponse(payload))]);

    await h.tick();

    expect(h.onChange).toHaveBeenCalledOnce();
  });

  it("logs a failed recheck and tries again", async () => {
    const h = start([
      () => Promise.reject(new Error("offline")),
      () => Promise.resolve(jsonResponse({ modelChanged: true }))
    ]);

    await h.tick();
    expect(h.onChange).not.toHaveBeenCalled();
    expect(h.browser.logger.errors).toEqual([
      {
        message: "Radius could not check for a new application model.",
        detail: expect.any(Error)
      }
    ]);
    await h.tick();
    expect(h.onChange).toHaveBeenCalledOnce();
  });

  it("stops before the first recheck when cancelled", async () => {
    const h = start([]);

    h.watch.cancel();
    await h.tick();

    expect(h.bodies).toEqual([]);
  });

  it("aborts and ignores a recheck in flight when cancelled", async () => {
    const pending = createDeferred<HttpResponse>();
    const h = start([() => pending.promise]);
    await h.tick();
    const signal = h.browser.net.calls[0]?.init?.signal;

    h.watch.cancel();
    pending.resolve(jsonResponse({ modelChanged: true }));
    await flushPromises();
    await h.tick();

    expect(signal).toMatchObject({ aborted: true });
    expect(h.onChange).not.toHaveBeenCalled();
    expect(h.browser.logger.errors).toEqual([]);
    expect(h.bodies).toHaveLength(1);
  });

  it.each(["an answer", "a failure"])(
    "ignores %s that arrives after the page is torn down",
    async (outcome) => {
      const pending = createDeferred<HttpResponse>();
      const h = start([() => pending.promise]);
      await h.tick();

      h.scope.teardown();
      if (outcome === "an answer")
        pending.resolve(jsonResponse({ modelChanged: true }));
      else pending.reject(new Error("closed"));
      await flushPromises();

      expect(h.onChange).not.toHaveBeenCalled();
      expect(h.browser.logger.errors).toEqual([]);
    }
  );
});
