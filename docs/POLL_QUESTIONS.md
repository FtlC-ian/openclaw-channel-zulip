# Phase 1 native poll questions

## Structural constraints (before implementation)

- Gateway `questionGatewayRuntime.resolveOption` owns question/session settlement;
  channel bindings only select canonical values and authorize the original sender.
- Existing zform lifecycle and optional durability remain unchanged. Poll bindings
  are memory-only and must never enter zform recovery/deletion/replacement paths.
- Zulip 13.4 creates polls from `/poll` content, not `widget_content`.
  `zerver/lib/widget.py` strips an initial list marker from each option;
  `web/src/poll_data.ts` assigns initial keys `canned,N` in input order and
  suppresses duplicate labels. Display normalization must preserve that mapping.
- `zerver/actions/submessage.py` sets the event envelope `sender_id` from the
  authenticated API user. JSON content is untrusted and cannot supply identity.
  Resolve envelope IDs through the existing user API before comparing identities.
- A bound source message must still belong to the actual sent conversation;
  terminal polls remain visible via author-only question submessages.
- Queue registration fingerprints include sorted event types. Adding submessage
  replaces an old queue once; ordered-prefix acknowledgement, ingress storage and
  broker admission must not change.
- Default remains zform. No approval, deployment, credential or version changes.

Upstream references use the release tag `13.4` in
https://github.com/zulip/zulip/tree/13.4 (files named above).

## Implemented decisions

- `questions.widget` is optional at channel/account scope. Absent configuration
  selects zform in the production preparation method. No dual widget delivery.
- Each poll option is prefixed `(N) ` after whitespace normalization. This prevents
  Zulip's initial `-`/`*` stripping and duplicate-label suppression without changing
  canonical values or indices, even if two presentation labels normalize equally.
- `readVote` translates only authenticated, source-checked poll events into an
  opaque question control. The monitor passes it through the **same** live
  stream, DM, pairing, group and command authorization path as zform, not a second
  policy implementation. The source message is not treated as a fresh user turn;
  stale votes produce no feedback messages or ordinary agent dispatch.
- Local resolving/terminal state and the Gateway settlement API jointly enforce
  first-wins. Typed fallback rechecks the poll lock after its awaited boundary.
  Poll finalizers never enter the durable zform replacement/deletion branch.
- Lookup failures leave the event unresolved in the ordered-prefix ledger;
  retries cannot acknowledge through a failed lookup. Poll votes do not consume
  ingress journal capacity or claim reaction continuations. Poll recovery is
  explicitly out of Phase 1 scope.

### Supported API and older servers

Zulip 13.4's OpenAPI `components.schemas.Event_types` explicitly says unsupported
event types are ignored. `submessage` is already handled in the 2.1.0 release's
`zerver/lib/events.py`; its `zerver/views/events_register.py` accepts a list of
strings, and `zerver/lib/widget.py` already implements `/poll` and list stripping.
No new `client_capabilities` flag, feature-level requirement, retry without the
event type, or guessed version threshold is introduced. A server that does not
emit the event cannot settle taps through this plugin; typed fallback and the
zform default remain available. These are source/API findings, not live testing
of every old server or client. Poll editing uses `POST /submessage` with
`message_id`, `msg_type=widget`, and JSON `{type:"question", question:...}`; the
13.4 validator permits question changes only by the original message author.

The pinned OpenClaw 2026.9.6 `gateway-question` prompt builder only emits canonical
`askUser.optionValues` for one non-secret, non-multi-select question with 2–4 unique
values. Its question resolver independently rejects multi-select/secret records.
The channel reuses this metadata contract, not a new multi-choice poll protocol.

## Test-value gate (manual; skill unavailable)

`skills_read(name="test-value-audit")` returned unavailable for this agent after
skill search. The following is the explicit manual gate, not a claim that the
installed skill ran. Test names below group generated cases by logical contract.

