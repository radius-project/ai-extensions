import { randomUUID } from "node:crypto";
import type {
  AzureDeleteCleanupStage,
  AzureDeleteOperationBinding,
  AzureDeleteReservation,
  DeploymentMutationClaims
} from "@radius-project/adapter-shared";

type RunReceipt = { runId: number; attempt: 1 };
type SendResult =
  | { kind: "accepted"; receipt: RunReceipt }
  | { kind: "rejected"; evidenceDigest: string }
  | { kind: "unconfirmed" };

type RunOutcome =
  | { kind: "unresolved" }
  | {
      kind: "permanent-nonexecution";
      receipt: RunReceipt;
      evidenceDigest: string;
    }
  | {
      kind: "saved";
      receipt: RunReceipt;
      operationId: string;
      correlationId: string;
      workflowChainDigest: string;
      registry: string;
      archive: string;
      manifestDigest: string;
    };

interface GuardedAzureDeleteObservation {
  claims: Pick<
    DeploymentMutationClaims,
    "reserveAzureDelete" | "resumeAzureDelete"
  >;
  // Read only. An absent, inaccessible or still rerunnable run cannot prove
  // permanent nonexecution.
  findRun(
    reservation: Readonly<AzureDeleteReservation>,
    correlationId: string
  ): Promise<RunReceipt | null>;
}

interface GuardedAzureDeleteEffects {
  approve(reservation: Readonly<AzureDeleteReservation>): Promise<boolean>;
  // Verify selected identity, the pinned bytes and target, and live inventory.
  // No workflow publication is permitted here.
  revalidate(reservation: Readonly<AzureDeleteReservation>): Promise<void>;
  send(
    reservation: Readonly<AzureDeleteReservation>,
    correlationId: string
  ): Promise<SendResult>;
  observeRun(
    reservation: Readonly<AzureDeleteReservation>,
    correlationId: string,
    receipt: Readonly<RunReceipt>
  ): Promise<RunOutcome>;
  // For a recorded intent, reconcile the exact resource before any effect.
  cleanup(
    reservation: Readonly<AzureDeleteReservation>,
    stage: AzureDeleteCleanupStage,
    recovery: boolean
  ): Promise<{ evidenceDigest: string } | null>;
}

type GuardedAzureDeletePorts = GuardedAzureDeleteObservation &
  (
    | ({ archiveEvidence: "exact-run" } & GuardedAzureDeleteEffects)
    | { archiveEvidence: "unavailable" }
  );

export function createGuardedAzureEnvironmentDelete(
  ports: GuardedAzureDeletePorts
) {
  return async function execute(
    requested: AzureDeleteReservation,
    mode:
      | ({ kind: "start" } & AzureDeleteOperationBinding)
      | { kind: "recover"; visibleOperationId: string }
  ) {
    if (mode.kind === "start" && ports.archiveEvidence === "unavailable") {
      return {
        kind: "blocked",
        reason: "archive-evidence-unavailable"
      } as const;
    }
    const acquisition =
      mode.kind === "start" ?
        ports.claims.reserveAzureDelete(requested, mode)
      : ports.claims.resumeAzureDelete(requested, mode.visibleOperationId);
    if (acquisition.kind !== "acquired") return acquisition;

    const { owner, journal } = acquisition;
    const reservation = Object.freeze(journal.reservation);
    const [intent, receipt, stateSave] = journal.events;
    try {
      let correlationId: string;
      let run: RunReceipt | null;
      if (intent?.kind === "possible-send") {
        correlationId = intent.correlationId;
        run = receipt?.kind === "receipt" ? receipt : null;
      } else {
        if (mode.kind === "recover") {
          owner.settleUnsent();
          return { kind: "settled-nonexecution" } as const;
        }
        if (ports.archiveEvidence === "unavailable")
          throw new Error(
            "Cannot send without the Azure archive evidence producer."
          );
        let approved: boolean;
        try {
          approved = await ports.approve(reservation);
          if (approved) await ports.revalidate(reservation);
        } catch (error) {
          try {
            owner.settleUnsent();
          } catch (settlementError) {
            throw new AggregateError(
              [error, settlementError],
              "Azure deletion did not send, but its reservation could not be settled.",
              { cause: settlementError }
            );
          }
          throw error;
        }
        if (!approved) {
          owner.settleUnsent();
          return { kind: "settled-nonexecution" } as const;
        }
        correlationId = `env-delete-${randomUUID()}`;
        owner.record({ kind: "possible-send", correlationId });
        const sent = await ports.send(reservation, correlationId);
        if (sent.kind === "rejected") {
          owner.settleNonexecution({
            kind: "send-rejected",
            correlationId,
            evidenceDigest: sent.evidenceDigest
          });
          return { kind: "settled-nonexecution" } as const;
        }
        run = sent.kind === "accepted" ? sent.receipt : null;
      }

      run ??= await ports.findRun(reservation, correlationId);
      if (!run) return { kind: "unresolved", phase: "send" } as const;
      if (!receipt) owner.record({ ...run, kind: "receipt" });

      if (ports.archiveEvidence === "unavailable")
        return { kind: "unresolved", phase: "save" } as const;
      if (!stateSave) {
        const evidence = await ports.observeRun(
          reservation,
          correlationId,
          Object.freeze({ runId: run.runId, attempt: run.attempt })
        );
        if (evidence.kind === "unresolved")
          return { kind: "unresolved", phase: "save" } as const;
        if (
          evidence.receipt.runId !== run.runId ||
          evidence.receipt.attempt !== run.attempt
        ) {
          throw new Error("Azure delete evidence belongs to a different run.");
        }
        if (evidence.kind === "permanent-nonexecution") {
          owner.settleNonexecution({
            ...evidence.receipt,
            kind: "not-executed",
            evidenceDigest: evidence.evidenceDigest
          });
          return { kind: "settled-nonexecution" } as const;
        }
        if (
          evidence.operationId !== reservation.operationId ||
          evidence.correlationId !== correlationId ||
          evidence.workflowChainDigest !== reservation.workflowChainDigest ||
          evidence.registry !== reservation.registry ||
          evidence.archive !== reservation.archive
        ) {
          throw new Error(
            "Azure archive-save evidence does not match the reserved attempt."
          );
        }
        owner.record({
          kind: "state-saved",
          manifestDigest: evidence.manifestDigest
        });
      }

      for (const stage of ["credential", "environment", "package"] as const) {
        if (
          journal.events.some(
            (event) => event.kind === "cleanup-settled" && event.stage === stage
          )
        )
          continue;
        const recovery = journal.events.some(
          (event) => event.kind === "cleanup-intent" && event.stage === stage
        );
        if (!recovery) owner.record({ kind: "cleanup-intent", stage });
        const proof = await ports.cleanup(reservation, stage, recovery);
        if (!proof) return { kind: "unresolved", phase: stage } as const;
        owner.record({
          kind: "cleanup-settled",
          stage,
          evidenceDigest: proof.evidenceDigest
        });
      }
      owner.complete();
      return { kind: "completed" } as const;
    } finally {
      owner.close();
    }
  };
}
