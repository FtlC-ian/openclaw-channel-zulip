# Approval replay follow-ups

Structural constraints: ingress rows remain owned until completion; failures release
without advancing the acknowledged prefix. Approval replay must pass current sender
authorization and must never fall through to agent dispatch. Observer readiness is
separate from Gateway connection success. Changes preserve atomic reaction admission
and the existing checkpoint prefix protocol.

#152: no live configured approvers means restoration has nothing to load. Such controls
complete as logged no-ops through the existing authorization path, rather than being
retained for a future configuration change. Held controls expire after 24 hours
(the approval-binding lifetime), measured from durable receipt, and complete with a
warning; this bounds dead rows without adding a new persistent counter or schema.
Expiry uses the persisted payload's local `receivedAt`, falling back to the ingress
record's `receivedAt` only for older payloads without that field. Both initial
replay and delayed retry use that same clock.
An observer skipped at startup is not restoration-ready: adding approvers before
replay retains the control until bindings are actually restored. Removing all
approvers before evaluation completes the row as a logged no-op.

#155: successful observer restoration notifies the monitor even after the initial
readiness promise settled false. Existing held-row backoff is woken immediately.

#156: admission finalization retains the existing deferred/error behavior, but
schedules a durably admitted reaction (`accepted` or `pending`) if finalization
rejects. Successful first admission does not schedule an extra replay.

#153: keep the 10-account store size and log both affected namespaces and the
impact once per process when enabled accounts exceed it. Checkpoint failures include account,
namespace and capacity. Dynamic sizing was rejected: the pinned SDK's real keyed
store rejects reopening a namespace with changed options (observed error:
`plugin state namespace zulip.reaction-triggers.v1 for zulip was reopened with incompatible options`).
Changing capacity as accounts are added therefore needs a deliberate store migration,
not this release's small follow-up. Legacy bad-queue text matching is restricted to
the polling request and cannot override a structured error code. Both direct and
retrying HTTP clients retain HTTP status and Retry-After and classify JSON error
codes through a private, non-enumerable symbol (`bad-queue`, `other-coded`, or
`uncoded`), never through host-visible `Error.code`.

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

## Review cycle 2

Constraints before editing: retain ingress ownership/prefix completion and current
authorization; event time remains the journal ordering timestamp, while local
receipt is the held-control expiry clock. No schema/store-option changes, new
test-only production seams, installs, remote writes or public signature changes.
The exported `readZulipError` string contract is retained; the shared binding TTL
is exported for the monitor rather than duplicated.

Test-value evidence by logical contract:
- Local receipt expiry: real SDK ingress monitor fixture owns pending/completed
  outcomes with old event/new receipt and new event/old receipt. Replaces the
  previous ambiguous expiry fixture; both reject accidental agent/resolver work.
- Live approvers: monitor with distinct startup/live configs owns added-approver
  retention; existing no-approver coverage owns logged completion. Late observer
  wake also covers revocation before wake, independently proving no resolution.
- HTTP queue classification: real non-2xx Response -> actual client/retry/polling
  -> monitor queue registration proves code-only replacement and conflicting-text
  rejection. Existing thrown/text cases retain legacy compatibility coverage.
  Client-boundary direct/retry cases additionally own status/Retry-After retention.
- Capacity: existing real keyed-store limit case now checks disabled-account
  exclusion and once-per-process warning across monitor starts; it still proves
  entry 11 rejection without eviction. No reset-only production seam was added.

Checked callers of observer readiness, approver resolution, error reading, replay
receipt propagation and binding TTL. Internal error parsing is shared by both
production request paths; `readZulipError` remains compatible for external users.
The test-value-audit skill remains unavailable in the installed catalog; this
contract audit is evidence for the parent-owned review gate, not review approval.

Against unchanged production SHA `7594d81b5f8155911a2595b23a087531d2601738`,
focused regressions produced **5 failed / 325 skipped**: recent local receipt was
completed (expected pending 1, got 0); old local receipt retained (expected 0,
got 1); added approver settled (expected pending 1, got 0); BAD_EVENT_QUEUE_ID
registered once (expected twice); OTHER_ERROR registered twice (expected once).
Log: `/Volumes/WorkingSpace/openclaw/tmp/bugs-b-cycle2-before.log`.

Verification: all 42 Vitest files / 1,361 tests, all 15 script tests, TypeScript
build, manifest check, SDK export check and `git diff --check` passed. Logs:
`/Volumes/WorkingSpace/openclaw/tmp/bugs-b-cycle2-{full,build}.log`.
An initial full run exposed an unconsumed one-shot polling mock in the new HTTP
case; cleanup now resets that mock so subsequent observer tests remain isolated.

## Final fix cycle 3 (bounded to three findings)

Structural constraints: retain atomic reaction claim/admission, ingress ownership
and prefix acknowledgment, current approval authorization, existing queue response
contracts and `readZulipError` API. No schema changes, dependencies, test-only
production seams, remote writes or new recovery mechanisms.

Fixes and test-value evidence by logical contract:
- Finalization: existing real SDK ingress/keyed-store test now covers pending,
  first accepted plus committed-finalization rejection, and successful accepted.
  It proves one physical admission, in-process drain without restart, and exactly
  one dispatch after an additional timer window. The injected throw controls the
  uncertain write outcome; real storage owns persisted receipt/completion.
- Private error classification: direct and retry client-boundary tests prove a
  reserved server code cannot populate `Error.code`, enumerable keys or JSON.
  Existing status/Retry-After tests now assert private bad-queue classification;
  real HTTP-to-monitor tests retain code-only queue replacement and conflicting
  diagnostic rejection. Structured-error fixture uses the real client rather
  than fabricating the removed host-code contract. Legacy uncoded text remains
  covered. The symbol stores only classification, never the raw server code.
- Legacy held-control expiry: extend the existing real-storage receipt-age
  contract with a payload lacking `receivedAt`; an old record receipt completes
  as an expired logged no-op with no resolver or agent dispatch. Recent and old
  explicit local receipts retain their independent clock-precedence assertions.

Non-test callers and exports checked: both client request paths, polling catch,
heartbeat use, raw queue responses, replay startup and delayed retry. The helper
is shared by production monitor/client; no test-only seam or duplicate suite was
introduced. The requested `test-value-audit` skill remains unavailable; this is
implementer evidence for the parent-owned review gate, not an approval.

Fail-before against unchanged production `984c4ad1d6265018b492dc05dee462dabb34d874`:
**4 failed / 4 passed / 376 skipped**. Both client paths reported
`expected 'AGENT_SELECTION_REQUIRED' to be undefined`; legacy expiry reported
`expected ... length of +0 but got 1`; first accepted finalization rejection
reported `synthetic monitor did not reach the expected boundary` while waiting
for the real pending row to drain. Pending-finalization and successful-first-
admission controls already passed. Log: `$TMPDIR/bugs-b-cycle3-before.log`.

Pass-after: focused client/monitor **384 passed**; full suite **42 files / 1,366
tests passed**; **15 script tests passed**; TypeScript build, manifest and SDK
export checks, and `git diff --check` passed. Logs under
`/Volumes/WorkingSpace/openclaw/tmp/bugs-b-cycle3-{focused,full,build}.log`.
Local commit only; no reviewer arranged and no PR/issue mutation performed.
