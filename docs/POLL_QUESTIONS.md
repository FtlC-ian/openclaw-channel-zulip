# Phase 1 native poll questions

### Small-bug verification receipt (#161 / #157 / #165 / #159)

Base `d7b2711482338cedf8c6ebe4af85263ac276daac`, new regressions with unchanged
production and the original pump helper: **12 failed, 3 passed, 437 skipped**
(exit 1). #161's fresh/resumed/replacement cases reported false before polling;
#157 rejected after its final timer made the predicate true; #165's six unsafe
cases passed through despite the actual SDK parser selecting a declared option;
#159 sent all twenty queued retry headings instead of only the latest pending
heading. The three ordinary-text parser cases already passed. Fixed focused
run: **15 passed, 437 skipped**. Logs in task TMPDIR:
`zulip-bugs-a-base-red.log`, `zulip-bugs-a-regressions-green.log`.

Full verification: **42 Vitest files / 1,360 tests**, **15 Node script tests**,
TypeScript/build, manifest consistency, **36 public SDK specifiers**, and
`git diff --check` passed. Logs: `zulip-bugs-a-full.log` and
`zulip-bugs-a-build.log`. All commands used
`TMPDIR=/Volumes/WorkingSpace/openclaw/tmp`; dependencies were a `cp -cR` copy
from the assigned #168 worktree. No installs, pushes, comments or reviewer
requests. `test-value-audit` was not available in skill search; the manual
ownership ledgers here record contracts, overlap, production callers and gaps.

#161 is owned by monitor queue registration/resume/replacement and successful
poll response status patches; existing error/backoff/disconnect code is
unchanged. #157 is test-only: its fake-clock boundary case checks the actual
shared pump helper with a final timer advance, not a copied implementation.
No approval/reaction replay code changed. Independent review and live smoke
remain parent-owned.

## Bounded heading edits (#159)

Poll edits retain one bounded HTTP operation in flight and one latest pending
heading. Repeated failed settlements replace that pending heading rather than
extending a promise chain; a terminal update replaces any pending retry guidance.
Existing terminal/resolving guards in finalization, expiry and failed settlement
prevent later nonterminal updates. The drain clears its running marker in the
same continuation that observes an empty pending slot. Settlement still does
not await edits, and the existing 10-second edit deadline/logging is unchanged.

Regression ownership: public vote → failed/accepted settlement → actual HTTP
edit requests. Twenty failed submissions against a blocked edit produce only
one subsequent retry or terminal edit, with concurrency capped at one. The
retry case then proves a new terminal edit can drain after the queue becomes
idle; the terminal case proves late finalization cannot enqueue retry/Cancelled
after Answered. Existing completion/deadline ordering fixtures independently
retain timeout and final visible heading coverage. No helper-only test seam or
new lifecycle/public API is introduced; production update callers are the
existing timer, settlement and finalizer paths.

## Typed-choice pass-through guard (#165)

Structural boundary: the monitor supplies normalized `bodyText` to core, which
owns the session's pending question. Local choices still use original raw text
and HTML; the reinterpretation guard uses that exact core-bound text, including
onchar prefix and mention removal. The public question SDK has no pending-question
reader. The store checks bindings for the same authorized sender, account and
conversation only while core may still own the question: an open, unexpired
binding, or one closed locally by expiry/refused settlement without core
finalization. A separate in-memory `coreFinalized` flag records every Gateway
finalizer callback, successful settlement and already-terminal settlement, even
when the binding was already closed locally. Core-finalized bindings never add
reinterpretation holds. The established stale-selection path remains separate:
a sole exact canonical label or valid numeric selection of a finished question
with nothing active receives the stale notice; multiple terminal matches pass
through. Explicit stale controls remain consumed.

A bare in-range integer or canonical option text that would otherwise pass
through is held with rephrase/number/tap guidance, not submitted to a possibly
different question. Each binding emits at most one such notice every 60 seconds;
later unsafe replies remain held silently, without a timer or extra map. Ordinary
prose, `10 minutes` (unless itself a declared choice), display-only collisions and
bullet lists still pass through, as does all ordinary text with no bindings.
A unique valid local selection retains its existing path. Local expiry alone
does not prove core has settled: core's timeout can exceed the plugin's local
TTL. Locally expired bindings may therefore hold replies until core finalizes
or the existing 24-hour terminal retention prunes the binding. The retention
timer removes it without requiring a new registration; registration pruning
can also remove expired bindings. Neither retention nor local expiry proves
core has settled. External expiry/finalize releases reinterpretation holds,
while the separate stale-selection rules above still apply.

Read-only inspection of installed core's
`gateway-question-DkyPO7Kh.mjs:9` confirms integer-index precedence followed by
exact option values and eligible case-insensitive labels. The pinned SDK's
`gateway-question-D6Akq99v.mjs:245` likewise checks indices then labels. The
regression imports the actual pinned bundle's `buildAgentHarnessUserInputAnswers`
export (not a copied parser), demonstrating both declared-choice reinterpretation
and unchanged ordinary Other text. Production does not import private bundles.

Test-value ledger: store `recognizes`/`intercept` owns six unsafe combinations
(multiple polls, out-of-range HTML, locally expired number, rejected zform plus
live display collision, locally expired out-of-range HTML and locally expired
index disagreement). The real pinned-parser assertions remain. Three real-parser
ordinary-text cases independently preserve the #163/#168 contract. Existing
external-expiry fixtures release poll text; settled duplicates preserve the
stale-selection path for poll and zform. Local-expiry/refused-settlement cases separately prove that a subsequent
core finalizer releases the hold. No-binding cases retain the empty-store rule.
The monitor ingress boundary owns normalized `> 2` onchar protection and actual
notice sends at 0, 59,999 and 60,000 ms; a bare `2` variant independently catches
the cooldown regression without the normalization bug masking it. Existing
monitor expiry fixtures own actual ordinary dispatch, not just recognition.

