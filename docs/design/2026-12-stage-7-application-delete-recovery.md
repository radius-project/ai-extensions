# Stage 7 application-delete recovery scope

- **Author**: Nell Shamrell (@nellshamrell)
- **Date**: 2026-12

## Overview

The [Stage 7 qualification evidence amendment](./2026-12-stage-7-qualification-evidence-amendment.md) supersedes this document's standalone-only live qualification sequence. The recovery and admission behavior described here is unchanged.

**Status: Accepted; hosted qualification pending.** Standalone application deletion will not support deleting the original deployment again after a rejected delete workflow creates a newer GitHub deployment record. The release gate instead requires hosted qualification of recovery through a fresh deployment. This decision does not relax admission or declare Stage 7 complete.

## Terms and definitions

- **Definitively settled**: The durable claim is released on authoritative evidence for the original dispatch, not because the caller lost a response, a workflow is absent from a partial list, or an operator wants to proceed.
- **Exact re-admission**: A newly approved delete of the original deployment that would need to skip a newer record created by a specific rejected attempt.

## Objectives

> **Issue reference:** N/A. The evidence and gate are recorded in the [migration inventory](./2026-09-github-radius-migration-inventory.md).

### Goals

- Defer only exact re-admission. Retain independent approval, force parity, Canvas parity, and hosted qualification of the production composition.
- Demonstrate that after definitive settlement an independently approved fresh deployment can complete and its new, exact record can be deleted.

### Non-goals

- Azure environment deletion, application abandonment, provider protocol changes, and recovery by bypassing an unresolved claim.

### User scenarios

An operator denied approval for a particular workflow reconciles that exact run. After authoritative settlement, a fresh deploy may be appropriate if independently approved. An operator with an uncertain dispatch instead investigates the original run; neither deploy nor delete can bypass the unresolved claim.

## User experience

**Sample input:** Delete the deployment that preceded the rejected workflow.

**Sample output:** No delete was sent: the approved deployment is not the newest record. Check the original delete run and reconcile its exact result. Do not redeploy while the claim is unresolved. After definitive settlement, a separately approved fresh deploy can establish a new deletion target.

## Design

### High-level design

Preserve the checks that make the newest eligible deployment the only application-delete target. Recover the claim separately from admitting a new operation.

### Architecture diagram

```mermaid
flowchart LR
  A[Rejected delete attempt] --> B[Exact-run reconciliation]
  B -->|Evidence incomplete| C[Claim retained]
  B -->|Definitive settlement| D[Independent fresh deploy approval]
  D --> E[New deployment record]
  E --> F[Independent delete approval]
```

### Detailed design

#### Option 1: Keep exact re-admission in the release gate

##### Advantages

Operators can recover without a fresh deployment. The existing Stage 7 gate remains unchanged.

##### Disadvantages

The provider needs trusted evidence of the original tuple, exact rejected attempt, nonexecution, and inability to execute later. The observed job-to-deployment link is to the job's own deployment, not the originally approved target.

#### Option 2: Defer exact re-admission and qualify fresh deployment recovery

##### Advantages

The existing local and provider freshness checks remain intact. A new approved deploy creates an ordinary, independently verifiable deletion target.

##### Disadvantages

Redeployment has its own cost and effects. If redeployment is unacceptable or authoritative settlement is unavailable, the operator cannot complete this recovery.

#### Accepted option

Adopt option 2. A fresh deploy is an acceptable recovery action when its effects are acceptable to the operator and it can be approved independently. If either condition is unmet, recovery stops. Settlement alone must never re-admit the original target. Hosted qualification and owner sign-off are still required before registration.

### API design

N/A. No workflow inputs, public routes, persistence formats, or tool schemas change under this amendment.

### Implementation details

Retain [core admission](../../packages/core/src/application-delete-admission.ts), the [shared dispatch freshness check](../../packages/adapter-shared/src/application-delete-dispatch.ts), and the [provider identity check](../../.github/extension/actions/validate-deployment-identity/approved-deployment.mjs). Use [shared recovery](../../packages/adapter-shared/src/application-delete-recovery.ts) to settle the exact claim without sending a second request. Keep Canvas behavior unchanged. Register the standalone tool and update the shipped skill and Changeset only after the active gate and owner sign-off.

### Error handling

When a newer record blocks the original target, refuse without dispatch. Give the operator the original run or correlation when available and direct them to read-only status and exact-run reconciliation. If the run cannot be verified or remains active, retain the claim. Do not present fresh deployment as a workaround for an unresolved claim.

## Test plan

Using the production composition in separately authorized disposable infrastructure, reject an exact delete attempt, verify definitive settlement, independently approve and complete a fresh deploy, then independently approve and delete the new deployment. Show that the original target is refused and an unresolved claim blocks concurrent deploy and delete. Retain force-after-conflict, independent review, Canvas HTTP and J-08, restart and lost-receipt coverage, and the repository and built-extension gates. Record the tested candidate SHA and provider. No-op fixtures do not qualify production behavior.

## Security

Cancellation, timeout, policy denial, incomplete history, and ambiguous evidence are not proof for skipping an intervening record. The amendment never authorizes weakening account, immutable workflow, attempt-one, provider freshness, or force-evidence checks.

## Compatibility

Existing Canvas behavior and durable claim records are unchanged. No new standalone operation is registered by this amendment.

## Monitoring and logging

Use the existing redacted diagnostics and correlation ID to find the original run. Record settlement evidence and the fresh deploy and delete run IDs in qualification results without credentials or artifact contents.

## Development plan

1. Obtain separate authorization for hosted mutations and qualify the unregistered candidate against the fresh-deployment recovery gate.
2. Record the candidate SHA, provider, and evidence, then obtain owner sign-off before registration.

## Alternatives considered

Do not treat a caller-supplied run ID, zero reported steps, or a job's own deployment link as proof of the originally approved deployment. Do not rerun the unchanged no-op probe or add a new evidence protocol without a reviewed design.

## Design review notes

2026-12-10: Nell Shamrell approved deferring exact re-admission in favor of qualifying fresh-deployment recovery. This approves the scope change, not hosted mutations or release.
