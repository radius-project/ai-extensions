import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createDeploymentMutationClaims,
  type AzureDeleteEvent,
  type AzureDeleteReservation,
  type DeleteSendIntent
} from "./deployment-mutation-claims.js";

const target = { host: "github.com", repositoryId: 7, environment: "preview" };
const intent: DeleteSendIntent = {
  account: "operator",
  accountId: 17,
  environment: "preview",
  application: "checkout",
  deploymentId: "9",
  sourceRunId: 3,
  sourceRunAttempt: 1,
  provider: "azure",
  workflowId: 11,
  ref: "refs/tags/release",
  commit: "a".repeat(40),
  correlationId: "dep-test",
  dispatchedAt: 1_000_000
};

const reservation: AzureDeleteReservation = {
  ...target,
  repository: "octo/todo",
  environmentId: 9,
  operationId: "saved-delete",
  accountId: 17,
  login: "operator",
  tenantId: "tenant",
  clientId: "client",
  subscriptionId: "subscription",
  resourceGroup: "group",
  cluster: "cluster",
  registry: "ghcr.io",
  archive: "octo/todo/preview",
  workflowId: 11,
  workflowRevision: "a".repeat(40),
  workflowChainDigest: "b".repeat(64)
};

const possibleSend = {
  kind: "possible-send",
  correlationId: "env-delete-test"
} as const;
const receipt = { kind: "receipt", runId: 42, attempt: 1 } as const;
const stateSaved = {
  kind: "state-saved",
  manifestDigest: "c".repeat(64)
} as const;
const credentialIntent = {
  kind: "cleanup-intent",
  stage: "credential"
} as const;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "radius-claims-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    first: createDeploymentMutationClaims(directory),
    second: createDeploymentMutationClaims(directory)
  };
}

function acquired(
  result: ReturnType<
    ReturnType<typeof createDeploymentMutationClaims>["reserveAzureDelete"]
  >
) {
  if (result.kind !== "acquired")
    throw new Error(`Expected journal owner, got ${result.kind}`);
  return result.owner;
}

async function holdInChild(
  directory: string,
  work: "deploy" | readonly AzureDeleteEvent[],
  visibleOperationId?: string
) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import {createDeploymentMutationClaims as create} from ${JSON.stringify(
        new URL("./deployment-mutation-claims.ts", import.meta.url).href
      )};
    const [directory, input, rawWork, visibleOperationId] = process.argv.slice(1);
    const claims = create(directory);
    const reservation = JSON.parse(input);
    const work = JSON.parse(rawWork);
    const result = work === "deploy" ? claims.acquireTransient(reservation)
      : claims.reserveAzureDelete(reservation, visibleOperationId ? { visibleOperationId } : undefined);
    const owner = typeof result === "function" ? result : result?.owner;
    if (!owner) process.exit(2);
    if (work !== "deploy") for (const event of work) owner.record(event);
    process.send("held");
    process.on("message", () => {
      if (typeof owner === "function") owner();
      else owner.close();
      process.disconnect();
    });`,
      directory,
      JSON.stringify(reservation),
      JSON.stringify(work),
      ...(visibleOperationId ? [visibleOperationId] : [])
    ],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] }
  );
  const exited = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  onTestFinished(stop);
  const output = await Promise.race([
    once(child, "message").then(([message]) => message),
    exited.then(([code]) => `child exited with ${code}`)
  ]);
  expect(output).toBe("held");
  return stop;
}

it("excludes Azure reservation while another process holds deploy admission", async () => {
  const { directory, first } = fixture();
  const stop = await holdInChild(directory, "deploy");
  expect(first.reserveAzureDelete(reservation)).toEqual({ kind: "busy" });
  await stop();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    owner.discardUnsent();
  } finally {
    owner.close();
  }
});

it("keeps a legacy Azure claim after its process exits and refuses guarded and application mutations", () => {
  const { directory, first } = fixture();
  const url = new URL("./deployment-mutation-claims.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import {createDeploymentMutationClaims as create} from ${JSON.stringify(url)};
       const [directory, target] = process.argv.slice(1);
       if (!create(directory).reserveLegacyAzureDelete(JSON.parse(target), "legacy")) process.exit(2);`,
      directory,
      JSON.stringify(target)
    ],
    { encoding: "utf8", timeout: 5000 }
  );
  expect(child.status, child.stderr).toBe(0);
  expect(first.reserveAzureDelete(reservation)).toEqual({
    kind: "legacy-environment-delete"
  });
  expect(first.lookupAzureDelete(reservation)).toEqual({
    kind: "legacy-environment-delete"
  });
  expect(first.readAzureDelete(target)).toBeNull();
  expect(first.acquireTransient(target)).toBeNull();
  expect(first.prepareDelete(target)).toBeNull();
  expect(() => first.lookupPendingDelete(target)).toThrow(
    "Azure environment deletion owns"
  );
  expect(first.reserveLegacyAzureDelete(target, "new-legacy")).toBeNull();
});

it("does not mistake damaged legacy ownership evidence for an unclaimed target", () => {
  const { directory, first } = fixture();
  const owner = first.reserveLegacyAzureDelete(target, "legacy");
  if (!owner) throw new Error("Missing legacy owner");
  const file = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!file) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec("UPDATE deployment_claims SET intent = '{}'");
  } finally {
    db.close();
  }
  expect(() => first.readAzureDelete(target)).toThrow(
    "recorded legacy Azure environment deletion claim is invalid"
  );
  expect(first.lookupAzureDelete(reservation)).toEqual({ kind: "unavailable" });
  expect(first.acquireTransient(target)).toBeNull();
  expect(() => owner.settle()).toThrow("no longer owns");
});