Cycle 2 fail-before against unchanged production at `825eefeb6757442015a02a5c404092cfb5803e78`:
**6 failed, 3 passed, 445 skipped** (2 files; exit 1). Core-finalized canonical
ambiguity and bare numbers were still held; two external-expiry ingress cases
never built context; onchar `> 2` built context unexpectedly; bare `2` sent two
notices instead of one inside the cooldown. Log: task TMPDIR
`zulip170-cycle2-red.log`. Final full verification: **42 Vitest files / 1,368
tests passed**, **15 script tests passed**, build/TypeScript, manifest and
**36 SDK specifiers** passed; `git diff --check` passed. Logs:
`zulip170-cycle2-full.log`, `zulip170-cycle2-build.log` under
`/Volumes/WorkingSpace/openclaw/tmp`, used as `TMPDIR` throughout.

`test-value-audit` search/read was attempted but the skill remains unavailable;
the ownership ledger above is the manual gate. Production caller/reference
searches covered message/result types, `recognizes`/`intercept`, send registration,
restore, finalizer, local expiry and both settlement paths. Optional `coreText`
and `suppressFeedback` are consumed by the production monitor; there is no new
test-only seam, dependency, durable schema or approval change. No #161, #157 or
#159 production behavior changed. SDK doubles prove plugin settlement requests;
the imported parser proves real core reinterpretation, not live settlement.
Independent review and live Zulip/Gateway smoke remain parent-owned. No push,
external comment or reviewer request was made in this local-only cycle.

### Cycle 3 stale handling and declined-control admission

Fallback matching again includes core-finalized bindings, exactly as before
cycle 2; only `coreCouldSelect` excludes them. The two zform stale-selection
tests are restored to their `d7b2711` assertions, as is the overlapping poll
answered-duplicate assertion. When question interception declines after durable
admission, monitor reruns ordinary mention/onchar gates without the question
exemption and computes dispatch mention metadata from ordinary controls only.
Actual ordinary control-command exemptions are preserved.

Test-value ledger for this cycle:

| Contract / credible regression | Primary owner and overlap disposition | Evidence |
| --- | --- | --- |
| Finished duplicate selections stay stale; multiple terminal matches pass through | Restored zform store fixtures own fallback semantics; restored poll fixture independently covers successful native-vote settlement before a typed duplicate | Both zform fixtures fail against `89dbaf8` production, then pass |
| Finalization during admission cannot leak a question-only gate exemption into dispatch | Monitor ingress fixture uses real store registration/finalizer and durable queue admission; mention and onchar variants prove distinct gates, declined interception, no SDK settlement and no context/dispatch | Both variants fail before fix with one unexpected context call each, then pass |
| Local expiry may hold until the existing terminal-retention timer removes the binding | Poll store fake-clock fixture proves hold through 24 h minus 1 ms, release at 24 h, and no settlement, without clearing or registering another binding | Passes unchanged production and final code; existing core-finalizer fixture separately owns early release |

Fail-before against `89dbaf8c86aa3f6b1dbfcdc299f6c6551d40df6d`:
**4 failed, 1 passed, 528 skipped** across 3 files (exit 1). Two stale fixtures
received unrecognized instead of stale/recognized; both monitor variants built
context once instead of dropping. The passing case is the retention proof.
Log: `/Volumes/WorkingSpace/openclaw/tmp/zulip170-cycle3-red.log`.
Final verification: **42 Vitest files / 1,373 tests passed**, **15 script tests
passed**, build/TypeScript, manifest and **36 SDK specifiers** passed;
`git diff --check` passed. Logs: `zulip170-cycle3-full.log` and
`zulip170-cycle3-build.log` in that same TMPDIR.

Production reference checks confirm monitor is the caller of
`recognizes`/`intercept`; registration, finalization and retention reuse existing
store APIs. No new test-only seam, public API, schema or dependency was added.
The `test-value-audit` skill search and exact read were attempted; the skill is
unavailable to this agent, so this ledger records the manual gate. SDK mocks
prove plugin requests/handling, not live core or network settlement. No live
Zulip smoke, push, external comment or reviewer request was performed.

### Cycle 2 supplemental whitespace finding

`coreCouldSelect` now trims canonical option values before case-folding, matching
the existing local-choice comparisons and durable option hashes. The remaining
canonical comparisons in `resolveFallbackOption`, binding validation, button
mapping and durable hashing already use `trim().toLowerCase()`; displayed poll
options are already whitespace-normalized by poll rendering. No second raw
canonical comparison was found in the hold logic.

Exact SDK evidence matters here: pinned 2026.9.6
`gateway-question-D6Akq99v.mjs:245-253` trims the **reply**, gives numeric indices
precedence, then compares labels case-insensitively **without trimming labels in
that function**. Model-authored labels are trimmed earlier by
`ask-user-tool-normalization-2WsyzPxb.mjs:20`. If raw padded labels reach the
parser with Other enabled, it returns the trimmed reply; the real Gateway
`question-manager-qGFSWUta.mjs:251-255` then compares both label and reply trimmed
and returns the original canonical label. Thus a raw padded label can still be
selected downstream, even though the parser alone treated it as Other text.
Installed 2026.12.8 has the same reply trimming/index-first/label case-folding
behavior in `gateway-question-DkyPO7Kh.mjs:9`, plus exact option-value matching
and label eligibility restrictions for Other with explicit values. Its
`question-manager-DrmUh1ux.mjs:3` likewise trims ordinary labels/replies during
canonicalization. The guard deliberately covers that downstream selection, not
just the parser's label comparison; it does not alter settlement values.

Manual test-value gate (audit skill read again returned unavailable): the store
entry-point regression owns leading- and trailing-whitespace canonical values
after local expiry, where local matching no longer intercepts. It imports the
real pinned parser **and** QuestionManager, asserting trimmed parser output and
the manager's public request/resolve result containing the original padded
canonical label, then proves the plugin holds that same reply without a Gateway
write. This is distinct from the existing unpadded real-parser cases and uses no
copied normalization or new production seam. It proves real SDK interpretation
and plugin handling, not live Gateway transport/session resumption.

Fail-before on unchanged production at `fb91fc0d54fef479fdaacc904054184209d6f709`:
**2 failed / 137 skipped** (1 file, exit 1); both SDK pipelines selected the
padded choice, but plugin recognition returned false. Log:
`zulip170-cycle2-whitespace-red.log`. Final verification: **42 Vitest files /
1,370 tests passed**, **15 script tests passed**, build/TypeScript, manifest,
**36 SDK specifiers**, and `git diff --check` passed. Logs:
`zulip170-cycle2-whitespace-{full,build}.log` in task TMPDIR. This is an additional
local commit on top of `fb91fc0`, not a history rewrite; no push, external
comment or reviewer request.

