import {
  dispatchWasRejected,
  readDispatchResponse,
  type ProductionDeploymentPorts
} from "@radius-project/adapter-shared";
import type { SelectedGhExecutor } from "../../gh.js";
import {
  type createCanvasDeleteAdmissionStore,
  createSelectedDeleteGitHub,
  readDeleteRepository
} from "./guarded-application-delete.js";

type Dispatch = NonNullable<ProductionDeploymentPorts["guardedDispatch"]>;

export function createGuardedDeployDispatch(
  store: ReturnType<typeof createCanvasDeleteAdmissionStore>,
  accounts: {
    readActingLogin(): Promise<string>;
    createExecutor(login: string): Promise<SelectedGhExecutor>;
  }
): Dispatch {
  return async (request) => {
    const { repo, environment, workflow, inputs, startedAt, assertCurrent } =
      request;
    const login = await accounts.readActingLogin();
    if (!login)
      throw new Error("The GitHub deployment account could not be verified.");
    const executor = await accounts.createExecutor(login);
    const github = createSelectedDeleteGitHub(executor);
    const { id } = await readDeleteRepository(repo, github.read);
    const key = { host: "github.com", repositoryId: id, environment };
    assertCurrent();
    const lease = await store.owner.bind();
    let mayStillBeReserved = true;
    try {
      const pending = await store.acquire(
        key,
        {
          account: executor.login,
          application: inputs.application,
          correlation: inputs.correlation_id,
          environment,
          startedAt,
          workflow,
          ...(lease.ownerBootId ? { ownerBootId: lease.ownerBootId } : {})
        },
        lease.nonce
      );
      if (!pending) {
        mayStillBeReserved = false;
        throw new Error(
          "Another Radius deployment operation already reserved this environment."
        );
      }
      const { credentialSource } = executor;
      const uncertain = {
        code: 1,
        stdout: "",
        stderr:
          "GitHub did not confirm the deploy dispatch. Radius will not resend it.",
        timedOut: true
      };
      let started = false;
      let secretWriteUncertain = false;
      let phase: "reserved" | "preparing" | "issued" = "reserved";
      try {
        const base = `/repos/${repo}/deployments`;
        const rows = await github.read(
          `${base}?environment=${encodeURIComponent(environment)}&per_page=1`
        );
        if (!Array.isArray(rows) || rows.length > 1)
          throw new Error(
            "Could not verify the current environment deployment."
          );
        if (rows.length === 1) {
          const [latest] = rows;
          if (
            !latest ||
            typeof latest.environment !== "string" ||
            latest.environment.toLowerCase() !== environment.toLowerCase() ||
            !Number.isSafeInteger(latest.id) ||
            latest.id < 1
          )
            throw new Error(
              "Could not verify the current environment deployment."
            );
          const statuses = await github.read(
            `${base}/${latest.id}/statuses?per_page=1`
          );
          if (
            !Array.isArray(statuses) ||
            statuses.length !== 1 ||
            !["success", "failure", "error", "inactive"].includes(
              statuses[0]?.state
            )
          )
            throw new Error(
              "The current environment deployment is active or could not be verified."
            );
        }
        assertCurrent();
        if (request.prepare) {
          const preDispatchError = await request.prepare(
            async (args, stdin) => {
              assertCurrent();
              if (
                !(await store.arm(key, pending.nonce, "reserved", "preparing"))
              )
                throw new Error(
                  "The deploy reservation changed before secret preparation."
                );
              phase = "preparing";
              const result = await executor.run(args, {
                stdin,
                timeout: 20000,
                beforeExecute: () => {
                  assertCurrent();
                  secretWriteUncertain = true;
                }
              });
              if (result.code === 0 && !result.timedOut)
                secretWriteUncertain = false;
              return result;
            },
            (args) =>
              executor.run(args, {
                timeout: 15000,
                beforeExecute: assertCurrent
              })
          );
          if (preDispatchError !== null) {
            if (!secretWriteUncertain) {
              mayStillBeReserved = !(await store.release(
                key,
                pending.nonce,
                phase
              ));
            }
            return { preDispatchError };
          }
        }
        if (!(await store.arm(key, pending.nonce, phase, "issued")))
          throw new Error("The deploy reservation changed before dispatch.");
        phase = "issued";
        mayStillBeReserved = false;
        const result = await executor.run(
          [
            "api",
            "--include",
            "--method",
            "POST",
            `/repos/${repo}/actions/workflows/${workflow}/dispatches`,
            "-H",
            "X-GitHub-Api-Version: 2026-03-10",
            "--input",
            "-"
          ],
          {
            timeout: 20000,
            beforeExecute: () => {
              assertCurrent();
              started = true;
            },
            stdin: JSON.stringify({
              ref: `refs/heads/${request.branch}`,
              return_run_details: false,
              inputs
            })
          }
        );
        const response = readDispatchResponse(result.stdout);
        if (
          !result.timedOut &&
          response &&
          dispatchWasRejected(response.status)
        ) {
          await store.release(key, pending.nonce, "issued");
          return {
            credentialSource,
            result: {
              code: 1,
              stdout: "",
              stderr: `GitHub rejected the deploy dispatch (HTTP ${response.status}). ${executor.redact(result.stderr)}`
            }
          };
        }
        return {
          credentialSource,
          result:
            (
              !result.timedOut &&
              result.code === 0 &&
              response?.status === "204"
            ) ?
              { code: 0, stdout: "", stderr: "" }
            : uncertain
        };
      } catch (error) {
        if (started) return { credentialSource, result: uncertain };
        if (!secretWriteUncertain) {
          mayStillBeReserved = !(await store.release(
            key,
            pending.nonce,
            phase
          ));
        }
        throw error;
      }
    } finally {
      await lease.close(mayStillBeReserved);
    }
  };
}
