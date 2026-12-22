import { describe, expect, it } from "vitest";
import {
  CLEANUP_INVENTORY_UNAVAILABLE,
  commitDirectoryFrom,
  deployedResourceStatus,
  FAILED_DEPLOY_KEY,
  FORCED_DELETE_SKIPPED,
  FORCING_THE_DELETE,
  judgeFailedDeployRun,
  judgeForcedDeleteRun,
  judgeInventoryRefusedDeleteRun,
  KUBERNETES_KEY_REJECTION,
  readFailedRecipeDeploymentId,
  syncCloneToCommit
} from "./aws-failed-deploy.js";
import { createFakeCloudCommands } from "./fake-cloud-commands.js";
import { FakeGitData, type FakeGitStop } from "./fake-git-data.js";
import { GH_GIT_CREDENTIAL_ARGS } from "./github-fixture.js";

const REPO = "radius-project/ai-extensions-fixture";

describe("deployedResourceStatus", () => {
  const graph = {
    resources: [
      { name: "cloud-e2e", deployStatus: "success" },
      { name: "rejected", deployStatus: "failed" },
      { name: "pending" }
    ]
  };

  it.each([
    ["rejected", "failed"],
    ["cloud-e2e", "success"],
    ["pending", "unknown"],
    ["mysql", "absent"]
  ])("reads %s as %s", (name, status) => {
    expect(deployedResourceStatus(graph, name)).toBe(status);
  });

  it.each([{ error: "x" }, null, "graph"])(
    "refuses %j, which has no resources list",
    (payload) => {
      expect(() => deployedResourceStatus(payload, "rejected")).toThrow(
        "The deployed graph carried no resources array."
      );
    }
  );
});

describe("judgeFailedDeployRun", () => {
  // As the API server words it, inside the deployment engine's error.
  const LOG = `Error: {"code":"DeploymentFailed","message":"Secret \\"rejected\\" is invalid: data[${FAILED_DEPLOY_KEY}]: Invalid value: \\"${FAILED_DEPLOY_KEY}\\": ${KUBERNETES_KEY_REJECTION}, '-', '_' or '.'"}`;

  it("accepts a failed run whose log has the key's rejection", () => {
    expect(
      judgeFailedDeployRun({ runId: "7", conclusion: "failure", log: LOG })
    ).toEqual([]);
  });

  it.each([
    ["success", "concluded success"],
    ["cancelled", "concluded cancelled"],
    ["", "concluded with no conclusion"]
  ])("refuses a run that concluded %j", (conclusion, message) => {
    expect(judgeFailedDeployRun({ runId: "7", conclusion, log: LOG })).toEqual([
      `Deploy workflow run 7 ${message}, not failure.`
    ]);
  });

  it("refuses a run that failed for another reason", () => {
    expect(
      judgeFailedDeployRun({
        runId: "7",
        conclusion: "failure",
        log: "Could not access EKS. Check runner reachability."
      })
    ).toEqual([
      `Deploy workflow run 7's log doesn't name the key "${FAILED_DEPLOY_KEY}".`,
      `Deploy workflow run 7's log doesn't say "${KUBERNETES_KEY_REJECTION}", so the deploy failed for another reason.`
    ]);
  });

  it("refuses a rejection of another key", () => {
    expect(
      judgeFailedDeployRun({
        runId: "7",
        conclusion: "failure",
        log: `data[other key]: ${KUBERNETES_KEY_REJECTION}`
      })
    ).toEqual([
      `Deploy workflow run 7's log doesn't name the key "${FAILED_DEPLOY_KEY}".`
    ]);
  });
});

// As the failed deploy logged it (fixture run 50977955648), and as Radius
// names it in the delete it refuses and the forced delete's warning
// (radius-project/radius#13841).
const DEPLOYMENT =
  "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/recipe1797916298178860950";

