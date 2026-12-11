import {
  DEFAULT_STATE_ARCHIVE,
  stateRegistryForEnvironment
} from "@radius-project/core";
import { expect, it, vi } from "vitest";
import { createGuardedAzureEnvironmentCleanup } from "./guarded-azure-environment-cleanup.js";

type Ports = Parameters<typeof createGuardedAzureEnvironmentCleanup>[0];
type Reservation = Parameters<
  ReturnType<typeof createGuardedAzureEnvironmentCleanup>
>[0];
const repo = "octo/todo";
const environment = "preview";
const reservation: Reservation = {
  host: "github.com",
  repository: repo,
  repositoryId: 7,
  environment,
  environmentId: 9,
  operationId: "attempt",
  accountId: 17,
  login: "operator",
  tenantId: "tenant",
  clientId: "client",
  subscriptionId: "subscription",
  resourceGroup: "group",
  cluster: "cluster",
  registry: stateRegistryForEnvironment(repo, environment),
  archive: DEFAULT_STATE_ARCHIVE,
  workflowId: 11,
  workflowRevision: "a".repeat(40),
  workflowChainDigest: "b".repeat(64)
};

function fixture() {
  const unexpected = () => {
    throw new Error("Unexpected cleanup effect");
  };
  const bound = {
    deleteGitHubEnvironment: vi.fn<
      ReturnType<Ports["bindCleanup"]>["deleteGitHubEnvironment"]
    >(async () => ({ outcome: "not_found" })),
    assertEnvironmentAbsent: vi.fn(async () => {}),
    deleteStatePackage: vi.fn<
      ReturnType<Ports["bindCleanup"]>["deleteStatePackage"]
    >(async () => "not_found")
  };
  const ports = {
    assertEnvironment: vi.fn(async () => {}),
    assertCurrent: vi.fn(),
    stateRegistryForEnvironment,
    bindCleanup: vi.fn(() => bound),
    withCredentialProvenanceLock: <T>(work: () => Promise<T>) => work(),
    runAz: vi.fn<Ports["runAz"]>(async () => ({ code: 0, stdout: "[]" })),
    readAzureIdentity: vi.fn(async () => ({
      tenantId: "tenant",
      applicationObjectId: "object"
    })),
    readCredentialProvenance: vi.fn<Ports["readCredentialProvenance"]>(
      async () => []
    ),
    removeCredentialProvenance:
      vi.fn<Ports["removeCredentialProvenance"]>(unexpected),
    clearEnvironmentCredentialProvenance: vi.fn(async () => {}),
    errorMessage: String
  } satisfies Ports;
  return { ports, bound, cleanup: createGuardedAzureEnvironmentCleanup(ports) };
}

it("reclaims credentials using the reservation without consulting Canvas stage state", async () => {
  const { cleanup, ports } = fixture();
  await expect(cleanup(reservation, "credential")).resolves.toEqual({
    evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u)
  });
  expect(ports.assertEnvironment).toHaveBeenCalledWith(reservation);
  expect(ports.readAzureIdentity).toHaveBeenCalledWith(reservation.clientId);
  expect(ports.bindCleanup).not.toHaveBeenCalled();
});

it("retains the environment when the credential tenant cannot be revalidated", async () => {
  const { cleanup, ports } = fixture();
  ports.readAzureIdentity.mockResolvedValueOnce({
    tenantId: "other",
    applicationObjectId: "object"
  });
  await expect(cleanup(reservation, "credential")).rejects.toThrow(
    "active Azure tenant"
  );
  expect(ports.runAz).not.toHaveBeenCalled();
  expect(ports.bindCleanup).not.toHaveBeenCalled();
});

it("clears credential consumers only after the selected reader confirms environment absence", async () => {
  const { cleanup, ports, bound } = fixture();
  bound.assertEnvironmentAbsent.mockRejectedValueOnce(
    new Error("absence uncertain")
  );
  await expect(cleanup(reservation, "environment")).rejects.toThrow(
    "absence uncertain"
  );
  expect(ports.clearEnvironmentCredentialProvenance).not.toHaveBeenCalled();
  await expect(cleanup(reservation, "environment")).resolves.toHaveProperty(
    "evidenceDigest"
  );
  expect(
    ports.clearEnvironmentCredentialProvenance
  ).toHaveBeenCalledExactlyOnceWith(7, environment);
});

it.each([
  [undefined, "GitHub did not confirm the environment deletion."],
  ["GitHub refused deletion", "GitHub refused deletion"]
] as const)(
  "does not clear credential provenance after a failed GitHub deletion (%s)",
  async (detail, message) => {
    const { cleanup, ports, bound } = fixture();
    bound.deleteGitHubEnvironment.mockResolvedValueOnce({
      outcome: "failed",
      ...(detail ? { detail } : {})
    });
    await expect(cleanup(reservation, "environment")).rejects.toThrow(message);
    expect(bound.assertEnvironmentAbsent).not.toHaveBeenCalled();
    expect(ports.clearEnvironmentCredentialProvenance).not.toHaveBeenCalled();
    expect(bound.deleteStatePackage).not.toHaveBeenCalled();
  }
);

