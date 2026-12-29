# System Architecture

How Tierwyn is put together: the pieces, how a prompt moves through them, and the
domain model underneath. Every claim here carries a `path:line` reference to the
code it was derived from; this page is re-derived from source, not paraphrased
from older docs.

Tierwyn is a single-user web UI + API server that drives multiple AI coding
agents (14 CLIs: Claude Code, Pi, OpenCode, KiloCode, Antigravity, Hermes,
Codex, Grok Build, Kiro, Qwen Code, Kimi Code, OpenClaw, GitHub Copilot, and
DeepSeek, plus the Grok Bot desktop app driven over CDP) from a browser. It spawns each agent's local CLI as a subprocess; there is no vendor
model API and no Anthropic API key anywhere in the server
(`apps/server/package.json:17-30`; the only agent SDK dependency is
`@anthropic-ai/claude-agent-sdk` at `apps/server/package.json:18`, which wraps
the local `claude` CLI).

## The three workspaces

The repo is an npm-workspaces monorepo (`package.json:19`):

| Workspace | Package | Role |
|---|---|---|
| `apps/server` | `@tierwyn/server` | Express REST + WebSocket server, agent adapters, SQLite persistence, schedulers (`apps/server/src/index.ts:755`, `:2035`) |
| `apps/web` | `@tierwyn/web` | React SPA (Vite); dev server on 5173, prod preview on 4173 (`apps/web/vite.config.ts:78`, `:87`) |
| `packages/shared` | `@tierwyn/shared` | The contract boundary: event, protocol, adapter, and domain types both sides compile against (`packages/shared/src/index.ts`, 46 re-exported modules) |

`@tierwyn/shared` is the only package the other two both depend on; it is built
first.

## Component map

```mermaid
flowchart LR
  subgraph web["apps/web (React SPA)"]
    ui[UI components]
    wsclient[ws.ts WebSocket client<br/>apps/web/src/ws.ts:197]
  end

  subgraph server["apps/server (Express + WS, single process)"]
    http[HTTP routes<br/>apps/server/src/index.ts:755]
    wsguard[WS upgrade auth<br/>apps/server/src/index.ts:2035]
    hub[SessionHub<br/>apps/server/src/sessionHub.ts:7]
    sm[SessionManager<br/>apps/server/src/sessionManager.ts:1116]
    reg[AdapterRegistry<br/>apps/server/src/registry.ts:37]
    sched[JobScheduler + dispatch<br/>apps/server/src/index.ts:588-646]
    repos[repositories/*<br/>apps/server/src/repositories/]
    db[(SQLite WAL<br/>apps/server/src/db/index.ts:8)]
  end

  subgraph agents["Agent CLIs (local subprocesses)"]
    a1[claude / codex / hermes / ...]
  end

  ui -- "REST (JSON)" --> http
  ui -- "ClientFrame" --> wsguard
  wsguard --> hub
  http --> sm
  http --> repos
  sched --> sm
  sm -- "registry.create()" --> reg
  reg -- "AgentAdapter.start()/sendPrompt()" --> a1
  a1 -- "streamEvents(): NormalisedEvent" --> sm
  sm -- "ServerFrame" --> hub
  hub -- "ServerFrame" --> wsclient
  sm --> repos
  repos --> db
```

Key server-side pieces, all constructed in one boot sequence
(`apps/server/src/index.ts`):

1. `loadEnv` runs before anything else (`apps/server/src/index.ts:1`).
2. Auth config loads and fails fast: with no secrets the server boots
   **fail-closed**: every protected route and the WS upgrade are rejected
   (`apps/server/src/index.ts:195-217`, `apps/server/src/auth/config.ts:47-56`).
3. SQLite opens (`TIERWYN_DB`, default `./data/tierwyn.db`; prod conventionally sets `./data/prod.db`), migrations run, seeds apply
   (`apps/server/src/index.ts:254-261`).
4. The catalogue loads and all 15 adapter types (14 CLIs + the Grok Bot desktop app) register into one
   `AdapterRegistry` (`apps/server/src/index.ts:317-340`,
   `apps/server/src/adapters/registerAll.ts`, `apps/server/src/registry.ts:37`).
5. Model discovery, `SessionManager`, `JobScheduler`, and the nightly retention
   scheduler start (`apps/server/src/index.ts:343`, `:406`, `:588-646`,
   `:683`).
6. Express mounts routes; public health/auth first, then dual-auth
   spawn/schedule-agent routes, then the cookie-gated bulk
   (`apps/server/src/index.ts:755-1340`).
7. HTTP + WS listen; after bind, `PORT`/`HOST` are deleted from `process.env`
   so agent subprocesses cannot re-bind the server's port
   (`apps/server/src/index.ts:2288-2312`).

## Life of a prompt

A prompt travels browser → WebSocket → SessionManager → adapter subprocess →
normalised events → back out to every subscribed client, and into SQLite:

```mermaid
sequenceDiagram
  participant B as Browser (ws.ts)
  participant W as WS handler (index.ts:2043)
  participant H as SessionHub
  participant S as SessionManager
  participant A as AgentAdapter (CLI subprocess)
  participant D as SQLite (repositories)

  B->>W: ClientFrame {type:"prompt", ...}
  W->>H: subscribe(conversationId)
  W->>S: handlePrompt(input) (sessionManager.ts:1447)
  S->>D: persist prompt event
  S->>A: registry.create(agent) → start(config) + sendPrompt(text)
  loop every agent output
    A-->>S: streamEvents() emits NormalisedEvent (adapter.ts:121)
    S->>D: persist event
    S->>H: broadcast(conversationId, EventFrame)
    H-->>B: ServerFrame {type:"event", event}
  end
  A-->>S: 'end'
  S->>H: session_ended + conversation_updated(status)
```