it("only lets the legacy owner clear its exact claim and excludes legacy during guarded work", () => {
  const { first, second } = fixture();
  expect(() => first.reserveLegacyAzureDelete(target, "")).toThrow(
    "missing its ID"
  );
  const legacy = first.reserveLegacyAzureDelete(target, "legacy");
  if (!legacy) throw new Error("Missing legacy owner");
  legacy.settle();
  const owner = acquired(second.reserveAzureDelete(reservation));
  try {
    expect(first.reserveLegacyAzureDelete(target, "new-legacy")).toBeNull();
    expect(() => legacy.settle()).toThrow("no longer owns");
  } finally {
    owner.discardUnsent();
  }
});

it("recovers a mapped attempt after the owner dies without a Canvas projection", async () => {
  const { directory, first, second } = fixture();
  const visibleOperationId = "visible";
  const stop = await holdInChild(directory, [possibleSend], visibleOperationId);
  const lookup = { ...reservation, operationId: visibleOperationId };
  expect(second.resumeAzureDelete(reservation, visibleOperationId)).toEqual({
    kind: "busy"
  });
  await stop();
  expect(first.lookupAzureDeleteOperation(lookup)).toEqual({
    kind: "active",
    phase: "send-unconfirmed"
  });
  expect(first.resolveAzureDeleteOperation(lookup)).toEqual({
    kind: "active",
    phase: "send-unconfirmed",
    reservation
  });
  expect(
    first.resolveAzureDeleteOperation({ ...lookup, accountId: 99 })
  ).toEqual({ kind: "different-operation" });
  const resumed = second.resumeAzureDelete(reservation, visibleOperationId);
  if (resumed.kind !== "acquired") throw new Error("Missing journal owner");
  try {
    expect(resumed.journal.events).toEqual([possibleSend]);
    expect(() => resumed.owner.record(possibleSend)).toThrow("does not permit");
    expect(() => resumed.owner.settleUnsent()).toThrow("after a possible send");
  } finally {
    resumed.owner.close();
  }
  expect(second.acquireTransient(target)).toBeNull();
});

it.each([
  [
    "a mismatched active journal",
    false,
    "UPDATE deployment_claims SET intent = json_set(intent, '$.visibleOperationId', 'other')"
  ],
  [
    "a malformed archived journal",
    true,
    "UPDATE azure_delete_completion SET journal = 'truncated'"
  ],
  [
    "an archive from another visible operation",
    true,
    "UPDATE azure_delete_completion SET journal = json_set(journal, '$.visibleOperationId', 'other')"
  ],
  [
    "an unproven archived disposition",
    true,
    "UPDATE azure_delete_completion SET journal = json_remove(journal, '$.disposition')"
  ]
] as const)(
  "fails closed when the visible ID points to %s",
  (_, settled, sql) => {
    const { directory, first } = fixture();
    const visibleOperationId = "visible";
    const owner = acquired(
      first.reserveAzureDelete(reservation, { visibleOperationId })
    );
    try {
      if (settled) owner.settleUnsent();
    } finally {
      owner.close();
    }
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    expect(
      first.lookupAzureDeleteOperation({
        ...reservation,
        operationId: visibleOperationId
      })
    ).toEqual({ kind: "unavailable", reason: "corrupt-evidence" });
  }
);

it.each(["missing", "corrupt"] as const)(
  "refuses a successor when the visible operation's archived attempt is %s",
  (condition) => {
    const { directory, first } = fixture();
    const visibleOperationId = "visible";
    expect(
      first.reserveAzureDelete(reservation, { visibleOperationId: " " })
    ).toEqual({ kind: "operation-binding-mismatch" });
    const owner = acquired(
      first.reserveAzureDelete(reservation, { visibleOperationId })
    );
    try {
      owner.settleUnsent();
    } finally {
      owner.close();
    }
    expect(
      first.resolveAzureDeleteOperation({
        ...reservation,
        operationId: visibleOperationId
      })
    ).toEqual({ kind: "settled-nonexecution", reservation });
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      db.exec(
        condition === "missing" ?
          "DELETE FROM azure_delete_completion"
        : "UPDATE azure_delete_completion SET generation = 'truncated'"
      );
    } finally {
      db.close();
    }
    const retry = () =>
      first.reserveAzureDelete(
        { ...reservation, operationId: "successor" },
        { visibleOperationId, previousAttemptId: reservation.operationId }
      );
    if (condition === "missing")
      expect(retry()).toEqual({ kind: "operation-binding-mismatch" });
    else expect(retry).toThrow("archived Azure delete attempt is invalid");
    expect(
      first.lookupAzureDeleteOperation({
        ...reservation,
        operationId: visibleOperationId
      })
    ).toEqual({
      kind: "unavailable",
      reason: condition === "missing" ? "missing-attempt" : "corrupt-evidence"
    });
    expect(first.readAzureDelete(target)).toBeNull();
  }
);