describe("readFailedRecipeDeploymentId", () => {
  it("reads the one recipe deployment the failed deploy names, however often", () => {
    const log = [
      `"code": "RecipeDeploymentFailed",`,
      `"target": "${DEPLOYMENT}",`,
      `Error: deployment ${DEPLOYMENT} failed`
    ].join("\n");
    expect(readFailedRecipeDeploymentId("7", log)).toBe(DEPLOYMENT);
  });

  it("reads a deployment in another resource group", () => {
    const id = DEPLOYMENT.replace("/default/", "/radtest-aws.1/");
    expect(readFailedRecipeDeploymentId("7", `"target": "${id}"`)).toBe(id);
  });

  it("refuses a log that names no recipe deployment", () => {
    expect(() =>
      readFailedRecipeDeploymentId(
        "7",
        "/planes/radius/local/resourceGroups/default/providers/Microsoft.Resources/deployments/app-deploy"
      )
    ).toThrow(
      "Deploy workflow run 7's log names no recipe deployment; the failed deploy should leave exactly one."
    );
  });

  it("refuses a log that names two, rather than guess which one", () => {
    const other = DEPLOYMENT.replace("recipe1797", "recipe2797");
    expect(() =>
      readFailedRecipeDeploymentId("7", `${DEPLOYMENT}\n${other}`)
    ).toThrow(
      `Deploy workflow run 7's log names 2 recipe deployments (${DEPLOYMENT}, ${other}); the failed deploy should leave exactly one.`
    );
  });
});

describe("judgeInventoryRefusedDeleteRun", () => {
  const LOG = `Code: ${CLEANUP_INVENTORY_UNAVAILABLE}\ncannot confirm which resources failed deployment "${DEPLOYMENT}" of recipe "default" created`;
  const judge = (conclusion: string, log: string) =>
    judgeInventoryRefusedDeleteRun({
      runId: "8",
      conclusion,
      log,
      deploymentId: DEPLOYMENT
    });

  it("accepts an ordinary delete Radius refused on that deployment", () => {
    expect(judge("failure", LOG)).toEqual([]);
  });

  it("says a delete that went through may mean Radius stopped refusing it", () => {
    expect(judge("success", LOG)).toEqual([
      "Delete workflow run 8 concluded success, not failure. Radius deleted the app without inventorying the failed deploy's recipe deployment; check whether radius-project/radius#13841's refusal changed."
    ]);
  });

  it.each([
    ["cancelled", "concluded cancelled"],
    ["", "concluded with no conclusion"]
  ])("refuses a run that concluded %j", (conclusion, message) => {
    expect(judge(conclusion, LOG)).toEqual([
      `Delete workflow run 8 ${message}, not failure.`
    ]);
  });

  it("refuses a delete that failed for another reason", () => {
    expect(judge("failure", "Error: RecipeDeletionFailed")).toEqual([
      `Delete workflow run 8's log doesn't say "${CLEANUP_INVENTORY_UNAVAILABLE}", so the delete failed for another reason.`,
      `Delete workflow run 8's log doesn't name the failed deploy's recipe deployment ${DEPLOYMENT}.`
    ]);
  });

  it("refuses a refusal of another deployment", () => {
    expect(judge("failure", LOG.replace("recipe1797", "recipe2797"))).toEqual([
      `Delete workflow run 8's log doesn't name the failed deploy's recipe deployment ${DEPLOYMENT}.`
    ]);
  });

  it("refuses a first delete that was forced", () => {
    expect(judge("failure", `${FORCING_THE_DELETE} ...\n${LOG}`)).toEqual([
      "Delete workflow run 8 forced the delete; the first delete must be an ordinary one."
    ]);
  });
});

describe("judgeForcedDeleteRun", () => {
  const LOG = [
    `${FORCING_THE_DELETE} resources stuck in a non-terminal state will be removed from Radius`,
    `  Warning: /planes/radius/local/resourceGroups/default/providers/Radius.Security/secrets/rejected was deleted, but Radius ${FORCED_DELETE_SKIPPED} its failed recipe deployments created, so the forced delete skipped them: ${DEPLOYMENT}. Check for leftover resources and remove them by hand.`
  ].join("\n");
  const judge = (conclusion: string, log: string) =>
    judgeForcedDeleteRun({
      runId: "9",
      conclusion,
      log,
      deploymentId: DEPLOYMENT
    });

  it("accepts a forced delete that reported the deployment skipped", () => {
    expect(judge("success", LOG)).toEqual([]);
  });

  it.each([
    ["failure", "concluded failure"],
    ["", "concluded with no conclusion"]
  ])("refuses a run that concluded %j", (conclusion, message) => {
    expect(judge(conclusion, LOG)).toEqual([
      `Delete workflow run 9 ${message}, not success.`
    ]);
  });

  it("refuses a delete that wasn't forced and reported nothing skipped", () => {
    expect(judge("success", "Deleting application cloud-e2e")).toEqual([
      `Delete workflow run 9's log doesn't say "${FORCING_THE_DELETE}", so it wasn't forced.`,
      `Delete workflow run 9's log doesn't say "${FORCED_DELETE_SKIPPED}", so rad reported no skipped recipe deployment.`,
      `Delete workflow run 9's log doesn't name the failed deploy's recipe deployment ${DEPLOYMENT}.`
    ]);
  });

  it("refuses a forced delete that skipped another deployment", () => {
    expect(judge("success", LOG.replace("recipe1797", "recipe2797"))).toEqual([
      `Delete workflow run 9's log doesn't name the failed deploy's recipe deployment ${DEPLOYMENT}.`
    ]);
  });
});

