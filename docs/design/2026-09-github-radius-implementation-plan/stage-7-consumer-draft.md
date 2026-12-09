# Stage 7: Workspace-only Radius consumer draft

This is a draft for the existing `adapter-shared` test harnesses, not a new frontend, published API, or executable outside this workspace. It uses production graph and deployment orchestration with synthetic host ports. Nothing contacts GitHub, launches `rad`, uses real credentials, repairs a deployment, or publishes an artifact.

## Graph: authorize the source, compile the staged snapshot

Extend the existing [shared graph fixture](https://github.com/radius-project/ai-extensions/blob/963e0265c4378e56375795dbec5b59aea724cf4c/packages/adapter-shared/src/graph-source-bindings.test.ts#L229-L286). Its `harness(root)` constructs the real `createGraphSourceBindings` with fake command execution, a staging root and diagnostic redaction. Its `local(root)` supplies an already-authorized synthetic checkout. In production, the consumer establishes the checkout, repository, ref and authority before setting `workspace.authorized`; it must not pass the assertion through from a request.

```ts
// In graph-source-bindings.test.ts, using its existing fixtures and imports.
const root = await fixture();
const definitionPath = ".radius/app.bicep";
const modelPath = path.join(root, definitionPath);
await fs.mkdir(path.dirname(modelPath), { recursive: true });
await fs.writeFile(modelPath, "controlled model");
await fs.writeFile(path.join(path.dirname(modelPath), "bicepconfig.json"), "{}");
const { sources } = harness(root); // real createGraphSourceBindings
const graph = createGraphOrchestrator({
  stage: sources.stage,
  compile: async (content) => {
    expect(content).toBe("controlled model");
    return ["controlled graph"];
  },
  diff: () => {
    throw new Error("Unexpected comparison");
  }
});
const prepared = await graph.prepare(
  await sources.read({ ...local(root), definitionPath })
);
try {
  expect(await fs.readdir(path.join(root, "staging"))).toHaveLength(1);
  expect(await graph.compilePrepared(prepared)).toEqual(["controlled graph"]);
} finally {
  await graph.disposePrepared(prepared);
}
expect(await fs.readdir(path.join(root, "staging"))).toEqual([]);
```

The fake compiler verifies composition and disposal, not managed `rad`. Keep comparison and real process evidence in the suites that own those behaviors.

## Deployment: observe only an owner-issued invocation

Extend the [existing concrete factory fixture](https://github.com/radius-project/ai-extensions/blob/963e0265c4378e56375795dbec5b59aea724cf4c/packages/adapter-shared/src/production-deployment.test.ts#L1090-L1138). It constructs `createProductionDeploymentRuntime` with synthetic command results, reservation, and delivery spies. Start an attempt to obtain a real handle from that owner. The background monitor performs the controlled reads; the status step reads the owner after settlement and does not drive that monitor.

```ts
// In production-deployment.test.ts, using its existing fixture and cleanup.
const appFile = "models/repeat.bicep";
const { runtime, calls, sendRepair } = fixture({
  dispatch: "success",
  models: {
    [appFile]:
      "resource app 'Radius.Core/applications@2025-08-01-preview' = {\n  name: 'modeled-app'\n}"
  }
});
const started = await runtime.start({
  repo: "owner/app",
  branch: "topic",
  environment: "dev",
  appFile
});
if (!started.ok) throw new Error(started.error);
const { observationId } = started.invocation;

await vi.waitFor(() => expect(runtime.owner.hasActiveWork()).toBe(false));
expect(calls.filter((args) => args[0] === "workflow")).toHaveLength(1);
const commandCount = calls.length;
const observed = runtime.owner.lookup({ observationId });
if (observed.kind !== "found") throw new Error("Missing owned invocation");
expect(observed.invocation.state.deployStatus).toBe("complete");
expect(calls).toHaveLength(commandCount);
expect(sendRepair).not.toHaveBeenCalled();
```

The [production status tool](https://github.com/radius-project/ai-extensions/blob/963e0265c4378e56375795dbec5b59aea724cf4c/packages/adapter-canvas/src/runtime/deployment-tools.ts#L123-L169) uses the same lookup, checks attempt/generation consistency, and projects a bounded response; it does not call `start`, dispatch or repair. The draft reads owner state directly rather than importing that Canvas wrapper. Do not persist a synthetic handle, accept an arbitrary workflow run ID as an observation handle, or promise cross-process observation.

## Host obligations

The consumer provides selected-account command execution, workspace authorization, source configuration, redaction at the I/O boundary, interactions and delivery, staging/lifecycle cleanup, and explicit treatment of uncertain outcomes. The shared factories do not supply those policies on behalf of an arbitrary host. This example uses neither a Canvas server nor an SDK handle. Keep the eventual runnable example with the existing graph-source and production-deployment tests and apply the same import boundaries.
