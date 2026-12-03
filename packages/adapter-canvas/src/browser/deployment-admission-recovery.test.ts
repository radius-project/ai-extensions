import { expect, it } from "vitest";
import {
  createDeferred,
  createFakeBrowser,
  createFakeElement,
  FakeSelectElement,
  flushPromises,
  jsonResponse
} from "../../test/support/browser/fakes.js";
import { bindDeploymentAdmissionRecovery } from "./deployment-admission-recovery.js";
import { beginEntry } from "./lifecycle.js";
import type { HttpResponse } from "./ports.js";

const route = "/api/deployment-admission-recovery";

function fixture(attach = true) {
  const browser = createFakeBrowser();
  const check = createFakeElement("admission-recovery-check");
  const status = createFakeElement("admission-recovery-status");
  const confirm = createFakeElement("admission-recovery-confirm");
  confirm.hidden = true;
  const select = new FakeSelectElement("environment");
  if (attach)
    for (const element of [check, status, confirm])
      browser.document.add(element);
  const entry = beginEntry(browser.context, "recovery");
  if (!entry) throw new Error("Missing browser fixture");
  bindDeploymentAdmissionRecovery(browser.context, entry, {
    repo: "octo/todo",
    view: "deployments",
    mutationNonce: "fixture",
    environmentControl: select,
    environment: () => select.value
  });
  return { ...browser, check, status, confirm, select, entry };
}

it("requires a fresh explicit confirmation before clearing the reviewed reservation", async () => {
  const h = fixture();
  h.check.dispatch("click");
  expect(h.status.textContent).toContain("Select an environment");
  h.select.value = "dev";
  h.net.handle(route, () =>
    jsonResponse({ token: "review", message: "Ready to clear" })
  );
  h.check.dispatch("click");
  h.check.dispatch("click");
  expect(h.check.getAttribute("aria-disabled")).toBe("true");
  expect(h.net.calls).toHaveLength(1);
  await flushPromises();
  expect(h.confirm.hidden).toBe(false);
  expect(h.status.textContent).toBe("Ready to clear");
  h.net.handle(route, () => jsonResponse({ message: "Reservation cleared" }));
  h.confirm.dispatch("click");
  await flushPromises();
  expect(h.confirm.hidden).toBe(true);
  expect(h.status.textContent).toBe("Reservation cleared");
  expect(h.net.calls[1]?.init).toMatchObject({
    headers: { "X-Radius-Mutation-Nonce": "fixture" },
    body: JSON.stringify({
      repo: "octo/todo",
      environment: "dev",
      view: "deployments",
      token: "review"
    })
  });
  h.entry.teardown();
});

it("discards delayed confirmation when the selection changes and reports network failures", async () => {
  const h = fixture();
  h.select.value = "dev";
  const response = createDeferred<HttpResponse>();
  h.net.handle(route, () => response.promise);
  h.check.dispatch("click");
  h.select.dispatch("change");
  response.resolve(jsonResponse({ token: "stale", message: "Do not show" }));
  await flushPromises();
  expect(h.status.textContent).toBe("");
  expect(h.confirm.hidden).toBe(true);
  h.confirm.dispatch("click");
  expect(h.net.calls).toHaveLength(1);
  h.net.handle(route, () => {
    throw new Error("Offline");
  });
  h.check.dispatch("click");
  await flushPromises();
  expect(h.status.textContent).toContain("could not check");
  expect(h.check.getAttribute("aria-disabled")).toBe("false");
});

it("ignores incomplete markup and does not render late results after teardown", async () => {
  const missing = fixture(false);
  expect(missing.check.listenerCount()).toBe(0);
  missing.entry.teardown();

  const h = fixture();
  const response = createDeferred<HttpResponse>();
  h.select.value = "qa";
  h.net.handle(route, () => response.promise);
  h.check.dispatch("click");
  h.entry.teardown();
  response.resolve(jsonResponse({ token: "stale", message: "Do not show" }));
  await flushPromises();
  expect(h.confirm.hidden).toBe(true);
  expect(h.status.textContent).not.toContain("Do not show");
});

it("reports a refused or malformed response without exposing confirmation", async () => {
  const h = fixture();
  h.select.value = "dev";
  h.net.handle(route, () =>
    jsonResponse({ error: "Proof is missing" }, false, 409)
  );
  h.check.dispatch("click");
  await flushPromises();
  expect(h.status.textContent).toBe("Proof is missing");
  expect(h.confirm.hidden).toBe(true);

  h.net.handle(route, () => jsonResponse({ token: "unexpected" }));
  h.check.dispatch("click");
  await flushPromises();
  expect(h.status.textContent).toContain("could not verify");
  expect(h.confirm.hidden).toBe(true);
});

it("does not report a rejected old check against the newly selected environment", async () => {
  const h = fixture();
  const response = createDeferred<HttpResponse>();
  h.net.handle(route, () => response.promise);
  h.select.value = "dev";
  h.check.dispatch("click");
  h.select.value = "qa";
  h.select.dispatch("change");
  response.reject(new Error("The old environment is unavailable"));
  await flushPromises();
  expect(h.status.textContent).toBe("");
  expect(h.confirm.hidden).toBe(true);
});
