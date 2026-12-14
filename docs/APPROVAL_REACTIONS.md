# Approval reactions

Exec and plugin approvals require explicit account `allowFrom` email identities for
reactions, zform buttons, and typed `/approve`. Empty, wildcard-only (`["*"]`), and
non-email-only lists deny approval. Pairing and numeric sender allowlist IDs do not
grant approval authority. Setup/doctor warns when exec forwarding has no explicit
approver emails; add trusted emails to the account’s `allowFrom`.

## Structural constraints

- Preserve the zform and bind only canonical pending metadata whose typed or
  command controls agree exactly with the approval owner and decision set.
- Register only after a successful Zulip send returns its exact account/message
  ID. Payload delivery is the admission boundary, not a separate Gateway observer.
- Require explicit normalized `allowFrom`; fetch the actor through the account's
  authenticated API and reuse `approval-auth.ts`. Ignore self/bot/inactive actors,
  removals, unsupported emoji types, and wrong account/message IDs.
- SDK `settleApprovalReaction` and owner-aware Gateway resolution arbitrate global
  first-wins across widgets, reactions and `/approve`. Local sibling claims prevent
  concurrent same-account settlement; show the actual Gateway winner.
- Revalidate current configuration, account membership/configuration/enabled state,
  explicit approvers, abort, target identity and TTL after identity lookup and again
  after lazy resolver loading, immediately before the Gateway call. Account teardown
  clears only that account, including in-flight bindings. No persistent state.

## Prompt routing and the live delivery gap

The live failure was **not missing approval metadata at the producer**. Core already
builds typed buttons plus `channelData.execApproval`. Zulip was missing the public
outbound `renderPresentation` hook: core's delivery preparation consumes shared
presentation and falls back to readable text when that hook is absent. The remaining
metadata alone did not satisfy Zulip's strict owner/control admission check. Adding a
native approval handler would introduce a second delivery owner without fixing this
boundary.

The minimal supported implementation declares `outbound.presentationCapabilities`
(`buttons: true`, `selects: false`) and implements `outbound.renderPresentation` for
validated approvals. The declaration describes adaptation; **the renderer returning a
payload** decides whether core keeps native UI instead of flattening it. The renderer
translates canonical typed approval actions into full-ID `/approve` zform commands,
stores `zulip.widgetContent`, and stamps the SDK's delivered-binding marker. Core
removes presentation afterward; the actual sender revalidates marker owner, kind,
decisions and pending state against `execApproval` before binding/seeding the returned
message ID. Command-backed controls remain supported. A prompt must contain exclusively the
exact canonical typed-action set or exclusively the exact command set; additional
commands, callbacks, links or select controls are rejected rather than preserved
alongside a valid subset. Both the original normalized `sourcePresentation` and
core-adapted controls are validated, so adaptation cannot erase a contradictory
select and launder the remaining valid subset into a binding. No text is parsed and no
approval owner is invented.

### Core trace (tagged source, fetched through `gh api`)

Both beta tags have the following source paths/line ranges:

- **Same chat:** `src/agents/embedded-agent-subscribe.handlers.tools.results.ts:505-512`
  recognizes a structured `approval-pending` tool result and passes
  `buildTypedExecApprovalPendingReplyPayload` to `onToolResult`. Pinned 2026.9.6:
  `:556-563`. This path requires the runtime to return a pending tool result;
  claude-cli blocked inside Bash cannot emit it, so use forwarding on OG.
- **Forwarding:** `src/infra/exec-approval-forwarder.ts:391-401` gates on
  `approvals.exec.enabled` and filters; `:329-367` chooses session, explicit targets
  or both and deduplicates identical destinations. `:517-537` builds pending payloads;
  `:293-320` delivers them through durable outbound delivery. The default destination
  mode is session, not implicit enablement.
- **Payload production:** `src/infra/exec-approval-forwarder.messages.ts:112-154`
  uses `approvalCapability.render.exec.buildPendingPayload` if provided, otherwise
  the typed shared builder. `src/plugin-sdk/approval-renderers.ts:39-85` creates
  controls and `channelData.execApproval` in either case. The generic forwarder is
  already rich; a channel-native capability is not required.
