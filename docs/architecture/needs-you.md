# Unified "Needs you" Inbox

A single header bell and modal collect every item that requires operator action across regular projects, Coordinators, and Assistants, with each item shown once.

## Scope and grouping

- **Global computation:** `GET /needs-you` (operator cookie only; rejects Bearer) computes the list once across the entire hub (`apps/server/src/needsYou/compute.ts`). Items are never duplicated across multiple Coordinator grants, and the inbox works even when no Coordinator is enabled.
- **Sections:** items are grouped by Coordinator first (for Coordinator-owned kinds and chats inside a Coordinator's own project), then by project (including Assistants). Within each tier, sections sort by their most urgent item kind and then by name.
- **Sidebar pill:** a Coordinator's **Needs you** pill in the sidebar counts only items carrying that Coordinator's `superId` (`needsYouForSuper`), not items from granted projects.

## Item kinds

Ordered by urgency (`NEEDS_YOU_ORDER` in `packages/shared/src/needsYou.ts`):

| Kind | Meaning | Dismissable |
|---|---|---|
| `pending_card` | Coordinator card awaiting approval | No |
| `paused_plan` | Coordinator plan paused | No |
| `spawn_approval` | Agent requested permission to start a delegate (within 24 h) | No |
| `waiting_interaction` | Live session blocked on a question or permission prompt | No |
| `stuck_request` | Coordinator work request with no progress | Yes |
| `errored_session` | Top-level chat stopped on `status: error` or a `manual`/`gave_up` usage-limit notice | Yes |
| `failed_handoff` | Handoff summariser failed (recorded in `handoffs.error`, migration 16) or the first turn after a handoff errored | Yes |
| `errored_child` | Delegate failed, stalled, or returned a degenerate result (24 h window) | Yes |
| `failed_timer` | Timed message failed to deliver (excludes timers superseded by newer activity) | Yes |
| `failed_schedule` | Scheduled job's latest finished run failed or timed out (ignores skipped runs) | Yes |
| `settled_while_disabled` | Coordinator result stored while the Coordinator was disabled (shown once re-enabled) | Via Deliver / Dismiss |
| `stale_task` | In-progress Global Task past `staleAfterHours` (when Global Tasks is enabled) | Yes |

## Rules

- **At most one error item per chat:** precedence is `failed_schedule` (latest run used that chat) → `failed_handoff` (turn errored) → `errored_child` / `errored_session`. A failed handoff summary on a chat that also stopped is dropped in favour of the error item.
- **Hidden while self-recovering:** chats with an in-flight turn, an active usage-limit watcher probe, or a pending non-operator timer (such as auto-resume) are omitted. Errored delegates are also omitted while their parent chat is in flight.
- **Viewing acknowledges errors:** `errored_session`, `errored_child`, `failed_handoff`, and `failed_timer` items require `since > last_viewed_at` (matching the sidebar unread dot). Marking a chat unread brings them back.
- **Windows:** 7 days for chats, handoffs, timers, and schedules; 24 hours for delegates and pending spawn approvals.
- **Exclusions:** archived chats, `/btw` side-question children, `schedule_home` rows, and archived jobs are excluded.
- **Dismissal:** `POST /needs-you/dismiss` `{ kind, refId }` (cookie only) stores a timestamp in `needs_you_dismissals` without modifying the underlying chat, task, or job. The item reappears if a newer occurrence has `since > dismissed_at`.

## Live updates

`createNeedsYouScheduler` (`apps/server/src/needsYou/updates.ts`) debounces pokes (2 s) and also ticks every 5 minutes for time-dependent items such as stale tasks.

- Compares a signature of `(kind, refId, since, detail)` across all items; when it changes, broadcasts `{ type: 'needs_you_updated' }`.
- Compares each Coordinator's own subset signature; broadcasts `super_updated` only when that Coordinator's items or explicit `changed` hints moved.
- Triggered by session/conversation/timer/task/spawn/schedule broadcasts, chat view changes (`subscribe`, `mark-read`, `mark-unread`), Global Tasks settings updates, and dismiss/card/request actions.

## Code map

| Area | Path |
|---|---|
| Shared types & order | `packages/shared/src/needsYou.ts` |
| WebSocket frame | `packages/shared/src/protocol.ts` (`NeedsYouUpdatedFrame`) |
| Global computation | `apps/server/src/needsYou/compute.ts` |
| Debounced scheduler & tick | `apps/server/src/needsYou/updates.ts` |
| Operator REST routes | `apps/server/src/routes/needsYou.ts` |
| Web helpers & sections | `apps/web/src/needsYou.ts` |
| Modal UI | `apps/web/src/components/NeedsYouModal.tsx` |