describe("commitDirectoryFrom", () => {
  // The default branch after setup: the baseline's model, the README, and
  // the workflows setup committed. The source commit has another model.
  function fixture() {
    const git = new FakeGitData(REPO);
    const blob = (path: string) => ({
      path,
      mode: "100644",
      type: "blob" as const,
      sha: git.newSha()
    });
    const dir = (path: string, sha: string) => ({
      path,
      mode: "040000",
      type: "tree" as const,
      sha
    });
    const baselineModel = git.addTree([blob("app.bicep")]);
    const workflows = git.addTree([blob("radius-deploy.yml")]);
    const headTree = git.addTree([
      blob("README.md"),
      dir(".radius", baselineModel),
      dir(".github", workflows)
    ]);
    const head = git.addCommit(headTree, []);
    git.branches.set("main", head);
    const failedModel = git.addTree([
      blob("app.bicep"),
      blob("bicepconfig.json")
    ]);
    const source = git.addCommit(
      git.addTree([blob("README.md"), dir(".radius", failedModel)]),
      []
    );
    return { git, head, source, failedModel, workflows, baselineModel };
  }

  const input = (source: string) => ({
    repository: REPO,
    branch: "main",
    sourceSha: source,
    directory: ".radius",
    message: "Cloud E2E: deploy the failed-deploy model"
  });

  const writes = (git: FakeGitData) =>
    git.calls.filter((line) => line.includes("--method"));

  it("commits the source's directory on top of the branch, keeps the rest, and moves it without force", async () => {
    const { git, head, source, failedModel, workflows } = fixture();

    const committed = await commitDirectoryFrom(git, input(source));

    expect(committed.tree).toBe(failedModel);
    expect(git.branches.get("main")).toBe(committed.commit);
    expect(git.commits.get(committed.commit)?.parents).toEqual([head]);
    expect(git.directoryTree(committed.commit, ".radius")).toBe(failedModel);
    expect(git.directoryTree(committed.commit, ".github")).toBe(workflows);
    expect(writes(git).at(-1)).toContain("-F force=false");
  });

  it("fails rather than overwrite a branch that moved meanwhile", async () => {
    const { git, head, source } = fixture();
    const other = git.addCommit(git.commits.get(head)?.tree ?? "", [head]);
    git.beforeRefUpdate = () => git.branches.set("main", other);

    await expect(commitDirectoryFrom(git, input(source))).rejects.toThrow(
      "Update is not a fast forward"
    );
    expect(git.branches.get("main")).toBe(other);
  });

  it("writes nothing when the source has no such directory", async () => {
    const { git, head } = fixture();
    const bare = git.addCommit(git.addTree([]), []);

    await expect(commitDirectoryFrom(git, input(bare))).rejects.toThrow(
      `Commit ${bare} has no .radius directory.`
    );
    expect(writes(git)).toEqual([]);
    expect(git.branches.get("main")).toBe(head);
  });

  it("fails on a source commit GitHub doesn't have", async () => {
    const { git } = fixture();
    await expect(
      commitDirectoryFrom(git, input("f".repeat(40)))
    ).rejects.toThrow("Not Found");
    expect(writes(git)).toEqual([]);
  });

  it("refuses a ref update that reports another commit", async () => {
    const { git, source } = fixture();
    const other = "e".repeat(40);
    const commands = {
      runGh: async (args: readonly string[]) =>
        args.includes("PATCH") ?
          {
            code: 0,
            stdout: JSON.stringify({ object: { sha: other } }),
            stderr: ""
          }
        : git.runGh(args)
    };
    await expect(commitDirectoryFrom(commands, input(source))).rejects.toThrow(
      `reported ${other} instead.`
    );
  });

  it("refuses an answer without a SHA", async () => {
    const commands = createFakeCloudCommands([
      { tool: "gh", match: ["api"], respond: { stdout: "{}" } }
    ]);
    await expect(
      commitDirectoryFrom(commands.port, input("a".repeat(40)))
    ).rejects.toThrow("Reading main returned no commit or tree SHA.");
  });

  // Each write can fail before GitHub applies it or lose its answer after.
  // The branch is never rewound or forced, and a retry, as the stage's
  // restore or the next run's cleanup does, ends at the source's model with
  // the original commit still in its history.
  it.each(
    (["git/trees", "git/commits", "git/refs/heads/main"] as const).flatMap(
      (write) =>
        (["fail", "lose-answer"] as FakeGitStop[]).map(
          (stop) => [write, stop] as const
        )
    )
  )("stops at %s (%s) without losing the branch", async (write, stop) => {
    const { git, head, source, failedModel } = fixture();
    git.stops.set(
      `--method ${write === "git/refs/heads/main" ? "PATCH" : "POST"} repos/${REPO}/${write}`,
      stop
    );

    await expect(commitDirectoryFrom(git, input(source))).rejects.toThrow();
    const after = git.branches.get("main") ?? "";
    expect(git.isAncestor(head, after)).toBe(true);
    if (after !== head)
      expect(git.directoryTree(after, ".radius")).toBe(failedModel);

    const retried = await commitDirectoryFrom(git, input(source));
    expect(git.branches.get("main")).toBe(retried.commit);
    expect(git.directoryTree(retried.commit, ".radius")).toBe(failedModel);
    expect(git.isAncestor(head, retried.commit)).toBe(true);
  });
});