Client frames are a closed union: `prompt`, `command`, `subscribe`,
`stop`, `steer`, `cancel_steer`, `edit_steer`, `interaction_response`,
`ping`, `stop_helper`, `background_helper` (`packages/shared/src/protocol.ts`). Server frames are
a closed union defined alongside them in `packages/shared/src/protocol.ts`.
Everything an agent produces is a `NormalisedEvent`; a 12-variant union
(`prompt`, `message`, `tool_call`,
`tool_result`, `file_change`, `status`, `error`, `steer`,
`interaction_request`, `interaction_resolved`, `helper`, `compaction`) defined in
`packages/shared/src/events.ts`.

Delivery is two-tier (`apps/server/src/sessionHub.ts:7-60`):
`sessionHub.broadcast(conversationId, frame)` reaches sockets subscribed to that
conversation (`:49-55`), while `broadcastAll` / `fanOpenClients` reach every
connected operator socket for global signals like `conversation_updated`,
`schedule_updated`, and `session_started`/`session_ended`
(`apps/server/src/index.ts:352-495`).

Mid-run operator input rides the same socket: `steer` frames either inject into
the live turn or queue as a follow-up (`SessionManager.steerSession`,
`apps/server/src/sessionManager.ts:3600`); `interaction_response` answers a
permission/question request the adapter raised
(`apps/server/src/sessionManager.ts:4088`).

## Life of a scheduled tick

`JobScheduler` polls and fires jobs; each tick dispatches a prompt into a
conversation through the same `SessionManager` path, then finalises the run:

```mermaid
sequenceDiagram
  participant J as JobScheduler (index.ts:588)
  participant Dt as dispatch (schedules/dispatch.ts)
  participant S as SessionManager
  participant H as SessionHub
  J->>Dt: tick due (job, step, pending context)
  Dt->>S: handlePrompt(tick prompt)
  S-->>Dt: conversationId
  S-->>H: schedule_updated (runStatus: running)
  Note over S: agent runs as in the prompt flow
  Dt->>J: onComplete(runId, result)
  J->>J: finalizeRun(runId, result)
  J->>H: schedule_updated (runStatus: final)
```

Details: [scheduled-jobs.md](scheduled-jobs.md) (engine and step transitions),
[schedule-packs.md](schedule-packs.md) (pack bundles),
[agent-schedule-discoverability.md](agent-schedule-discoverability.md).

## Domain model

The baseline schema (`apps/server/src/db/migrations/001_baseline.sql`) holds
every table. The core spine and its foreign keys:

```mermaid
erDiagram
  projects ||--o{ conversations : "project_id"
  conversations ||--o{ events : "conversation_id"
  conversations ||--o{ sessions : "conversation_id"
  conversations ||--o{ checkpoints : "conversation_id"
  conversations ||--o{ spawn_edges : "parent/child"
  conversations ||--o{ spawn_requests : "parent"
  conversations |o--o{ conversations : "parent_conversation_id"
  projects ||--o{ schedule_jobs : "project_id"
  schedule_jobs ||--o{ schedule_runs : "job_id"
  schedule_jobs ||--o{ schedule_steps : "job_id"
  schedule_steps |o--o{ schedule_steps : "depends_on_step_id"
  schedule_runs |o--o{ conversations : "bound_conversation_id"
  agents ||--o{ agent_models : "agent_id"
  agents ||--o{ sessions : "agent_id"
  agent_models |o--o{ sessions : "agent_model_id"
```

Foreign-key sources (all in `001_baseline.sql`): `projects → conversations`,
`conversations → events`, `sessions`, `checkpoints`, `spawn_edges`,
`spawn_requests`, self-parent, `schedule_jobs`, `schedule_runs`, `schedule_steps`.

The transcript is append-only `events` rows keyed by `session_id`
(`001_baseline.sql`); conversations are the unit of UI, retention,
archiving, and spawn parentage. Most reads and writes go through the
repositories layer (`apps/server/src/repositories/`); some routes and modules
also query the database handle directly. The process-wide handle is installed at
boot (`apps/server/src/db/index.ts:18`).

## Where to go deeper

| Subsystem | Page |
|---|---|
| Adapter command/skill discovery | [command-discovery.md](command-discovery.md) |
| Token usage & compaction | [agent-usage.md](agent-usage.md) |
| Browser notifications | [browser-notifications.md](browser-notifications.md) |
| Checkpoints & rewind | [checkpoints.md](checkpoints.md) |
| Git working tree panel | [git-working-tree-panel.md](git-working-tree-panel.md) |
| Conversation descriptions | [conversation-descriptions.md](conversation-descriptions.md) |
| Retention lifecycle | [conversation-retention.md](conversation-retention.md) |
| Cross-agent spawn & token caps | [cross-agent-spawn.md](cross-agent-spawn.md) |
| Dictation (Whisper) | [dictation.md](dictation.md) |
| Handoffs | [handoffs.md](handoffs.md) |
| Model discovery | [model-discovery.md](model-discovery.md) |
| Prompt collection | [prompt-collection.md](prompt-collection.md) |
| Schedule packs | [schedule-packs.md](schedule-packs.md) |
| Scheduled jobs engine | [scheduled-jobs.md](scheduled-jobs.md) |
| Agent schedule discoverability | [agent-schedule-discoverability.md](agent-schedule-discoverability.md) |

The full index, including sandbox, Remote Hosts, plugins, MCP, project memory,
Coordinator and Assistants, is in [`docs/README.md`](../README.md).