- **Native UI vs plain fallback:**
  `src/channels/plugins/outbound/presentation-delivery.ts:12-33,58-93` normalizes and
  adapts controls, invokes the outbound renderer, consumes presentation, then uses
  native channelData or plain fallback. The pinned npm 9.6 module
  `dist/presentation-delivery-*.mjs:332-363` has the same behavior. Pinned
  `dist/server-aux-handlers-C8HKJelB.mjs:129-144,280-320` shows the actual
  shared forwarder builder and outbound handoff. A chat-type/channel
  capability boolean named "shared interactive replies" does not select this path.
- **Independent native delivery:**
  `src/channels/plugins/native-approval-prompt.ts:10-15` detects
  `approvalCapability.native` / `.nativeRuntime`.
  Signal's `extensions/signal/src/approval-native.ts` builds forwarding-backed routing,
  a lazy native runtime and channel renderers; its runtime owns Gateway-event prompts.
  `src/infra/approval-native-delivery.ts:29-105` plans/deduplicates native destinations.
  `src/infra/exec-approval-forwarder.ts:175-216` suppresses generic fallback only when
  the adapter requests suppression **and** an active native route owns that account.
  Zulip deliberately registers neither native surface nor suppression, so enabling
  another channel's native client cannot create a second Zulip prompt. Core-owned
  same-chat/forwarding overlap is not altered by this rendering-only fix.

### OG live-test configuration

Read-only OG inspection confirmed this configuration is **already set**; keep it:

```json
{
  "approvals": { "exec": { "enabled": true, "mode": "session" } },
  "channels": { "zulip": { "allowFrom": ["user8@zlp.pubnerd.app"] } },
  "tools": { "exec": { "mode": "ask" } }
}
```

This is a merge fragment: preserve the existing Zulip URL/email/API key and all
other settings. No `channels.zulip.execApprovals`, native-client flag, or special
reaction-enable switch is needed. Installing this updated plugin build is the
remaining live-test prerequisite. `approvals.exec.mode: "targets"` with explicit
`targets` also works; `"both"` forwards to both routes, deduplicating an identical
session/explicit destination. With forwarding disabled, only runtimes that emit
structured same-chat pending results can show an approval. Arbitrary assistant text
containing `/approve` never becomes a bound prompt. On claude-cli, retain session
forwarding even though the Zulip sender now supports interactive presentation.

## Delivery, TTL and outcomes

Default reactions are **✅ (`check`) = allow-once** and **❌ (`cross_mark`) = deny**.
Configure `approvalReactions.approve` / `.deny` at root or account level using
supported Unicode or named Zulip emoji. Existing bindings keep their seeded emoji;
new deliveries use current config. Sender hints and registration share normalized
control eligibility: unsupported-only decisions and collisions do not advertise or
seed reactions; their validated zform/manual controls still bind for interception
and terminal cleanup. No allow-always reaction.

The outbound renderer keeps zform and readable fallback commands, adds reaction instructions
for explicit approvers, and registers/seeds controls against the returned message ID.
No native prompt planner is added, so forwarding is neither duplicated nor suppressed.
The monitor routes reactions without creating an agent turn and clears account state
on stop/removal using its existing lifecycle cleanup.

`createApprovalReactionTargetStore` owns process-local 24-hour TTL targets. A bounded
index of the same live binding objects enables account cleanup, command lookup and
sibling claims. Both stores are capped at 1,000 entries globally; the index refuses
admission at capacity (no active eviction) and deletes matching SDK entries on prune,
resolution and cleanup. The Gateway, not the transport TTL, enforces actual approval
expiry. Expired Gateway requests retire on `APPROVAL_NOT_FOUND`; real failures keep
bindings retryable. Terminal bindings retire before editing all sibling messages:

````
✅ Approved (allow once) by `Ian F`

ID: req-1
Command:
```
printf 'hello'
```
````

The outcome is the first line, followed only by the ID and the command already
shown in the prompt (when recognized). Reply/reaction instructions, expiry, mode,
background notes and other request metadata are removed. Local reactions use the
fetched approver display name (email fallback); zform/manual commands use their
known sender email. Remote events use `resolvedBy` when supplied; a losing local
settlement uses only a canonical channel resolver ID, never a device ID or the
losing sender. Approver names render as inert code spans (no links or mentions), IDs are escaped, and command fences are neutralized.