it.each([
  ["reservation", []],
  ["possible send", [possibleSend]],
  ["receipt", [possibleSend, receipt]],
  ["partial cleanup", [possibleSend, receipt, stateSaved, credentialIntent]]
] as const)(
  "preserves an exact Azure journal across process loss at %s",
  async (_boundary, events) => {
    const { directory, first, second } = fixture();
    const stop = await holdInChild(directory, events);
    expect(first.acquireTransient(target)).toBeNull();
    expect(second.prepareDelete(target)).toBeNull();
    expect(second.resumeAzureDelete(reservation)).toEqual({ kind: "busy" });
    expect(() => first.pendingDelete(target)).toThrow(
      "Azure environment deletion owns"
    );
    expect(first.readAzureDelete(target)).toEqual({
      kind: "azure-environment-delete",
      version: 1,
      reservation,
      events
    });
    await stop();
    expect(second.reserveAzureDelete(reservation)).toEqual({
      kind: "already-reserved"
    });
    expect(
      second.resumeAzureDelete({ ...reservation, operationId: "other" })
    ).toEqual({ kind: "reservation-mismatch" });
    expect(
      second.resumeAzureDelete({ ...reservation, environmentId: 10 })
    ).toEqual({ kind: "reservation-mismatch" });
    const resumed = acquired(
      second.resumeAzureDelete({
        ...reservation,
        host: "GITHUB.COM",
        environment: "PREVIEW"
      })
    );
    try {
      expect(() => resumed.record(possibleSend)).toThrow("does not permit");
      if (events.length === 0) {
        resumed.discardUnsent();
        expect(first.readAzureDelete(target)).toBeNull();
        const release = first.acquireTransient(target);
        expect(release).not.toBeNull();
        release?.();
      } else {
        expect(() => resumed.discardUnsent()).toThrow("after a possible send");
        if (events.length === 1) resumed.record(receipt);
        if (events.length === 4)
          expect(() => resumed.record(credentialIntent)).toThrow(
            "does not permit"
          );
        expect(first.readAzureDelete(target)?.events).toEqual(
          events.length === 1 ? [possibleSend, receipt] : events
        );
        expect(first.acquireTransient(target)).toBeNull();
      }
    } finally {
      resumed.close();
    }
  }
);