it("revalidates Azure identity before allowing GitHub deletion", async () => {
  const { cleanup, ports, bound } = fixture();
  const removeEnvironment = vi.fn(async () => ({
    outcome: "deleted" as const
  }));
  bound.deleteGitHubEnvironment.mockImplementation(async (_, verify) => {
    await verify?.();
    return removeEnvironment();
  });
  ports.readAzureIdentity.mockResolvedValueOnce({
    tenantId: "replacement",
    applicationObjectId: "object"
  });
  await expect(cleanup(reservation, "environment")).rejects.toThrow(
    "active Azure tenant"
  );
  expect(removeEnvironment).not.toHaveBeenCalled();
  expect(ports.clearEnvironmentCredentialProvenance).not.toHaveBeenCalled();
});

const credential = {
  id: "credential",
  name: "github-octo-todo-preview-mutable",
  subject: "repo:octo/todo:environment:preview",
  issuer: "https://token.actions.githubusercontent.com",
  audiences: ["api://AzureADTokenExchange"]
};

function createdCredential() {
  return {
    schemaVersion: 2,
    repo,
    repoId: reservation.repositoryId,
    environment,
    tenantId: reservation.tenantId,
    clientId: reservation.clientId,
    applicationObjectId: "object",
    credentialId: credential.id,
    name: credential.name,
    subject: credential.subject,
    issuer: credential.issuer,
    audiences: credential.audiences,
    subjectConfig: { useDefault: true },
    origin: "created",
    operationId: "setup",
    recordedAt: new Date(0).toISOString()
  } as const;
}

it("revalidates the owned credential before removing it and clearing its provenance", async () => {
  const { cleanup, ports, bound } = fixture();
  ports.readCredentialProvenance.mockResolvedValue([createdCredential()]);
  ports.removeCredentialProvenance.mockResolvedValueOnce(undefined);
  ports.runAz.mockImplementation(async (args) => {
    if (args.includes("list"))
      return { code: 0, stdout: JSON.stringify([credential]) };
    if (args.includes("show"))
      return { code: 0, stdout: JSON.stringify(credential) };
    if (args.includes("delete")) {
      expect(args).toContain(credential.id);
      return { code: 0, stdout: "" };
    }
    throw new Error("Unexpected Azure command");
  });
  await expect(cleanup(reservation, "credential")).resolves.toHaveProperty(
    "evidenceDigest"
  );
  expect(ports.runAz.mock.calls.map(([args]) => args[3])).toEqual([
    "list",
    "show",
    "delete"
  ]);
  expect(ports.removeCredentialProvenance).toHaveBeenCalledExactlyOnceWith(
    reservation.clientId,
    credential.id
  );
  expect(bound.deleteGitHubEnvironment).not.toHaveBeenCalled();
});

it("does not settle credential cleanup after the ownership evidence changed", async () => {
  const { cleanup, ports, bound } = fixture();
  ports.readCredentialProvenance.mockResolvedValue([createdCredential()]);
  ports.runAz.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify([{ ...credential, audiences: ["replacement"] }])
  });
  await expect(cleanup(reservation, "credential")).rejects.toThrow(
    "Federated credential ownership is unresolved"
  );
  expect(ports.runAz).toHaveBeenCalledTimes(1);
  expect(ports.removeCredentialProvenance).not.toHaveBeenCalled();
  expect(bound.deleteGitHubEnvironment).not.toHaveBeenCalled();
});

it("keeps the GitHub environment when a credential reappears after its journal stage settled", async () => {
  const { cleanup, ports, bound } = fixture();
  ports.runAz.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify([credential])
  });
  ports.readCredentialProvenance.mockResolvedValue([createdCredential()]);
  const retire = vi.fn(async () => ({ outcome: "deleted" as const }));
  bound.deleteGitHubEnvironment.mockImplementation(async (_, verify) => {
    await verify?.();
    return retire();
  });
  await expect(cleanup(reservation, "environment")).rejects.toThrow(
    "Federated credential ownership changed"
  );
  expect(retire).not.toHaveBeenCalled();
  expect(ports.runAz.mock.calls).toHaveLength(1);
  expect(ports.runAz.mock.calls[0]?.[0]).toContain("list");
  expect(ports.clearEnvironmentCredentialProvenance).not.toHaveBeenCalled();
});

it("only binds package deletion for the exact canonical archive destination", async () => {
  const { cleanup, ports, bound } = fixture();
  await expect(
    cleanup({ ...reservation, archive: "other" }, "package")
  ).rejects.toThrow("dedicated state package");
  expect(ports.bindCleanup).not.toHaveBeenCalled();
  await expect(cleanup(reservation, "package")).resolves.toHaveProperty(
    "evidenceDigest"
  );
  expect(bound.deleteStatePackage).toHaveBeenCalledExactlyOnceWith({
    repo,
    environment
  });
});
