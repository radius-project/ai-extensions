import { readString } from "./json.js";
import type { EntryScope } from "./lifecycle.js";
import type { BrowserContext } from "./ports.js";

export function bindDeploymentAdmissionRecovery(
  context: BrowserContext,
  entry: EntryScope,
  options: {
    repo: string;
    environment(): string;
    environmentControl: NonNullable<
      ReturnType<BrowserContext["dom"]["selectById"]>
    >;
    view: "deployments" | "deployed";
    mutationNonce: string;
  }
) {
  const check = context.dom.byId("admission-recovery-check");
  const status = context.dom.byId("admission-recovery-status");
  const confirm = context.dom.byId("admission-recovery-confirm");
  if (!check || !status || !confirm) return;

  let reviewed: { environment: string; token: string } | undefined;
  let busy = false;
  let generation = 0;
  const clearConfirmation = () => {
    reviewed = undefined;
    confirm.hidden = true;
  };
  const submit = async (environment: string, token?: string) => {
    if (busy) return;
    busy = true;
    const currentGeneration = generation;
    clearConfirmation();
    check.setAttribute("aria-disabled", "true");
    status.textContent = "Checking the pending deployment operation...";
    try {
      const response = await context.net.fetch(
        "/api/deployment-admission-recovery",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Radius-Mutation-Nonce": options.mutationNonce
          },
          body: JSON.stringify({
            repo: options.repo,
            environment,
            view: options.view,
            token
          })
        }
      );
      const body: unknown = await response.json();
      if (
        !entry.active ||
        generation !== currentGeneration ||
        options.environment() !== environment
      )
        return;
      const message = readString(body, "message") || readString(body, "error");
      status.textContent =
        message || "Radius could not verify deployment recovery.";
      const next = readString(body, "token");
      if (response.ok && !token && next && message) {
        reviewed = { environment, token: next };
        confirm.hidden = false;
      }
    } catch {
      if (
        entry.active &&
        generation === currentGeneration &&
        options.environment() === environment
      )
        status.textContent =
          "Radius could not check deployment recovery. Recheck the selected environment.";
    } finally {
      busy = false;
      if (entry.active) check.setAttribute("aria-disabled", "false");
    }
  };

  entry.on(check, "click", () => {
    const environment = options.environment();
    if (!environment) {
      status.textContent =
        "Select an environment before checking deployment recovery.";
      return;
    }
    void submit(environment);
  });
  entry.on(confirm, "click", () => {
    if (!reviewed || reviewed.environment !== options.environment()) return;
    context.focus.focus(check);
    void submit(reviewed.environment, reviewed.token);
  });
  entry.on(options.environmentControl, "change", () => {
    generation++;
    clearConfirmation();
    status.textContent = "";
  });
}