it("retains partial cleanup, rejects stale owners, and archives completed cleanup atomically", () => {
  const { directory, first, second } = fixture();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    expect(second.reserveAzureDelete(reservation)).toEqual({ kind: "busy" });
    expect(() => owner.complete()).toThrow("without all cleanup evidence");
    expect(() => owner.record(receipt)).toThrow("does not permit");
    owner.record(possibleSend);
    owner.record(receipt);
    expect(() => owner.record(credentialIntent)).toThrow("does not permit");
    owner.record(stateSaved);
    owner.record(credentialIntent);
  } finally {
    owner.close();
  }
  const resumed = acquired(second.resumeAzureDelete(reservation));
  try {
    expect(() => owner.record(credentialIntent)).toThrow("no longer owns");
    expect(() => resumed.record(credentialIntent)).toThrow("does not permit");
    expect(() =>
      resumed.record({ kind: "cleanup-intent", stage: "environment" })
    ).toThrow("does not permit");
    const evidence: AzureDeleteEvent[] = [
      {
        kind: "cleanup-settled",
        stage: "credential",
        evidenceDigest: "d".repeat(64)
      },
      { kind: "cleanup-intent", stage: "environment" },
      {
        kind: "cleanup-settled",
        stage: "environment",
        evidenceDigest: "e".repeat(64)
      },
      { kind: "cleanup-intent", stage: "package" },
      {
        kind: "cleanup-settled",
        stage: "package",
        evidenceDigest: "f".repeat(64)
      }
    ];
    evidence.forEach((event) => resumed.record(event));
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON deployment_claims
        BEGIN SELECT RAISE(ABORT, 'delete failed'); END;`);
      expect(() => resumed.complete()).toThrow("delete failed");
      expect(first.readAzureDelete(target)?.events).toEqual([
        possibleSend,
        receipt,
        stateSaved,
        credentialIntent,
        ...evidence
      ]);
      expect(
        db.prepare("SELECT operation_id FROM azure_delete_completion").get()
      ).toBeUndefined();
      db.exec("DROP TRIGGER fail_delete");
      resumed.complete();
      expect(first.readAzureDelete(target)).toBeNull();
      expect(first.lookupAzureDelete(reservation)).toEqual({
        kind: "completed"
      });
      expect(
        first.lookupAzureDelete({ ...reservation, login: "renamed-operator" })
      ).toEqual({ kind: "completed" });
      expect(first.reserveAzureDelete(reservation)).toEqual({
        kind: "operation-id-consumed"
      });
      expect(
        first.reserveAzureDelete({
          ...reservation,
          workflowRevision: "b".repeat(40)
        })
      ).toEqual({ kind: "operation-id-consumed" });
      expect(first.resumeAzureDelete(reservation)).toEqual({ kind: "missing" });
      const other = acquired(
        first.reserveAzureDelete({
          ...reservation,
          environment: "other",
          environmentId: 10
        })
      );
      try {
        other.discardUnsent();
      } finally {
        other.close();
      }
      expect(
        db.prepare("SELECT journal FROM azure_delete_completion").get()?.journal
      ).toBe(
        JSON.stringify({
          kind: "azure-environment-delete",
          version: 1,
          reservation,
          events: [
            possibleSend,
            receipt,
            stateSaved,
            credentialIntent,
            ...evidence
          ]
        })
      );
      db.exec("UPDATE azure_delete_completion SET generation = 'azure:'");
      expect(first.lookupAzureDelete(reservation)).toEqual({
        kind: "unavailable"
      });
      expect(
        db.prepare("SELECT generation FROM azure_delete_completion").get()
          ?.generation
      ).toBe("azure:");
    } finally {
      db.close();
    }
  } finally {
    resumed.close();
  }
});

it("does not treat unknown journal versions or unavailable storage as an empty reservation", () => {
  const { directory, first } = fixture();
  expect(first.readAzureDelete(target)).toBeNull();
  expect(readdirSync(directory)).toEqual([]);
  const file = join(directory, "unavailable");
  writeFileSync(file, "");
  const unavailable = createDeploymentMutationClaims(file);
  expect(() => unavailable.reserveAzureDelete(reservation)).toThrow();
  expect(() => unavailable.readAzureDelete(target)).toThrow();
  expect(unavailable.lookupAzureDeleteOperation(reservation)).toEqual({
    kind: "unavailable"
  });
  expect(
    createDeploymentMutationClaims(
      join(file, "nested")
    ).lookupAzureDeleteOperation(reservation)
  ).toEqual({ kind: "unavailable" });
  expect(
    createDeploymentMutationClaims(
      join(directory, "not-created", "nested")
    ).lookupAzureDeleteOperation(reservation)
  ).toEqual({ kind: "not-found" });
  expect(() =>
    first.reserveAzureDelete({ ...reservation, workflowRevision: "branch" })
  ).toThrow("Cannot identify");
  acquired(first.reserveAzureDelete(reservation)).close();
  const journalFile = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!journalFile) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, journalFile));
  try {
    db.exec(
      `UPDATE deployment_claims SET intent = json_set(intent, '$.version', 2)`
    );
    expect(() => first.readAzureDelete(target)).toThrow(
      "invalid or unsupported"
    );
    expect(() => first.resumeAzureDelete(reservation)).toThrow(
      "invalid or unsupported"
    );
    expect(first.acquireTransient(target)).toBeNull();
    db.exec(
      `UPDATE deployment_claims SET intent = json_set(intent, '$.version', 1), receipt = 42`
    );
    expect(() => first.resumeAzureDelete(reservation)).toThrow(
      "claim is invalid"
    );
    expect(() => first.readAzureDelete(target)).toThrow("claim is invalid");
  } finally {
    db.close();
  }
});

const sendRejection = {
  kind: "send-rejected",
  correlationId: possibleSend.correlationId,
  evidenceDigest: "d".repeat(64)
} as const;
const nonexecution = {
  kind: "not-executed",
  runId: receipt.runId,
  attempt: receipt.attempt,
  evidenceDigest: "e".repeat(64)
} as const;

it.each([sendRejection, nonexecution])(
  "archives $kind and releases the durable claim atomically",
  (disposition) => {
    const { directory, first, second } = fixture();
    const initial = acquired(first.reserveAzureDelete(reservation));
    const events =
      disposition.kind === "send-rejected" ?
        [possibleSend]
      : [possibleSend, receipt];
    events.forEach((event) => initial.record(event));
    if (disposition.kind === "not-executed") initial.close();
    const owner =
      disposition.kind === "send-rejected" ?
        initial
      : acquired(second.resumeAzureDelete(reservation));
    try {
      const file = readdirSync(directory).find((entry) =>
        entry.endsWith(".sqlite")
      );
      if (!file) throw new Error("Missing database");
      const db = new DatabaseSync(join(directory, file));
      try {
        db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON deployment_claims
          BEGIN SELECT RAISE(ABORT, 'delete failed'); END;`);
        expect(() => owner.settleNonexecution(disposition)).toThrow(
          "delete failed"
        );
        expect(second.readAzureDelete(target)?.events).toEqual(events);
        expect(second.acquireTransient(target)).toBeNull();
        expect(
          db.prepare("SELECT journal FROM azure_delete_completion").get()
        ).toBeUndefined();
        db.exec("DROP TRIGGER fail_delete");
        owner.settleNonexecution(disposition);
        expect(second.readAzureDelete(target)).toBeNull();
        expect(second.lookupAzureDelete(reservation)).toEqual({
          kind: "settled-nonexecution"
        });
        const next = acquired(
          first.reserveAzureDelete({ ...reservation, operationId: "next" })
        );
        try {
          expect(second.lookupAzureDelete(reservation)).toEqual({
            kind: "settled-nonexecution"
          });
          expect(
            second.lookupAzureDelete({ ...reservation, accountId: 99 })
          ).toEqual({ kind: "different-operation" });
        } finally {
          next.discardUnsent();
        }
        expect(second.reserveAzureDelete(reservation)).toEqual({
          kind: "operation-id-consumed"
        });
        expect(
          second.reserveAzureDelete({
            ...reservation,
            workflowRevision: "b".repeat(40)
          })
        ).toEqual({ kind: "operation-id-consumed" });
        expect(second.resumeAzureDelete(reservation)).toEqual({
          kind: "missing"
        });
        const audit = db
          .prepare("SELECT journal FROM azure_delete_completion")
          .get()?.journal;
        expect(typeof audit === "string" && JSON.parse(audit)).toEqual({
          kind: "azure-environment-delete",
          version: 1,
          reservation,
          events,
          disposition
        });
      } finally {
        db.close();
      }
    } finally {
      owner.close();
    }
  }
);

it("reports only the exact active Azure operation without mutating storage", () => {
  const { directory, first, second } = fixture();
  expect(second.lookupAzureDelete(reservation)).toEqual({ kind: "not-found" });
  expect(readdirSync(directory)).toEqual([]);
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    for (const [event, phase] of [
      [null, "reserved"],
      [possibleSend, "send-unconfirmed"],
      [receipt, "awaiting-save-evidence"],
      [stateSaved, "cleanup-unfinished"]
    ] as const) {
      if (event) owner.record(event);
      expect(second.lookupAzureDelete(reservation)).toEqual({
        kind: "active",
        phase
      });
    }
    for (const mismatch of [{ operationId: "unknown" }, { accountId: 18 }]) {
      expect(second.lookupAzureDelete({ ...reservation, ...mismatch })).toEqual(
        { kind: "different-operation" }
      );
    }
    expect(
      second.lookupAzureDelete({ ...reservation, login: "renamed-operator" })
    ).toMatchObject({ kind: "active" });
    expect(second.acquireTransient(target)).toBeNull();
  } finally {
    owner.close();
  }
});

