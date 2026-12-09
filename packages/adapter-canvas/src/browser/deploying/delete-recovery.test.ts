import { describe, expect, it, vi } from "vitest";
import {
  createDeferred,
  createFakeBrowser,
  createFakeElement,
  createFakeInput,
  flushPromises,
  jsonResponse
} from "../../../test/support/browser/fakes.js";
import type { HttpResponse } from "../ports.js";
import { initializeDeleteRecovery } from "./delete-recovery.js";

const PATH = "/api/recover-application-delete";
const claim = { correlationId: "dep-original", eligibleAt: 0 };

function fixture(nonce = "page-nonce") {
  const browser = createFakeBrowser();
  const input = (id: string, value?: string) => {
    const element = createFakeInput(`delete-recovery-${id}`, value);
    browser.document.add(element);
    return element;
  };
  const application = input("application", "checkout");
  const environment = input("environment", "preview");
  const login = input("login", "operator");
  const run = input("run");
  const inspect = input("inspect");
  const verify = input("verify");
  const abandon = input("abandon");
  const correlation = input("correlation");
  const risk = input("risk");
  const confirmation = browser.document.add(
    createFakeElement("delete-recovery-confirmation")
  );
  const status = browser.document.add(
    createFakeElement("delete-recovery-status")
  );
  const teardown = initializeDeleteRecovery(browser.context, "octo/app", nonce);
  return {
    ...browser,
    application,
    environment,
    login,
    run,
    inspect,
    verify,
    abandon,
    correlation,
    risk,
    confirmation,
    status,
    teardown
  };
}

