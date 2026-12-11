# Stage 7 standalone Azure application-delete qualification evidence

- **Author**: Nell Shamrell (@nellshamrell)
- **Date**: 2026-12

## Overview

Require Canvas-equivalent qualification for standalone Azure application deletion. This supersedes the [Stage 7 recovery amendment](./2026-12-stage-7-application-delete-recovery.md)'s mandatory live rejection and fresh deployment sequence. It changes what must be demonstrated before registration, not how either surface behaves.

## Terms and definitions

- **Receipt:** The GitHub workflow run ID saved on the durable dispatch claim. A saved intent alone does not establish that GitHub received the request.
- **Exact-run settlement:** Releasing a durable claim on verified terminal evidence for the original dispatch. Settlement neither authorizes a new mutation nor makes the original deployment eligible again.

## Objectives

### Goals

- Verify equivalent safety behavior at the same evidence level as Canvas, including equivalent host checks for the standalone entry point.
- Keep the standalone tools unregistered until the qualification owner explicitly signs off on the evidence.

### Non-goals

- Changing runtime guards, introducing a new evidence protocol, re-admitting the original deployment, qualifying Azure environment deletion, or expanding AWS support.
- Changing fixture policies or authorizing live mutations.

## User experience

N/A. No shipped behavior changes.

## Design

### High-level design

Exercise the unregistered production composition and the same target and selected-account resolvers it will ship with. A harness fixture guard may reject a resolved target but must not supply or override it. Use applicable unit, runtime, built-extension, Canvas HTTP, J-08, and equivalent real-host evidence. Controlled tests demonstrate guard and recovery behavior; they do not prove that an Azure workflow ran or that a cloud resource changed.

### Architecture diagram

N/A. The existing [recovery flow](./2026-12-stage-7-application-delete-recovery.md#architecture-diagram) is unchanged.

### Detailed design

#### Option 1: Keep the additional live Azure cases

##### Advantages

Adds deployment-specific evidence of rejection, receipt loss, and force cleanup.

##### Disadvantages

Requires live scenarios beyond the evidence required for equivalent Canvas behavior. A terminal failure or empty job steps alone cannot prove nonexecution, and a graceful shutdown does not prove receipt loss.

#### Option 2: Require Canvas-equivalent qualification

##### Advantages

Keeps the same behavioral guarantees without making extra standalone-only live procedures a registration prerequisite.

##### Disadvantages

Does not independently prove exact-attempt rejection or nonexecution in Azure, actual hosted receipt loss, or real Azure force cleanup.

#### Proposed option

Use Option 2. Verify unresolved-claim blocking, durable recovery and exact-run settlement without resend, stale-target refusal, and force guarded by fresh conflict proof and separate consent. Explicit reconciliation remains available; it is not mandatory before every subsequent action when shared recovery can settle automatically on supported evidence.

A deliberate live rejection, both live pending-review refusal probes, exact-attempt rejection and nonexecution proof, a fresh live deploy/delete round trip, a hosted lost-receipt restart, and a real Azure force-conflict reproduction or restoration exercise are not prerequisites. Separately authorized live actions still require applicable native consent and independent environment approval.

### API design

N/A. No API changes.

### Implementation details

No product changes are authorized by this amendment. Build the harness and plugin from one pinned candidate and verify that both resolve the same absolute claim-store path and namespace in the qualification host. Preserve [shared recovery](../../packages/adapter-shared/src/application-delete-recovery.ts), [dispatch](../../packages/adapter-shared/src/application-delete-dispatch.ts), and [admission](../../packages/core/src/application-delete-admission.ts).

### Error handling

Retain an unresolved claim while the original run cannot be verified or remains active. Never resend to resolve uncertainty. Refuse a stale target without dispatch, and refuse force when proof is missing, stale, or mismatched.

## Test plan

- Verify ordinary deletion at the Canvas-equivalent evidence level, including native consent and immutable-only dispatch in the standalone composition.
- Verify that unresolved claims block both deploy and delete without dispatch. Verify explicit and automatic exact-run settlement without resend, and confirm the original target stays stale after settlement.
- Reload durable state with controlled receiptless observations. Verify claim retention under uncertainty, recovery of only the original run, refusal on mismatched identity or provenance, and no second dispatch. Preserve shared recovery checks for observed reruns.
- Verify an eligible failed ordinary delete, revalidation of the exact fresh conflict artifact, refusal of missing, stale or mismatched proof, separate force consent, and outcome and leftover reporting.
- Verify the workflow's attempt-one requirement and both freshness guards separately. Retain the applicable runtime, built-extension, Canvas HTTP, J-08, and equivalent real-host checks.

## Security

Keep selected-account pinning, immutable-only standalone dispatch, native consent, separate force consent, and independent environment approval. The maintainer's design decision does not authorize any live mutation, accept qualification evidence, or give release sign-off.

## Compatibility

No runtime, storage, workflow, Canvas, or developer-gated AWS behavior changes.

## Monitoring and logging

Record the pinned source and actual host build, shared claim-store identity, redacted observations, and evidence boundaries in the [migration inventory](./2026-09-github-radius-migration-inventory.md). Record fixture and workflow pins separately when applicable. Do not copy credentials, raw requests, or raw artifacts into the ledger or infer provider execution from controlled tests.

## Development plan

1. Pin a candidate after the hosted harness and shared claim-store factory changes land. Close the production resolver gap without registering the tools.
2. Verify the parity requirements on that candidate and record the evidence. Requalify safety-relevant changes.
3. Obtain explicit owner sign-off before preparing the production registration PR.

## Open questions

Which existing tests cover the pinned standalone composition faithfully, and which equivalent boundary cases need additional coverage?

## Alternatives considered

The additional live suite is Option 1 above. It remains optional and does not substitute for the applicable parity checks.

## Design review notes

2026-12-11: Nell Shamrell (@nellshamrell), acting as a maintainer, directed a Canvas-equivalent release gate and confirmed that neither a hosted lost-receipt restart nor a real Azure force-conflict reproduction is mandatory. Exact-attempt rejection and nonexecution proof is also not a release prerequisite. This decision leaves runtime safeguards and the separate owner sign-off requirement intact.