it("distinguishes legacy application ownership from invalid storage", () => {
  const { directory, first, second } = fixture();
  const preparation = first.prepareDelete(target);
  if (!preparation) throw new Error("Missing preparation lock");
  try {
    const claim = preparation.recordSend(intent);
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "application-delete-claim"
    });
    first.releaseRejected(claim);
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "not-found"
    });
  } finally {
    preparation.close();
  }
  const owner = acquired(first.reserveAzureDelete(reservation));
  owner.close();
  const file = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!file) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec("UPDATE deployment_claims SET receipt = 42");
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "unavailable"
    });
    db.exec("UPDATE deployment_claims SET intent = 'invalid', receipt = NULL");
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "unavailable"
    });
  } finally {
    db.close();
  }
  expect(second.acquireTransient(target)).toBeNull();
});

it.skipIf(process.platform === "win32")(
  "reports ENOTDIR as unavailable rather than an absent operation",
  () => {
    const { directory } = fixture();
    const file = join(directory, "file");
    writeFileSync(file, "");
    expect(
      createDeploymentMutationClaims(file).lookupAzureDelete(reservation)
    ).toEqual({ kind: "unavailable" });
  }
);

it.each([
  [
    "an incomplete completion record",
    "journal = json_remove(journal, '$.disposition')"
  ],
  [
    "a disposition for a different send",
    "journal = json_set(journal, '$.disposition.correlationId', 'different')"
  ],
  [
    "a record stored under the wrong operation ID",
    "journal = json_set(journal, '$.reservation.operationId', 'different')"
  ],
  ["a record with an invalid owner generation", "generation = 'legacy'"],
  ["a record with a truncated owner generation", "generation = 'azure:'"],
  [
    "a record with a non-v4 owner generation",
    "generation = 'azure:00000000-0000-1000-8000-000000000000'"
  ],
  [
    "a record with an uppercase owner generation",
    "generation = 'azure:ABCDEF01-2345-4678-89AB-CDEF01234567'"
  ]
])("reports %s as unavailable and leaves it intact", (_label, assignment) => {
  const { directory, first } = fixture();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    owner.record(possibleSend);
    owner.settleNonexecution(sendRejection);
  } finally {
    owner.close();
  }
  const file = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!file) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec(`UPDATE azure_delete_completion SET ${assignment}`);
    const row = db.prepare(
      "SELECT generation, journal FROM azure_delete_completion"
    );
    const before = row.get();
    expect(first.lookupAzureDelete(reservation)).toEqual({
      kind: "unavailable"
    });
    expect(row.get()).toEqual(before);
  } finally {
    db.close();
  }
});

it("keeps its snapshot across a settlement committed by another connection", () => {
  const { directory, first, second } = fixture();
  acquired(first.reserveAzureDelete(reservation)).discardUnsent();
  const file = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!file) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, file));
  try {
    expect(db.prepare("PRAGMA journal_mode = WAL").get()).toEqual({
      journal_mode: "wal"
    });
  } finally {
    db.close();
  }
  const owner = acquired(first.reserveAzureDelete(reservation));
  const prepare = DatabaseSync.prototype.prepare;
  const seam = vi.spyOn(DatabaseSync.prototype, "prepare");
  let settlement: "not reached" | "committed" = "not reached";
  let settlementError: unknown;
  try {
    owner.record(possibleSend);
    seam.mockImplementation(function (this: DatabaseSync, sql: string) {
      if (
        sql.startsWith("SELECT token, intent, receipt FROM deployment_claims")
      ) {
        seam.mockRestore();
        try {
          owner.settleNonexecution(sendRejection);
          settlement = "committed";
        } catch (error) {
          settlementError = error;
          throw error;
        }
      }
      return prepare.call(this, sql);
    });
    const observed = second.lookupAzureDelete(reservation);
    expect(settlementError).toBeUndefined();
    expect(settlement).toBe("committed");
    expect(observed).toEqual({
      kind: "active",
      phase: "send-unconfirmed"
    });
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "settled-nonexecution"
    });
  } finally {
    seam.mockRestore();
    owner.close();
  }
});

it.each([
  "legacy receipt",
  "legacy receipt without an archive",
  "duplicate Azure claim",
  "truncated active Azure generation"
] as const)(
  "refuses status with a corrupt %s without changing storage",
  (corruption) => {
    const { directory, first, second } = fixture();
    if (corruption !== "legacy receipt without an archive") {
      const owner = acquired(first.reserveAzureDelete(reservation));
      try {
        owner.record(possibleSend);
        owner.settleNonexecution(sendRejection);
      } finally {
        owner.close();
      }
    } else {
      acquired(first.reserveAzureDelete(reservation)).discardUnsent();
    }
    const replacement = { ...reservation, operationId: "replacement" };
    if (
      corruption === "legacy receipt" ||
      corruption === "legacy receipt without an archive"
    ) {
      const prepared = first.prepareDelete(target);
      if (!prepared) throw new Error("Missing application owner");
      try {
        prepared.recordSend(intent);
      } finally {
        prepared.close();
      }
    } else {
      acquired(first.reserveAzureDelete(replacement)).close();
    }
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      if (corruption === "duplicate Azure claim") {
        db.prepare(
          "UPDATE deployment_claims SET intent = json_set(intent, '$.reservation.operationId', ?)"
        ).run(reservation.operationId);
      } else if (corruption === "truncated active Azure generation") {
        db.exec("UPDATE deployment_claims SET token = 'azure:'");
      } else {
        db.exec("UPDATE deployment_claims SET receipt = -1");
      }
      const active = db.prepare("SELECT * FROM deployment_claims");
      const archive = db.prepare("SELECT * FROM azure_delete_completion");
      const before = [active.all(), archive.all()];
      expect(second.lookupAzureDelete(reservation)).toEqual({
        kind: "unavailable"
      });
      expect([active.all(), archive.all()]).toEqual(before);
    } finally {
      db.close();
    }
  }
);

