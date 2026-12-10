import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { createDeploymentMutationClaims } from "../../src/deployment-mutation-claims.js";

/** A deterministic test port response, with no timers or external work. */
export function createDeploymentDeferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => {
    throw new Error("Deferred promise was not initialized.");
  };
  let reject: (reason?: unknown) => void = () => {
    throw new Error("Deferred promise was not initialized.");
  };
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export function testDeploymentReservation() {
  const directory = mkdtempDisposableSync(
    join(tmpdir(), "radius-test-claims-")
  );
  onTestFinished(() => directory.remove());
  const claims = createDeploymentMutationClaims(directory.path);
  return async ({ environment }: { environment: string }) =>
    claims.acquireTransient({
      host: "github.com",
      repositoryId: 5,
      environment
    });
}