Other first-line examples: `` ❌ Denied by `Ian F` ``, `⌛ Expired`, `🚫 Cancelled`,
`Resolved elsewhere: allow-once` (unknown remote actor), and
`⌛ Expired or already resolved` (Gateway not-found). Allow-always decisions show
`✅ Approved (allow always)`. Deny/already-resolved outcomes show the canonical
winner, not the local selection. No additional Gateway result metadata is copied.
Core resolver IDs `approval-scope-closed`, `permission-change`, `no-approval-route`
`storage-error` and `worker-dispatch` use short cancellation/closure statuses, not person attribution.
Scope closure says the approval session ended (it can also occur without a gateway
restart). Unknown canonical `system` resolvers show `⚪ Closed by the system`
with an inert reason when supplied. Explicit approvers, known local actors and
email identities retain human attribution; unclassified IDs retain the existing
inert code-span rendering. This changes only the edited prompt, not core's
separate generic forwarding notice.

Failed cleanup cannot reactivate bindings. Seeding is best-effort. Terminal
cleanup waits for in-flight seeding before removing reactions. Cleanup API failures
may leave stale visuals, but cannot permit repeated execution.

The account monitor observes Gateway terminal events and proactively retires
controls for remote decisions, expiry and cancellation. The next local
reaction/manual command also obtains terminal truth from Gateway; TTL-pruned
targets are inert. Restart/removal clears local state without proactive edits.
Typed `/approve` remains the fallback.

## Public SDK evidence and host matrix

Compared Signal's `approval-reactions.ts`, `approval-native.ts`,
`approval-handler.runtime.ts`, `approval-reaction-routes.ts`, `approval-auth.ts` and
reaction tests via GitHub API at **v2026.9.7** and **v2026.10.1-beta.2**. Those six
files are byte-identical across these tags. Signal already registers delivered
payload targets independently of passive observation; its native adapter separately
owns messages it delivered itself. Zulip retains its existing sender and lifecycle
instead of adding native routing/delivery side effects.

