import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import type { Migration } from '../migrate.js';
import { unifyCursorIntoGrokBuild } from './009_unify_cursor_into_grok_build.js';
import { renameCursorUsagePlugin } from './010_rename_cursor_usage_plugin.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 001_baseline.sql is the whole schema. Every pre-release migration (legacy
 * 001-042, 100-156) was squashed into it at release; their SQL lives in git
 * history. Existing installs were restamped to schema_migrations = {1}.
 * 002 is the first post-squash migration; it only adds a nullable column.
 * 003 adds super_agents, super_grants, and remote_hosts.super_access.
 * 004 adds super_cards, super_work_requests, and super_decisions.
 * 005 adds needs_you_dismissals (operator dismiss of Needs you rows).
 * 006 adds super_agents.conversation_id (one inbox conversation per Super).
 * 007 adds idx_events_agent_model on events(agent_model_id) for FK lookups during model discovery prune.
 * 008 adds projects.kind / projects.isolation and isolated_grants (Private Assistants).
 * 009 folds the retired `cursor` agent into `grok-build` (unified CLI): remaps profile ids everywhere.
 * 010 renames the `cursor-usage` plugin id to `grok-build-usage` (secrets, invocations, settings).
 * 011 adds schedule_jobs.fallback_profile_ids (nullable JSON array of catalogue ids).
 * 012 adds Coordinator plans: ordered steps, notes, card revision, outcome reporting.
 * 013 adds super_cards.auto_approved and super_cards.hold_reason (Jev note check).
 * 014 adds projects.sandbox_custom (nullable JSON for per-project custom sandbox rules).
 * 015 adds conversations.voice_heard_ts (newest agent event a voice call has read aloud).
 * 016 adds handoffs.error (summary failure reason when handoff fell back to transcript/fresh).
 * The next new migration must be **17**.
 */
export const migrations: Migration[] = [
  { version: 1, sql: readFileSync(join(here, '001_baseline.sql'), 'utf-8') },
  { version: 2, sql: readFileSync(join(here, '002_remote_host_agent_selection.sql'), 'utf-8') },
  { version: 3, sql: readFileSync(join(here, '003_super_foundation.sql'), 'utf-8') },
  { version: 4, sql: readFileSync(join(here, '004_super_requests.sql'), 'utf-8') },
  { version: 5, sql: readFileSync(join(here, '005_needs_you_dismissals.sql'), 'utf-8') },
  { version: 6, sql: readFileSync(join(here, '006_super_agent_inbox.sql'), 'utf-8') },
  { version: 7, sql: readFileSync(join(here, '007_events_agent_model_index.sql'), 'utf-8') },
  { version: 8, sql: readFileSync(join(here, '008_isolated_projects.sql'), 'utf-8') },
  { version: 9, sql: '', up: unifyCursorIntoGrokBuild },
  { version: 10, sql: '', up: renameCursorUsagePlugin },
  { version: 11, sql: readFileSync(join(here, '011_schedule_job_fallback_profile_ids.sql'), 'utf-8') },
  { version: 12, sql: readFileSync(join(here, '012_super_plans.sql'), 'utf-8') },
  { version: 13, sql: readFileSync(join(here, '013_super_note_check.sql'), 'utf-8') },
  { version: 14, sql: readFileSync(join(here, '014_project_custom_sandbox.sql'), 'utf-8') },
  { version: 15, sql: readFileSync(join(here, '015_voice_heard_ts.sql'), 'utf-8') },
  { version: 16, sql: readFileSync(join(here, '016_handoff_error.sql'), 'utf-8') },
];