| Contract / credible regression | Primary owner and overlap disposition | Fail/pass evidence |
| --- | --- | --- |
| Config/manifest selects one widget, leaves zform default; unsupported `both` accepted or generated schema stale | `config-schema.test.ts`, generated-manifest check; outbound monitor cases own actual selection, not another schema copy | Allowed/rejected channel+account parses and manifest equality; initial integration failed all seven poll cases when its harness configured the wrong account, corrected to exercise effective production config |
| `/poll` wire content and canonical index/label mapping; widget_content sent accidentally, list stripping or dedup shifts choices | Actual `sendMessageZulip` → monitor poll cases own delivery body and exactly one question; `question-poll.test.ts` owns lossy-label normalization. Existing zform/send tests retain non-poll and multi-selection behavior | Integration asserts absence of widget_content and exact content; canonical-order duplicate/newline/list-marker fixture passes; initial seven wire-format failures recorded |
| Authenticated identity, account/realm/bot/source isolation and current policy; payload impersonation or revoked permission answers | Real outbound-to-monitor poll matrix owns stream/DM/pairing/group/command policy. Store HTTP-boundary fixtures independently own forged content, wrong account/message/realm/bot, moved topic/stream and group-DM rejection | A temporary production bypass of inbound policy made all five revoked/disabled cases fail; restored implementation passes. Isolation fixtures assert no settlement or terminal edits, transport scope also no fetch |
| Only `vote:1` on canned keys; added keys or toggles resolve | Store HTTP-boundary cases, not monitor duplication | Temporarily accepting user keys and arbitrary vote values failed user-key/unvote/zero/string cases; restored strict parser passes, and subsequent valid vote proves invalid inputs did not consume binding |
| First-wins and typed fallback; concurrent taps or text cause double settlement | `question-poll.test.ts` concurrent votes/typed/mixed cases own local races; monitor duplicate events own end-to-end suppression. Text/list cases retain distinct parsing seams | Removing post-await poll resolving check failed concurrent typed case; restored code passes. Exact canonical option and Gateway question ID asserted; no second terminal edit |
| In-place answer, expiry and external finalization; deleting a poll or accepting terminal votes | Store real-client HTTP seam owns permitted terminal writes, timer and no unexpected requests; monitor owns actual sender name and no replacements/deletes | Wrong expiry marker mutation failed timer case; restored exact marker passes. Terminal/expiry votes assert no resolution. Existing zform suite independently owns its deliberately different replacement lifecycle |
| Edit failure does not reverse answer; silent API-error reply lost in logs | Real client request response fault, mock only transport and Gateway settlement | Initial API error test failed because direct request did not assert `result`; fixed to validate it. Settlement remains answered, one call, logged edit failure, no re-resolution |
| Registration fingerprint and older response compatibility; reuse pre-poll queue or invent feature negotiation | Client request-body/fingerprint tests own wire contract; REAL-storage monitor case owns queue replacement and ordered prefix | Actual old fingerprint replaced once. API reply without feature-level accepted without a new flag. Removing unresolved-state guard failed real-storage prefix case; restored cursors exactly `[0,1,9]`, no ingress rows/dispatch |
| #148 storage safety and zform/approval compatibility | Existing real SDK SQLite/broker tests and zform/approval suites remain primary; no copied storage or approval test implementation | Full suites retained, including live/resumed 100+200, 800-event checkpoint horizon, concurrent Full, shutdown and reaction admission tests; see implementation receipt for final command results |

No new test-only production seam: `pollContent` is consumed by `send.ts`,
`readVote` by `monitor.ts`, and terminal edits by actual settlement/finalization
and the expiry timer. Existing public type names and zform preparation shape
remain compatible. Searches covered preparation/register/intercept callers,
configuration/type/schema/manifest references, and dynamic SDK imports. No SDK,
broker, journal, checkpoint format or external harness change was needed.
Transport doubles establish plugin handling, **not** Zulip server implementation.
Gateway doubles establish canonical resolution requests, **not** real session
resumption. Upstream source establishes protocol expectations; live web/mobile
taps, visible terminal states and correct-session continuation remain parent-owned
smoke gates before any default flip. No deployment/install is implied.

### Verification receipt (implementation)

- Focused: seven files, 513 tests passed (poll, zform, monitor, schema, client,
  send and checkpoint). Full `npm test`: 42 Vitest files / 1,212 tests and all
  15 default Node script tests passed. Build/TypeScript, generated manifest,
  SDK named exports and `git diff --check` passed. SDK audit: 36 specifiers on
  the pinned 2026.9.6 tree. Pack dry-run includes this document; version unchanged.
- Optional `test:hosts` was additionally attempted using the existing offline
  `/Volumes/WorkingSpace/openclaw/tmp/z18-hosts` fixtures: two pass, three fail.
  The **unchanged base `6430bae1cefef52e44e2935479be6bc12e06de0c`**, independently
  archived/built with copied compatible dependencies, reproduces the same matrix:
  2026.9.6 cannot resolve `@openclaw/ai/internal/shared`; 2026.10.3 lacks fixture
  dependencies including `semver`, `typebox`, `tslog`; 2026.10.5-beta.4's AI
  fixture does not export `inspectTlsCertificateError`. Both 10.1 beta fixtures
  pass. This optional matrix is **not green**; no fixture/dependency repair,
  install, policy override, or production change was made to hide those failures.
  A maintainer must provide complete compatible offline fixtures to close it.
- Logs and the exact frozen implementation SHA are recorded in the external
  handoff receipt `zulip149-implementation-receipt.md` in the task scratch root.
