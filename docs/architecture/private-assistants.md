# Assistants

An **Assistant** is a general-purpose agent that runs in **its own sealed folder**. It sees nothing else unless you allow it. Code/DB kind is `isolated`; the UI name is **Assistant**.

Threat model: [SECURITY.md § Assistants](../../SECURITY.md#assistants). Sandbox engine: [sandbox.md § Isolated / Assistant shape](sandbox.md#isolated--assistant-shape). Coordinator comparison: [super-agent.md](super-agent.md).

---

## Names

| What people see | Name in the code, database and web addresses |
|---|---|
| **Coordinator** | `super` |
| **Assistant** | `isolated` (its web addresses already use `assistants`) |

Anything people read uses the new names; code keeps the old ones, including for new features.

## Which one do I want?

Every surface uses the same three sentences:

| Concept | One-liner | Its question |
|---|---|---|
| **Project** | Agents work **in your code folder**. | *What should change in this repo?* |
| **Coordinator** | **Delegates work across your projects.** It reads the projects you choose and starts work in them with your approval. | *Should this become work in my projects?* Yes. |
| **Assistant** | A general-purpose assistant in **its own sealed folder**. It sees nothing else unless you allow it. | *Help me with something that isn't (or shouldn't touch) a repo.* |

| | Project conversation | Coordinator | Assistant |
|---|---|---|---|
| Purpose | Do work in a repo | Oversee projects, propose work | General tasks: research, writing, media, scratch code |
| Where it runs | Your project folder (rw) | Private workspace | Private workspace (its own folder) |
| Sees your projects | Its own project, fully | Granted projects, **read-only** | **None** by default. Opt-in, read-only. |
| Writes files | Yes, in the project | No (workspace scratch only) | Yes, **only in its own folder** |
| Internet | Unrestricted (host network) | Model API only | Model API only by default; **Public** and/or **Local network** switches |
| Plugins | Capability profile (default `all`) | None (usage telemetry only) | Capability profile (default **none** / `minimal`) |
| Starts other agents | Yes (spawn, schedules) | Only via **cards you approve** | Yes, if you give it a delegation roster. Helpers stay **inside the same box**. |
| Conversations | Many per project | **One** inbox per Coordinator | **One** inbox per assistant (forks & `/btw` are hidden side threads) |
| Sandbox | Optional (Settings → Sandbox) | Always on, own shape | Always on, own shape (same engine as Coordinator) |
| Agent CLIs | All | claude-code (codex opt-in) | any sandboxable CLI with an isolation row (`claude-code`, `codex`, `pi`, `antigravity`, `deepseek`); free composer picker |
| Created from | Sidebar **+ Project** | Coordinators group **+** | Assistants group **+** |

Rule of thumb: **Changing a repo → Project. Watching repos → Coordinator. Anything else → Assistant.**

---

## Isolation layers

Four independent layers. The first three are **walls** the agent cannot change. The fourth is **courtesy**: it asks you before it acts *inside* the walls.

| # | Layer | Question | Mechanism | Who sets it | Default |
|---|---|---|---|---|---|
| 1 | **Disk** | What files can it see or change? | bwrap mount namespace: own folder rw; toolchains + system ro; granted projects ro + masks; dummy home with copied creds only; everything else absent | You (assistant settings) | own folder only |
| 2 | **Network** | Where can it connect? | `--unshare-net` + proxy socket: model API always; **Public internet** and **Local network** switches. The hub machine itself, loopback and metadata are never reachable. Provider web tools are off unless Public is on. | You | Model API only |
| 3 | **Tierwyn API** | Which Tierwyn features can it call? | Bearer `{plugin, memory}` plus `spawn` only when a delegation template is set; hub-socket path allowlist built from those caps; capability profile scopes plugins | You | no plugins, no delegation |
| 4 | **Tool approvals** | Does it ask before running a command or editing a file? | Adapter permission mode (`bypass` / `auto` / `prompt`), as for any conversation | You (global or per-chat) | follows the global setting |

Key consequences:

- **The walls hold even in `bypass`.** A bypass-only CLI can do anything *inside* its folder, and nothing outside it.
- **Safe mode** (`interactionMode !== 'bypass'`) normally greys out bypass-only CLIs. Assistants are exempt by default (**Settings → Assistants → Allow bypass-only adapters**, default **on**). Spawn approval is unchanged.
- **Helpers** inherit layers 1–3 (same project; a profile can only narrow) and run `bypass` internally, as children do today.
- **Hub-side sidecars** (`/btw`, Enhance, the handoff summariser) force tools-off and no project `cwd`, so a prompt-injected transcript cannot read the host filesystem.

