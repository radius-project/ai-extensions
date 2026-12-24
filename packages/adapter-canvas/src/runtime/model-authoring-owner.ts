import type {
  CommittedModelIdentity,
  ManagedModelStaging,
  ObservedModelFile
} from "../../../../extensions/radius/skills/radius-app-bicep/scripts/app-model-staging.mjs";
import { isRadProcessExitUnconfirmed } from "@radius-project/adapter-shared";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export const AUTHORING_REVISION_POLL_MS = 5_000;

export type AuthoringValidator = (
  appFile: string,
  signal: AbortSignal,
  workspace: string
) => Promise<void>;

export interface AuthoringTarget {
  repo: string;
  branch: string;
  workspace: string;
  sourceRevision: string;
}

export interface AuthoringEvents {
  committed?(identity: CommittedModelIdentity): void;
  cancelled?(): void;
}

interface AuthoringRequest {
  token: string;
  target: AuthoringTarget;
  workspaceIdentity: string;
  staging: ManagedModelStaging;
  validate: AuthoringValidator;
  validation: AbortController;
  current(): boolean;
  settled?(promoted: boolean, identity?: CommittedModelIdentity): void;
  publications: Set<Promise<unknown>>;
  outcomes: Map<string, { failed: boolean }>;
  finalizing: boolean;
  promoted: boolean;
  identity?: CommittedModelIdentity;
  mode: "missing" | "refresh";
  events?: AuthoringEvents;
  revisionCheck?: Promise<void>;
  nextRevisionCheckAt?: number;
}

function workspaceIdentity(workspace: string): string {
  const normalized = resolve(workspace);
  try {
    return realpathSync.native(normalized);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return normalized;
    throw error;
  }
}

function sameCheckout(
  request: AuthoringRequest,
  target: AuthoringTarget
): boolean {
  return (
    request.target.repo === target.repo &&
    request.target.branch === target.branch &&
    request.workspaceIdentity === workspaceIdentity(target.workspace)
  );
}