describe("syncCloneToCommit", () => {
  const COMMIT = "a".repeat(40);
  const TREE = "b".repeat(40);
  const INPUT = {
    workspacePath: "/work/fixture",
    branch: "main",
    directory: ".radius",
    committed: { commit: COMMIT, tree: TREE }
  };

  function clone(options: { fetched?: string; tree?: string; fetch?: number }) {
    return createFakeCloudCommands([
      {
        // The fixture is private, and the clone keeps no credential helper.
        tool: "git",
        match: [...GH_GIT_CREDENTIAL_ARGS, "fetch", "origin", "main"],
        respond: { code: options.fetch ?? 0, stderr: "fatal: unable to access" }
      },
      {
        tool: "git",
        match: ["rev-parse", "FETCH_HEAD"],
        respond: { stdout: `${options.fetched ?? COMMIT.toUpperCase()}\n` }
      },
      { tool: "git", match: ["reset", "--hard"], respond: {} },
      {
        tool: "git",
        match: ["rev-parse", "HEAD:.radius"],
        respond: { stdout: `${options.tree ?? TREE}\n` }
      }
    ]);
  }

  it("resets the clone to the swap's commit and checks its directory", async () => {
    const fake = clone({});
    await syncCloneToCommit(fake.port, INPUT);
    expect(fake.commandLines("git")).toEqual([
      `${GH_GIT_CREDENTIAL_ARGS.join(" ")} fetch origin main`,
      "rev-parse FETCH_HEAD",
      `reset --hard ${COMMIT}`,
      "rev-parse HEAD:.radius"
    ]);
    expect(fake.calls.every((call) => call.cwd === INPUT.workspacePath)).toBe(
      true
    );
  });

  it("refuses a branch something else moved, before touching the clone", async () => {
    const fake = clone({ fetched: "c".repeat(40) });
    await expect(syncCloneToCommit(fake.port, INPUT)).rejects.toThrow(
      `main is at ${"c".repeat(40)}, not the model swap's ${COMMIT}, so something else moved it.`
    );
    expect(fake.commandLines("git")).not.toContain(`reset --hard ${COMMIT}`);
  });

  it("refuses a clone whose directory isn't the swap's", async () => {
    await expect(
      syncCloneToCommit(clone({ tree: "d".repeat(40) }).port, INPUT)
    ).rejects.toThrow(
      `The clone's .radius is ${"d".repeat(40)}, not the model swap's ${TREE}.`
    );
  });

  it("fails on a fetch that fails", async () => {
    await expect(
      syncCloneToCommit(clone({ fetch: 128 }).port, INPUT)
    ).rejects.toThrow("unable to access");
  });
});
