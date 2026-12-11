# Phase A test-value ledger (#148)

## Structural scope

Only `monitor.ts` constructs the production journal. Its broker owns all normal,
error and shutdown accepts, complete/release and raw startup reads. The journal
has no raw acceptance escape hatch or process-global registry. Reservation callback,
capacity signal and capability flag all have production callers; no test-only
admission hook or private SDK production import was introduced. Checkpoints use
the compatible keyed-store abstraction, preserving the SDK floor and no-migration
contract. Existing dispatch/completion ownership and identity disposal remain intact.

## Primary owners and overlap

| Logical contract | Primary tests / strongest practical boundary | Credible regression and overlap disposition |
| --- | --- | --- |
| Timeout bounds/default/report and actual registration fingerprint | `config-schema.test.ts`, `client.test.ts` | Wrong timeout body, incompatible manifest, policy-only fingerprint churn. Monitor tests do not repeat schema assertions. |
| Stored checkpoint compatibility, monotonicity and generation fencing | `queue-checkpoint.test.ts` | Cursor regression or globally maximizing a replacement queue. Unit store exercises the atomic adapter, while real monitor tests own SQLite persistence and poll ordering. |
| Identity/capability fallback, both expiry forms, five failed saves | `monitor.test.ts` → `queue continuity capabilities and identity` | Resume another bot's queue, fail to replace thrown BAD_EVENT_QUEUE_ID, or leave a stale resumable checkpoint after fallback. Controlled storage failures prove plugin handling, not SQLite behavior. |
| 100 existing + 200 incoming; live and resumed; full shutdown and restart | `monitor.test.ts` → **REAL-storage Phase A release gate** | Real SDK count pruning used to delete acknowledged old rows. Real ingress queue, journal, SQLite, keyed state and prune are used; only transport, agent dispatch and unrelated outbound-binding collaborators are doubles. Both variants assert all old IDs, exactly 150 new admissions before Full, safe prefix, remaining 50 after completion/restart, and physical occupancy observations after every enqueue. |
| Out-of-order resolution and nonconsecutive event IDs | Same REAL-storage suite, deferred-earlier-event case | Later success/heartbeat cannot acknowledge an earlier failed admission. Independent from capacity overflow. |
| Receipt horizon during an >700-event batch with save failure/restart | Same REAL-storage suite, 800-event case | Launching beyond W=200 could outrun 700 completed receipts while checkpoint remains stale. Asserts no newer acknowledgment and no second dispatch for the first 200 on restart. |
| Full trigger, failed post-claim write, retry and restart | Same REAL-storage suite, reaction cases | Claiming before reservation permanently consumes a tap at Full. Asserts no claim at Full, retry ownership after enqueue failure and committed-but-thrown claim writes, one permanent key and one durable admission across restart. Existing reaction tests retain their separate policy, topic and at-most-once risks. |
| Concurrent capacity, duplicates, release, completion, raw failure | Same REAL-storage suite, 249-row case | Concurrent normal/preservation writers overfill; release incorrectly frees usage; unread occupancy treated as zero. Uses the public production broker and real queue; one raw read failure is injected. No fake acceptance result or prune replacement. |
| 251-row startup | Same REAL-storage suite | Startup replay or release silently normalizes an overfull store. All 251 dispatch promptly as retryable and survive; new acceptance waits until occupancy is below 250. |
| Shutdown filtering and bounded preservation | Same REAL-storage suite plus existing policy tests | Unmentioned chatter consumes preservation capacity. Real suite asserts storage absence/presence; existing unit tests remain primary for the full permission/mention matrix and cancellation behavior. |
| Non-resumable run followed by capability re-enable | Same REAL-storage suite, stale checkpoint / 801-completion case | A still-valid old queue can otherwise replay work after receipts are pruned. Accessible old checkpoints are invalidated before fresh registration; later startup never polls that old queue. |
| Final checkpoint failure plus receive-preservation failure | Same REAL-storage suite, shutdown checkpoint case | A secondary final save must not mask the original failed receive; retained queue diagnostic and previous cursor remain observable. |
| Abort while attempting admission at Full | Same REAL-storage suite, abort-preservation case | The explicit preservation error must not become successful acknowledgment or a new row. Asserts stored cursor 0, no second GET and no event admission. |
| Capacity pause cadence and unchanged checkpoint writes | Same REAL-storage 100+200 cases | A one-second hot refetch or redundant checkpoint write is observable: no poll after one second, exactly one after 30 more seconds, and zero checkpoint updates during the unchanged stall. |

The existing deferred-replay test no longer asserts a specific raw-read call count:
the broker legitimately adds raw reads. Its observable retry, error and single
dispatch assertions remain. Existing monitor contracts explicitly select
non-resumable mode; the continuity cases explicitly opt into the supported mode.
`keyed-store.test.ts` retains primary ownership of legacy/V2 attempt-update and TTL
compatibility; its journal adapter double now supplies the required raw-read shape.
Those unit fixtures are not evidence for capacity or real pruning safety.

## Regression evidence

Fail-before used **both actual `a6797af22ece` monitor and durable-receive sources**
temporarily in this owned checkout, then restored the implementation. The live
100+200 REAL-storage case failed with 50 old and 200 incoming rows, instead of
100 old and 150 incoming (Vitest exit 1). The receipt records the baseline commit
and verifies each substituted file's actual Git blob matches that commit. The same
live/resumed cases pass with the broker. Detailed raw
output is retained under `/Volumes/WorkingSpace/openclaw/tmp/zulip148-fail-before.log`.

## Proof gaps / literal extraction-gate conflict

- `test-value-audit` was requested through `skills_read`; the host reports that
  skill unavailable to Dex. This ledger performs its requested contract audit;
  reviewer-of-record must record the gate disposition.
- The requested literal `rg -n "backfill|maxMessageId|recover|fetch_event_types|queue-recovery" src`
  cannot return nothing without unrelated changes: baseline already contains
  routing/approval/card recovery and the SDK `recoverStaleClaims` mock. It also
  matches the **required** `gap unrecovered in Phase A` diagnostic. No history
  implementation was imported; the literal gate is blocked, not represented as green.
- No live Zulip restart/outage/expiry acceptance, server-retention guarantee,
  multi-process atomic admission, or exactly-once external-effect proof is claimed.
- TTL expiry and malformed SDK raw rows remain the documented integrity/retention
  assumptions. No SDK source or installed dependencies were changed or approved.

Review triage (round 1): fixed unknown reaction claims with backward-compatible pending
ownership markers, invalidated accessible stale checkpoints on non-resumable startup,
stretched capacity timer to 30 seconds without redundant unchanged writes, and preserved
primary receive errors if final checkpoint persistence also fails. The suggested autonomous
TTL cleanup was not added: D5 requires non-pruning raw reads, D11 excludes new retry
infrastructure, and permanently unresolved Full stores are an explicitly accepted limitation.
Unreferenced old server queues are not deleted through a potentially different identity.