it("reports a bounded storage contention diagnostic without clearing the claim", () => {
  const { directory, first, second } = fixture();
  acquired(first.reserveAzureDelete(reservation)).close();
  const file = readdirSync(directory).find((entry) =>
    entry.endsWith(".sqlite")
  );
  if (!file) throw new Error("Missing database");
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec("BEGIN EXCLUSIVE");
    expect(second.lookupAzureDelete(reservation)).toEqual({
      kind: "unavailable",
      reason: "storage-busy"
    });
  } finally {
    db.close();
  }
  expect(second.lookupAzureDelete(reservation)).toEqual({
    kind: "active",
    phase: "reserved"
  });
});

it("reports active claim conflicts before checking a consumed operation ID", () => {
  const { first, second } = fixture();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    owner.record(possibleSend);
    owner.settleNonexecution(sendRejection);
  } finally {
    owner.close();
  }
  const replacement = { ...reservation, operationId: "replacement" };
  acquired(first.reserveAzureDelete(replacement)).close();
  expect(second.reserveAzureDelete(reservation)).toEqual({
    kind: "reservation-mismatch"
  });
  const resumed = acquired(first.resumeAzureDelete(replacement));
  try {
    resumed.discardUnsent();
  } finally {
    resumed.close();
  }

  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing application owner");
  try {
    const claim = prepared.recordSend(intent);
    expect(second.reserveAzureDelete(reservation)).toEqual({
      kind: "application-delete"
    });
    first.releaseRejected(claim);
  } finally {
    prepared.close();
  }
  expect(second.reserveAzureDelete(reservation)).toEqual({
    kind: "operation-id-consumed"
  });
});

it("keeps exclusion when evidence is missing, mismatched, or submitted by a stale writer", () => {
  const { first, second } = fixture();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    expect(() => owner.settleNonexecution(sendRejection)).toThrow("matching");
    owner.record(possibleSend);
    expect(() =>
      owner.settleNonexecution({ ...sendRejection, evidenceDigest: "" })
    ).toThrow("matching");
    expect(() =>
      owner.settleNonexecution({ ...sendRejection, correlationId: "other" })
    ).toThrow("matching");
    expect(() => owner.settleNonexecution(nonexecution)).toThrow("matching");
  } finally {
    owner.close();
  }
  const resumed = acquired(second.resumeAzureDelete(reservation));
  try {
    expect(() => owner.settleNonexecution(sendRejection)).toThrow(
      "no longer owns"
    );
    expect(() => resumed.settleNonexecution(sendRejection)).toThrow("matching");
    resumed.record(receipt);
    expect(() =>
      resumed.settleNonexecution({ ...nonexecution, runId: 43 })
    ).toThrow("matching");
    expect(() =>
      Reflect.apply(resumed.settleNonexecution, resumed, [
        { ...nonexecution, attempt: 2 }
      ])
    ).toThrow("matching");
    resumed.record(stateSaved);
    expect(() => resumed.settleNonexecution(nonexecution)).toThrow("matching");
    expect(first.acquireTransient(target)).toBeNull();
  } finally {
    resumed.close();
  }
});

it.each([
  ["a receipt for a rerun", [possibleSend, { ...receipt, attempt: 2 }]],
  [
    "an invalid cleanup evidence digest",
    [
      possibleSend,
      receipt,
      stateSaved,
      credentialIntent,
      {
        kind: "cleanup-settled",
        stage: "credential",
        evidenceDigest: "invalid"
      }
    ]
  ],
  [
    "cleanup out of order",
    [
      possibleSend,
      receipt,
      stateSaved,
      { kind: "cleanup-intent", stage: "environment" }
    ]
  ]
] as const)(
  "rejects a journal with %s without unblocking deploy",
  (_description, events) => {
    const { directory, first, second } = fixture();
    acquired(first.reserveAzureDelete(reservation)).close();
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      db.prepare(
        "UPDATE deployment_claims SET intent = json_set(intent, '$.events', json(?))"
      ).run(JSON.stringify(events));
      const readClaim = db.prepare(
        "SELECT token, intent FROM deployment_claims"
      );
      const corruptClaim = readClaim.get();
      expect(() => second.readAzureDelete(target)).toThrow(
        "invalid or unsupported"
      );
      expect(() => second.resumeAzureDelete(reservation)).toThrow(
        "invalid or unsupported"
      );
      expect(second.acquireTransient(target)).toBeNull();
      expect(readClaim.get()).toEqual(corruptClaim);
    } finally {
      db.close();
    }
  }
);

it("distinguishes a legacy application journal without altering it", () => {
  const { first } = fixture();
  expect(first.resumeAzureDelete(reservation)).toEqual({ kind: "missing" });
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing application owner");
  prepared.recordSend(intent);
  const pending = first.pendingDelete(target);
  expect(pending?.intent).toEqual(intent);
  expect(first.readAzureDelete(target)).toBeNull();
  expect(first.resumeAzureDelete(reservation)).toEqual({
    kind: "application-delete"
  });
  expect(first.reserveAzureDelete(reservation)).toEqual({
    kind: "application-delete"
  });
  expect(first.pendingDelete(target)).toEqual(pending);
});