## Clean typed answers and mobile hint (#168)

Structural constraints: the monitor owns context enrichment; Gateway/core owns
plain-text answer claims and settlement. The plugin must not claim arbitrary
custom text itself, infer success from inbound text, or import private core state.
Poll and zform share the same account/conversation binding store. Authorization,
control interception, media delivery, and zform rendering/lifecycle are unchanged.

- Before history lookup, the monitor checks for a nonterminal, unexpired local
  question binding in the same account/conversation. While one exists, it skips
  history lookup and explicitly sets the agent-facing body to the user's text,
  without attachment-skip notes. The envelope still carries transport metadata
  and attachment diagnostics; raw/command text and media remain unchanged.
  The check deliberately covers the conversation, not just the bound sender:
  core remains the authority on whether this incoming user can answer.
  Without an open binding, normal history enrichment remains unchanged.
- Poll headings use the structured same-question `intent: "custom-input"`
  eligibility used for Add option, never prose guidance. Eligible headings append
  ` (tap one, or reply with your own answer)` only if the entire normalized
  heading plus hint fits 512 UTF-16 units. Otherwise the hint is omitted; a
  heading itself longer than 512 units is capped with an ellipsis. Zform gets no
  hint or heading change.
- Core-finalized poll headings preserve the supplied status string. A full
  `Answered: BBQ by Alice` status is retained, but `Answered` is not expanded by
  guessing from a previously received message. Both pinned 2026.9.6 and installed
  core expose only `finalize(statusLine: string)` in the public
  `plugin-sdk/question-gateway-runtime` contract. Neither exposes a pending-state
  reader or a terminal answer/answerer reader. Consequently a custom typed
  answer settled by core still displays `Answered`; enriching it requires an
  upstream SDK change. Restart-lost polls, expired bindings, and non-widget
  questions cannot be detected by this local binding signal.

### Read-only installed-core evidence

Paths below are relative to `/opt/homebrew/lib/node_modules/openclaw/dist`;
bundles are minified, so several functions share a physical line.

| Source | Observation |
| --- | --- |
| `attempt-CFO0f1xO.mjs:31` | `claimEmbeddedPendingUserInputAnswer` forwards its prompt text as `text` to `claimPendingAgentQuestionAnswer`; image-bearing inputs and disallowed/non-user claims are excluded. |
| `gateway-question-DkyPO7Kh.mjs:11` | The shared claim builds user-input answers from `e.text`, then calls `question.resolve` with `resolvedBy: plain-text`. |
| `acp-channel-question-input-B0q5490A.mjs:3` | Bound ACP question claims use `ctx.agentText.trim()` and exclude inline images/inbound media. |
| `dispatch-acp-De6pkycA.mjs:24` | ACP dispatch passes `ctx.agentText.trim()` to `claimPreparedPendingAgentQuestionAnswer`; inline/extracted images and inbound media-understanding inputs exclude the claim. |
| `agent-runner-run-DoNSIXeS.mjs:144` | The ordinary reply question-input path excludes `images` and `media` before claiming. |
| `prompt-image-input-CcI896nK.mjs:3` | Embedded image detection includes supplied images, image order and persisted/current image media facts. This is specifically an image guard, not a blanket exclusion for every non-image attachment. |
| `question-channel-runtime-CC_cWnzR.mjs:3` | Terminal formatter maps only declared option values to labels, drops unmatched custom values, returns bare `Answered` when none match, and passes only that string to the finalizer; no answerer is included. |

### Verification / test-value ledger

