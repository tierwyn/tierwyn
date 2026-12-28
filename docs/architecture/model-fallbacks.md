# Model Fallbacks

One reference for every place Tierwyn can try another model when the first one cannot do the job. Each feature keeps its own details in its own guide; this page lists them side by side with their shared limits.

## Shared rules

- **Order matters.** The primary is tried first, then each fallback top to bottom. Blank entries and repeats are dropped (first occurrence wins).
- **At most 20 fallbacks per list** (`MODEL_FALLBACKS_MAX`). The API answers 400 `at most 20 fallbacks` (or `<field>: at most 20 entries`) for a longer list. Stored lists that are longer are trimmed to 20 on read.
- **An empty list means no fallbacks**, which is the behaviour from before the feature existed.
- **A fallback never changes a running session.** Spawn and schedule fallbacks are chosen before the child starts. Usage-limit auto-resume starts a new turn.
- **Unknown usage counts as available.** Only a confirmed usage-limit card skips a model for quota.
- **Stop ends the list.** A cancel or Stop is never followed by another attempt.

## By feature

| Feature | Where to set it | Field | Fails over when | Guide |
|---|---|---|---|---|
| Sidecar jobs (enhance, describe, commit message, transcribe cleanup, TTS prep, `/btw`) | Settings → Sidecar LLMs, per site | `fallbacks` (typed targets) | the call errors, times out or answers empty | below |
| Compaction / handoff summariser | Settings → Compaction | `fallbackProfileIds` (default `['claude-code:opus-4.8']`) | summariser throws, times out or answers blank | [compaction-resume.md](compaction-resume.md), [handoffs.md](handoffs.md) |
| Spawn role | Spawn template role | `fallbackProfileIds` | the role's model cannot start, or shows a confirmed usage limit | [cross-agent-spawn.md](cross-agent-spawn.md) |
| Scheduled job (`spawn_child`) | Schedule editor | `fallbackProfileIds` (migration 11) | the job's model cannot start before the tick | [scheduled-jobs.md](scheduled-jobs.md) |
| Main chat after a usage limit | Settings → Compaction → Main chat fallbacks | `chatFallbackProfileIds` | **Continue with …** or auto-resume after a confirmed limit | [conversation-timers.md](conversation-timers.md#usage-limit-auto-resume-auto-resume) |

A spawned child uses its role's list for auto-resume (which never leaves the role's models). With no fallbacks, **Continue with …** offers every enabled model.

## Sidecar jobs

A sidecar site has a primary route plus optional ordered `fallbacks`. Each fallback is its own target:

| Backend | Entry fields | Notes |
|---|---|---|
| `direct` | `profile` (Direct LLM profile id), optional `directModel` | No implicit profile: an unknown or unconfigured profile is skipped. The primary may substitute the site default profile; fallbacks do not. |
| `agent_oneshot` | `adapter`, `model` | One tool-free session on an agent CLI. |
| `agent_readonly` | `adapter`, `model` | Same, but the agent may read the repo (`read`, `glob`, `grep`). Needs an absolute `cwd`. |

Adapters that can serve as a sidecar (they implement `oneShot`):

| Adapter | `none` | `read_only` |
|---|---|---|
| `claude-code` | yes | yes |
| `pi` | yes | yes |
| `copilot` | yes | yes |
| `deepseek` (DeepSeek Harness) | yes | yes |

DeepSeek Harness runs a one-shot as a private, locked-down session: the same `--patch` as the voice call, with an empty tool allow-list for `none`, or only `read`, `glob` and `grep` for `read_only` (the `tool-fs` and `tool-fs-search` rows stay on, every other tool row is disabled). Before the session starts, `dsh --dump-config` must show exactly that list, otherwise the attempt fails with "could not be locked down to a restricted tool set". A tool call outside the list aborts the attempt. `allowTools: true` is refused, `read_only` without an absolute `cwd` is refused, `{{` in operator text is neutralised because `dsh` expands it, and the session lives in a private `DSH_HOME` that is removed afterwards. Default timeout is 60 s (`none`) or 120 s (`read_only`).