export function createModelAuthoringOwner(ports: {
  staging(
    workspace: string,
    observed?: readonly ObservedModelFile[]
  ): ManagedModelStaging;
  resolveTarget(): Promise<AuthoringTarget | null>;
  warnRevisionUnavailable(): void;
  now(): number;
}) {
  const requests = new Map<string, AuthoringRequest>();
  const activeWork = new Set<Promise<unknown>>();
  let closed = false;
  let unconfirmedExit = false;

  async function drainable<T>(work: Promise<T>): Promise<T> {
    activeWork.add(work);
    try {
      return await work;
    } catch (error) {
      if (isRadProcessExitUnconfirmed(error)) unconfirmedExit = true;
      throw error;
    } finally {
      activeWork.delete(work);
    }
  }

  function settle(request: AuthoringRequest) {
    if (requests.get(request.token) !== request) return;
    requests.delete(request.token);
    request.validation.abort();
    try {
      request.staging.cancel();
    } finally {
      if (request.identity)
        request.settled?.(request.promoted, request.identity);
      else request.settled?.(request.promoted);
    }
  }

  function assertCurrent(request: AuthoringRequest) {
    if (
      closed ||
      requests.get(request.token) !== request ||
      !request.current()
    ) {
      settle(request);
      throw new Error("The Radius authoring request is no longer current.");
    }
  }

  async function assertCurrentTarget(request: AuthoringRequest) {
    assertCurrent(request);
    try {
      const target = await ports.resolveTarget();
      assertCurrent(request);
      if (
        !target ||
        !sameCheckout(request, target) ||
        target.sourceRevision !== request.target.sourceRevision
      ) {
        throw new Error("The authoring source or worktree changed.");
      }
    } catch (error) {
      settle(request);
      throw error;
    }
  }

  function assertCurrentBaseline(request: AuthoringRequest) {
    assertCurrent(request);
    try {
      request.staging.assertBaseline();
    } catch (error) {
      settle(request);
      throw error;
    }
  }

  function requestFor(token: string) {
    const request = requests.get(token);
    if (!request)
      throw new Error("Unknown or expired Radius authoring request.");
    return request;
  }

  function assertStandaloneWorkspace(identity: string | null | undefined) {
    if (closed) throw new Error("Radius publication is shutting down.");
    if (!identity) return;
    for (const request of requests.values()) {
      if (request.workspaceIdentity === identity && request.current()) {
        throw new Error(
          "This worktree has an active managed Radius authoring request; use its request token."
        );
      }
    }
  }

  return {
    begin(
      token: string,
      target: AuthoringTarget,
      current: () => boolean,
      validate: AuthoringValidator,
      settled?: AuthoringRequest["settled"],
      mode: AuthoringRequest["mode"] = "refresh",
      observed?: readonly ObservedModelFile[],
      events?: AuthoringEvents
    ) {
      if (closed || !token || !target.sourceRevision || !current()) {
        throw new Error("Cannot establish a current Radius authoring source.");
      }
      if (requests.has(token)) throw new Error("Duplicate authoring request.");
      const identity = workspaceIdentity(target.workspace);
      const replaced = [...requests.values()].filter(
        (request) => !request.promoted && request.workspaceIdentity === identity
      );
      const staging =
        observed ? ports.staging(identity, observed) : ports.staging(identity);
      for (const request of replaced) settle(request);
      requests.set(token, {
        token,
        target: { ...target },
        workspaceIdentity: identity,
        staging,
        validate,
        validation: new AbortController(),
        current,
        settled,
        publications: new Set(),
        outcomes: new Map(),
        finalizing: false,
        promoted: false,
        mode,
        events
      });
      return staging.stagingDir;
    },
    async retireIfSourceChanged(token: string): Promise<void> {
      const request = requests.get(token);
      if (!request || request.finalizing) return;
      const now = ports.now();
      if (!request.revisionCheck) {
        if (now < (request.nextRevisionCheckAt ?? now)) return;
        request.nextRevisionCheckAt = now + AUTHORING_REVISION_POLL_MS;
      }
      const check = (request.revisionCheck ??= (async () => {
        let changed: boolean;
        try {
          const target = await ports.resolveTarget();
          changed =
            !!target?.sourceRevision &&
            target.sourceRevision !== request.target.sourceRevision &&
            sameCheckout(request, target);
        } catch {
          ports.warnRevisionUnavailable();
          return;
        }
        if (
          changed &&
          requests.get(token) === request &&
          request.current() &&
          !request.finalizing
        ) {
          settle(request);
        }
      })());
      try {
        await check;
      } finally {
        if (request.revisionCheck === check) delete request.revisionCheck;
      }
    },
    currentRun(
      repo: string,
      branches: readonly string[],
      workspace: string | null | undefined
    ) {
      if (closed || !workspace) return undefined;
      const identity = requests.size ? workspaceIdentity(workspace) : workspace;
      for (const request of requests.values()) {
        if (request.promoted || request.workspaceIdentity !== identity)
          continue;
        if (!request.current()) {
          settle(request);
          continue;
        }
        if (
          request.target.repo === repo &&
          branches.includes(request.target.branch)
        ) {
          return {
            token: request.token,
            stagingDir: request.staging.stagingDir,
            mode: request.mode,
            branch: request.target.branch
          };
        }
      }
      return undefined;
    },
    retire(token: string) {
      const request = requests.get(token);
      if (request && !request.promoted) settle(request);
    },
    // Retire a run the user asked to replace, unless it is publishing a model.
    retireAbandoned(token: string) {
      const request = requests.get(token);
      if (
        request &&
        !request.promoted &&
        !request.finalizing &&
        request.publications.size === 0
      )
        settle(request);
    },
    retireStale(token: string) {
      const request = requests.get(token);
      if (request && !request.promoted && !request.current()) settle(request);
    },
    cancel(token: string) {
      const request = requests.get(token);
      if (!request) return false;
      if (request.promoted)
        throw new Error(
          "The model is already committed to disk; cancellation is too late."
        );
      try {
        request.events?.cancelled?.();
      } finally {
        settle(request);
      }
      return true;
    },
    async close() {
      closed = true;
      for (const request of requests.values()) {
        if (!request.promoted) settle(request);
      }
      await Promise.allSettled(activeWork);
      return !unconfirmedExit;
    },
    captureStandaloneWorkspace(workspace: string | null | undefined) {
      const identity = workspace ? workspaceIdentity(workspace) : workspace;
      assertStandaloneWorkspace(identity);
      return identity;
    },
    assertStandaloneWorkspace,
    async publish<T>(
      token: string,
      publicationKey: (
        target: Readonly<AuthoringTarget>,
        stagingDir: string
      ) => string,
      enqueue: <Result>(
        key: string,
        work: () => Promise<Result>
      ) => Promise<Result>,
      start: (
        staging: ManagedModelStaging,
        target: Readonly<AuthoringTarget>,
        guards: {
          prepareSpawn(): Promise<void>;
          assertCurrent(): void;
          beforeSpawn(): void;
        }
      ) => Promise<T>
    ): Promise<T> {
      const request = requestFor(token);
      assertCurrent(request);
      if (request.finalizing)
        throw new Error("The Radius authoring request is already finalizing.");
      const key = publicationKey(request.target, request.staging.stagingDir);
      const outcome = { failed: false };
      request.outcomes.set(key, outcome);
      const guards = {
        prepareSpawn: () => assertCurrentTarget(request),
        assertCurrent: () => assertCurrent(request),
        beforeSpawn: () => assertCurrentBaseline(request)
      };
      // Take the target slot before a slower source read can let later work pass.
      const publication = enqueue(key, async () => {
        await assertCurrentTarget(request);
        assertCurrentBaseline(request);
        return start(request.staging, request.target, guards);
      }).catch((error: unknown) => {
        outcome.failed = true;
        throw error;
      });
      request.publications.add(publication);
      try {
        return await drainable(publication);
      } finally {
        request.publications.delete(publication);
      }
    },
    async finish(token: string) {
      const request = requestFor(token);
      assertCurrent(request);
      if (request.finalizing)
        throw new Error("The Radius authoring request is already finalizing.");
      request.finalizing = true;
      return drainable(
        (async () => {
          try {
            await Promise.allSettled(request.publications);
            assertCurrent(request);
            if ([...request.outcomes.values()].some(({ failed }) => failed)) {
              throw new Error(
                "A required Radius publication failed. Restart authoring before promoting."
              );
            }
            await assertCurrentTarget(request);
            assertCurrentBaseline(request);
            await request.staging.validate(
              (appFile) =>
                request.validate(
                  appFile,
                  request.validation.signal,
                  request.workspaceIdentity
                ),
              isRadProcessExitUnconfirmed
            );
            return await request.staging.promote(
              () => assertCurrentTarget(request),
              () => assertCurrentBaseline(request),
              {
                onFilesystemCommitted: (identity) => {
                  request.promoted = true;
                  request.identity = identity;
                  request.events?.committed?.(identity);
                }
              }
            );
          } finally {
            settle(request);
          }
        })()
      );
    }
  };
}