Compared with the others:

- *Project + normal sandbox:* layer 1 only, and loosely (rw project, rw `~/.<agent>`, host network).
- *Project, no sandbox:* layer 4 only.
- *Coordinator:* layers 1–3 with a fixed shape (read-only everywhere, no plugins, delegation only through cards).

---

## Network

Always `--unshare-net`. A name that nothing could allow is refused **without being looked up**, so DNS is not a way out. IP, CIDR and `private` rules cover IP addresses and **local names** only (a single label, or ending `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.localdomain`). A LAN device on a normal domain name needs a hostname or wildcard rule, for example `*.home.example.com`. Egress goes only through the forwarder, which classifies the **resolved IP** and connects to that same IP (no DNS-rebinding window). `TIERWYN_OUTBOUND_ALLOW` does **not** widen assistants.

Two independent switches on top of the always-on model API:

| Switch | What it opens | Default |
|---|---|---|
| **Public internet** | Any public IP, ports **80 and 443** only | Off |
| **Local network** | Private-class IPs that match a `localRules` entry | Off (Local on with zero rules is **400** `local_needs_rule`) |

There is no “internet off” mode: a model CLI needs its provider API. Both switches off = **model API plus any Allowed sites**.

### Allowed sites

A per-assistant list of public site names (≤32), for example a model provider the adapter row does not list (`openrouter.ai`). They are treated like model API hosts: **port 443 only** (the bridge does not check that the traffic is HTTPS), **public addresses only**, reachable even with Public off. Plain names only: no scheme, port, path, wildcard or IP address (**400** `site_bad_host`). The operator edits the list in **Settings → Assistants → Reach**; the agent cannot. It applies to every adapter. It does not turn on DeepSeek's web tools. Anything the assistant can read, granted projects included, could be sent to a listed site (so adding a site to an assistant with readable projects, or granting a project to one with sites, needs the typed confirmation `allow web with projects`), and a listed service that fetches web pages for you can bring public content back, and a shared CDN or multi-tenant host is only as narrow as its name.

### Address classes

| Class | Examples | Public | Local | Never |
|---|---|---|---|---|
| Model API host(s) | `api.anthropic.com` | always allowed | | |
| Public | anything `isPublicAddress` accepts | ✔ 80/443 | | |
| Private / LAN | `10/8`, `172.16/12`, `192.168/16`, `100.64/10` (CGNAT), IPv6 ULA `fc00::/7` | | ✔ only what a rule allows | |
| **Always blocked** | loopback; link-local; cloud metadata (`169.254.169.254`, `fd00:ec2::254`, `100.100.100.200`); multicast/broadcast; **every address of the hub machine** (LAN IPs included) | | | ✔ |

The hub’s own addresses are read from `os.networkInterfaces()` at bridge start. A public address that belongs to a router in front of the hub is not among them, so it counts as any other public address. Without that rule, the web preview, Piper/Kokoro, or other hub-local services would be one hop away. Reach a service **on the hub** with a plugin, not Local rules.

A hostname rule whose name resolves to a public IP **does not match** (so `nas.lan` pointing at a public IP cannot bypass the Public switch). Rules into blocked classes are rejected at save (**400** `rule_blocked_dest`).

### Local rules

Each rule pairs a destination with its own ports (≤32 rules; duplicates merged):

| Form | Example | Matches when |
|---|---|---|
| Single IP | `192.168.1.20` | resolved IP equals it |
| CIDR | `192.168.1.0/24` | resolved IP inside it (CIDR must sit in private ranges); names must be local ones (see above) |
| Hostname | `nas.lan`, `homeassistant.local` | requested name equals it (case-insensitive) **and** resolved IP is private |
| Wildcard suffix | `*.lan` | requested name ends with the suffix **and** resolved IP is private |
| `private` | keyword | any private-class IP (UI: “Any device on my local networks”) |

**Ports:** `80,443`, a single port, a range (`8000-8100`), or `*` (any TCP; warned in the UI). Public internet ports stay fixed at 80/443 — there is no public-side rule list.

Local in practice is **HTTP(S) to LAN services** (a NAS web UI, Home Assistant, an internal git forge, a local LLM on `:11434`). Non-HTTP protocols do not go through an HTTP proxy.

**Test a destination** before the agent hits it: **Settings → Assistants** has a check box that calls `POST /assistants/:id/network/test` `{ host, port }` and reports allowed/blocked plus the matching rule or reason. Suggestions (`GET /assistants/network/suggestions`) come from the hub’s private subnets (e.g. this LAN on 80/443).

### Coupling the UI must show

