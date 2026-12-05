import { readBoolean, readNumber, readString } from "../json.js";
import { NOOP_TEARDOWN } from "../lifecycle.js";
import type { BrowserTeardown } from "../lifecycle.js";
import type { BrowserContext, DomEventTarget } from "../ports.js";

type RecoveryAction =
  | { action: "inspect" }
  | { recoveryRunId: number }
  | {
      action: "abandon-unconfirmed";
      correlationId: string;
      acceptLateDeleteRisk: true;
    };

export function initializeDeleteRecovery(
  context: BrowserContext,
  repo: string,
  mutationNonce: string
): BrowserTeardown {
  const { dom } = context;
  const application = dom.inputById("delete-recovery-application");
  const environment = dom.inputById("delete-recovery-environment");
  const login = dom.inputById("delete-recovery-login");
  const run = dom.inputById("delete-recovery-run");
  const inspect = dom.inputById("delete-recovery-inspect");
  const recover = dom.inputById("delete-recovery-verify");
  const confirmation = dom.byId("delete-recovery-confirmation");
  const correlation = dom.inputById("delete-recovery-correlation");
  const acceptRisk = dom.inputById("delete-recovery-risk");
  const abandon = dom.inputById("delete-recovery-abandon");
  const status = dom.byId("delete-recovery-status");
  if (
    !repo ||
    !mutationNonce ||
    !application ||
    !environment ||
    !login ||
    !run ||
    !inspect ||
    !recover ||
    !confirmation ||
    !correlation ||
    !acceptRisk ||
    !abandon ||
    !status
  )
    return NOOP_TEARDOWN;

  const target = () => ({
    repo,
    application: application.value.trim(),
    environment: environment.value.trim(),
    deleteLogin: login.value.trim()
  });
  let inspected: string | undefined;
  let targetVersion = 0;
  let running = false;
  let active = true;
  const refresh = (): void => {
    const current = target();
    const ready = !!(
      current.application &&
      current.environment &&
      current.deleteLogin
    );
    inspect.disabled = running || !ready;
    recover.disabled = inspect.disabled || !/^[1-9]\d*$/.test(run.value.trim());
    abandon.disabled =
      running ||
      !inspected ||
      correlation.value !== inspected ||
      acceptRisk.checked !== true;
  };
  const clearConfirmation = (): void => {
    inspected = undefined;
    confirmation.hidden = true;
    correlation.value = "";
    acceptRisk.checked = false;
  };
  const submit = async (action: RecoveryAction): Promise<void> => {
    const current = target();
    const version = targetVersion;
    status.textContent = "Checking application delete recovery…";
    context.focus.focus(status);
    clearConfirmation();
    running = true;
    refresh();
    try {
      const response = await context.net.fetch(
        "/api/recover-application-delete",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Radius-Mutation-Nonce": mutationNonce
          },
          body: JSON.stringify({ ...current, ...action })
        }
      );
      const payload = await response.json();
      if (!active || version !== targetVersion) return;
      if (!response.ok) {
        status.textContent =
          readString(payload, "error") ||
          "Radius could not recover the application delete.";
      } else if ("recoveryRunId" in action) {
        status.textContent =
          readBoolean(payload, "recovered") === true ?
            readString(payload, "message") ||
            "Radius verified the original run and released the claim."
          : "Radius could not confirm the recovery result. Inspect the claim again.";
      } else if (action.action === "abandon-unconfirmed") {
        status.textContent =
          readBoolean(payload, "abandoned") === true ?
            "Radius recorded the abandonment and released the claim. The original delete may still start later. No workflow was sent."
          : "Radius could not confirm the recovery result. Inspect the claim again.";
      } else {
        const correlationId = readString(payload, "correlationId");
        const eligibleAt = new Date(readNumber(payload, "eligibleAt") ?? NaN);
        if (!correlationId || !Number.isFinite(eligibleAt.getTime())) {
          status.textContent =
            "Radius could not read the pending claim. Inspect it again.";
        } else {
          status.textContent = `Correlation: ${correlationId}. Earliest abandonment: ${eligibleAt.toISOString()}.`;
          if (context.clock.now() >= eligibleAt.getTime()) {
            inspected = correlationId;
            confirmation.hidden = false;
          }
        }
      }
    } catch (error) {
      if (!active) return;
      context.logger.error("Radius application delete recovery failed.", error);
      if (version === targetVersion) {
        status.textContent =
          "Radius could not confirm the recovery result. Inspect the claim again.";
      }
    } finally {
      running = false;
      if (active) refresh();
    }
  };
  const targetChanged = (): void => {
    targetVersion += 1;
    clearConfirmation();
    status.textContent = "";
    refresh();
  };
  const bindings: [DomEventTarget, string, () => void][] = [
    [application, "input", targetChanged],
    [environment, "input", targetChanged],
    [login, "input", targetChanged],
    [run, "input", refresh],
    [correlation, "input", refresh],
    [acceptRisk, "change", refresh],
    [
      inspect,
      "click",
      () => {
        refresh();
        if (!inspect.disabled) void submit({ action: "inspect" });
      }
    ],
    [
      recover,
      "click",
      () => {
        refresh();
        if (recover.disabled) return;
        const recoveryRunId = Number(run.value);
        if (Number.isSafeInteger(recoveryRunId)) void submit({ recoveryRunId });
        else
          status.textContent = "Enter a valid numeric GitHub Actions run ID.";
      }
    ],
    [
      abandon,
      "click",
      () => {
        refresh();
        if (!abandon.disabled)
          void submit({
            action: "abandon-unconfirmed",
            correlationId: correlation.value,
            acceptLateDeleteRisk: true
          });
      }
    ]
  ];
  clearConfirmation();
  refresh();
  for (const [element, type, listener] of bindings)
    element.addEventListener(type, listener);
  return () => {
    active = false;
    clearConfirmation();
    for (const [element, type, listener] of bindings)
      element.removeEventListener(type, listener);
  };
}
