# Model Discovery & Adding Models

Two questions, one doc:

1. **Operator / user:** "I have a new model; how do I get it into the Tierwyn
   picker?" → read the [Quick guide](#quick-guide-getting-a-new-model-into-the-picker).
2. **Developer:** "How does `listModels()` populate `agent_models`, and what
   can the catalogue API/UI persist?" → read the
   [Developer reference](#developer-reference) below.

---

## Quick guide: getting a new model into the picker

### Where picker models come from (three provenances)

Every row in the model picker has exactly one `source`:

| `source` | Meaning | Created by | Removed when |
|---|---|---|---|
| `discovered` | The agent's own CLI reported it | Automatic discovery | The CLI stops reporting it |
| `seed` | Tierwyn's static list (`apps/server/agent-profiles.json`) | Server boot | Removed from the JSON + restart |
| `user` | You typed it into Tierwyn's **Add model** form | You | Only if you delete it in Tierwyn |

### Per-agent cheat sheet

Discovery runs **at server boot**, **every 12 hours**, and **on demand** via
Settings → Agents → *agent* → **Pull models** (`POST /agents/:id/pull-models`).

| Agent | Models come from | New upstream models appear… | If it's missing from the picker |
|---|---|---|---|
| **pi** | `pi --list-models` CLI output | Automatically at next discovery | **Pull models** (or wait ≤ 12 h / restart server) |
| **antigravity** | `agy models` CLI output | Same | Same |
| **opencode** / **kilocode** | `opencode models` / `kilo models` CLI output (one `provider/model` per line) | Same | Same |
| **openclaw** | `openclaw models list --json` (static seed rows are the cold-start fallback if the CLI is missing/slow) | Same | Same |
| **grok-build** | ACP `session/new` `availableModels`. Prefers `agent acp` when that returns the merged catalogue (cached 1 h). Otherwise `grok agent stdio`, then `~/.grok/models_cache.json` (xAI subset), then seed rows. Turning a model off in Settings sticks: discovery keeps `enabled_flag`, and a disabled row is left in place so it is not re-added on the next pull | At next discovery (boot, 12 h, or **Pull models**) | **Pull models** on Grok Build |
| **kiro** | `kiro-cli chat --list-models --format json` (cached at `data/kiro-models.json`, 12h TTL; static seed rows as fallback) | Automatically at next discovery | **Pull models** (or wait ≤ 12 h / restart server) |
| **qwen** | ACP `session/new` → `models.availableModels` (cached at `data/qwen-models.json`, 12h TTL; static seed row as fallback) | Automatically at next discovery | Same |
| **kimi** | ACP `session/new` → `models.availableModels` (cached at `data/kimi-models.json`, 12h TTL; static seed rows as fallback) | Automatically at next discovery | Same |
| **claude-code** | `~/.claude/cache/model-catalog/*-cc.json` (no spawn; if that is empty and the CLI is signed in, the SDK's supported-models list), then an overlay from user `settings.json` + `/etc/claude-code/managed-settings.json` (`availableModels` filter, `modelPicker` extras). Absent keys leave the catalogue unchanged. Seed rows in `agent-profiles.json` stay as the curated cold-start set | When the CLI refreshes its catalogue or settings change, then at next discovery | Run `claude` once, then **Pull models** |
| **codex** | Codex's own `~/.codex/models_cache.json`; static seed rows as fallback | When Codex refreshes its cache, then at next discovery | Run `codex` once, then **Pull models** |
| **hermes** | `~/.hermes/models.json` when present; static seed rows as fallback | When that file changes, then at next discovery | **Pull models** |
| **copilot** | Static list in `apps/server/agent-profiles.json` (no `copilot models list` command) | Never automatically | Same |
| **deepseek** | Static list in `apps/server/agent-profiles.json` | Never automatically | Same |
| **grok-bot** | The desktop app's Bot roster (empty when the app is unreachable) | At next discovery while the app is running | Start the app, then **Pull models** |

### Two different "add a model" actions: don't mix them up

This is the single most common confusion (it's why a model you added "under the
pi agent" didn't show up):

- **Adding a model in the agent's own settings** (e.g. Pi's settings, which
  writes `~/.pi/agent/models-store.json`) updates the *agent CLI's* config
  only. Tierwyn never watches those files and is never notified. It learns
  about the model only when it re-runs the CLI at the next discovery cycle:
  so click **Pull models**, wait for the 12 h tick, or restart the server.
- **Adding a model in Tierwyn** (Settings → Agents → *agent* → **Add model**)
  writes a `source='user'` row in Tierwyn's own database. The agent CLI
  doesn't learn anything from this; the model ID you type must already be
  resolvable by the CLI at spawn time. `user` rows survive every discovery
  and seed cycle.

Rule of thumb: **configure the CLI for real models, configure Tierwyn for
aliases/curation.** If the CLI already knows the model, never use Add model:
just Pull models.

### Gotchas

1. **Open tabs are refreshed.** When a background discovery pass (boot tick,
   12 h timer) finishes, the server broadcasts `catalogue_updated` and open
   tabs re-fetch `/profiles`. A **Pull models** click inside the settings
   drawer refreshes that tab's picker too.
2. **Deleting a discovered model is temporary.** If the CLI still reports it,
   the next cycle re-adds it. To hide a model, toggle it **off**
   (`enabled_flag=0`) instead; toggles survive discovery cycles.
3. **Seed rows are rewritten at boot.** For any `source='seed'` row, the label,
   provider and description come from the JSON file again on the next restart.
   Edit the file. Your on/off toggle and vision/steer overrides are kept.
   Models found only by discovery land as `source='discovered'`.
4. **Bare labels get prefixed.** The Add-model form prefixes a bare label
   with `Agent · ` so `ModelSelector` parsing stays unambiguous.
5. **A failed CLI run never wipes the catalogue.** Empty `listModels()` output
   is treated as "unknown", not "zero models"; guarded in both the scheduler
   and `upsertDiscoveredModels`.

### Worked example: a new model lands in the Pi CLI

1. Pi ships a new model; you also add it manually in Pi's own settings.
2. Nothing happens in Tierwyn: `models-store.json` is Pi's business.
3. Within 12 h (or after a server restart) discovery runs
   `pi --list-models`, parses the table, and upserts `pi:zai/<model>` as
   `source='discovered'`.
4. Impatient? Settings → Agents → pi → **Pull models** does it immediately.
5. Still not visible in an already-open tab? Hard-refresh.

## Developer reference

### Discovery lifecycle

```
server boot
 ├─ seedCatalogue(db)                     # upsert/prune source='seed' from agent-profiles.json
 └─ startModelDiscoveryScheduler(db, …)   # apps/server/src/scheduler.ts
     ├─ tick() at boot, then every DISCOVERY_INTERVAL_MS (12 h)
     │   └─ per adapter: listModels() → upsertDiscoveredModels() → source='discovered'
     │       └─ onRefreshed → catalogue.load(db) + `catalogue_updated` broadcast
     └─ manual: POST /agents/:id/pull-models (FR-26.1)  # same upsert path, on demand
```

Key properties of `upsertDiscoveredModels` (`apps/server/src/repositories/models.ts`):

- **Empty list is a no-op**: a transient CLI failure can't wipe a catalogue.
- `ON CONFLICT` refreshes label/provider/flags but **preserves
  `enabled_flag`**; user toggles survive discovery cycles.
- `context_window` uses `COALESCE(excluded.context_window, …)` (FW-7): a
  number refreshes, a missing value keeps the last known window, so one flaky
  tick can't regress a known 1M context to NULL.
- Pruning deletes only **unreferenced, enabled** `discovered` rows; sessions/events
  FK-reference `agent_models` without `ON DELETE CASCADE`, and a hard delete
  of a still-referenced row used to roll back the whole discovery cycle. A stale
  row that is still referenced is disabled and marked `retired` instead.
  Rows you switched off stay, so they are not re-added enabled.
- **Shrink guard:** if an agent with at least 10 enabled discovered models
  suddenly reports fewer than half as many, nothing is pruned or retired.
- Manual vision/steer overrides are re-applied after every upsert and seed.

### Discovery behaviour by adapter

| Agent | `listModels()` source | Dynamic? | `source` value in DB |
|---|---|---|---|
| **pi** | `pi --list-models` subprocess; text table parsed in `apps/server/src/adapters/pi/index.ts` | Yes | `discovered` |
| **antigravity** | `agy models` subprocess; plain text parsed in `apps/server/src/adapters/antigravity/index.ts` | Yes | `discovered` |
| **opencode** / **kilocode** | `opencode models` / `kilo models` subprocess: text lines parsed in `apps/server/src/adapters/opencode/index.ts` | Yes | `discovered` |
| **openclaw** | `openclaw models list --json` subprocess: JSON in `apps/server/src/adapters/openclaw/index.ts`; on CLI failure returns `[]` so seed rows keep covering the UI | Yes | `discovered` |
| **grok-build** | ACP `session/new` probe (`adapters/grok-build/modelsProbe.ts`, cached 1 h): `agent acp` when it returns the merged catalogue, else `grok agent stdio`; `~/.grok/models_cache.json` and seed rows as fallbacks | Yes | `discovered` |
| **kiro** | `kiro-cli chat --list-models --format json` subprocess: JSON in `apps/server/src/adapters/kiro/models.ts`; disk cache `data/kiro-models.json` (12h TTL); seed rows as cold-start fallback | Yes | `discovered` |
| **qwen** | ACP `session/new` probe → `models.availableModels`: `apps/server/src/adapters/qwen/models.ts`; disk cache `data/qwen-models.json` (12h TTL); seed row as cold-start fallback | Yes | `discovered` |
| **kimi** | ACP `session/new` probe → `models.availableModels`: `apps/server/src/adapters/kimi/models.ts`; disk cache `data/kimi-models.json` (12h TTL); seed rows as cold-start fallback | Yes | `discovered` |
| **claude-code** | `adapters/claude-code/modelCatalog.ts` (`~/.claude/cache/model-catalog/*-cc.json`, no spawn) | Yes | `discovered` for new names; existing `seed`/`user` rows keep their source on conflict |
| **codex** | `~/.codex/models_cache.json` (`adapters/codex/modelsCache.ts`); seed file as fallback | Yes | `discovered` for new names; existing rows keep their source |
| **hermes** | `~/.hermes/models.json` (`adapters/hermes/modelsCache.ts`); seed file as fallback | Yes | `discovered` for new names; existing rows keep their source |
| **deepseek** | Seed file, `agentType==='deepseek'` | No; file-driven | `seed` |
| **copilot** | Returns `[]`; rows come from the seed file | No; file-driven | `seed` |
| **grok-bot** | The desktop app's roster over CDP; `[]` when unreachable | Yes | `discovered` for Bot names |

**Summary:** pi, antigravity, opencode, openclaw, grok-build, kiro,
qwen, kimi, claude-code, codex, hermes and grok-bot reflect whatever their CLIs
(or on-disk catalogues) report at discovery time; stale `discovered`
rows are pruned or retired each cycle.
deepseek and copilot are served from `agent-profiles.json`. Every boot,
`seedCatalogue` upserts and prunes the seed rows of all agents to match the file.

### Editing static lists (seed rows)

Edit `apps/server/agent-profiles.json` and restart the server; no code
change, no rebuild required.

| Edit | Effect on next boot |
|---|---|
| **Add a profile** to the JSON `profiles` array (with the right `agentType`) | Inserted into `agent_models` with `source='seed'`, all flags from JSON applied |
| **Remove a profile** from the JSON array | Existing `source='seed'` row is pruned |
| **Flip `"enabled": false`** on a profile | No effect on an existing row: `enabled` applies only when the row is first inserted |
| **Edit `label` / `description` / `vision` / `steer`** | Existing row updated in place; manual vision/steer overrides still win |
| **Add `"contextWindow": 1000000`** | Carried through to `ModelDescriptor.contextWindow` for the UI |

Safety: if the JSON is missing, unparseable, or has an empty `profiles`
array, `seedCatalogue` throws at boot and refuses to prune; a malformed file
can never wipe the catalogue.

What is NOT touched by `seedCatalogue`:

- `source='user'` rows (Phase 5 CRUD)
- `source='discovered'` rows (dynamic adapters)

### What you CAN edit via the catalogue API/UI

`POST/PATCH/DELETE /agents/:id/models` (Phase 5 CRUD):

- **Add custom models** → stored as `source='user'`, never pruned by either
  the seed-prune or the discovery-prune path.
- **Delete a model.** An unused row is removed. A model that sessions or
  events already reference is **retired** instead (`source='retired'`,
  disabled, hidden) so chat history keeps its FK target; adding the same
  model name again revives that row. Adding a name that already exists for
  the agent answers 409.
- **Toggle `enabled_flag` / `vision_flag` / `steer_flag`** on any row:
  preserved across discovery cycles and boot re-seeding.

### What you CANNOT edit without restarting the server

- **Delete or rename seed entries via CRUD**: `seedCatalogue` re-upserts
  them from JSON on every boot, overwriting any in-DB edit. Edit the JSON.
- **Persist a `label` / `provider` override on seed rows**: `ON CONFLICT DO
  UPDATE` overwrites your change every boot. Edit the JSON.

For dynamic adapters the catalogue follows whatever the CLI reports. If you
`deleteModel()` a discovered row it stays gone only until the next discovery
cycle re-adds it (if the CLI still reports it). If you `createModel()` a
custom one, it survives as `source='user'`.

### Why some adapters are file-driven (not CLI-driven)

- **claude-code**: No `claude models` command exists (2.1.286); the CLI's own catalogue cache is read instead. `Query.supportedModels()` would need a live session. Optional overlay: `availableModels` / `modelPicker` in `~/.claude/settings.json` (and managed `/etc/claude-code/`); this host has none, so the picker matches the catalogue.
- **copilot**, **deepseek**: the CLIs expose no model-list command, so entries
  are curated in the seed file.

### The `source` discriminator

`agent_models.source` distinguishes three
provenances, plus a `retired` marker:

| Value | Meaning | Created by | Pruned by discovery? | Pruned by seedCatalogue? |
|---|---|---|---|---|
| `seed` | Driven by `agent-profiles.json` | `seedCatalogue()` | No | Yes (if not in current JSON) |
| `discovered` | Reported by the adapter's `listModels()` | `upsertDiscoveredModels()` | Yes (if not in current list) | No |
| `user` | Created via Phase 5 CRUD | `createModel()` | No | No |
| `retired` | A removed model that chat history still references; disabled and hidden | Delete, or discovery pruning | No | No |