**Skipped entries.** A target is skipped, not failed, when it names an unknown adapter or one without `oneShot`, an unsupported mode, a missing or unconfigured profile, or lacks an absolute `cwd` for read-only. When the site needs repo access (`agent_readonly`, or a read-only override), any fallback that cannot read the repo (a direct profile or a tool-free agent) is skipped. Duplicate runtime targets (same adapter, model and mode, or the same direct profile and model) are tried once.

**Rate-limit cooldown and cached usage check.** When a sidecar target fails with `rate_limit` (HTTP 429/402, Z.AI codes `1113`/`1308`, quota, usage limit, limit exhausted, insufficient balance, no resource package, too many requests, weekly/5-hour limit, credit balance too low, or "hit your limit"), it is marked cooling down in memory for 10 minutes (`RATE_LIMIT_COOLDOWN_MS`, cleared on success or server restart). Cooldown keys are shared across modes on the same host (agent: `adapter`, `model`, and `remoteHostId`; direct: provider, URL, and model), so a 429 on `describe` (`none`) also cools down `btw` (`read_only`) on the same model without affecting remote hosts. Targets that are cooling down or already marked limited by a synchronous cache-only usage-card lookup (`sidecarDeps.isUsageLimited`, never blocking on a network probe) are moved to the end of the attempt order (logged as `<label> cooling down, trying it last` or `<label> usage card limited, trying it last`) rather than dropped, so they are still tried if every healthy fallback fails or all targets are limited.

### Time limits

| Limit | Value |
|---|---|
| Per attempt | the site's `timeoutSecs` (5–600 s; site defaults: transcribe 60, enhance 60, tts 60, describe 30, commit 120, btw 240; with nothing set, a Direct LLM route uses its profile's timeout and an agent route 60 s). Read-only agents use at least 120 s. |
| Whole list | twice the per-attempt time; `enhance` and `commit` cap it at 150 s |
| Later attempts | also bounded by the caller's outer deadline (HTTP request or lock), so the list never outlives the request |

An attempt that would get under 1 s is not started; the error then ends with `N not tried: out of time`. If every entry fails the call throws `All models failed: <label> (<reason>); …`. A content refusal ends the list immediately (it is not retried on another model). A cancelled request stops before the next attempt. The model that actually answered is recorded (for `/btw`, on the answer).

## Compaction summariser

Settings → Compaction holds `preferredProfileId` and `fallbackProfileIds`. Each summariser call has 120 s; the whole list gets 240 s. A blank summary is a failure. Compaction shares the same 10-minute rate-limit cooldown key format (`agent|<agentType>|<model>|`) and cache-only `isUsageLimited` ordering hook as sidecar sites (when `resolveModel` is passed, the resolved model name is used). After the list, the transcript handoff applies, then `fresh`. An explicit `/btw` priming override tries the remaining `fallbackProfileIds` but not the preferred profile. Details: [compaction-resume.md](compaction-resume.md#failure-and-fallback-summary).

## Spawn roles and scheduled jobs

Both lists are evaluated by the same pre-start selector, in order. A model is skipped when it is disabled, missing, not installed on the project's host, host disconnected, limited (confirmed usage-limit card), refused by the current permission or MCP mode, unable to take images when the prompt has them, not allowed in an isolated project, Grok Bot, or a repeat. If nothing is usable the spawn or run fails with `All profiles unavailable: …`; a disconnected host ends the walk at once with `not available on host`. A marker naming the skipped primary and the reason is added to the parent spawn line, the child transcript and the result. A job that resumes a bound conversation (`resume_conversation`, `inherit`) has no fallbacks.

## Main chat and usage limits

`chatFallbackProfileIds` feeds **Continue with …** on the newest usage-limit notice and the `auto-resume` timer. The attempt and deferral caps (`usageAutoResumeMaxAttempts`, `usageAutoResumeMaxDeferMs`) are in [conversation-timers.md](conversation-timers.md#usage-limit-auto-resume-auto-resume). A turn sent with per-message options only falls back to the same agent, so a restriction is never dropped automatically. Roster lock: a child never moves outside its role's list on its own; only the operator's **Continue with …** can, when the role has no fallbacks.
