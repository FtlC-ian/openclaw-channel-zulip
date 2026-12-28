# Advisory compatibility triage — 2026-12-28

Baseline: `origin/main` at `46ae203`. No production code, compatibility floor,
live Gateway, or dependency-build approval policy was changed.

## Reproduction and runtime scope

Each disposable copy rewrote only `devDependencies.openclaw`, then used pnpm
10.23.0, `install --no-frozen-lockfile --config.minimumReleaseAge=1440`, build,
tests, `npm pack --ignore-scripts`, and a separate pnpm consumer importing the
packed plugin. Local Node was 26.15.1/macOS arm64; CI uses Node 24.16/Linux.
`TMPDIR=/Volumes/WorkingSpace/openclaw/tmp` throughout.

| OpenClaw | Baseline unit failures on current main | Packed import / SDK export audit | Runtime plugin load/register |
| --- | --- | --- | --- |
| 2026.12.10 | 14 question-parser assertions; 4 REAL-storage cases | PASS / PASS | OK; isolated Gateway healthy on 19810 |
| 2026.12.16 | 14 question-parser assertions; 4 REAL-storage cases | PASS / PASS | OK; isolated Gateway healthy on 19816 |
| 2026.12.22 | 14 question-parser assertions; 4 REAL-storage cases | PASS / PASS | OK; isolated Gateway healthy on 19822 |
| 2026.11.35 | 14 question-parser assertions; 44 private ingress-fixture failures | PASS / PASS | OK load/register; full startup blocked by host temp-root policy |

Runtime probes installed the tgz with each throwaway host's `plugins install`,
using a separate HOME, config, state directory and non-default port. All four
reported Zulip `status: loaded`, `channelIds: ["zulip"]`, and Gateway plugin
load/register failure counts of zero. The latest-line hosts returned HTTP 200
from their assigned port's `/healthz`, then exited cleanly on SIGTERM.

11.35 also loaded and registered Zulip and bound its HTTP server on 19835, but
its sidecars subsequently rejected the group/world-writable, non-sticky
`/Volumes/WorkingSpace` ancestor. This is not a plugin compatibility failure.
No shared-directory permissions were changed to bypass it. Full healthy startup
on that host remains unproven in this environment. The smallest host-reported
fix requires the volume owner to give that ancestor sticky protection or remove
group/other write permission; that shared-volume change is outside this task.

These probes prove import and registration, not credentialed Zulip delivery,
model turns, or every storage/cancellation interleaving. No real credentials
were supplied and neither the live port 18789 nor OG was used.

## Failure classes and fixes

References to removed assertions below are against baseline `46ae203`.

1. **Question tests call someone else's minified export.**
   `src/zulip/question-poll.test.ts:88-92,108-112,147-151,162-177,228-232`
   locate a private `gateway-question-*.mjs` and assume `core.c` is a synchronous
   answer parser. On newer hosts it is another function: the latest-line
   bundles return a Promise and reject while reading `hostCapabilities`;
   11.35 calls `buildAgentHarnessQuestionPromptPayload` and reads `forEach`
   from a missing argument. The private QuestionManager `t` is also unstable.
   Production uses `questionGatewayRuntime` from the public SDK, not these
   exports. Removed only upstream-parser/manager assertions and filesystem
   discovery; the plugin's hold, expiry, canonical-label, ambiguous-input,
   no-resolution-side-effect and finalization checks still run on every host.

2. **REAL-storage is a pinned private-host integration fixture.**
   `src/zulip/monitor.test.ts:595-626` scans `ingress-queue-*.mjs`, selects the
   first match and assumes its minified `t` is a queue factory. 11.35's bundle
   layout violates that assumption, before plugin behavior is exercised:
   `ingress-queue-cap-drop-C_SnIYZs.mjs` sorts before
   `ingress-queue-cy8zLSCz.mjs`; the former's `t` is an array of cap-drop reasons,
   not `createChannelIngressQueue`. 12.10's uppercase queue chunk sorts first
   only by luck. Name-based export discovery remains private, not a public API.
   Production instead obtains the queue from
   `runtime.state.openChannelIngressQueue`; it never imports this factory.
   The 12.x fixture also couples fake-timer pumping (`:629-637`) and synthetic
   stop/poll boundaries to real asynchronous storage. Local failures were the
   two resumed/live 100+200-event cases (`:7521`), 801-event shutdown (`:7591`)
   and 800-event checkpoint case (`:7665`). Independent investigation traced:
   * the one-shot 30-second fake-time advance running before async occupancy
     had armed its timer; aborting during admission deliberately throws
     `ingress full` (`monitor.ts:2773`), and teardown rethrows it over the
     original failed assertion;
   * the empty-poll mock aborting after admission but before dispatch 801,
     leaving that event safely pending, not lost;
   * the checkpoint fault injection requiring pending=0 at the instant of a
     checkpoint, while four asynchronous receipts were still settling, so
     the intended injected failure never happened.
   The investigator's private 12.10 copy passed all 48 cases three times after
   waiting for observable boundaries and pending receipts. That experiment's
   timing helpers are not added here: a broader internal-storage integration
   harness is outside this advisory fix. CI also exhibited shorter timeouts
   and worker admission errors; those exact CI-only timings were not locally
   reproduced. Failure counts vary with scheduling and source revision, so
   the old CI totals need not match today's baseline.
   Applied the existing `onPinnedOpenClaw` private-fixture guard (`:12-19`,
   already used at `:6650`) to this suite at `:6977`. This deliberately does
   **not** claim that the private fixture proves newer hosts' storage behavior.
   Its full release gate still runs on the immutable 2026.9.6 SDK build pin;
   public-SDK journal/monitor contracts and packed imports still run across hosts.
   Four plugin-owned polling/error-classification cases were moved out of the
   old 48-case suite into an unguarded suite at `:6937`, preserving their HTTP
   error-code and misleading-text regressions on every host. The remaining
   44 private-storage cases are gated; candidate runs report 45 skips including
   the pre-existing private core-cancellation skip, not newly passing storage
   contracts. The sync keyed-store helper in this fixture is
   deprecated upstream for removal after 2026-12-31; it has no production
   caller here and needs migration when the SDK build pin changes.