Sources: [Signal beta.2 reactions](https://github.com/openclaw/openclaw/blob/v2026.10.1-beta.2/extensions/signal/src/approval-reactions.ts),
[9.7 reactions](https://github.com/openclaw/openclaw/blob/v2026.9.7/extensions/signal/src/approval-reactions.ts),
[beta.2 native adapter](https://github.com/openclaw/openclaw/blob/v2026.10.1-beta.2/extensions/signal/src/approval-handler.runtime.ts).

Actual npm-packed export maps **and runtime functions** were checked, not merely
source contracts. All required helpers exist on every audited supported host, so
no legacy observer fallback is necessary:

| Public subpath / helpers | 2026.9.3 | 2026.9.6 | beta.1 | beta.2 |
| --- | --- | --- | --- | --- |
| approval-reaction-runtime: createApprovalReactionTargetStore, readApprovalReactionTargetRecord, listApprovalReactionBindings, settleApprovalReaction, metadata/control validators | yes | yes | yes | yes |
| approval-reply-runtime: getExecApprovalReplyMetadata | yes | yes | yes | yes |
| approval-gateway-runtime: resolveApprovalOverGateway | yes | yes | yes | yes |
| lazy-runtime: createLazyRuntimeSurface | yes | yes | yes | yes |
| Reactions enabled, built index/setup import and exports audit | **yes** | **yes** | **yes** | **yes** |

No `infra-runtime` import remains. The pinned 9.6 package omits the reaction runtime
`.d.ts`; `approval-sdk.ts` declares only consumed type signatures, importing real
host implementations. Reply metadata is cross-checked when available; older command
payloads without a slug remain accepted only by strict owner/decision validators.
The SDK target store is memory-only here, so persisted-target validation is not used.

Build runs the emitted-import exports checker. Additional artifact regression:

```
npm run build
OPENCLAW_HOST_FIXTURES=/path/to/npm-extracted-hosts npm run test:hosts
```

Fixtures are `<version>/package` for all four matrix versions. The test imports the
built index/setup using each real npm host and asserts helper functions. A test-only
copy exposes the private **real core forwarder factory**, rewriting only relative
import URLs and adding an export (no production seam or host mutation). Real routing
proves disabled/session/targets/both modes and exact-target dedupe. Its output and
the actual same-chat typed builder pass through the host's real presentation-delivery
module and the plugin's actual outbound/send/client path. Wire assertions verify one
message, zform full-ID commands, two reaction POSTs and a registered binding. Running
without the renderer reproduces the stripped-presentation/unbound-prompt regression.
Actor lookup, denied-actor binding retention and account cleanup remain covered.
This verifies enabled plugin behavior, not live Gateway RPC. Scratch hosts use matching
beta `@openclaw/ai` packages with remaining dependencies resolved from the existing
pinned development tree; these are not full clean installations.

## Client evidence (source snapshots, October 8, 2026)

- **Web:** [widget subsystem](https://github.com/zulip/zulip/blob/29fbc01fa8232da1176932865d31d34085b8f39e/docs/subsystems/widgets.md)
  explicitly describes zforms/button UIs and the web widget experience;
  [zform.ts](https://github.com/zulip/zulip/blob/29fbc01fa8232da1176932865d31d34085b8f39e/web/src/zform.ts)
  implements it.
- **Desktop:** [desktop README](https://github.com/zulip/zulip-desktop/blob/1cc112def5cd4b0b3ffe15c0857258c527b4421a/README.md)
  says individual organization windows share most code with the web app. This
  supports web-renderer behavior in desktop; no specific installed build was
  tested here.
- **Flutter mobile:** [submessage.dart](https://github.com/zulip/zulip-flutter/blob/990a2bc100a2fb2c7e2b1e56cfbf42210587af02/lib/api/model/submessage.dart)
  has `WidgetType.poll`, explicitly comments out `zform`, routes unknown widget
  types to `UnsupportedWidgetData`, and returns null for unsupported widgets.
  Thus this source snapshot does not render zform; it is not an inference from
  the older documentation's broad claim that other clients lack widgets.

## Test-value audit

The named `test-value-audit` skill is absent from this worker's supplied catalog;
this manual ledger is the required gate for independent Hawk review.

| Logical contract / credible regression | Primary owner / overlap disposition |
| --- | --- |
| Owner/control parity: actual generic, exec command and typed builders; mismatched owner/decisions; terminal payload rejection | SDK-backed channel control boundary; distinct payload formats retained |
| Explicit policy and actor identity: authorized/unauthorized/API-derived email; no approvers; bot/inactive/missing email; wrong message/account/removal/self | Real auth + client serialization boundary; independent side-effect admission risks |
| Async authorization: ingress, identity lookup, lazy resolver await; revoked/disabled/removed/aborted/cleared state | Real monitor/control boundaries; new lazy-await cases cover the newly introduced await, not duplicates of identity/ingress cases |
| First-wins: duplicate events, sibling deliveries, widget/manual vs reaction orders, canonical losing result | Local claims + controlled Gateway results; does not prove core service atomicity |
| Terminal/retry: exact outcome content, not-found retirement, real-failure retry, failed-edit inertness | Settlement/control boundary; Gateway callback/terminal observer, late-delivery cache and losing-result tests cover external decisions and independent cleanup |
| Bounds/config/cleanup: emoji overrides/collisions, capped admission and TTL freeing, in-flight removal | Channel target boundary; real sender/monitor own exact delivery ID and account teardown wiring |
| Host artifact compatibility: real npm host helper functions and exports, built index/setup load, active seed/lookup/cleanup without observation | Built artifact boundary on all four hosts; replaces beta feature-disablement test; it would fail pre-rework because no observed request exists |
| Core delivery regression: actual forwarding routes, same-chat builder, native rendering vs plain fallback, one editable prompt, one disposable zform, two seeded reactions, and external terminal cleanup on all four hosts | Real core-to-built-plugin outbound boundary; replaces direct SDK-builder-only matrix evidence; without-renderer negative control fails binding on every host |
| Source-adaptation mutation: extra source select beside valid buttons is adapted to context by real core but must not produce a binding/zform | Four-host real core-to-renderer matrix owns this contract; fails on ed2520a and passes after sourcePresentation validation; no test-only production seam |
| Mixed-control mutation: valid typed approval buttons plus extra command/callback/link must not render or bind | Same renderer/control-admission boundary; reproduces Hawk MEDIUM on 701cd39 (three failures) and passes after exclusive full-set validation; no overlapping test-only seam |
| Rendered marker integrity: mismatched owner/kind/decisions/version/terminal state must remain unbound; typed actions become full-ID commands without losing text/data | Channel renderer/SDK validation boundary; focused tamper coverage independently protects the new consumed-presentation boundary; no new test-only production seam |
| Partial delivery: companion request rejected after successful original (DM and stream) | Real sender network boundary on all four hosts proves successful result, reaction seeds, bound pre-dispatch command and terminal edit without phantom widget deletion; focused sender test owns warning/exact registration arguments; fails before degradable companion handling |
| Sender fallback: zform preservation, exact returned ID, explicit approvers; unsupported-only decisions and normalized emoji collisions must not advertise/seed reactions but must bind validated fallback commands | Real sender boundary; new cases fail before shared eligibility fix and pass after; real registration retained, no test-only seam |
| Emitted import checker: absent dynamic import rejected then complete fixture accepted | Real checker CLI; fixture infra-runtime string tests generic dynamic scanning, not a production observer dependency |

Public methods are production-called by sender/monitor; binding retirement is private.
The SDK `clearForTest` seam is not used. The earlier optional reaction-request
observer was removed because its SDK export was absent on beta hosts. Terminal
observation now uses the public operator-approvals Gateway client (no competing
prompt planner); host artifact tests validate the actual import surface.
Existing manual ingress HIGH regression still passes. The new no-observation binding
fails on the old architecture. All four old artifacts fail the matrix (older hosts
do not seed unobserved targets; betas also fail the missing observer export audit).
Focused and full verification receipts are listed in the PR draft.

## Live verification limits

### Live approver changes and observer scope failures (#172, #176)

The account monitor reconciles the resolved approver set from live config every
second, independently of the 90-second Zulip long poll. It starts observation and
restoration when approvers appear, replaces the client when the set changes, and
stops it when the set becomes empty. Restoration readiness is reset on a change;
only the current observer can wake held approval controls. Account-specific
`allowFrom` uses the same account resolver as authorization. Actual approval
settlement still rechecks live authorization; the one-second observation interval
is not an authorization grace period.

Why a timer rather than a reload callback: `src/channel.ts:261-272` declares
`allowFrom` and account-specific `allowFrom` as noop reload prefixes. The pinned
public channel contract has no observer-only config-change callback. Making them
normal reload triggers would restart the whole account monitor/queue, contrary
to this fix's scope. Merely checking at poll boundaries can delay observation by
90 seconds; checking only on messages misses idle additions/removals. One unref'd
one-second timer per monitor checks the normalized set and reconnects only when
it changes. Teardown clears it. A future public config subscription could replace
the timer without changing the observer's authorization/readiness contract.

The observer invokes only `exec.approval.list` and/or `plugin.approval.list`, once
per supported kind represented in durable or existing in-memory approval bindings,
on hello/reconnect. With neither it makes no RPC requests. Terminal events are received through the SDK
client callbacks, not a separate subscription RPC. Resolution remains a separate
approval-control path; observation never resolves approvals.

The public `createOperatorApprovalsGatewayClient` helper requests exactly
`operator.approvals`, backend/operator mode and the approvals capability. On local
loopback it supplies the host's approval-runtime token and omits device identity.
There is no scope-override parameter on this helper. Plugin Gateway invocation
scope requests are a different mechanism, restricted to trusted plugins; they
are not a way for this external channel to acquire admin access (host docs:
`docs/plugins/sdk-runtime/gateway-and-nodes.md:307-311`).

#### Confirmed #176 cause on the running 2026.12.10 artifact

The failing RPC was **`system-agent.approval.list`**, not either supported list
and not the hello handshake. Four historical Zulip durable approval rows carried
`approvalKind: "system-agent"`. Restoration interpolated this unchecked persisted
kind into an RPC name before checking the record. That nonexistent method falls
through host scope classification to `operator.admin`; adding admin would only
get past authorization to an unknown method, not provide system-agent replay.

The unsafe delivery-side narrowing was
`readApprovalDeliveryMetadata as (...) => ApprovalBindingMetadata` in
`src/zulip/approval-sdk.ts` (before this fix). The local metadata parser correctly
preserves system-agent metadata from newer hosts, but the reaction binding and
resolver support only exec/plugin. The old cast could advertise/persist an
unsupported reaction binding on newer SDKs. The fix validates the kind at the
reaction-control boundary and filters unsupported historical records **before**
choosing RPCs. System-agent messages remain with core's ordinary delivery and
approval handling; they no longer acquire plugin exec/plugin reaction controls.
Historical unsupported rows are left untouched, not mistaken for resolved
approvals or allowed to block restoration of supported records.

Actual host root:
`/Users/debbie/.openclaw/git-install/releases/c0fc9e0d-6972-432b-8341-51acd52661fc/openclaw`:

- `dist/sdk-alias-COm-ccEz.mjs:7` resolves SDK aliases from the host loader;
  `dist/plugin-module-loader-cache-B1Z4IzgA.mjs:5` installs native resolution hooks.
  Neither installed Zulip generation's `node_modules` contains OpenClaw (only
  the channel and zod). A standalone Node resolve there fails; the Gateway loader
  supplies the host SDK, not a bundled 9.6 SDK.
- `dist/plugin-sdk/gateway-runtime.js:1` exports
  `dist/operator-approvals-client-D-i069th.mjs:3` and
  `dist/readiness-BlaajmI8.mjs:5`. The helper requests only
  `operator.approvals`, approvals capability, backend/operator, local
  approval-runtime token and null device identity. Readiness only waits for the
  event loop and starts the client; it issues no subscription RPC.
- `dist/core-method-policy-D0tsBA3L.mjs:9` classifies exec/plugin list RPCs as
  `operator.approvals`; there is no `system-agent.approval.list` descriptor.
- `dist/method-scopes-B2YTEkq9.mjs:9` falls back to `operator.admin` for
  unclassified methods. `dist/request-authorization-B4hrfPQY.mjs:3` returns the
  resulting missing-scope error before dispatch.
- Existing log `/Users/debbie/.openclaw/logs/openclaw-2026-12-14.log:11372-11374`
  records successful observer connect, the rejected `system-agent.approval.list`,
  then the channel error. Read-only metadata inspection confirmed the four
  system-agent rows. No live Gateway/config/database mutation was performed.

An isolated 12.10 Gateway (own state/config under `/Volumes/WorkingSpace/openclaw/tmp`,
loopback port 19876, plugins disabled) reproduced: hello grants
`["operator.approvals"]`, both supported lists succeed, and
`system-agent.approval.list` returns the exact missing-admin error. It was stopped
after verification. A separate compiled-reader probe using real host SDK aliases
accepted a system-agent binding before the guard and returns null afterward.
The stale `/opt/homebrew/lib/node_modules/openclaw` copy reports 2026.12.2 and is
not the running host; its earlier inspection alone could not diagnose this defect.

If the running host nevertheless rejects an observer RPC with a missing scope,
the channel logs one warning per missing scope per process, not an observer error
on every account start/reconnect. For #176, upgrade the Zulip plugin to a release
containing this supported-kind fix and restart its channel. For another scope
failure, the Gateway operator should inspect the failed RPC in the Gateway
request log and repair the specific plugin/host incompatibility before restarting
the channel. This is **not** a new Zulip config key or a recommendation to grant
the plugin `operator.admin`.
No unsupported alternate RPC or automatic scope elevation is attempted.

Failed restoration remains not-ready: held `/approve` controls remain owned by
the ingress journal, retry, and expire as logged no-ops after 24 hours measured
from local receipt. Empty approver sets and revoked actors remain no-ops. A failed
list is never treated as an empty list, so it cannot retire a live approval.

Regression evidence / test-value audit:

| Contract | Primary owner and regression evidence |
| --- | --- |
| Live rather than startup approvers | Monitor + real ingress journal: existing skipped-observer case now settles once, without agent dispatch; failed on main |
| Gain/remove while polling | Monitor + real journal: a held row drains on restoration and client stops after removal without another Zulip poll; failed on main |
| Removal during restoration | Public observer boundary: stop, cancelled readiness, stale hello/event/restoration suppression, re-addition and timer teardown; fake timer controls only lifecycle time, SDK client is mocked; failed on main |
| Missing scope across starts | Monitor + real journal with controlled restoration rejection: exactly one actionable warning, no repeated observer errors, no settlement or journal loss; failed on main |
| Historical unsupported kinds | Restoration boundary: system-agent/missing/other kinds cannot manufacture RPCs or block a supported exec record from restoring and settling; three fail-before cases |
| New unsupported delivery | Pinned-SDK compatibility test retains rejection; real 12.10 compiled-reader probe fails before the explicit guard and passes after. Metadata reader still preserves system-agent data; only reaction binding is restricted |

Existing 24-hour receipt-age, failure/timeout/abort retention, late-restoration
revocation, live authorization and terminal cleanup tests remain distinct owners
of their contracts. No test-only production seam was introduced; the observer is
called by the monitor and the restoration store by the observer. Mocked rejection
tests prove channel handling. The isolated 12.10 wire probe independently proves
the host's authorization behavior for supported and unclassified RPCs.

PR #182 review-cycle-one regression audit:

| Contract | Owner and evidence |
| --- | --- |
| Revocation during durable lookup | Real command/settlement path with a paused generation read: fetch live config after that read; resolver is never called after revocation. One fail-before case |
| Observer disposal during restoration | Real observer and restoration, not a mocked restore: pause record read, list RPC, claim, or terminal-generation read; dispose/clear the account; no later claims, binding repopulation, terminal edit, or durable deletion. Four fail-before cases |
| Cancellation inside durable deletion | Real DurableBindings and conditional-store adapter: cancellation while opening/observing cannot reach compare-and-apply. Two fail-before cases; the optional current-authority callback is production-used by restoration cleanup |
| Unsupported-row observability/preservation | Extend the existing kind-restoration tests instead of duplicating them; require one diagnostic and no unsupported claim/delete. Add a 20-row sanitization/bounds case. Four fail-before cases; at most eight distinct 32-character sanitized labels plus an aggregate remainder, with per-restore counts and no IDs, keys or records |
| Initial setup rejection | Public observer startup with a throwing live-config reader: rejects, removes the abort listener and leaves no timer. One fail-before case |
| Reconciliation of existing bindings | Real restoration rechecks fresh lists even when the binding is already in memory, including a memory-only binding without a durable row. Resolved/expired prompts finalize without another resolution or duplicate claim. Three fail-before cases |
| Gateway reconnect recovery | Real observer/restoration handles close → SDK reconnect hello and reconnect-paused → fresh client → hello; readiness drops and a prompt resolved while disconnected finalizes. Two fail-before cases |
| Failed construction retry | Public observer starts with eight controlled bootstrap failures, then succeeds; attempts wait 1/2/4/8/16/32/60/60 seconds, stop retrying after success, and stop on disposal. One fail-before case |

All eighteen cases failed against the published `edd9210` implementation and pass
after the fixes. Existing pending-approval authorization/shutdown fixtures now
return their pending IDs from the Gateway list instead of contradicting their
registered prompts with an empty list; their original side-effect and authorization
assertions are unchanged. Existing
late-restoration, expiry, authorization and generation tests retain their separate
contracts. Restoration checks its observer signal after awaited reads and before
new claims, cleanup or binding writes; claims/deletions also carry current-write
authority into durable storage. Target registration here has no persistent
`openStore` and writes its in-memory target synchronously before returning its
promise, so there is no delayed target-store write after account clearing.

Each hello starts restoration with a fresh signal combined with the observer's
signal. Close aborts that hello's restoration and clears readiness; the SDK owns
normal socket reconnection and its next hello reconciles both durable and existing
bindings. If the SDK pauses reconnecting, the manager disposes that client and
retries with the same capped exponential backoff used for construction failures.
Desired approvers and active-connection state are separate: an unchanged approver
set cannot suppress a retry when no active attempt remains. Only one attempt is
in flight; live approver changes reset the delay, and successful restoration resets
it for the next failure. Disposal clears the reconciliation timer and cancels any
in-flight hello restoration. No admin-scope escalation or queue restart is added.

### Final review cycle: replay validity, retry and account invalidation

The in-process Gateway owns approval state. A well-formed pending list, including
`[]`, is authoritative; no corroborating response is required. A non-array or any
entry without a nonempty string ID rejects the entire restore before claims or
terminal cleanup. All represented kinds are validated before any cleanup begins.
Rejected and malformed list responses use the existing capped exponential retry
path; disposal cancels retries. Readiness becomes available through `onRestored`
after a successful retry (the initial `restorationReady` promise remains a one-shot
startup result).

Every `clearAccount()` increments the account generation. Restoration captures it
and rechecks it after async boundaries, including terminal generation lookup,
reaction seeding and cleanup, with the same authority passed to durable claims and
deletions. Clearing through account removal has the same effect without requiring
observer disposal. An invalidated restore cannot publish readiness.

Test-value audit for this diff:

| Contract / primary boundary | Evidence and credible regression |
| --- | --- |
| Malformed lists / real restore | Seven response shapes assert rejection, preserved prompt and no Zulip or durable cleanup. Prevents a malformed array being treated as resolved approvals. Two already-rejected non-arrays remain controls. |
| Authoritative empty lists / real observer + restore | Existing close and paused reconnect tests explicitly retain `[]` finalization; no resolver call. These two controls distinguish malformed data from authoritative absence. |
| Restore retry / public observer + real restore | Rejected and malformed first responses recover on the next backoff tick, publish readiness and retain the pending prompt. Disposal control proves no later request. Existing construction tests own the complete capped-delay sequence. |
| Account invalidation / real restore + removal entry point | Pauses records, list, claim and terminal lookup; clears without stopping observer and asserts no later claim, repopulation, edit, deletion or readiness. Fifth case uses `clearZulipAccountMonitorCaches(accountId, true)`. |

Against `d1790a0`, these focused contracts yield 12 failures and five passing
controls; all 17 pass after the fix. Fault-injected SDK/network collaborators prove
the plugin's handling of those outcomes, not real-host atomicity or transport
behavior. `restore()` has one production caller (observer hello); its new `false`
cancellation result suppresses readiness there. No public config or SDK seam is
added; the monitor removal entry point and durable authority APIs are unchanged.

The construction-backoff test also replaces auto-advancing `vi.waitFor` calls with
explicit attempt-completion promises. It asserts exact attempt timestamps for
1/2/4/8/16/32/60/60-second delays, including no early attempt. This preserves the
contract while removing fake-clock advancement during asynchronous completion.
CI run 49370583974 supplied the Node 24.16.0 fail-before (`expected 6 to be 5`);
the revised test passes 20 consecutive local runs on Node 26.13.1. Node 24 is not
installed locally, so verification on that runtime remains a CI proof gap.

No push, PR publication, package installation, live config edit, live gateway restart or live
approval was performed by this worker. OG logs were read over SSH; live tests
reported by Debbie provided the immutable-widget and stream-mention failures. Debbie owns publication and live-client verification. Check
web/desktop widgets, mobile reactions, external winning decisions, TTL/not-found,
message-edit permissions and account teardown on a test Gateway before release.

## Terminal outcomes and Zulip widgets

Zulip refuses content edits on widget messages (`Widgets cannot be edited.`).
Validated approval delivery therefore sends an editable canonical prompt with
reactions, followed by a separate disposable zform message. Resolution edits
the original prompt, deletes the companion zform, and removes the bot's seeded
reactions (other users' reactions are not removed). An operator-approvals Gateway
client observes terminal events, including CLI/Control UI resolution, expiry and
cancellation;
it is stopped with the account monitor. Core may additionally post its normal
resolution message. API cleanup failures are logged and never reactivate a binding.
The bot requires Zulip permissions to edit its messages and delete its zforms.
If companion delivery fails after the original prompt succeeds, the sender logs
the failure, registers the original without a widget ID, and returns its successful
delivery. Reactions and manual fallback stay bound without duplicate-prompt retry.

Stream zform replies prepend a bot mention. Approval ingress removes only a
leading identity-qualified mention of the connected bot (numeric ID or email),
including silent mentions, before resolving a validated approval ahead of agent
dispatch. Other mentions and display-name-only mentions are not stripped.

## Live defect regression receipt

On `caeaecc`, the current regression files produced 22 failures (234 passed):
identity-qualified bot mentions were not intercepted, external terminal updates
had no production owner, and the sender attached immutable widgets to prompts.
The monitor case uses the exact live zform content in stream ingress with bot ID
13; it asserts settlement occurs without agent dispatch and rechecks revocation,
disablement, removal and abort. The four-host matrix models immutable widgets,
asserts two distinct delivery IDs, and verifies prompt edit/zform deletion/reaction
removal on external resolution. This replaces—not duplicates—the prior single
widget prompt assertion, which encoded Zulip behavior incorrectly.
