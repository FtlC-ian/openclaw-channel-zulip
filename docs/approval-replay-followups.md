# Approval replay follow-ups

Structural constraints: ingress rows remain owned until completion; failures release
without advancing the acknowledged prefix. Approval replay must pass current sender
authorization and must never fall through to agent dispatch. Observer readiness is
separate from Gateway connection success. Changes preserve atomic reaction admission
and the existing checkpoint prefix protocol.

#152: no configured approvers means restoration has nothing to load. Such controls
complete as logged no-ops through the existing authorization path, rather than being
retained for a future configuration change. Held controls expire after 24 hours
(the approval-binding lifetime), measured from durable receipt, and complete with a
warning; this bounds dead rows without adding a new persistent counter or schema.

#155: successful observer restoration notifies the monitor even after the initial
readiness promise settled false. Existing held-row backoff is woken immediately.

#156: admission finalization retains the existing deferred/error behavior, but its
finally path schedules a durably pending reaction even if finalization rejects.

#153: keep the 10-account store size and log both affected namespaces and the
impact when configured accounts exceed it. Checkpoint failures include account,
namespace and capacity. Dynamic sizing was rejected: the pinned SDK's real keyed
store rejects reopening a namespace with changed options (observed error:
`plugin state namespace zulip.reaction-triggers.v1 for zulip was reopened with incompatible options`).
Changing capacity as accounts are added therefore needs a deliberate store migration,
not this release's small follow-up. Legacy bad-queue text matching is restricted to
the polling request and cannot override a structured error code.

## Regression evidence / test value

Primary owner: monitor integration with the existing real SDK ingress/keyed-store
fixture for durable receipt/completion, observer callback for readiness, and
fault-injected real writes for uncertain admission. No production test-only seam
was added. Existing typed-resolution, shutdown, capacity and prefix tests retain
their distinct contracts.

Against exact d7b2711 production sources, the eight focused new cases yielded
7 failed, 1 passed. Failures: capacity warning absent; queue wrongly replaced
twice (batch text and conflicting structured code); no-approver and expired held
rows still pending; late restoration leaves a row pending; finalization rejection
never drains the pending reaction. The unauthorized replay case already passed:
it closes a coverage gap, not a production defect. It verifies durable completion,
the no-op log, no approval resolution and no agent dispatch.

The separate legacy-thrown-queue case preserves text compatibility. The real-store
capacity case verifies rejection of entry 11 without eviction of the first 10.
The test-value-audit skill was requested but is unavailable to this agent; the
logical-contract evidence above is provided for the parent-owned review gate.

Verification: all 42 Vitest files / 1,354 tests passed; all 15 script tests passed;
TypeScript build, manifest check, SDK export check and `git diff --check` passed.
Focused fail-before and pass-after logs are in
`/Volumes/WorkingSpace/openclaw/tmp/bugs-b-all-{before,after}.log`.