3. **Advisory selection silently crosses lines; smoke is hidden by test red.**
   The old workflow tries `latest`, then `extended-stable`; a young 12.22
   therefore selects 11.35 rather than an older eligible 12.x. The new
   `.github/workflows/openclaw-compatibility.yml:17-22,34-37` has explicit
   `latest` and `extended-stable` matrix lanes. The selector chooses an eligible
   stable release on each tag's year/month line, no newer than its tagged head,
   failing clearly if that line has no eligible release. Selection fixtures
   prove young-head fallback, maturity, prerelease/head bounds and missing-line
   behavior. Build, units and packed smoke are separate steps (`:55-72`);
   smoke runs after unit failure whenever the build succeeded. Unit failure
   still fails the job. pnpm version, minimum age and build policy are unchanged.

## Compatibility floor

Keep `pluginApi >=2026.9.6`, `minGatewayVersion: 2026.9.6`, and the build pin.
No required production import is absent in any examined host: all 36 source/
built SDK specifiers pass the export audit. The pinned SDK's full tests retain
the REAL-storage gate. Production already prefers keyed-store V2 and falls
back to the legacy factory (`src/zulip/keyed-store.ts:24-29`). The private
factory symbol failure is not evidence for raising the floor or adding a
production fallback. This is not a new exhaustive certification of every
intermediate host since 9.6.

## Test-value and proof map

* **Question safety contract:** primary owner is the plugin store's public
  intercept/recognition boundary, exercised in `question-poll.test.ts` with the
  public gateway resolver controlled. Credible regressions include resolving a
  held or ambiguous choice, resolving after expiry, or clearing a hold early.
  These distinct checks remain. Upstream parser/manager tests were overlapping
  implementation coupling, not plugin proof; no production seam was removed
  because there were no production callers of those test-only imports.
* **Storage release contract:** primary owner is the pinned real-storage suite
  plus public-SDK monitor/journal tests. Queue-capacity, ordered checkpoint,
  replay, cancellation and failure preservation checks remain on the pinned
  SDK. The existing host-version guard is reused, not a new test-only API.
  Cross-host REAL-storage coverage is explicitly deferred, not replaced with
  a mock claimed to prove the host. A future cross-host storage harness should
  receive the queue through the actual plugin runtime API.
* **Polling error classification:** the monitor/client boundary owns the four
  misleading-text and real HTTP error-code cases. They remain unguarded and
  preserve negative queue-replacement assertions, distinct from positive
  recovery coverage. Independent review caught their initial accidental
  inclusion in the pinned group; the correction moves them without changing
  their assertions.
* **Selector contract:** primary owner is the pure registry selector, with
  deterministic tag/time fixtures. A young head must not silently change the
  tested release line. Missing eligible releases fail, rather than selecting
  a prerelease or another line. Workflow steps own independent smoke scheduling;
  that expression is statically reviewed, not locally executed by Actions.
* The named `test-value-audit` skill was unavailable to Dex; the logical
  contracts, owners, overlap decisions, seam scan and proof limitations are
  recorded here for independent review under the team protocol.

## Local evidence

Evidence root: `/Volumes/WorkingSpace/openclaw/tmp/zulip-compat-triage/`.

* `logs/run-{49206700119,50721779828,52217711538}.log`: requested `gh run view --log-failed` output.
* `logs/<version>-{install,build-before,test-before,smoke-install,smoke-before}.log`: baseline gates, with smoke run independently of unit failure.
* `logs/<version>-{build-after,test-after,question-after}.log`: candidate gates.
  Every host: 1597 Vitest passes, 45 explicit skips, 18 Node test passes.
  Pinned SDK: 1642 Vitest passes with no skips, 18 Node test passes.
* `logs/<version>-{plugin-install,plugins-list,gateway,probe}.log`: isolated archive install and actual host load/register/start/stop evidence.
* `gateway-probe.mjs`: exact isolated probe; `gateway-<version>/config.json`: probe configuration.
* `logs/pinned-{build,test}.log`, `logs/diff-check.log`: pinned release gates.
* `logs/selector-regression.log`: old selector chooses 11.35; new latest lane chooses 12.16 for the same young-12.22 fixture.
* `logs/2026.12.10-{build,test}-before-recheck.log`: repeat baseline against the repaired pnpm-10 dependency tree; the same 18 failures recur.
* `rex-analysis/monitor.test.proposed.diff`, `rex-analysis/RECEIPT.md`: independent async-storage investigation and experimental test-only proposal, not part of this patch.
* `logs/2026.12.10-storage-experiment.log`: separate local verification of that experimental proposal, not a candidate compatibility claim.

The initial global pnpm was 12.26.0 and refused ignored builds. The runner was
stopped, pnpm 10.23.0 was installed only under this disposable evidence root,
and the 12.10 disposable install was repaired with `CI=true` to permit pnpm's
normal module-layout replacement. No build scripts were approved or policy
overridden. The canonical checkout and its pinned dependencies were not installed
into or changed.
