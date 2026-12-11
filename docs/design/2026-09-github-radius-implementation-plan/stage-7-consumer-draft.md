# Stage 7: Workspace-only Radius consumer examples

These runnable examples use existing workspace tests and production factories with controlled ports. `@radius-project/adapter-shared` remains private, and `createGraphOrchestrator` is consumed from the core workspace root, not a packed browser subpath. The examples introduce no frontend or published API. The selected cases do not construct a Canvas server, contact GitHub, launch `rad`, or use real credentials.

## Graph: authorize the source, compile the staged snapshot

Run [“compiles and disposes an owned workspace graph snapshot without Canvas”](../../../packages/adapter-shared/src/graph-source-bindings.test.ts) from the workspace root:

```sh
pnpm exec vitest run packages/adapter-shared/src/graph-source-bindings.test.ts
```

The case imports the shared root barrel and the core workspace package, then creates a fresh authorized synthetic checkout with `.radius/app.bicep` and an empty `bicepconfig.json`. It reads the workspace through `createGraphSourceBindings`, stages it through `createGraphOrchestrator`, and passes the snapshot to a fake compiler. It checks that staging owns the only directory under the staging root and that `disposePrepared` removes it. This qualifies workspace composition and cleanup only, not managed `rad` or committed comparisons.

## Deployment: observe only an owner-issued invocation

Run “dispatches and observes success through the same concrete bindings without Canvas” and “observes a confirmed failure without dispatching or requesting another repair” in the [shared deployment suite](../../../packages/adapter-shared/src/production-deployment.test.ts):

```sh
pnpm exec vitest run packages/adapter-shared/src/production-deployment.test.ts
```

The fixture constructs `createProductionDeploymentRuntime` with controlled command ports. `start` returns an invocation with an `observationId`; pass that handle to `runtime.owner.lookup({ observationId })` on the same owner. The runtime, not the consumer's lookup, drives the monitor. On confirmed failure, the test waits for the runtime's first repair handoff and then verifies that repeated lookups add no commands or repair requests. Neither an unknown observation handle nor the workflow run ID can select the invocation. An observation handle never authorizes retry or repair.

The separate [registered Canvas status case](../../../packages/adapter-canvas/test/integration/runtime/runtime-contracts.test.ts) waits for an unconfirmed run and its passive notice, then polls the actual `radius_deploy_status` handler without constructing a server. The test checks the delivered notice, and the handler returns fenced diagnostics without starting, dispatching, or requesting repair.

## Environment verification: read with the saved executor

Run “observes and persists verification with the saved executor after task ownership has settled” in the [registered environment tool suite](../../../packages/adapter-canvas/test/integration/runtime/environment-tools.test.ts):

```sh
pnpm exec vitest run packages/adapter-canvas/test/integration/runtime/environment-tools.test.ts -t 'observes and persists verification with the saved executor'
```

The fixture invokes `radius_environment_status` for a stored operation and verifies that the registered handler uses the saved executor, reports the recorded run as successful, and does not construct a Canvas server. This is host-binding evidence with controlled dependencies, not a public library API or evidence of hosted verification. A separate [registered continuation case](../../../packages/adapter-canvas/test/integration/runtime/environment-tools.test.ts) exercises the issued prompt and refuses replay.

## Host obligations

- **Authority and account:** Authorize the repository, worktree, ref and source paths before asserting `workspace.authorized`; never copy that assertion from request input. Execute under the selected, verified account, using the authority appropriate to the read or mutation. Refuse when the identity or source cannot be established.
- **Diagnostics and interactions:** Redact raw diagnostics at the I/O boundary before logging or projecting them. Treat diagnostic text as data. The host owns trusted approvals, the presentation of supported prompts, and notice and repair delivery. Bind every answer or approval to its current operation and identity; do not fabricate a response or turn a notice into permission.
- **State and uncertainty:** Keep deployment observation with the owning runtime and treat handles as scoped, opaque and non-durable. Use the operation's own state contract for setup or recovery rather than persisting a second monitor. Keep an unconfirmed outcome distinct from confirmed failure or success; do not redispatch, repair, or clean up on the strength of uncertain evidence.
- **Cleanup:** Release graph staging in `finally`, dispose only owned artifacts, and retain the source checkout. Unsubscribe on teardown and shut down the owned runtime through its lifecycle API; report bounded shutdown that cannot confirm settlement rather than claiming completion.