1. **Provider-side tools.** Claude Code `WebSearch`/`WebFetch` and Codex `web_search` run on the provider’s servers, so the netns does not stop them. With Public **off**, adapters apply lockdown (`superLockdown` / equivalent). With Public **on**, those tools may stay on. Local does not affect them.
2. **Egress plugins.** A profile that grants `firecrawl` (or any plugin with hub-side HTTP) is internet access even with Public off. The settings panel warns when granted plugins fetch the web.

**Public internet + readable project grants** together is the trifecta. Creating or widening that combination requires typing `allow web with projects`. Narrowing does not.

---

## Disk and dummy home

| Path / resource | Access |
|---|---|
| `<dataDir>/isolated/<projectId>/` (the space) | **rw**, cwd; `git init`’d at create (0700) |
| `$HOME` | tmpfs. Toolchains bound read-only. |
| Agent config (`~/.claude`, `~/.codex`, `~/.pi`, …) | **Not** bound. Inbox dummy home `<dataDir>/isolated-home/<projectId>/<agentType>/` (outside the space) holds **copied** credential files (0600); forks and spawn children get isolated thread homes at `<dataDir>/isolated-home/<projectId>/threads/<conversationId>/<agentType>/`. Thread homes live under the assistant's home directory and are deleted with the assistant. Native session dirs are kept only on flowing turns (`preserveSession`). |
| Granted projects | ro at `realpath`, secret masks overlaid |
| Operator home, other projects, hub data dir, `/etc/tierwyn` | not mounted |
| Network | own netns; only the forwarder’s `proxy.sock` and `hub.sock` |
| Hub API | only via `hub.sock`; cookies stripped; paths from the token + profile |
| IPC / PIDs | `--unshare-ipc`, `--unshare-pid`, `--die-with-parent` |

Before every spawn, planted agent config inside the space is wiped (`ISOLATED_WORKSPACE_WIPE`: `.mcp.json`, `.claude`, `.codex`, `.pi`, `.antigravity`, `.dsh`, `CLAUDE.md`, `AGENTS.md`, …). The agent cannot keep those files; operator instructions go through project **rules**.

**Fail closed.** Missing `bwrap`, `bwrap --unshare-net`, or the forwarder refuses the turn (`isolated_sandbox_unavailable`). There is never a silent unsandboxed fallback. Settings → Sandbox does not apply.

v1 is **hub only**. Binding an assistant to a Remote Host is refused (`isolated_remote`).

---

## Tokens, plugins, memory, spawn

Isolated sessions mint `{plugin, memory}`, plus **`spawn`** only when a delegation template is set. **Never** `schedule`, `mesh`, or `tasks`. The capability profile (`minimal` by default) narrows plugins further.

Hub-socket allowlist is built from that set (`hubPathAllowFor`): `/agent/help/` always; `/agent/plugins/` only if the profile grants any plugin; `/agent/usage` only if `usage`; `/agent/memory` and `/agent/search` when `memory`; `/spawn` when `spawn`.

- **Memory:** own project only. Grants cover **files**, never memories or chat history.
- **MCP:** no registry MCP injection. Dummy home + workspace wipe already kill native MCP. Codex still fail-closes if native MCP loads.
- **Spawn:** the child is the same isolated project (same box, toggles, grants). `worktree` workdir is refused. A non-isolatable profile is **400** `isolated_profile` at dispatch and again at session start.
- All assistant / grant / settings writes are **cookie-only**. Agents have no route to them.

---

## Lifecycle

| Action | What happens |
|---|---|
| **Create** | Sidebar Assistants **+**, or Settings → Assistants. Cookie `POST /assistants`. Server assigns the space under `<dataDir>/isolated/<id>/` (0700, `git init`) and creates the single inbox conversation (`projects.assistant_conversation_id`) in the same transaction, returning `conversationId`. Defaults: enabled, both network switches off, profile `minimal`, 60-minute idle reset, no grants, no delegation template. Refused if the isolated sandbox is not ready. |
| **Chat & context** | **One** inbox conversation per assistant (`POST /conversations` into an isolated project returns **409** `assistant_single_conversation`; inbox is exempt from idle retention archival). Context is self-managed via `decideInboxResume` (per-assistant `idleResetMinutes` + optional `compactAtTokens`). The composer model picker stays free: switching models inside the idle window carries context via summary (no handoff modal); after idle reset the turn starts fresh. `/btw` and rewind-forks create hidden archived side threads. The **Assistant Sandbox** bar above the composer (**Access**) opens the read-only **Sandbox access** modal; **Edit in Settings** jumps to Settings → Assistants. |
| **Enable / Disable** | Per-assistant **Enable** toggle in Settings or row overflow. Disabling reaps live/parked sessions and rejects turns with `assistant_disabled`. |
| **Stop sandbox** | Stops the current sandbox; the next message starts a fresh one. Asks for confirmation while a turn is live. Saving network settings already does this. `POST /assistants/:id/restart`. |
| **Archive Keep** | Hides the assistant from the sidebar. Inbox conversation, folder, and memories stay. Default button. |
| **Archive Wipe** | Same hide, plus deletes folder contents **and** every memory row for that project (pending suggestions included) in one transaction. Promoted rules / global presets stay (operator-owned). Restored assistant starts with empty memory if wiped. |
| **Unarchive** | Restores the sidebar row and re-ensures the space. |
| **Delete** | `DELETE /assistants/:id`. **409** `helpers_running` unless `?force=1`. Archives, reaps sessions, archives the inbox conversation to `data/archive/<id>.jsonl` (aborts **409** `archive_failed` with the row kept if a write fails), then removes DB rows, space, and dummy home (including all `threads/` homes). Confirm names folder size. |

