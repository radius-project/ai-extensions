import { randomUUID } from "node:crypto";
import { joinSession } from "@github/copilot-sdk/extension";
import {
  createApprovalProbe,
  executeNoopDispatch,
  type Preview
} from "./approval.js";

const preview = {
  accountId: 100,
  repositoryId: 101,
  login: "qualification-fixture",
  target: {
    repo: "fixture-owner/fixture-repo",
    environment: "radius-delete-qualification",
    application: "fixture-app"
  },
  identity: {
    deploymentId: "200",
    runId: 300,
    runAttempt: 1,
    provider: "azure",
    runUrl: "https://github.com/fixture-owner/fixture-repo/actions/runs/300"
  },
  workflow: {
    ref: "radius-delete-workflows-qualification",
    commit: "a".repeat(40),
    id: 400
  }
} satisfies Preview;

let probe: ReturnType<typeof createApprovalProbe> | undefined;
const session = await joinSession({
  tools: [
    {
      name: "radius_qualify_delete_approval_noop",
      description:
        "Qualify human approval for an entirely simulated Radius delete. Never dispatches or mutates anything.",
      defer: "never",
      async handler(_args, invocation) {
        if (!probe)
          throw new Error("The qualification session has not joined.");
        return probe(preview, invocation.toolCallId, invocation.signal);
      }
    }
  ]
});

probe = createApprovalProbe({
  now: () => performance.now(),
  supportsElicitation: () => session.capabilities.ui?.elicitation === true,
  elicit: (params) => session.ui.elicitation(params),
  execute: (target, verifyApproval, assertCurrent) =>
    executeNoopDispatch(target, verifyApproval, assertCurrent, randomUUID)
});
