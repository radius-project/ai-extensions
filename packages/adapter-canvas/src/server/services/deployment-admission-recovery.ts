import type { CanvasState } from "../../shared.js";
import type { SelectedGhExecutor } from "../../gh.js";
import {
  type createCanvasDeleteAdmissionStore,
  createSelectedDeleteGitHub,
  inspectPendingDeploymentRun,
  readDeleteRepository
} from "./guarded-application-delete.js";

type Store = ReturnType<typeof createCanvasDeleteAdmissionStore>;
type Target = { repo: string; environment: string };
type View = "deployments" | "deployed";
const deployWorkflow = "run-rad-commands.yml";
type Confirmation = {
  token: string;
  instanceId: string;
  target: Target;
  view: View;
  repositoryId: number;
  account: string;
  nonce: string;
  phase: "reserved" | "issued";
  expiresAt: number;
};

function currentRepo(state: CanvasState, view: View): string | undefined {
  if (state.contextRepo) return state.contextRepo;
  return view === "deployed" ?
      state.deployingRepo || state.plannedRepo || state.graphTargetRepo
    : state.plannedRepo || state.graphTargetRepo || state.deployingRepo;
}

export function createDeploymentAdmissionRecovery(ports: {
  store: Store;
  readState(instanceId: string, view: View): CanvasState | undefined;
  readLogin(workflow?: string): Promise<string>;
  selectExecutor(login: string): Promise<SelectedGhExecutor>;
  isShuttingDown(): boolean;
  id(): string;
  now(): number;
}) {
  const confirmations = new WeakMap<CanvasState, Confirmation>();

  return async (input: {
    instanceId: string;
    target: Target;
    view: View;
    token?: string;
  }) => {
    const { instanceId, target, view, token } = input;
    const { repo, environment } = target;
    const state = ports.readState(instanceId, view);
    if (!state) throw new Error("The Canvas instance is no longer available.");
    const assertCurrent = () => {
      if (
        ports.isShuttingDown() ||
        ports.readState(instanceId, view) !== state ||
        currentRepo(state, view)?.toLowerCase() !== repo.toLowerCase()
      )
        throw new Error(
          "The Canvas repository changed. Reopen deployment recovery."
        );
    };
    assertCurrent();

    const approval = token !== undefined ? confirmations.get(state) : undefined;
    if (
      token !== undefined &&
      (!approval ||
        approval.token !== token ||
        approval.instanceId !== instanceId ||
        approval.target.repo !== repo ||
        approval.target.environment !== environment ||
        approval.view !== view ||
        approval.expiresAt <= ports.now())
    )
      return {
        status: 409,
        body: {
          error:
            "This recovery confirmation expired or no longer matches the selected target."
        }
      };
    confirmations.delete(state);

    const select = async (login: string) => {
      if (!login)
        throw new Error("Could not verify the selected GitHub account.");
      const executor = await ports.selectExecutor(login);
      if (executor.login.toLowerCase() !== login.toLowerCase())
        throw new Error("Could not verify the selected GitHub account.");
      return executor;
    };
    const readRepository = (executor: SelectedGhExecutor) =>
      readDeleteRepository(repo, createSelectedDeleteGitHub(executor).read);
    const displayLogin = await ports.readLogin();
    const lookup = async () => {
      try {
        const executor = await select(displayLogin);
        return { executor, id: (await readRepository(executor)).id };
      } catch (displayError) {
        // The acting account may establish the lookup key, but it does not
        // replace the workflow-specific account required to clear the record.
        const actingLogin = await ports.readLogin(deployWorkflow);
        if (
          !actingLogin ||
          actingLogin.toLowerCase() === displayLogin.toLowerCase()
        )
          throw displayError;
        const executor = await select(actingLogin);
        return { executor, id: (await readRepository(executor)).id };
      }
    };
    const { executor: lookupExecutor, id } = await lookup();
    const key = { host: "github.com", repositoryId: id, environment };
    const pending = await ports.store.read(key);
    assertCurrent();
    if (!pending)
      return approval ?
          {
            status: 409,
            body: { error: "The original reservation no longer exists." }
          }
        : {
            status: 200,
            body: {
              message:
                "There is no pending Radius reservation for this environment."
            }
          };

    const { record, phase, nonce } = pending;
    if (
      approval &&
      (approval.repositoryId !== id ||
        approval.nonce !== nonce ||
        approval.phase !== phase)
    )
      return {
        status: 409,
        body: {
          error: "The operation changed. Recheck before confirming recovery."
        }
      };
    const workflow = record.workflow ?? "delete-application.yml";
    const label = `${workflow} / ${record.correlation} / @${record.account}`;
    const blocked = (reason: string) => ({
      status: approval ? 409 : 200,
      body: { message: `${label}: ${reason}` }
    });
    const login = await ports.readLogin(workflow);
    if (approval && login.toLowerCase() !== approval.account)
      throw new Error(
        "The selected GitHub account changed. Recheck deployment recovery."
      );
    if (login.toLowerCase() !== record.account.toLowerCase())
      return blocked(`Select @${record.account} to recheck this reservation.`);
    if (phase === "preparing")
      return blocked(
        "A secret write may have reached GitHub. This reservation stays blocked. Ask your repository administrator to investigate; secret metadata alone cannot verify the write."
      );
    if (
      phase === "reserved" &&
      !(await ports.store.owner.isQuiesced(nonce, record.ownerBootId))
    )
      return blocked(
        "Radius could not verify that the original process has stopped. Recheck after it finishes."
      );

    const executor =
      lookupExecutor.login.toLowerCase() === login.toLowerCase() ?
        lookupExecutor
      : await select(login);
    const github = createSelectedDeleteGitHub(executor);
    if (
      executor !== lookupExecutor &&
      (await readRepository(executor)).id !== id
    )
      throw new Error(
        "The GitHub repository changed. Recheck deployment recovery."
      );
    const environmentData: unknown = await github.read(
      `/repos/${repo}/environments/${encodeURIComponent(environment)}`
    );
    if (
      !environmentData ||
      typeof environmentData !== "object" ||
      !("name" in environmentData) ||
      typeof environmentData.name !== "string" ||
      environmentData.name.toLowerCase() !== environment.toLowerCase()
    )
      return blocked(
        "GitHub could not verify the environment. No reservation was cleared."
      );
    const observation = await inspectPendingDeploymentRun(
      repo,
      key,
      pending,
      executor
    );
    if (
      phase === "issued" ? observation !== "terminal" : observation !== "none"
    )
      return blocked(
        observation === "none" ?
          "No original run is visible, but a dispatch may have occurred. Ask your repository administrator to investigate using the correlation ID. Canvas cannot clear this reservation without terminal run evidence."
        : "GitHub could not verify a safe outcome. Recheck GitHub Actions."
      );
    if ((await ports.readLogin(workflow)).toLowerCase() !== login.toLowerCase())
      throw new Error(
        "The selected GitHub account changed. Recheck deployment recovery."
      );
    assertCurrent();

    if (approval) {
      if (approval.expiresAt <= ports.now())
        return {
          status: 409,
          body: {
            error:
              "This recovery confirmation expired. Recheck before confirming recovery."
          }
        };
      if (!(await ports.store.release(key, nonce, phase)))
        return {
          status: 409,
          body: {
            error:
              "The operation changed before recovery. No reservation was cleared."
          }
        };
      if (phase === "reserved") await ports.store.owner.cleanQuiesced(nonce);
      return {
        status: 200,
        body: {
          message: "Reservation cleared. Radius did not dispatch any workflow."
        }
      };
    }

    const reviewed = ports.id();
    confirmations.set(state, {
      token: reviewed,
      instanceId,
      target,
      view,
      repositoryId: id,
      account: login.toLowerCase(),
      nonce,
      phase,
      expiresAt: ports.now() + 120_000
    });
    return {
      status: 200,
      body: {
        token: reviewed,
        message: `${label}: ${
          phase === "reserved" ?
            "The original owner has stopped and no workflow was issued."
          : "GitHub verified that the original and latest workflow attempts finished."
        } Clear this local reservation? This will not dispatch a workflow.`
      }
    };
  };
}