it("releases execution ownership in finally without clearing a possible send", async () => {
  const { first, second } = fixture();
  const failure = new Error("Dispatch response was lost");
  async function execute() {
    const owner = acquired(first.reserveAzureDelete(reservation));
    try {
      owner.record(possibleSend);
      await Promise.reject(failure);
    } finally {
      owner.close();
    }
  }
  await expect(execute()).rejects.toBe(failure);
  const resumed = acquired(second.resumeAzureDelete(reservation));
  try {
    expect(second.readAzureDelete(target)?.events).toEqual([possibleSend]);
    expect(() => resumed.record(possibleSend)).toThrow("does not permit");
  } finally {
    resumed.close();
  }
});

it("does not allow application receipts or cleanup to mutate an Azure generation", () => {
  const { directory, first } = fixture();
  const owner = acquired(first.reserveAzureDelete(reservation));
  try {
    const file = readdirSync(directory).find((entry) =>
      entry.endsWith(".sqlite")
    );
    if (!file) throw new Error("Missing database");
    const db = new DatabaseSync(join(directory, file));
    try {
      const row = db
        .prepare("SELECT target, token FROM deployment_claims")
        .get();
      if (typeof row?.target !== "string" || typeof row.token !== "string")
        throw new Error("Missing claim row");
      const claim = { key: row.target, token: row.token };
      expect(() => first.recordReceipt(claim, 42)).toThrow("no longer owns");
      expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
      const pending = { claim, intent, receipt: null };
      expect(first.settleDelete(pending)).toBe(false);
      expect(
        first.abandonUnconfirmedDelete(pending, {
          accountId: 17,
          login: "operator",
          at: 1
        })
      ).toBe(false);
      db.exec(
        "UPDATE deployment_claims SET token = 'azure:00000000-0000-4000-8000-000000000001'"
      );
      expect(() => owner.record(possibleSend)).toThrow("no longer owns");
      expect(() => owner.discardUnsent()).toThrow("no longer owns");
      expect(first.readAzureDelete(target)?.events).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    owner.close();
  }
});

it.each([false, true])(
  "recovers safely after the executor exits (passed the pre-spawn hook: %s)",
  (recorded) => {
    const { directory, first } = fixture();
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import {createDeploymentMutationClaims as create} from ${JSON.stringify(
          new URL("./deployment-mutation-claims.ts", import.meta.url).href
        )};
    import {dispatchApprovedApplicationDelete as dispatch} from ${JSON.stringify(
      new URL("./application-delete-dispatch.ts", import.meta.url).href
    )};
    const [directory, key, evidence, recorded] = process.argv.slice(1);
    const store = create(directory);
    const prepared = store.prepareDelete(JSON.parse(key));
    if (!prepared) process.exit(2);
    const intent = JSON.parse(evidence);
    await dispatch({
      target: { repo: "octo/todo", ...intent },
      identity: { deploymentId: intent.deploymentId, provider: intent.provider,
        runId: intent.sourceRunId, runAttempt: intent.sourceRunAttempt },
      ref: intent.ref, workflowId: intent.workflowId, force: false,
      read: async () => [{ id: Number(intent.deploymentId), environment: intent.environment }],
      verifyApproval: async () => {}, assertCurrent() {},
      id: () => "test", now: () => intent.dispatchedAt,
      journal: {
        verifyAccount: async () => {},
        beforeSend: (boundary) => prepared.recordSend({ ...intent, ...boundary })
      },
      send: async (_args, options) => {
        await Promise.resolve();
        if (recorded === "true") options.beforeExecute();
        process.exit(0);
      }
    });
    process.exit(3);`,
        directory,
        JSON.stringify(target),
        JSON.stringify(intent),
        String(recorded)
      ],
      { encoding: "utf8" }
    );
    expect(status, stderr).toBe(0);
    const pending = first.pendingDelete(target);
    const next = first.prepareDelete({ ...target, environment: "PREVIEW" });
    try {
      if (recorded) {
        expect(next).toBeNull();
        expect(pending?.intent).toEqual(intent);
        expect(pending?.receipt).toBeNull();
      } else {
        expect(next).not.toBeNull();
        expect(pending).toBeNull();
      }
    } finally {
      next?.close();
    }
  }
);

it("serializes against transient deploy admissions without blocking unrelated environments", () => {
  const { first, second } = fixture();
  const release = first.acquireTransient(target);
  expect(release).not.toBeNull();
  try {
    expect(second.prepareDelete(target)).toBeNull();
    const unrelated = second.prepareDelete({ ...target, environment: "other" });
    expect(unrelated).not.toBeNull();
    unrelated?.close();
  } finally {
    release?.();
  }
  const deleteClaim = second.prepareDelete(target);
  expect(deleteClaim).not.toBeNull();
  try {
    expect(first.acquireTransient(target)).toBeNull();
  } finally {
    deleteClaim?.close();
  }
});

it("keeps the original send intent and receipt and refuses stale-owner writes", () => {
  const { first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing first claim");
  const claim = prepared.recordSend(intent);
  const beforeReceipt = second.pendingDelete(target);
  if (!beforeReceipt) throw new Error("Missing intent");
  expect(() => prepared.recordSend(intent)).toThrow("no longer owns");
  first.recordReceipt(claim, 42);
  expect(second.settleDelete(beforeReceipt)).toBe(false);
  const withReceipt = second.pendingDelete(target);
  if (!withReceipt) throw new Error("Missing receipt");
  expect(withReceipt.receipt).toBe(42);
  expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
  expect(second.settleDelete(withReceipt)).toBe(true);
  const next = second.prepareDelete(target);
  expect(next).not.toBeNull();
  next?.close();
  expect(() => first.releaseRejected(claim)).toThrow("no longer owns");
});

it("allows a new claim only after the owner proves that no dispatch can exist", () => {
  const { first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing first claim");
  expect(second.pendingDelete(target)).toBeNull();
  prepared.close();
  const next = second.prepareDelete(target);
  if (!next) throw new Error("Missing next claim");
  second.releaseRejected(next.recordSend(intent));
  const release = first.acquireTransient(target);
  expect(release).not.toBeNull();
  release?.();
});

it("atomically audits operator abandonment of only the original receiptless claim", () => {
  const { directory, first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  const claim = prepared.recordSend(intent);
  const pending = first.pendingDelete(target);
  if (!pending) throw new Error("Missing pending claim");
  const operator = {
    accountId: intent.accountId,
    login: intent.account,
    at: 90_000_000
  };
  expect(second.abandonUnconfirmedDelete(pending, operator)).toBe(true);
  const db = new DatabaseSync(join(directory, readdirSync(directory)[0]));
  try {
    expect(db.prepare("SELECT * FROM delete_abandonment_audit").all()).toEqual([
      {
        token: claim.token,
        target: claim.key,
        correlation: intent.correlationId,
        operator_id: operator.accountId,
        operator_login: operator.login,
        abandoned_at: operator.at
      }
    ]);
    const next = first.prepareDelete(target);
    if (!next) throw new Error("Missing next claim");
    next.recordSend({ ...intent, correlationId: "dep-next" });
    expect(second.abandonUnconfirmedDelete(pending, operator)).toBe(false);
    const nextPending = first.pendingDelete(target);
    if (!nextPending) throw new Error("Missing new pending claim");
    db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON deployment_claims
      BEGIN SELECT RAISE(ABORT, 'delete failed'); END;`);
    expect(() =>
      second.abandonUnconfirmedDelete(nextPending, operator)
    ).toThrow("delete failed");
    expect(first.pendingDelete(target)).toEqual(nextPending);
    expect(
      db.prepare("SELECT correlation FROM delete_abandonment_audit").all()
    ).toEqual([{ correlation: intent.correlationId }]);
    first.recordReceipt(nextPending.claim, 42);
    const receipt = first.pendingDelete(target);
    if (!receipt) throw new Error("Missing claim with receipt");
    expect(second.abandonUnconfirmedDelete(receipt, operator)).toBe(false);
    expect(first.pendingDelete(target)).toEqual(receipt);
  } finally {
    db.close();
  }
});

