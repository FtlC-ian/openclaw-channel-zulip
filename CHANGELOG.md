# Changelog

## Unreleased

## 2026.12.1

### Upgrade notes
- **Stream command authority no longer comes from the DM allowlist** (#188). Stream control commands are authorized only by `groupAllowFrom`. When `groupAllowFrom` is empty or unset, they fall back to `allowFrom` with any `"*"` entry removed. A non-empty `groupAllowFrom` is used on its own, so users who are only in `allowFrom` lose stream command access. DM pairing approvals and an open-DM `"*"` no longer grant it. If you relied on `allowFrom: ["*"]` with `groupPolicy: "open"` and no `groupAllowFrom`, stream commands are now blocked; set `groupAllowFrom: ["*"]` explicitly to allow everyone again.
- **Group DMs get their own sessions** (#183). A private message with two or more other people (three or more including the bot) is now its own conversation, keyed by the participant set, and replies go to the whole group. `dmPolicy`, `allowFrom` and pairing still apply to each sender. The message tool accepts `user:group:ID,ID` targets. Previously the bot replied only to the sender, in the sender's 1:1 session. 1:1 DMs are unchanged.
- **Outbound credential guard** (#188). Before sending, the plugin replaces exact occurrences of every configured Zulip account API key (8+ characters; the sending account's own key is always guarded), the gateway token (8+ characters) and the gateway password (16+ characters) when those are plain strings (gateway SecretRefs aren't covered) with `[redacted]`, and ordinary messages, edits, captions and topics get a visible "⚠️ A credential was removed from this message." line. Progress cards and polls are redacted silently. See the README for covered endpoints and limits.
- Topic history only includes messages from senders the stream allowlist authorizes, plus the bot (#180).
- A turn that finishes with no visible reply and no deliberate silence now gets the error reaction instead of done (#181).

### Features
- **Sticky topic engagement** (opt-in, #184): `engagement: { enabled: true }` lets authorized follow-ups in a topic dispatch without a fresh mention until the topic has been idle for 30 minutes (`idleTtlMinutes`; each addressed or engaged turn resets the timer). `scope: "sender"` limits it to the sender who addressed the bot. Every follow-up still passes the sender's allowlist checks. A message that is exactly `/unlisten` (case-insensitive) ends it without starting a turn.
- **Per-stream chat modes** (opt-in, #184): `streamOverrides` entries accept `chatmode` (`oncall`, `onmessage`, `onchar`) and their own `oncharPrefixes`.
- **Progress card handoff** (#185): when a new revision arrives within 60 seconds of the realm's message edit limit, a fresh progress card is posted and the old one is marked "continued below". Realms with no edit limit, or a limit of 120 seconds or less, never hand off; an unknown limit is treated as 600 seconds.

### Fixes
- Remove the "missing scope: operator.admin" error on OpenClaw 2026.12.10+: approval restore no longer builds list calls from unsupported historical approval kinds (#176, #182).
- Start the approval observer when approvers are added while the gateway runs, recover failed connects and restores with backoff, and treat malformed approval lists as errors (#172, #182).
- Give ordinary Zulip API calls a 30-second per-attempt deadline; never retry a request after a response arrived or a POST/PATCH after it may have reached Zulip; uploads have no fixed deadline (#177, #180).
- Keep paused accounts paused when setup runs again (#181); use the account's table mode for message-tool sends (#181).
- Keep a typed choice held until OpenClaw has actually finalized the question (#174, #179).
- Neutralize `@all`, `@everyone`, `@stream`, `@channel` and `@topic` wildcards in progress-card and poll text built from model or user input (#188).

### Docs
- README documents installing from ClawHub (`clawhub:@ftlc-ian/openclaw-channel-zulip`) or npm (`npm:openclaw-channel-zulip`); the bare package name no longer resolves on current hosts (#178).

## 2026.12.0

### Upgrade notes
- Durable inbound admission now caps unresolved work at 250 entries per account and pauses polling acknowledgments rather than dropping or evicting older work. Long-stuck agent turns can therefore pause new admissions until they settle.
- Queue resume only runs in resumable mode: a single gateway, with `OPENCLAW_ALLOW_MULTI_GATEWAY` not set to `1`, and durable checkpoint storage available. Otherwise the monitor logs `queue continuity non-resumable` and registers a fresh queue on each start, as before.
- Saved queue resume requests a 12-hour idle lifetime (`idle_queue_timeout`), which needs Zulip 12.0 or later (feature level 481). Older servers ignore the parameter and keep their default queue lifetime, so resume across longer restarts may not apply there.
- Native poll questions are opt-in (`channels.zulip.questions.widget: "poll"`). The default stays `"zform"`. Turning polls on or off causes a single queue re-registration for each account on the gateway.
- A replayed `/approve` that is held because approval bindings aren't restored now completes as a logged no-op after 24 hours (measured from local receipt) instead of staying held forever. With no approvers configured, replayed approval controls complete as logged no-ops.

### Features
- **Survive gateway restarts** (#148, #150): resume a still-valid saved Zulip event queue across monitor restarts, requesting a 12-hour idle lifetime by default (`eventQueue.idleTimeoutSeconds`, 1–604800). Messages sent while the gateway was down are delivered after restart if the saved queue is still valid, with duplicate suppression. Expired queues log an explicit unrecovered gap; no historical backfill is performed.
- **Phone-friendly questions** (#149, #158, #160): with `questions.widget: "poll"`, single-choice `ask_user` questions are sent as one native Zulip poll, which the Zulip mobile app renders. Option descriptions appear on the poll lines, a vote settles the question through the existing sender authorization, and the heading is edited to `Answered: <choice> by <name>`, `Expired`, or a retry hint.
- **Your own answer** (#163, #164, #168, #169): on questions that accept a custom answer, the asker can type a reply, or add an option to the poll on web or desktop, and it counts as their free-text answer. Polls that accept custom answers end with "(tap one, or reply with your own answer)". Typed replies reach the agent exactly as typed, without injected topic history.
- Declare native question input (`agentPrompt.questionInputMode: "buttons"`) so OpenClaw 2026.12+ offers the `ask_user` tool in Zulip conversations (#158). Previously agents asked structured questions in plain text.

### Fixes
- Checkpoint ordered queue progress every 200 events and acknowledge only the admitted prefix. Reaction triggers reserve capacity before claiming their admission identity. Shutdown preservation and replayed `/approve` controls wait for approval-binding restoration and never run side effects early (#150).
- Report the channel as connected as soon as queue registration or resume succeeds, not only after the first non-empty poll (#161).
- Hold typed poll replies that OpenClaw's own parser would read as a choice only while that question can still be answered; ordinary replies always reach the agent, and a closed question claims only an exact repeat of one of its choices (#165, #166).
- Coalesce poll heading edits so at most one is in flight and the latest heading wins (#159).
- Wake held approval replay when approval bindings restore late, and schedule reaction-trigger replay even when admission finalization fails (#155, #156).
- Keep Zulip API error codes private to the plugin, so server-supplied codes can't be misread as OpenClaw host error codes; bad-queue detection uses the structured code (#153). Warn once when more than 10 enabled accounts exceed the keyed-store capacity.

## 2026.11.4

### Fixes
- Reach self-hosted Zulip servers whose hostname resolves to a private or internal address (LAN, split-horizon DNS) for inbound attachment downloads and the status probe (#144). The SSRF guard now trusts only the account's configured server origin (same scheme, host and port); other private addresses, other schemes or ports on the same host, and cloud metadata addresses stay blocked.

## 2026.11.3

### Fixes
- Route reaction continuations in a stream's empty topic to the same session as typed messages there. The target message fetch now requests the empty topic name, so Zulip no longer reports it as "general chat" and split those turns into a separate session.

## 2026.11.2

### Upgrade notes
- Zulip approvals now require explicit approver emails in `allowFrom`; `["*"]`, empty, or numeric-only lists no longer allow anyone to approve.
- Stream mention gating (`requireMention`) now activates only on a real Zulip mention of the bot (or a configured mention pattern/onchar trigger), not on text that merely contains the bot name.
- Pending inbound work saved by 2026.11.1 or earlier cannot be attributed to a realm and bot and is dropped once on upgrade; restart cleanly before upgrading.

### Security
- Require Zulip's authenticated-bot mentioned flag rather than bot-name substrings for stream mention gates, rejecting code literals, email-like text and mentions of another user. Configured mention regexes and onchar triggers are unchanged; wildcard-only mentions (@all, @everyone, @topic) still do not activate the bot.
- Bound inbound upload streaming before buffering full bodies, and limit each message to 10 attachment attempts and four times the per-file media byte limit, with an agent-visible note for skipped attachments.
- Bind durable inbound replay and message deduplication IDs to the normalized realm origin and authenticated bot user ID. Drop pending entries from another identity, or older entries whose receiving identity cannot be verified, with one warning per journal startup. On upgrade, unverifiable pending work is discarded and old completed dedupe IDs no longer suppress redelivered messages; drain pending work before upgrading to avoid that one-time loss.
- Bound per-account pre-dispatch processing to four in-flight messages before media downloads, applying poll backpressure without blocking on agent turns or dropping events and preserving queued work on shutdown.
- Deny exec and plugin approvals when no explicit Zulip approver emails are configured, including empty, wildcard-only, and non-email-only allowlists.
- Clean up plugin-created outbound media temporary files and directories even when uploads fail, without deleting host-managed media or masking the upload error.
- Authorize inbound senders by authenticated email or Zulip user ID only, never display names. Numeric allowlist IDs now match even when a sender has an email.
- Validate message, stream and user resource IDs before building API paths, including message-tool actions, preventing reaction removal from being redirected to message deletion.

## 2026.11.1

### Compatibility
- **OpenClaw host floor** (#132): Require OpenClaw >=2026.9.6, the first published release exporting `createPluginStateKeyedStore`, and remove the deprecated synchronous factory fallback from durable bindings. Prefer V2 when available; a missing store still disables optional durability without breaking Zulip. Namespaces, limits, TTLs, and stored data are unchanged.
- Use the focused outbound-media SDK loader instead of the deprecated media-runtime barrel, preserving outbound media loading on every supported OpenClaw host (#136).

### Fixes
- Make `actionTiers.messages: "off"` disable discovery and execution of every message-tool action, even when moderation or stream administration is enabled. Gated-off errors name the messages tier before any credential or network access (#133).

## 2026.10.18

### Release
- Republish of 2026.10.17 with no code changes. The 2026.10.17 ClawHub upload stalled after ClawHub's SkillSpector scanner failed before ClawScan returned a verdict, and that version number stays reserved by the failed attempt. Runtime behavior is identical to 2026.10.17.

## 2026.10.17

### Compatibility
- Move durable bindings, the inbound pending journal, and the reaction-trigger ledger to the V2 keyed plugin-state store (`observe` plus `compareAndApply`, retrying conflicts up to 8 times) when the host provides it, and fall back to the legacy `update`/`deleteIf` stores on older hosts such as 2026.10.9. This removes the `PluginStateKeyedStore.update is deprecated` startup warning on OpenClaw 2026.10.10 betas ahead of the legacy API's removal in January 2027. Namespaces, limits, and TTLs are unchanged, so no data migration is needed.

## 2026.10.16

### Compatibility
- Keep Zulip loadable on OpenClaw 2026.10.5-beta.4 after removal of the approval metadata SDK re-export. Use a local metadata reader preserving upstream validation exactly. Audit runtime named SDK exports against real supported hosts.

### Features
- Account-scoped approval setup doctor warnings: CLI primary/fallback models need reliable core exec forwarding, and forwarded Zulip prompts need explicit approver emails. Avoid duplicating the reaction-approver warning. Emit one startup log hint per account start and expose the same hints in probe/status JSON; no chat messages or automatic config edits.

## 2026.10.15

### Features
- **Per-account action tiers**: Add `channels.zulip.actionTiers` (`messages`, `moderation`, `streamAdmin`) gating the shared message tool per account. Defaults are safe: `messages` is `"on"` (send, read, search, react, channel-list, and core-owned polls); `moderation` (message edit, delete/unsend, member-info) and `streamAdmin` (stream create/edit/delete) default to `"off"`. Gated-off actions are excluded from tool discovery and rejected before any Zulip network request. Edit/delete/unsend need the moderation tier even for the bot's own messages because ownership is not resolved over the network. All three tiers are honored: `messages: "off"` makes the message tool inert for that account. Tiers merge per key with account config overriding the top-level section. See `docs/ACTION_CAPABILITIES.md`.
- Messages-tier denial also covers actual core outbound text/media/payload/poll dispatch before credential resolution. Setting messages off blocks shared/scheduled outbound delivery; ordinary inbound replies and lifecycle/progress messages retain their internal delivery path. This distinction is explicit because the supported SDK has no trusted outbound tool-origin field.

### Security
- Local-file uploads now fail closed unless the canonical file is inside host-provided media roots or explicit account `media.localRoots`. Symlink escapes and traversal outside those roots are rejected; local reads use a bounded file descriptor and `mediaMaxMb` (account setting, then agent default, then 5 MB). Remote HTTP(S) and Zulip-hosted URLs are unchanged.
- Local uploads remain enabled within allowed roots. Disable with `channels.zulip.media.localUploads: false`; opt into additional absolute directories with `channels.zulip.media.localRoots: ["/path/to/uploads"]` (also supported under accounts). A host read callback alone no longer authorizes arbitrary paths.

### Upgrade notes
- Upgrades tighten behavior by default: message `edit`/`delete`/`unsend` and stream `channel-create`/`channel-edit`/`channel-delete` now require explicit opt-in via `channels.zulip.actionTiers.moderation: "on"` and `actionTiers.streamAdmin: "on"` (top level or per account). Set them to restore the previous action surface.
- `member-info` now requires the `moderation` tier: it is an unrestricted cross-user data lookup, so it shares the moderation opt-in instead of being available at the safe default.
- The legacy `enableAdminActions` flag remains accepted but stays intentionally inert; message-tool capabilities are governed solely by `actionTiers`.
- To keep 2026.10.14 behavior, set `channels.zulip.actionTiers: { messages: "on", moderation: "on", streamAdmin: "on" }` and list the directories agents may upload from in `channels.zulip.media.localRoots`.

## 2026.10.14

### Compatibility
- **ClawHub package metadata** (#119): Declare `openclaw.compat.pluginApi`, `openclaw.compat.minGatewayVersion` and `openclaw.build`, add the manifest display name, and declare channel env vars through `openclaw.channel.configuredState.env` (both credentials plus any one server URL alias). The unused legacy manifest `channelEnvVars` field is removed; every supported host (2026.9.3 and newer) discovers env vars from the package metadata. `clawhub package validate --openclaw-version 2026.10.3` now reports no warnings.

### Documentation
- **Install vs update** (#117): Document first install versus tracked updates, and `openclaw plugins reload zulip --wait` when an install or update reports that the replacement was not applied because work was still draining. No gateway restart or reinstall is needed.

## 2026.10.13

### Features
- **Topic history context**: Opt-in account/stream live history in inbound agent context; off by default, bounded and untrusted, with topic isolation, widget filtering and best-effort timeout fallback. DMs are excluded.
- **Reaction-triggered go**: Opt-in per-account `reactionTriggers` injects a continuation turn when an authorized human reacts to this bot's message. Defaults to `fast_forward` and "Go ahead."; normal stream, topic, sender and mention policies still apply. Persistent, non-expiring admission prevents repeat taps and reconnect replays. Approval prompts are excluded and approval emoji collisions are rejected.

### Upgrade notes
- Both features are off by default. Enable with `channels.zulip.reactionTriggers.enabled: true` and `channels.zulip.topicHistory.mode` (`on-demand` or `always`), per account or per stream.
- Reactions do not count as mentions: in streams that require a mention, a reaction trigger is ignored there just like an unmentioned typed message.

## 2026.10.12

### Features
- **Animated progress-card indicator**: Optional account-scoped `progressCard.activeEmoji` renders the in-progress step as a named Zulip emoji (for example `waiting`), including animated custom GIF emoji. The default remains ▶; unchanged cards still skip edits.
- **Session progress card** (GitLab #9): Opt-in `progressCard.enabled` mirrors validated core tool updates into an editable, conversation-isolated Zulip card, independently of per-turn drafts.
- **Restart bindings** (GitLab #7): Bounded public plugin-state records retain approval controls, native question indices, draft ids and card mappings. Startup reconciles public pending runtimes; generation checks reject stale writes. No credentials or message content are stored.

### Bug Fixes
- **Pin/unpin removed** (#3): Stop advertising and handling `pin` and `unpin`. Zulip has no shared pinning; the old implementation only set the bot account's personal `starred` flag, which nobody else can see. Both actions now fail as unsupported before any network call. The README and `docs/ACTION_CAPABILITIES.md` no longer list them.
- **System approval outcomes**: Render core closure reasons as short human statuses rather than approver names; preserve human attribution and inert formatting for unclassified resolver IDs.

### Upgrade notes
- The progress card is opt-in per account: set `channels.zulip.progressCard.enabled: true`, and optionally `progressCard.activeEmoji` to a custom (for example animated GIF) emoji name. Restart-safe bindings are always on and need no configuration.
- A turn that is already running when the progress card is enabled does not get a card; the next turn does.

## 2026.10.9

### Features
- **Heartbeat transport** (#94): Account-generation readiness and bounded, cancellable stream/topic and DM typing. Inbound monitor typing remains the sole owner during inbound turns; core typing cannot bypass the user’s typing mode or duplicate its indicators.
- **Doctor and allowlist adapters** (#96): Add account-scoped policy previews with manual fix hints, safe exact-duplicate sender repairs, and config-backed DM/group sender and stream-selector edits. Stream removal writes an explicit deny; last-group-sender and open-DM-wildcard removal fail closed. Built-plugin adapter smoke tests run on all four supported SDK hosts. See `docs/POLICY_ADAPTERS.md`.
- **Reaction approvals** (#92): Keep zform buttons and seed ✅ (allow once) / ❌ (deny) on the same approval message for mobile and web. Require explicit account `allowFrom` approvers, bind canonical approval ownership and TTL targets to the exact sent message, settle through the shared Gateway resolver, and edit terminal outcomes. Configure `approvalReactions.approve` / `approvalReactions.deny` per account.

### Compatibility
- **Reaction SDK compatibility** (#92): Register TTL-bound targets from actually delivered approval payloads, matching Signal's public SDK pattern. Remove the passive observer dependency so reaction approvals work on OpenClaw 2026.9.3, 2026.9.6 and 2026.10.1-beta.1/beta.2. Revalidate account, abort and approver policy after lazy resolver loading. Built-artifact host tests check exports, load and enabled reactions on all four hosts.

### Bug Fixes
- **Approval buttons and prompts** (#92): Implement `outbound.renderPresentation`, so core approval prompts render as zform buttons instead of falling back to plain text. A button click posts `@**bot** /approve ...`; strip a leading mention of this bot before matching, so clicks resolve the approval instead of queueing behind the blocked run. This was broken before #92 too. Resolved prompts are edited to start with the outcome and approver, and the separate button message and seeded reactions are removed.

### Upgrade notes
- Installing or updating to this version needs `--accept-capabilities` (for example `openclaw plugins update openclaw-channel-zulip@<version> --accept-capabilities`).
- CLI-backed agents (claude-cli) block while waiting for approval, so the prompt reaches Zulip only through core forwarding. Set `approvals.exec` to `{ "enabled": true, "mode": "session" }`. See `docs/APPROVAL_REACTIONS.md`.

## 2026.10.8

### Features
- **Account lifecycle** (#95): Add the lifecycle adapter. Per-message settings such as policies, mentions, reactions, streaming and stream overrides refresh at the next message without re-registering the event queue. Credential, URL and `streams` changes get exactly one core-owned channel restart. Account hooks only invalidate cached metadata, so a failed config write never swaps credentials or stops an account. Monitor generations are serialized, turns cancel immediately on account abort, and received work survives restarts through durable admission and replay. See `docs/LIFECYCLE.md`.
- **Account-scoped directory and resolver** (#93): List active, sendable DM peers (including bots), bot identity, and subscribed streams under current account policies. Resolve names, emails, and zero-normalized IDs only within their intended fields, reject ambiguity, preserve permitted topics, and bound credential-scoped caches with expiry cleanup on cache hits.

### Maintenance
- **Remove protected live smoke**: Delete the manual live-smoke workflow and its `scripts/live-smoke` harness and offline harness tests. Releases are gated on CI (build, full test suite, and packed-artifact install on Node 24 and 26) plus manual testing on a real gateway.

## 2026.10.7

### Features
- **Current-topic threading**: Register OpenClaw's channel threading adapter. A topicless message-tool send to the active stream, by name or numeric ID, inherits the current topic. Explicit topics, other streams, DMs, and explicit top-level or null-thread opt-outs are unchanged, and opaque session identities are never matched.
- **Inbound topic metadata**: Send the canonical Zulip topic in OpenClaw's `TopicName` inbound field, preserving empty topics and omitting the field for direct messages. Routing, session keys, and `GroupChannel`/`ThreadLabel` are unchanged.

### Documentation
- **Stream scope**: Clarify that omitted or empty `streams` monitors all public streams, just like `["*"]`. Document `groupPolicy: "disabled"` for DM-only inbound handling and an allowlisted single-stream setup, with matching configuration UI help.

### Compatibility
- **OpenClaw SDK baseline**: Pin development and lockfile resolution to OpenClaw 2026.9.6. The minimum supported host remains 2026.9.3 because all SDK subpaths used by the plugin are public in both versions.
- **CLI-backed agents**: On current OpenClaw releases, CLI runtimes such as claude-cli drop the stream-name alias before the message tool runs, so a topicless send to the active stream *by name* lands in the stream's default topic. The core fix is openclaw/openclaw#166702. Until it ships, those agents should target the numeric stream or pass the topic explicitly.

### Maintenance
- **Protected binding-only smoke**: Add a binding-only suite to the protected live-smoke workflow with fail-closed input validation, pinned acpx staging, and scope-specific receipts.

## 2026.9.18

### Features
- **Topic session isolation**: Use account-, realm-, bot-, stream-, and topic-scoped versioned identities with pinned Unicode 16 lowercase matching. Raw Zulip topics remain separate delivery data, parent history is never inherited, and the included preview/apply migration tool archives legacy topic sessions through the gateway API.
- **Consistent topic delivery**: Resolve stream names through OpenClaw's asynchronous routing hook and use one destination model across sends, actions, routes, replies, and receipts. Configured defaults and explicit empty topics are preserved, while `replyToId` remains a Zulip message ID.
- **Lost-route recovery**: When OpenClaw retains only an opaque session target, deliver to the selected bot owner's active Zulip conversation with a clear diagnostic note. An explicit `routingDiagnosticsTarget` is the only backup; the plugin never guesses a stream or redirects ordinary send failures.
- **Native questions and opt-in progress**: Add canonical desktop questions with constrained mobile fallback, actual-destination binding, terminal replacement/rollback behavior, and optional run-local progress updates. Progress remains disabled unless explicitly selected and takes precedence over the legacy `thinkingPlaceholder` without duplicate messages.
- **Handled-message read state**: Add an account-level `markHandledRead` opt-in that marks DM and stream/topic messages read only after successful dispatch settlement and durable receive completion, with safe batching and non-fatal failure reporting.
- **Per-stream inbound policy**: Add deterministic name/ID `streamOverrides` for inbound activation, mention requirements, and allowed/excluded topics while preserving legacy `streams`, `topics`, and `streamTopics` behavior. Filtering occurs before durable acceptance, downloads, reactions, typing, routing, or dispatch.
- **Direct-message isolation**: Force realm/account/sender-scoped DM sessions independently of global `session.dmScope`, with documented deterministic migration and host-owned idle rotation.

### Bug Fixes
- **Queue registration**: Include Zulip's required `notification_settings_null` boolean when registering event queues, preserving the server's default notification format and empty-topic support.
- **Recovery receipts**: Derive receipts from each actual multipart destination, including fallback metadata, without creating or rebinding session history for recovery delivery.
- **Durable compatibility**: Use the shared ingress queue and typed media-runtime SDK surfaces while draining legacy durable records and keeping command access-group checks enabled.
- **Deterministic retry coverage**: Control the deferred retry fairness test clock without changing runtime retry behavior.

### Security
- **Action capability contract**: Make advertised, schema-described, and handled message actions share one allowlist; remove unreachable provider-specific admin handlers; reject hidden and unadvertised actions before credential or network access; and document the closed shared-action boundary plus plugin-owned agent-tool alternative.

### Compatibility
- **OpenClaw and Node support**: Require OpenClaw >=2026.9.3 and Node.js >=24.16.0 <25 or >=26.1.0. The development dependency and lockfile remain pinned to OpenClaw 2026.9.3 for reproducible release evidence.
- **Core boundary**: This plugin does not contain the separate OpenClaw core completion-batch fix for issue #13 or remove the core `sessions_send` 200-session lookup limit.

### Maintenance
- **Release packaging**: Include the action capability matrix, topic migration guide, and release checklist linked from the packaged README; document building before local linking and after source updates.
- **Trusted durable live smoke**: Stage protected exact-SHA builds through OpenClaw's bundled-plugin trust path and require interruption, replay, completion, deduplication, and handled-read evidence with exact host and plugin versions.
- **Live-validation boundary**: Desktop/mobile controls, cleanup failure paths, concurrent cancellation, and combined progress behavior still require protected exact-commit live acceptance; offline tests do not claim live soak coverage.

## 2026.5.26

### Features
- **Truthful lifecycle reactions**: Replace coarse start/success/error hooks with SDK-backed queued, thinking, tool-category, compaction, stall, done, and error states, plus exact-run subagent activity tracking that safely handles concurrent children and overlapping requester turns.
- **Outbound route hook**: Add native Zulip outbound session routing for DMs and stream topics, preserving raw Zulip topics over sanitized session ids.
- **Durable inbound receive journal**: Add optional keyed-state journaling with bounded pending/completed stores and replay-before-poll behavior when trusted plugin state is available.
- **Message reactions**: Add `message(action="react")` support for Zulip add/remove reactions, dry-run handling, current-message defaults, idempotent add/remove behavior, and common emoji normalization.
- **Agent reaction guidance**: Advertise model-controlled Zulip reactions through prompt guidance, defaulting to extensive while keeping lifecycle/status indicators separate.

### Bug Fixes
- **Gateway restart cleanup**: Await active monitor lifecycle cancellation from the gateway-stop hook so interrupted turns do not leave orphaned status reactions on Zulip messages.
- **Lifecycle reaction metadata**: Send every built-in lifecycle and subagent default with Zulip's canonical Unicode emoji name, code, and reaction type so realms accept tool, soft-stall, and child-run indicators.
- **Reply routing**: Store canonical last-route delivery context for Zulip DMs and stream topics so final replies and follow-ups stay on the right conversation.
- **Replay dedupe**: Durable replay bypasses volatile in-memory duplicate suppression after handler failures.

### Compatibility
- **OpenClaw 2026.5.26 compatibility**: Target the current stable OpenClaw plugin/channel SDK surface and keep the minimum host version at `>=2026.5.26`.

## 2026.5.22

### Features
- **OpenClaw channel message adapter**: Expose the 2026.5.22 durable message adapter and route shared `message(action="send")` calls through core delivery instead of the legacy action-only path.
- **Poll delivery**: Send generic OpenClaw polls as Zulip zform widgets.

### Bug Fixes
- **Threaded sends**: Preserve `threadId` as the Zulip topic for durable text, media, and payload sends.
- **Multipart media receipts**: Return all platform message ids for multi-media payloads so durable receipts, hooks, and recovery can track every delivered Zulip message.
- **Host media access**: Forward host-provided media access/read capabilities for durable local media sends.

### Compatibility
- **OpenClaw 2026.5.22 compatibility**: Raise the OpenClaw development dependency and plugin host metadata to `2026.5.22` for the new channel-message SDK subpath.

## 2026.5.18

### Bug Fixes
- **Zulip polling compression**: Request identity encoding for Zulip API calls so event responses are not handed back still gzipped by runtime fetch behavior.

### Compatibility
- **OpenClaw 2026.5.12 compatibility**: Raise the OpenClaw development dependency and plugin host metadata to `2026.5.12`, and import newer SDK helpers directly from their plugin-sdk modules.

## 2026.5.7

### Bug Fixes
- **Zulip stream reply troubleshooting**: Document the common configuration causes for DMs working while stream replies are intentionally ignored, including `groupPolicy`, allowlists, mention requirements, and topic filters.
- **Outbound observability**: Add retry and failure logging for Zulip API requests, including thrown network/fetch exceptions, while keeping normal per-message send logs at debug level to avoid noisy production logs.
- **Retry resilience**: Retry transient thrown fetch/network errors in the Zulip API client, matching the existing retry behavior for retryable HTTP statuses.

### Maintenance
- **Release hygiene**: Add deterministic retry/logging tests, ignore local `.learnings/` notes, refresh the OpenClaw devDependency to the stable `^2026.5.6`, and update Zod to `^4.4.3`.

## 2026.4.29

### Features
- **Inbound topic filters**: Add `topics` and `streamTopics` config for filtering monitored Zulip stream messages by topic. Topic matching trims whitespace and is case-insensitive; omitted, empty, or `"*"` filters allow all topics. Per-stream filters can be keyed by stream name or stream id and further restrict the global topic allowlist.

### Compatibility
- **OpenClaw 2026.4.26 compatibility carry-forward**: Includes the 2026.4.26 runtime alignment, SecretRef API key support, and stream target parsing fixes from the prior compatibility PR.

## 2026.4.26

### Compatibility
- **OpenClaw 2026.4.26 compatibility**: Raise package and host metadata to target OpenClaw `2026.4.26`.
- **Runtime store alignment**: Replace the Zulip runtime module singleton with the SDK `createPluginRuntimeStore(...)` helper while preserving the existing initialization error.
- **SecretRef API keys**: Allow Zulip `apiKey` fields to use OpenClaw SecretInput/SecretRef objects while preserving plain-string config and default-account environment fallback.

## 2026.4.14

### Features
- **SDK-aligned plugin entrypoints**: Migrate to `defineChannelPluginEntry(...)` and `defineSetupPluginEntry(...)`, keeping the package aligned with current OpenClaw plugin loading and setup patterns.
- **Native session conversation binding**: Route stream-topic conversations through the SDK session-conversation hook, with bundled fallback support via `session-key-api.ts`.
- **Approval capability wiring**: Advertise Zulip approval support through `approvalCapability`, so current OpenClaw approval surfaces can discover and use the plugin correctly.
- **Widget send and target normalization improvements**: Tighten Zulip target normalization and outbound widget send behavior for current OpenClaw messaging flows.

### Bug Fixes
- **Duplicate session noise**: Stop enqueueing an extra synthetic system event for ordinary inbound Zulip messages, which was polluting session history and wasting tokens.
- **Regression coverage**: Add targeted monitor tests for ordinary inbound handling, duplicate message dedupe, and BAD_EVENT_QUEUE_ID queue re-registration.
- **Release metadata refresh**: Bump package metadata to match OpenClaw `2026.4.14` and publish the current main-branch fixes as a coherent npm release.

## 2026.4.9

### Bug Fixes
- **Duplicate session noise**: Stop enqueueing an extra synthetic system event for ordinary inbound Zulip messages, which was polluting session history and wasting tokens.
- **Regression coverage**: Add targeted monitor tests for ordinary inbound handling, duplicate message dedupe, and BAD_EVENT_QUEUE_ID queue re-registration.

## 2026.3.18

### Bug Fixes
- **Plugin packaging**: Fix npm package to include compiled JS (`dist/`). Previous versions shipped only TypeScript source due to `.gitignore` fallback, causing `TypeError: Cannot read properties of undefined (reading 'optional')` on load when the host's bundled Zod version didn't match.
- **Entry point**: Set `main` and `openclaw.extensions` to `./dist/index.js` so the plugin loader resolves compiled output.
- **Build pipeline**: Add `prepublishOnly` script and `files` allowlist to ensure `dist/` is always built and included in the tarball.

## 2026.3.17

### Bug Fixes
- **Topic parser**: Preserve topics containing colons and slashes in stream target parser (`stream:name/topic` patterns now route correctly)
- **Poll correctness**: Fix event polling with proper event ID guard and queue expiry handling
- **streamOverrides**: Remove broken streamOverrides feature that caused config issues
- **HEIC conversion**: Add file validation before HEIC-to-JPEG conversion

### Features
- **requireMention wire-up**: Account-level and per-stream requireMention now correctly resolved via SDK helper
- **Environment loader**: Load Zulip credentials from `~/.openclaw/secrets/zulip.env` at startup
- **Media cleanup**: TTL-based cleanup for inbound media temp directories

## 2026.2.1

### Features
- **HEIC/HEIF support**: Auto-convert inbound HEIC/HEIF media to JPEG
- **OpenClaw SDK patterns**: Adopt latest sendPayload, reaction fallback, and defaultAccount patterns
- **Plugin metadata**: Add uiHints to plugin.json

## 1.0.0

- Initial release: Zulip channel plugin for OpenClaw