describe("Deployments delete recovery controls", () => {
  it("only sends audited abandonment after fresh inspection, exact re-entry and a separate acknowledgement and click", async () => {
    const page = fixture();
    const focusStates: {
      inspectingDisabled: boolean;
      confirmationHidden: boolean;
    }[] = [];
    vi.spyOn(page.status, "focus").mockImplementation(() => {
      focusStates.push({
        inspectingDisabled: page.inspect.disabled,
        confirmationHidden: page.confirmation.hidden
      });
    });
    const inspected = createDeferred<HttpResponse>();
    page.net.handle(PATH, () => inspected.promise);
    page.abandon.dispatch("click");
    expect(page.net.calls).toEqual([]);
    page.inspect.dispatch("click");
    page.inspect.dispatch("click");
    expect(page.net.calls).toHaveLength(1);
    expect(page.inspect.disabled).toBe(true);
    expect(page.confirmation.hidden).toBe(true);
    inspected.resolve(jsonResponse(claim));
    await flushPromises();
    expect(page.confirmation.hidden).toBe(false);
    expect(page.status.textContent).toContain(claim.correlationId);
    expect(page.correlation.value).toBe("");
    expect(page.risk.checked).toBe(false);
    page.risk.checked = true;
    page.risk.dispatch("change");
    page.correlation.value = "dep-other";
    page.correlation.dispatch("input");
    page.abandon.dispatch("click");
    expect(page.net.calls).toHaveLength(1);
    page.correlation.value = claim.correlationId;
    page.correlation.dispatch("input");
    expect(page.net.calls).toHaveLength(1);
    page.net.handle(PATH, (init) => {
      expect(init?.headers?.["X-Radius-Mutation-Nonce"]).toBe("page-nonce");
      expect(JSON.parse(init?.body ?? "{}")).toEqual({
        repo: "octo/app",
        application: "checkout",
        environment: "preview",
        deleteLogin: "operator",
        action: "abandon-unconfirmed",
        correlationId: claim.correlationId,
        acceptLateDeleteRisk: true
      });
      return jsonResponse({ abandoned: true });
    });
    page.abandon.dispatch("click");
    await flushPromises();
    expect(page.confirmation.hidden).toBe(true);
    expect(page.status.textContent).toContain("No workflow was sent");
    expect(page.net.calls.map(({ url }) => url)).toEqual([PATH, PATH]);
    expect(focusStates).toEqual([
      { inspectingDisabled: false, confirmationHidden: true },
      { inspectingDisabled: false, confirmationHidden: false }
    ]);
  });

  it.each([
    [
      jsonResponse({ ...claim, eligibleAt: 86_400_000 }),
      "Earliest abandonment"
    ],
    [jsonResponse({ ...claim, eligibleAt: 1e30 }), "could not read"],
    [jsonResponse({ correlationId: claim.correlationId }), "could not read"],
    [jsonResponse({ eligibleAt: 0 }), "could not read"],
    [
      jsonResponse({ error: "Original account required" }, false),
      "Original account required"
    ],
    [jsonResponse({}, false), "could not recover"]
  ])(
    "keeps the confirmation hidden when inspection is not actionable (%#)",
    async (response, message) => {
      const page = fixture();
      page.net.handle(PATH, () => response);
      page.inspect.dispatch("click");
      await flushPromises();
      expect(page.confirmation.hidden).toBe(true);
      expect(page.status.textContent).toContain(message);
    }
  );

  it.each([
    [
      { recovered: true, message: "Original run is terminal." },
      "Original run is terminal."
    ],
    [{ recovered: true }, "verified the original run"],
    [{}, "could not confirm"]
  ])(
    "verifies the supplied run without asking for or abandoning a claim (%#)",
    async (payload, message) => {
      const page = fixture();
      page.run.value = "2e3";
      page.verify.dispatch("click");
      expect(page.net.calls).toEqual([]);
      page.run.value = "9007199254740992";
      page.verify.dispatch("click");
      expect(page.status.textContent).toContain("valid numeric");
      page.run.value = "123";
      page.net.handle(PATH, (init) => {
        expect(JSON.parse(init?.body ?? "{}")).toMatchObject({
          recoveryRunId: 123
        });
        return jsonResponse(payload);
      });
      page.verify.dispatch("click");
      await flushPromises();
      expect(page.status.textContent).toContain(message);
      expect(page.confirmation.hidden).toBe(true);
    }
  );

  it("discards in-flight evidence on any target edit or teardown", async () => {
    const page = fixture();
    const pending = createDeferred<HttpResponse>();
    page.net.handle(PATH, () => pending.promise);
    page.inspect.dispatch("click");
    page.environment.value = "";
    page.environment.dispatch("input");
    page.environment.value = "preview";
    page.environment.dispatch("input");
    pending.resolve(jsonResponse(claim));
    await flushPromises();
    expect(page.confirmation.hidden).toBe(true);
    expect(page.status.textContent).toBe("");
    const duringTeardown = createDeferred<HttpResponse>();
    page.net.handle(PATH, () => duringTeardown.promise);
    page.inspect.dispatch("click");
    page.teardown();
    duringTeardown.resolve(jsonResponse(claim));
    await flushPromises();
    page.inspect.dispatch("click");
    expect(page.net.calls).toHaveLength(2);
    expect(page.confirmation.hidden).toBe(true);
  });

  it("reports a lost response without retrying and never binds without a mutation nonce", async () => {
    const noNonce = fixture("");
    noNonce.inspect.dispatch("click");
    expect(noNonce.net.calls).toEqual([]);
    const page = fixture();
    page.net.handle(PATH, () => Promise.reject(new Error("lost response")));
    page.inspect.dispatch("click");
    await flushPromises();
    expect(page.status.textContent).toContain("Inspect the claim again");
    expect(page.confirmation.hidden).toBe(true);
    expect(page.net.calls).toHaveLength(1);
  });

  it("does not claim abandonment when its response is missing confirmation", async () => {
    const page = fixture();
    page.net.handle(PATH, () => jsonResponse(claim));
    page.inspect.dispatch("click");
    await flushPromises();
    page.correlation.value = claim.correlationId;
    page.risk.checked = true;
    page.net.handle(PATH, () => jsonResponse({}));
    page.abandon.dispatch("click");
    await flushPromises();
    expect(page.status.textContent).toContain("could not confirm");
    expect(page.confirmation.hidden).toBe(true);
    expect(page.risk.checked).toBe(false);
    expect(page.net.calls).toHaveLength(2);
  });

  it.each(["target edit", "teardown"])(
    "does not report a stale transport failure after %s",
    async (change) => {
      const page = fixture();
      const pending = createDeferred<HttpResponse>();
      page.net.handle(PATH, () => pending.promise);
      page.inspect.dispatch("click");
      if (change === "target edit") page.login.dispatch("input");
      else page.teardown();
      const before = page.status.textContent;
      pending.reject(new Error("lost response"));
      await flushPromises();
      expect(page.status.textContent).toBe(before);
      expect(page.confirmation.hidden).toBe(true);
    }
  );
});