it("fails closed on unavailable storage and refuses to journal evidence for another target", () => {
  const { directory, first } = fixture();
  const file = join(directory, "not-a-directory");
  writeFileSync(file, "");
  const unavailable = createDeploymentMutationClaims(file);
  expect(() => unavailable.prepareDelete(target)).toThrow();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  try {
    expect(() =>
      prepared.recordSend({ ...intent, environment: "other" })
    ).toThrow("does not match");
    expect(() =>
      prepared.recordSend({ ...intent, workflowDigests: {} })
    ).toThrow("workflow chain is incomplete");
  } finally {
    prepared.close();
  }
  expect(first.pendingDelete(target)).toBeNull();
});

it.each([
  { accountId: 0 },
  { sourceRunAttempt: 0 },
  { commit: "main" },
  { dispatchedAt: 0 },
  { workflowDigests: { "delete-application.yml": "invalid" } }
])(
  "rejects malformed evidence before recording send intent (%#)",
  (invalid) => {
    const { first } = fixture();
    const prepared = first.prepareDelete(target);
    if (!prepared) throw new Error("Missing claim");
    try {
      expect(() => prepared.recordSend({ ...intent, ...invalid })).toThrow(
        "recorded delete"
      );
      expect(first.pendingDelete(target)).toBeNull();
    } finally {
      prepared.close();
    }
  }
);

it("blocks mutations rather than clearing corrupted durable evidence", () => {
  const { directory, first, second } = fixture();
  const prepared = first.prepareDelete(target);
  if (!prepared) throw new Error("Missing claim");
  const claim = prepared.recordSend(intent);
  expect(() => first.recordReceipt(claim, 0)).toThrow("receipt is invalid");
  const files = readdirSync(directory);
  expect(files).toHaveLength(1);
  const db = new DatabaseSync(join(directory, files[0]));
  try {
    db.exec("UPDATE deployment_claims SET receipt = -1");
    expect(() => second.pendingDelete(target)).toThrow("claim is invalid");
    expect(second.acquireTransient(target)).toBeNull();
    db.exec("UPDATE deployment_claims SET receipt = NULL, intent = '{}'");
    expect(() => second.pendingDelete(target)).toThrow("evidence is invalid");
    expect(second.prepareDelete(target)).toBeNull();
    db.prepare("UPDATE deployment_claims SET intent = ?").run(
      JSON.stringify({ ...intent, workflowDigests: [] })
    );
    expect(() => second.pendingDelete(target)).toThrow(
      "workflow digests are invalid"
    );
    expect(second.acquireTransient(target)).toBeNull();
  } finally {
    db.close();
  }
});

it("requires a complete target and fails closed on a corrupt database file", () => {
  const { directory, first } = fixture();
  expect(() => first.prepareDelete({ ...target, repositoryId: 0 })).toThrow(
    "Cannot identify"
  );
  expect(first.pendingDelete(target)).toBeNull();
  const files = readdirSync(directory);
  expect(files).toHaveLength(1);
  writeFileSync(join(directory, files[0]), Buffer.alloc(512, 1));
  expect(() => first.prepareDelete(target)).toThrow("not a database");
  expect(() => first.acquireTransient(target)).toThrow("not a database");
});