Baseline: main HEAD `5d3f69edc67146bf5f163b02ad6cf40792f3017a` (#163/#164 merged).
New tests with unchanged production: **7 failed, 4 passed, 426 skipped**
(`$TMPDIR/zulip168-red.log`). The four poll/zform clean-body cases received
`Bbq\n\nUntrusted quoted Zulip topic history...` instead of `Bbq`; custom hint
and exact-fit heading cases lacked the hint; oversized heading was uncapped.
The fixed-choice, no-room and two terminal-string cases already passed. Part 3
has no fail-before behavior change: preserving the supplied string is the
supported fallback, not a fabricated fix for missing SDK data.

Final verification: **42 Vitest files / 1,345 tests passed**, **15 script tests
passed**, `npm run build` passed (TypeScript, manifest check and 36 public SDK
source/built specifiers against 2026.9.6), and `git diff --check` passed. Logs:
`$TMPDIR/zulip168-full.log` and `$TMPDIR/zulip168-build.log`. Dependencies were a
`cp -cR` copy from the #164 worktree; no install was performed.

| Contract / credible regression | Primary owner and overlap disposition |
| --- | --- |
| Poll and zform typed text must not acquire history or skipped-attachment notes | Monitor public inbound → buildContext → dispatch; four cases cover both widgets with/without failed attachment download. Existing no-open-question always/on-demand tests independently retain ordinary enrichment. No helper-only claims. |
| Custom hint uses structured eligibility, normalization and whole-heading cap | Store preparation wire output owns fixed/custom, exact 512-unit fit, one-unit overflow and oversized prompt. Existing send/monitor transport assertions updated to expected hint only where eligible, preserving their independent transport/access coverage. |
| Finalizer must retain available status without inventing typed value/answerer | Registered SDK callback → actual outbound poll edit, with bare and detailed status. Mocked callback proves plugin handling only, not core delivery; installed source evidence establishes the missing SDK information. |

`hasOpenQuestion` has a production caller in the monitor; it is not an exported
test seam. Existing store exports and finalizer signature stay compatible.
Searches of production/tests/docs found no other poll-heading builders requiring
changes. No core files, queue/broker code, dependencies or private SDK consumers
were changed. Live mobile rendering remains unverified. The requested
`test-value-audit` skill was not available in the skill search; this ledger records
the contract ownership, regression evidence and proof gaps explicitly.

## Add-option answers and displayed-text replies (#149 / #162 / #164)

Structural constraints: poll bindings remain memory-only; new options cannot mutate
canonical `optionValues` or zform behavior. Source/user lookups keep their existing
deadline and error classification. Eligible additions and votes enter the monitor's
existing authorization path before settlement; neither dispatches an ordinary user
turn. The ordered submessage loop awaits interception before the next event.
No queue acknowledgement, ingress, broker, dependency or core API changes.

- Added options are eligible only when the presentation includes a structured
  question button for the same question ID with `intent: "custom-input"` (core's
  Other button). Reply guidance is not an eligibility signal. An authenticated
  expected sender's `new_option` records `<sender_id>,<idx>` on that live,
  account/realm/conversation/source-checked poll and immediately submits that text
  as their answer, with no vote needed. That same sender's `vote:1` on the recorded
  key remains a fallback when the addition did not settle. A later vote after
  settlement is a no-op. Options authored by somebody else
  remain ignored even when the expected sender votes: accepting third-party text
  would lose the requested provenance of a personally authored Other answer.
- Each binding retains at most 64 added options, each at most 4,096 UTF-16 code
  units. Empty/whitespace-only and oversized options are ignored, not silently
  truncated into different answers. Duplicate keys retain their original text.
  The map is cleared on terminal transition or removal. Answers preserve the
  authored text, trimmed. Headings normalize whitespace and are capped at 512
  UTF-16 code units including `Answered: ` and ` by <name>` (name capped at 100).
  Canned and user-authored punctuation is preserved: Zulip 13.4's
  [`render_question`](https://github.com/zulip/zulip/blob/13.4/web/src/poll_widget.ts#L108-L121)
  inserts it with `.text(question)`, so Markdown, HTML and mentions are literal.
- Unvotes never answer. Additions and added votes use the same resolving,
  terminal, deadline and late-authorizer handling as canned votes. A permanent
  Gateway invalid-answer or `question.resolve` schema rejection consumes the
  added-answer event, releases the resolving lock and logs a warning without
  editing the heading. Transient failures still defer the queue prefix and retry. Internal
  added-option controls require monitor vote provenance and cannot be typed to
  bypass it. Gateway settlement remains the cross-surface first-answer arbiter.
- Whole-text matches are checked case-insensitively across canonical labels and
  actual capped display text (`label: description`) before numeric parsing, so
  labels such as `2 weeks` are not mistaken for indices. Otherwise a numbered
  poll reply selects only an index from 1 to N, with no following text or text
  matching that same option. Mismatches and out-of-range numbers pass through
  as ordinary text (Other when permitted, otherwise normal agent handling).
  Display-only ambiguity also passes through, with or without Other, and does
  not count as a match/conflict against another open question. Multiple real
  poll matches select nothing and pass through. If the reply also
  matches a canonical label, it must be numbered or rephrased: core would
  otherwise resolve that label as a declared option, even with Other enabled.
  The same protection applies when ordered-list HTML carries an index that
  disagrees with the canonical label in plain text. Malformed presentation
  option blocks retain the label-only fallback. Zform has the identical
  digit-leading-label bug and shares only the trivial whole-text-first fix;
  its existing numbered/list rejection and cross-question behavior remain.

### #164 verification and test-value ledger

The production change is limited to `readVote`: retained, authenticated additions
now return the same internal added-answer control as the vote fallback. A
`new_option` payload cannot select a canned answer via a forged `key`. Monitor
policy checks and interception's resolving/terminal guards remain the owners of
authorization and first-wins settlement. No API, dependency or test-only production
seam was added; production callers and `questionVote` provenance were searched.

`test-value-audit` was searched and explicitly requested but is unavailable to
this agent. Manual contract gate (not independent review):

| Contract / credible regression | Primary owner and overlap disposition |
| --- | --- |
| Authorized add answers without a vote; forged fields cannot change its text or identity | Store public readVote → intercept tests assert actual Gateway arguments and heading; existing immediate-answer fixture replaces the obsolete two-step expectation. |
| Current inbound permissions apply to the add, not only to a later vote | Existing real outbound-to-monitor stream/DM/pairing/group/command matrix now delivers only the add for poll-added cases; no duplicate policy matrix. |
| First answer wins, including add/vote duplication | Store in-flight add versus canned/typed races in both orders, plus back-to-back add/vote and post-terminal vote; one Gateway write asserted. These prove local coordination, not live core concurrency. |
| Wrong sender, missing Other, expired/terminal poll and wrong scope cannot answer | Existing store negative cases retained/adapted with subsequent valid answers where applicable; missing-Other and terminal-add cases are explicit. |
| Permanent add rejection cannot stall acknowledgements; transient add failure must replay | Existing real-storage checkpoint fixture removes the fallback vote for permanent cases: rejected BBQ then canned Two, cursor `[0,9]`; transient cursor changes to `[0,1,9]`, retrying the unresolved add. No ingress or ordinary dispatch permitted. |
| Retention bounds, original text, terminal cleanup, headings and vote fallback remain intact | Existing store fixtures read additions without interception to retain text, then exercise the original vote path; no replacement retention harness or production seam. Long added text now verifies immediate settlement and the same bounded literal heading. |

Fail-before used unchanged production at
`a9391ffc46530740c95ca482bf0b4dbb835e2ef9`: **2 files failed; 15 failed / 411
passed (426 tests)**, exit 1. Examples: immediate add returned undefined;
allowed add-only stream/DM produced no Gateway resolution; permanent-add fixtures
retried with cursor `[0,3,9]` instead of consuming through `[0,9]`; the transient
prefix advanced past the unresolved add.
Log: `/Volumes/WorkingSpace/openclaw/tmp/zulip164-red.log`.

Final verification: **42 Vitest files / 1,334 tests**, **15/15 Node script tests**,
TypeScript/build, manifest consistency, **36 SDK specifiers**, and
`git diff --check` passed. Logs: `zulip164-{full,build}.log` in that same task
TMPDIR. Dependencies were a `cp -cR` copy of the assigned existing node_modules;
no installs, push, external comments or reviewer request. SDK/transport doubles
prove plugin requests and error handling, not live Zulip rendering or real Gateway
session resumption. Independent review and live smoke remain parent-owned.

### PR #163 final cycle: typed replies are not discarded

Structural scope: matching/recognition only; canonical option values, Gateway
settlement, sender authorization, monitor dispatch, poll lifecycle and zform
durability are unchanged. Existing uncommitted regression edits were reviewed
and retained, with recognition coverage for the sole cross-question match.
No new public or test-only seam was introduced.

Manual test-value gate: store entry-point tests own exact-label/display priority,
unmatched numbered pass-through, cross-question display collisions and recognition
agreement. Existing canonical-collision/list tests preserve the core-parser guard;
the zform regression independently demonstrates its identical numeric precedence
bug. SDK doubles prove canonical resolution requests/no write, not live Gateway
Other settlement or Zulip UI behavior. Existing monitor tests remain the owner
of ordinary dispatch. No reviewer was arranged in this final cycle.

Fail-before against unchanged production at `105facaa678ea65ad6c891797e94e150290fb921`:
**2 files failed; 14 failed / 154 passed (168 tests)**, exit 1. In particular,
`2 weeks` selected the wrong option, unmatched `(2) something unrelated` and
`10 minutes` were rejected, and display collisions blocked another question's
real match. Log: `/Volumes/WorkingSpace/openclaw/tmp/zulip163-final-red.log`.

Final verification: **42 Vitest files / 1,321 tests**, **15/15 Node script
tests**, TypeScript/build, manifest consistency, **36 SDK specifiers** and
`git diff --check` passed. Logs: `zulip163-final-{focused,full,build}.log` in
the same task TMPDIR. Existing dependencies only; no install, push, comment,
configuration change, deployment or reviewer request. Generated local Node
compile-cache metadata was relocated to task TMPDIR, not committed.

### Free-text settlement evidence (pinned OpenClaw 2026.9.6)

The SDK **does** support the existing free-text write; `customInput:true` is only
the transition that retains the question for later typing, not a settlement API.
Inspection paths below are under the checkout's `node_modules/openclaw/dist/`:

1. `normalizeAgentHarnessUserInputAnswer` in `gateway-question-D6Akq99v.mjs`
   recognizes canonical answers first and otherwise normalizes an Other answer
   to its trimmed text. The same module calls `buildAgentQuestionAnswers` and
   invokes `question.resolve`.
2. `buildAgentQuestionAnswers` in `gateway-question-dispatch-DH-pccWf.mjs` constructs
   `{answers:{[questionId]:[text]}}` for that typed path.
3. `resolveQuestionOverGateway` in `question-gateway-runtime-BkHZrpr2.mjs` forwards an explicit `optionValue`
   verbatim into exactly that same `question.resolve` answers shape, after calling
   the supplied authorizer. It does not require an explicit value to be a declared
   option. `validateAnswers` in `question-manager-qGFSWUta.mjs` trims/canonicalizes values and
   rejects unknown options only when `isOther` is false. Core remains the owner of
   that permission and first-wins settlement.
4. [`ZulipQuestionZformStore.intercept`](../src/zulip/question-zform.ts) selects the
   recorded trimmed text and uses that existing SDK writer. No invented
   `freeText`, custom RPC or ordinary-agent dispatch is used for a poll tap.

### PR #163 review cycle 2: test-value ledger

The `test-value-audit` skill is unavailable; these checks use the existing store
and real-storage monitor fixtures. No test-only production API was added.

| Contract | Primary boundary and regression evidence |
| --- | --- |
| Other eligibility; permanent and transient vote outcomes | The real-storage monitor checkpoint fixture covers missing Other, both permanent Gateway rejection shapes, and a transient settlement. Permanent cases advance directly to cursor 9; transient uses cursor 3 to replay the vote. Also checks edits, warning and no ingress or ordinary dispatch. |
| Numbered and ambiguous replies | Store recognition and interception test cross-form collisions with and without Other, mismatched numbered text, and display-only ambiguity with Other. Store tests assert no Gateway write for ambiguous input; pinned core source establishes why canonical-label collisions must not be forwarded. |
| Bound added-option retention | Store terminal fixtures inspect the existing retained map because the public vote API already ignores terminal entries regardless of retention. A standalone duplicate-key case exercises the first-write rule below the cap and complements the capacity test. |
| Literal headings | Store tests inspect the outbound submessage on both canned paths and a long added answer. Zulip source establishes literal web rendering; tests do not assert live web/mobile behavior. |
| Reference accuracy | Pinned SDK and plugin symbols were checked directly; symbol references replace brittle line ranges. |

### Test-value gate

`test-value-audit` was searched and explicitly requested; it is unavailable to
this agent. Manual contract ledger:

| Contract / credible regression | Primary owner and overlap disposition | Evidence |
| --- | --- | --- |
| Added text is submitted only after its author's affirmative vote | Store public readVote → intercept boundary, HTTP source/user checks and SDK arguments; replaces obsolete assertion that new_option never performs lookups | Trimmed BBQ answers once; new_option/unvote alone makes no call; unknown user keys still ignored |
| Current policy, sender and source scope cannot be bypassed | Existing outbound → real monitor policy matrix extended with poll-added, not a new authorization harness; store owns distinct account/realm/conversation/source-author provenance | Stream/DM permitted; revoked pairing, group allowlist, command access, disabled DM/group never settle or dispatch; third-party/non-authorized additions/votes ignored |
| First answer wins and terminal/expired controls are inert | Store deferred SDK races in both directions with canned and typed answers, plus fake-clock expiry; existing Gateway result tests retain terminal/denied/error ownership | One settlement and terminal edit; no later added vote can write |
| Text bounds and safe heading preserve the actual answer | Store entry points and actual edit HTTP body, no exported helper | Markdown/newlines/long accepted text unchanged in SDK argument but safe bounded heading; 65th option and >4096-unit text ignored |
| Displayed descriptions map to canonical values without ambiguous choice | Existing description fixture expanded with both displayed forms; duplicate-label fixture proves prefix disambiguation | Canonical Staging/Production SDK argument; malformed block retains label-only fallback |
| Ack-prefix, bounded deadlines, classification and zform compatibility | Existing full suites remain primary owners; no duplicated storage/deadline suite | Full verification below |

Baseline proof uses unchanged production from `6420718e81b7e1f32faac8d22cad2e33f49c2e09`
with the new tests. Negative safety cases and the malformed fallback already pass
baseline by design; they are preservation contracts, not fabricated regressions.
No new public or test-only seam was added. Checked production prepare/register,
readVote, recognizes/intercept, send and monitor callers; token parsing remains
private. Transport/SDK doubles prove plugin requests, not live UI or core resumption.
Live smoke and any independent review remain parent-owned; no reviewer was arranged.

Verification receipts: logs `zulip149-added-{red-final,focused,full,build}.log`
under `/Volumes/WorkingSpace/openclaw/tmp`. All commands use that `TMPDIR` and
dependencies copied with `cp -cR` from the previous poll worktree. No install,
push, external comment, configuration change or deployment.

Final fail-before: **16 failed / 368 passed** across the store and monitor files
against unchanged `6420718` production (exit 1). Final green: **42 Vitest files /
1,286 tests**, **15/15 Node script tests**; build passed TypeScript, manifest
consistency and **36 SDK specifiers**; `git diff --check` passed. The earlier
focused green log has 383 tests, before the final duplicate-display fixture;
the full green log includes all 384 store/monitor cases.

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
- Queue registration fingerprints include sorted event types. Add submessage only
  when at least one effective account opts into polls; only opted-in deployments
  replace an old queue once. Ordered-prefix acknowledgement, ingress storage and
  broker admission must not change.
- Default remains zform. No approval, deployment, credential or version changes.

Upstream references use the release tag `13.4` in
https://github.com/zulip/zulip/tree/13.4 (files named above).

## Implemented decisions

On OpenClaw 2026.12+, `agentPrompt.questionInputMode: "buttons"` is required
for core to offer `ask_user` on Zulip, for both zform and polls. Core reads this
static inbound-channel capability, not a per-account hook. Widget selection
remains per account. A narrow local extension of the pinned 2026.9.6 channel
prompt type declares the newer field without changing SDK dependencies.
Core's prompt builder omits native presentation and canonical `optionValues`
for multi-select, multi-question and free-text prompts. They retain the core's
readable text and typed-answer guidance; neither widget mode binds them.

Review-cycle constraints: vote HTTP work must be abortable and bounded at 10 s;
permanent missing records must not poison the queue prefix. The pinned 2026.9.6
`resolveOption` API accepts neither a signal nor a timeout (and ignores extra
fields). Settlement therefore needs a local abort/deadline race plus an
authorizer that rejects late writes; an already-issued Gateway write cannot be
cancelled by this SDK. Terminal edits must be detached and independently bounded.
No SDK/dependency/config changes are permitted in this pass.

- `questions.widget` is optional at channel/account scope. Absent configuration
  selects zform in the production preparation method. No dual widget delivery.
- Each poll option is prefixed `(N) ` after whitespace normalization. This prevents
  Zulip's initial `-`/`*` stripping and duplicate-label suppression without changing
  canonical values or indices, even if two presentation labels normalize equally.
  Every Python `str.splitlines()` delimiter is normalized, including U+001C–001E
  and U+0085, which JavaScript's `\s` does not cover. The heading uses the same rule.
  The presentation prompt becomes the poll heading. Only additional presentation
  prose is delivered as one context message before the poll; core's rendered
  fallback, option-description block and reply boilerplate are not sent separately.
  Option descriptions from that block are included on their corresponding poll lines.
- `readVote` translates only authenticated, source-checked poll events into an
  opaque question control. The monitor passes it through the **same** live
  stream, DM, pairing, group and command authorization path as zform, not a second
  policy implementation. The source message is not treated as a fresh user turn;
  stale votes produce no feedback messages or ordinary agent dispatch.
- Local resolving/terminal state and the Gateway settlement API jointly enforce
  first-wins. Typed fallback rechecks the poll lock after its awaited boundary.
  Poll finalizers never enter the durable zform replacement/deletion branch.
- Permanent lookup failures (4xx except 429, or an API error naming a missing
  user/message) drop and acknowledge the event. Network, timeout, 429, 5xx and
  other API errors remain unresolved in the ordered-prefix ledger. Vote lookups
  share a 10-second deadline and the monitor abort signal. Poll settlement is
  locally bounded at 10 seconds and rechecks cancellation before the SDK write;
  see the pinned-SDK cancellation limitation above. A transient vote settlement
  re-arms the binding, leaves the event unresolved, and edits the heading to
  `Couldn't submit - tap again or reply in text`, with no new message.
  Terminal edits are detached and independently bounded, and failures log at warn.
  Expiry cannot win while resolution is in flight; already-terminal/denied
  settlement results also edit the poll to their terminal heading.
  If an in-flight vote or typed settlement fails after expiry, its failure path
  marks the poll expired instead of advertising another tap. Expired polls release
  numeric and exact-label text replies to ordinary inbound routing (with normal
  message/policy gates), while later votes remain ignored. Answered/cancelled
  duplicate controls remain stale. Zform behavior is unchanged: its terminal
  replacement appends the Gateway status and does not add the poll-specific
  invitation to reply in text.
  Heading edits are serialized per poll, each with its own 10-second deadline;
  an earlier retry edit must finish or abort before a later terminal edit starts.
  The edit chain stays detached from settlement and ordered-prefix acknowledgement.
  Poll votes do not consume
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

## Single-message poll correction (#149)

Structural scope: only successfully prepared `questions.widget=poll` deliveries
change. Canonical options, authorization, memory-only bindings, settlement and
expiry/edit ordering remain unchanged. Zform and unsupported/non-question sends
retain their existing message path.

Installed core was inspected read-only at
`/opt/homebrew/lib/node_modules/openclaw/dist/gateway-question-DkyPO7Kh.mjs`
(lines 5–9, `buildAgentHarnessQuestionPresentation` and
`buildAgentHarnessQuestionPromptPayload`) and `ask-user-tool-6rknIfR4.mjs`
(line 3, `sendQuestionToolPrompt`). Actual `ask_user` uses the intro `Question for
you:`. Its fallback includes the header, question, numbered choices, optional
`Other: reply with your own answer.` and final reply guidance. Its presentation
has **no title**: text block 1 is `formatQuestionText(question)`, text block 2 is
all `- label[: description]` lines plus a blank line and the exact reply guidance,
and block 3 contains canonical choice buttons plus optional `Other…` control.
The header (e.g. Dinner) is only in the fallback. No parsing of that fallback is
needed. Explicit presentation overrides can supply a title or more prose.

The first prose block is used as the question heading. A supplied title is folded
in as `title: question` (unless identical), keeping it on the same normalized
line; core's ordinary no-title presentation uses just the question. Core's
option/guidance block is omitted from context after extracting descriptions for
the poll lines. Remaining prose blocks are joined into one
context message. No extra prose means one poll only. Typed numeric/label answers
still resolve canonically; Other/free text follows normal inbound dispatch and
the existing core question interception. Expired text also follows ordinary
dispatch, while stale votes remain ignored. No new typed-answer protocol exists.

Test-value audit skill was searched and explicitly read but is unavailable;
manual gate:

| Contract / credible regression | Primary boundary / overlap disposition | Evidence |
| --- | --- | --- |
| No fallback duplication; preserve only extra prose; normalize heading/title | `send.test.ts` inspects actual send parameters and registration; four cases cover core's no-title shape and title overrides, each with/without prose | New initial two regression cases against unchanged fa8bd2a production: 2 failed / 46 skipped, showing the full `Question for you:` text and title-only heading; log `zulip149-single-message-red.log` in task TMPDIR |
| Context/poll ordering in streams and DMs, existing policy fences | Existing real outbound→monitor matrix now uses the core-shaped prompt/options blocks plus extra prose; no duplicate policy suite added | Exactly one prose context then one poll; no `widget_content`; canonical vote settlement and denied controls unchanged |
| Numeric/case-insensitive label settlement without fallback text | Existing poll store text/list cases expanded with `2` and `production`; original HTML ordered-list case retained for its distinct mobile parsing boundary | Canonical Production resolution exactly once, terminal edit, duplicate vote ignored |
| Other/free-text and expired answers are not swallowed | Existing monitor ordinary-dispatch case expanded with active `Other`/free text and expired free text; prior numeric/label expiry cases retained | Actual buildContext/dispatcher called once; no canonical option settlement or unsolicited feedback |
| Zform and non-question compatibility | Existing zform/send/full-suite owners retained, no copied implementation assertions | Full verification receipt below |

No test-only seam: `pollContext` is consumed by the production send path;
`pollPresentation` is private and used by preparation only. Existing preparation,
register, recognizes/intercept/readVote, public type, SDK and monitor callers were
checked. No dependency, manifest, durable-storage or monitor production change.
Transport tests prove plugin delivery/routing, not live UI or core resumption.

Verification: full `npm test` passed 42 Vitest files / 1,252 tests and all 15
Node script tests. `npm run build` passed TypeScript, generated manifest check
and all 36 SDK specifiers; `git diff --check` passed. Logs are
`zulip149-single-message-{red,focused,full,build}.log` under
`/Volumes/WorkingSpace/openclaw/tmp`. Dependencies were copied copy-on-write
from the prior worktree using `cp -cR`; no install, push, external comment,
configuration change or deployment was performed.

### PR #160 final cycle: option descriptions

Data-source inspection: installed core 2026.12.8's
`gateway-question-DkyPO7Kh.mjs`, `buildAgentHarnessQuestionPromptPayload`, passes
only `questionId` and canonical `optionValues` in `channelData.askUser`.
`buildAgentHarnessQuestionPresentation` puts only labels and question actions in
buttons; descriptions exist solely in its second text block as
`- label: description`. The plugin's `send.ts` passes presentation and channelData
to synchronous `prepare`; neither canonical question records nor structured
descriptions reach it. The pinned and installed `questionGatewayRuntime` expose
resolution/registration helpers, not a question-record reader. Thus extraction
from the existing presentation block is necessary; there is no structured
description source available at this boundary. The fallback text is not parsed.

The existing option/guidance block is matched in canonical button order, retaining
each label and its optional description. The combined text runs through `pollLine`
(including every Python splitlines delimiter), then is capped at 512 characters
excluding the `(N) ` prefix, with a final ellipsis on truncation. Label-only options
remain unchanged below that cap. Canonical `optionValues`, typed matching, canned
indices, zform, authorization and settlement are unchanged. Core's short question
`header` remains absent because it appears only in fallback text, not presentation.
Core's textual format cannot disambiguate a description containing the exact
next option's list marker; no new structured protocol is invented here.

Test-value audit skill was explicitly requested and searched again but unavailable;
manual gate:

| Contract / credible regression | Primary owner / overlap | Evidence |
| --- | --- | --- |
| Descriptions survive real outbound delivery; label-only options and single-message/context behavior remain intact | Existing four `send.test.ts` presentation variants now expect `Tacos: With salsa`, retaining Pizza unchanged; no duplicate transport matrix | Focused first run exposed all four old description-dropping expectations; corrected to restored behavior |
| Canonical label and numeric replies still settle without the displayed description | Two store entry-point cases, with Gateway resolution arguments asserted; existing vote/authorization tests retained | Fail-before received `(1) Staging`, expected `(1) Staging: quick and cheap`; green resolves `Staging` for both `Staging` and `1` |
| Description line delimiters cannot shift canned indices | Store wire → Python-equivalent splitlines → actual canned vote handling | Fail-before lost description; green exactly two lines and canned,1 resolves Production |
| Large descriptions remain bounded and visibly truncated | Store preparation output; distinct size contract, no helper export | Fail-before `(1) Staging`; green 512-character option body ending in ellipsis |

New tests against unchanged production at `3e0ad18433a9cd9cdc4cf0d6e5a89cf284b28d3f`:
4 failed / 53 skipped. Log: task TMPDIR `zulip160-descriptions-red.log`.
No test-only seam: `pollPresentation`/`pollOption` remain private preparation
helpers consumed by production send. Checked preparation, button/action types,
channelData builder, send/register, typed interception and runtime SDK callers;
no dependency, public API, monitor, durability or external harness changes.
Tests establish plugin rendering and canonical resolution requests, not live
Zulip UI or Gateway session resumption. No reviewer was arranged for this final cycle.

Final verification: focused 2 files / 112 tests passed; full `npm test` passed
42 Vitest files / 1,261 tests and all 15 Node script tests. `npm run build`
passed TypeScript, manifest consistency and 36 SDK exports; `git diff --check`
passed. Logs: `zulip160-descriptions-{red,focused,full,build}.log` under
`/Volumes/WorkingSpace/openclaw/tmp`, also used as `TMPDIR` for every command.
Existing dependencies were used; no install, push, external comment,
configuration change or deployment was performed.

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

### Review cycle 1 test-value ledger

The audit skill remains unavailable (explicit search/read attempted again).
This manual ledger supplements, rather than duplicates, the primary owners above.

| Contract / credible regression | Primary owner / overlap disposition | Red evidence against 1cf0e15 and green evidence |
| --- | --- | --- |
| Context is not lost in multi-block presentation; exactly one poll | Existing real outbound-to-monitor matrix expanded to inspect both ordered HTTP message bodies; not another send mock | Seven poll policy fixtures failed with one message instead of two; pass after send fix |
| Permanent missing lookup does not poison prefix, transient failures retry | Existing REAL-storage monitor prefix case parameterized for network/404/API-user-gone/timeout/shutdown; real checkpoint cursor is the observable, no new storage seam | 404 and API-user-gone red: `[0,1,9]` instead of `[0,9]`; green drops without settlement/ingress. Transient/deadline green `[0,1,9]` |
| Stalled HTTP cannot prevent timeout or monitor shutdown | Same REAL-storage prefix case owns timeout/cancellation with a never-resolving request; store classification table independently owns actual HTTP 429/503/API error mapping | Red monitor timeout/shutdown exceeded the pump deadline; green signal aborted, timeout retry retains prefix, shutdown checkpoint remains 1 |
| Expiry cannot invalidate an in-flight answer | Store fake-clock race starts settlement 5 s before expiry; distinct from normal expiry fixture | Red unexpected Expired edit; green no expiry edit, accepted answer visible |
| Already-terminal and denied results remain visible; retry failure re-arms | Store settlement-result fixtures own actual edit requests, subsequent successful tap and no replacement endpoint | Red missing terminal edits and swallowed vote exception; green exact terminal/retry headings and subsequent answer |
| Python splitlines cannot shift canned indices | Store wire → Zulip 13.4-equivalent splitlines/marker parser → emitted canned vote → canonical Gateway choice; stronger than checking only a normalization helper | Red heading truncated to `/poll Heading `; green exactly two options, second canned key settles Production |
| No opt-in preserves pre-poll fingerprint; current or another opted-in account replaces it | Monitor saved-checkpoint boundary, plus existing independent client fingerprint tests | Red no-opt-in registered fresh queue instead of resuming; green none resumes, current/other replace once |
| Settlement and detached edit cannot hold ack/shutdown | Store stalled Gateway/HTTP fixtures own deadline, cancellation, late-authorizer denial and answered result without waiting for edit; not a claim of SDK network cancellation | Red stalled edit yielded undefined instead of answered; green detached result, 10 s settlement/shutdown reject, late authorizer false |

Red log: task scratch `zulip149-round1-red.log` (18 failures / 16 passes;
unchanged production at 1cf0e15, new tests only). Final full-suite/build logs:
`zulip149-round1-full.log`, `zulip149-round1-build.log`. No test-only production
seam was introduced: optional fetch signal is used by `readVote`, monitor abort
and vote provenance feed `intercept`, warn logger comes from outbound runtime,
and deadline helper is private with lookup/settlement/edit production callers.
Existing fetch callers remain compatible; searches included all fetch/register/
intercept/prepare calls and SDK declarations/implementation. Doubles prove local
handling, not actual Zulip cancellation or Gateway session continuation. SDK
already-issued writes are not cancellable; live smoke and independent review
remain required. Memory-only bindings remain explicitly accepted for Phase 1.

Cycle 1 final verification: 42 Vitest files / 1,232 tests passed, all 15 default
Node script tests passed; build/TypeScript, manifest consistency, 36 SDK exports
and `git diff --check` passed. All commands used the existing unchanged
`node_modules` and `TMPDIR=/Volumes/WorkingSpace/openclaw/tmp`; no install, push,
PR, external comment or global configuration change. Default zform and approval
code/configuration are untouched.

### Final fix cycle: expiry, text routing and edit ordering

Structural constraints above remain unchanged: memory-only poll lifecycle,
canonical Gateway settlement, existing monitor policy gates, detached/bounded
edits, and zform durability/replacement behavior. No monitor production change
is needed: both its control classification and interception now exclude expired
poll text, so ordinary dispatch remains the owner of expired typed answers.

`skills_read(name="test-value-audit")` was attempted again and is unavailable.
Manual test-value gate:

| Contract / credible regression | Primary owner and overlap disposition | Red evidence at ddb87ff (new tests only) |
| --- | --- | --- |
| Failed settlement crossing expiry cannot strand retry guidance | Store fake-clock vote/typed cases exercise both public entry paths and actual edit HTTP requests; existing accepted-in-flight case retains the opposite outcome | Both cases received `Couldn't submit - tap again or reply in text`, expected `Expired: reply in text to answer` |
| Expired numbers/labels reach the agent; votes remain ignored and answered duplicates stay stale | Monitor cases own actual ordinary dispatch; store cases independently own timer/external expiry classification, ignored votes and duplicate semantics. Updated prior stale-expiry assertion rather than retaining contradictory coverage | Two monitor cases: buildContext expected 1 call, received 0; three store cases still recognized expired replies |
| A slow retry edit cannot overwrite Answered; stalled edit cannot hold settlement/next edit forever | Real-client transport completion/abort fault injection owns final displayed heading; existing stalled-terminal test still owns ack-independent completion | Completion case ended at `Couldn't submit...` instead of `Answered: Production by Alice`; timeout case already passed baseline and retains bounded-recovery coverage |

Red log `/Volumes/WorkingSpace/openclaw/tmp/zulip149-final-red.log`: 8 failed,
1 passed, 341 skipped. Focused green: 3 files / 412 tests. Final verification:
42 Vitest files / 1,243 tests passed, all 15 Node script tests passed;
build/TypeScript, manifest consistency, 36 SDK exports and `git diff --check`
passed. Logs: `zulip149-final-focused.log`, `zulip149-final-full.log` and
`zulip149-final-build.log` under `/Volumes/WorkingSpace/openclaw/tmp`.
All verification used existing dependencies and that directory as `TMPDIR`;
no install, push, external comment or configuration change. No new public or
test-only seam: added lifecycle/edit helpers are private, called by production
timer/finalizer/settlement/classification paths. Caller checks cover monitor
`recognizes`/`intercept`/`readVote`, send registration, durable recovery and zform
terminal copy. Transport fault injection proves local ordering and cancellation,
not a server-side guarantee for requests already accepted before an HTTP abort.
Live Zulip/Gateway smoke remains a parent-owned gate; no install or deployment.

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