`GET /projects` **omits** isolated projects. `POST /projects` rejects `kind: 'isolated'` (one create path). `PATCH rootPath` and `POST /projects/:id/move` return **409** for isolated.

Getting files out: the topbar File browser (`GET /files/list`) on the assistant root, plus plugin artifacts on the hub. Promoting a file into a real project is an operator action (not in v1).

---

## UI

| Surface | What it is |
|---|---|
| Sidebar **Assistants** group | Directly above Coordinators, rendered via the shared `AgentInboxGroup` component (identical header and **+** button). One row per non-archived assistant; clicking opens its single inbox conversation. Row overflow: Settings… / Enable or Disable / Archive… (Keep or Wipe) / Delete…. |
| **New Assistant** modal | Name, optional Public / Local / grants / profile. Trifecta confirm when Public + grants. Opens the newly created inbox `conversationId`. Footer on New Project: “Not working on a repo? Create an Assistant.” |
| **Settings → Assistants** | Mirrors Coordinator Settings card-for-card: **Header** (`SelectDropdown` switcher, status badge, Enable toggle, Display name, Capability profile), **Reach** (Public / Allowed sites / Local rules + network test), **Access** (project grants table + hidden-file masks), **Timing** (idle reset minutes + compaction threshold), **Lifecycle** (workspace usage, Archive Keep/Wipe, Delete), and **Global Controls** (kill switch, allow bypass-only). Public + grants widening uses a Coordinator-style typed confirm modal (`allow web with projects`). |
| **Assistant Sandbox** bar above the composer | Read-only Sandbox access: files (rw/ro/hidden + mask counts), network (Public, Local rules, model hosts and Allowed sites, always-blocked), tools (profile, plugins, web-plugin warning, memory, delegation). |

---

## Adapters

A CLI needs an `ISOLATED_ADAPTERS` row (`packages/shared/src/isolation.ts`): which files are credentials vs history, proxy env, and model API hosts. Without a row, the picker greys the agent out.

Shipped rows: **`claude-code`**, **`codex`**, **`pi`**, **`antigravity`**, **`deepseek`**. Never supported: **`grok-bot`** (desktop app). Other CLIs land as later isolation rows; until then they stay greyed.

**DeepSeek Harness** takes its provider key from Settings → Agents (the env vault: `DEEPSEEK_API_KEY`, `ZAI_API_KEY` or `OPENROUTER_API_KEY`). The DeepSeek API host is built in; add the host for another provider, such as `api.z.ai` or `openrouter.ai`, under Allowed sites. The host's `~/.dsh/.credentials.yaml`, `settings.yaml`, `cordis.patch.yml`, and `.env` are never copied into the dummy home. Sessions run with a verified lockdown patch (`--dump-config` checked before the first prompt) that disables plugin/schedule/MCP management and session telemetry/log upload; `tool-web` (`web_search` and `web_fetch`) follows the **Public** switch. A `.env` file that the agent writes into its own space can stop DeepSeek from starting (it fails closed); delete that file to recover.

**Antigravity** needs the hub's **file-backed** login (Settings → Agents → Antigravity → Log in). One login serves every assistant: the token is copied one-way into each dummy home at launch. The token is a full Google OAuth token (`cloud-platform` scope), so use a dedicated Google account. Antigravity's web tools run on Google's servers over the model host, so the network toggle does not stop them (same class as Pi). The slash-command list shows hub skills the assistant cannot load. The egress list includes `daily-cloudcode-pa.googleapis.com` (`agy acp`'s default `--cloud_code_endpoint`), `cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`, and `www.googleapis.com` (which also serves Google Cloud Storage and other Google APIs, so treat it as Google-API-wide egress for anyone holding the staged token).

**Blocked hosts.** A failed turn's error lists hosts the network bridge refused during that turn. For a provider you chose, add the host under Allowed sites (Pi needs this too for built-in providers without a `baseUrl` in `~/.pi/agent/models.json`). A host the agent CLI itself always needs belongs in the adapter's `egressHosts` row in `packages/shared/src/isolation.ts`.

---

## REST (cookie-only)

| Route | Role |
|---|---|
| `GET /assistants` | List + `sandboxReady` + global `{ killSwitch, allowBypassOnly }` |
| `POST /assistants` | Create (`name`, isolation fields, optional `confirm`); creates the inbox conversation and returns `conversationId` |
| `PATCH /assistants/:id` | Name / isolation (`enabled`, `idleResetMinutes`, `compactAtTokens`, network, masks) / default profile / template; security/disable changes reap parked sessions |
| `POST /assistants/:id/restart` | `{ confirm? }`; stop the current sandbox (`confirm: true` required while a turn is live) |
| `DELETE /assistants/:id` | Delete (`?force=1` while helpers run) |
| `POST /assistants/:id/archive` | `{ wipe?: true }` |
| `POST /assistants/:id/unarchive` | Restore |
| `GET/PUT /assistants/:id/grants` | Grant CRUD (`{ targetProjectIds, confirm? }`); target must be a non-system, non-isolated hub project |
| `DELETE /assistants/:id/grants/:grantId` | Remove one grant |
| `GET /assistants/:id/usage` | `{ files, bytes }` for the space |
| `POST /assistants/:id/network/test` | `{ host, port }` → `{ allow, ip, rule? }` or `{ allow: false, reason, ip? }` |
| `GET /assistants/network/suggestions` | Hub LAN CIDR suggestions |
| `GET /assistants/adapters` | `{ supported, unsupported }` |
| `GET\|POST /settings/assistants` | Global kill switch + allow bypass-only; turning kill **on** reaps every assistant |

Bearer requests to these routes are **401**. Isolation changes and grant writes reap parked sessions of that assistant.

`GET /conversations/:id/sandbox` includes an `isolated` block for assistant chats (same data as the Sandbox access modal).

---

## Prerequisites

Enable is refused when the isolated sandbox is not ready (`sandboxReady` on `GET /assistants` and `GET /settings/assistants`):

| `reason` | Fix |
|---|---|
| `bwrap missing` | Install bubblewrap; see [sandbox.md](sandbox.md) |
| `bwrap --unshare-net unavailable` | User namespaces / AppArmor; `tierwyn setup` can install `tierwyn-bwrap` |
| `forwarder missing` | Build the server; needs `dist/super/forwarder.mjs` (shared with Coordinator) |

`tierwyn doctor` reports `bwrap --unshare-net`. A global kill switch blocks every assistant launch until turned off (it does not auto-resume).

---

## Code map

| Area | Path |
|---|---|
| Shared types + defaults + rule parse | `packages/shared/src/isolation.ts` (`ISOLATED_ADAPTERS`, `ISOLATION_DEFAULTS`) |
| Space + dummy home | `apps/server/src/isolated/space.ts`, `repositories/isolated.ts` |
| Launch + grants + hub paths | `apps/server/src/isolated/launch.ts`, `access.ts` |
| Cookie routes | `apps/server/src/routes/assistants.ts` |
| Net bridge / policy | `apps/server/src/sandbox/netBridge.ts`, `netPolicy.ts`, `isolatedLaunch.ts` |
| bwrap isolated spec | `apps/server/src/sandbox/bwrap.ts` (`IsolatedBwrapSpec`) |
| Settings UI | `apps/web/src/components/PrivateAssistantSettings.tsx` |
| Sidebar group (shared) | `apps/web/src/components/AgentInboxGroup.tsx`, `PrivateAssistantsGroup.tsx`, `apps/web/src/privateAssistantsGroup.ts` |
| Create modal | `apps/web/src/components/NewPrivateAssistantModal.tsx` |
| Sandbox access modal | `apps/web/src/components/SandboxAccessModal.tsx` |

Migration **8** (`008_isolated_projects.sql`): `projects.kind`, `projects.isolation` JSON, `projects.assistant_conversation_id` (unique, `ON DELETE SET NULL`), `isolated_grants`.

---

## Out of scope (v1)

Schedules / self-timers from assistants; delegating *out* of the box into a regular project; read-write project grants; Remote Host isolated projects; registry MCP; narrowing **Public** to a domain list (**Allowed sites** only adds reach); workspace quota.
