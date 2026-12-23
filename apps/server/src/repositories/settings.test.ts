import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings } from '../db/seed.js';
import { getCompactionSettings, updateCompactionSettings, getVoiceSettings, updateVoiceSettings, getGeneralSettings, updateGeneralSettings, getGlobalTasksSettings, updateGlobalTasksSettings, getSessionFloorMs, bumpSessionFloor } from './settings.js';
import { catalogue } from '../catalogue.js';
import { VOICE_DEFAULTS, GENERAL_DEFAULTS } from '../db/seed.js';
import { DEFAULT_ROLE_MATCH_KEYWORDS } from '@tierwyn/shared';
import { getSpawnTokenTtlMs } from '../spawn/tokens.js';
import { getScheduleRunTokenTtlMs } from '../schedules/runTokens.js';
import { getSpawnStallTimeoutMs } from '../spawn/watch.js';

function freshDb() {
  const db = new Database(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  return db;
}

describe('settings repository', () => {
  it('reads default compaction settings', () => {
    const db = freshDb();
    expect(getCompactionSettings(db).outputTokenCap).toBe(4000);
  });

  it('merges partial updates', () => {
    const db = freshDb();
    const updated = updateCompactionSettings(db, { summaryVerbosity: 'high' });
    expect(updated.summaryVerbosity).toBe('high');
    expect(updated.outputTokenCap).toBe(4000); // unchanged
    expect(getCompactionSettings(db).summaryVerbosity).toBe('high');
  });

  it('normalises a legacy row missing the new handoff keys to defaults', () => {
    // Simulate a row written before the four new fields existed — only the
    // original 5 keys are present. getCompactionSettings must backfill the
    // new keys via COMPACTION_DEFAULTS so downstream code can rely on them.
    const db = freshDb();
    const legacy = {
      preferredProfileId: 'claude-code:sonnet-4.6',
      fallbackProfileId: 'claude-code:opus-4.8',
      maxCompactorContextTokens: 100_000,
      summaryVerbosity: 'medium',
      outputTokenCap: 4000,
    };
    db.prepare("UPDATE settings SET value = ? WHERE key = 'compaction'").run(JSON.stringify(legacy));
    const s = getCompactionSettings(db);
    expect(s.compactionEnabled).toBe(true);
    expect(s.handoffMode).toBe('summary');
    expect(s.maxTranscriptHandoffTokens).toBe(150_000);
    expect(s.transcriptContextSafetyFactor).toBe(0.5);
    // Original keys preserved.
    expect(s.outputTokenCap).toBe(4000);
    expect(s.preferredProfileId).toBe('claude-code:sonnet-4.6');
    expect(s.fallbackProfileIds).toEqual(['claude-code:opus-4.8']);
    expect(s).not.toHaveProperty('fallbackProfileId');
  });

  it('defaults mesh settings to off and coerces reserved/unknown values', () => {
    const db = freshDb();
    const s = getCompactionSettings(db);
    expect(s.meshAwareness).toBe('off');
    expect(s.meshMessaging).toBe('off');
    expect(s.meshMaxPeersPerConversation).toBe(4);
    expect(s.meshMaxHops).toBe(2);
    expect(s.meshAutoEdges).toBe(true);
    const on = updateCompactionSettings(db, { meshAwareness: 'subtree' });
    expect(on.meshAwareness).toBe('subtree');
    const row = db.prepare("SELECT value FROM settings WHERE key = 'compaction'").get() as { value: string };
    const raw = JSON.parse(row.value) as Record<string, unknown>;
    raw.meshAwareness = 'project';
    raw.meshMaxHops = 9;
    delete raw.meshAutoEdges;
    db.prepare("UPDATE settings SET value = ? WHERE key = 'compaction'").run(JSON.stringify(raw));
    const coerced = getCompactionSettings(db);
    expect(coerced.meshAwareness).toBe('off');
    expect(coerced.meshMaxHops).toBe(3);
    expect(coerced.meshAutoEdges).toBe(true);
    expect(updateCompactionSettings(db, { meshAutoEdges: false }).meshAutoEdges).toBe(false);
    expect(updateCompactionSettings(db, { meshAutoEdges: true }).meshAutoEdges).toBe(true);
  });
});

describe('grokBotTranscriptEventLimit', () => {
  it('accepts 0, 100, 2000, and 100000 and round-trips', () => {
    const db = freshDb();
    for (const n of [0, 100, 2000, 100_000]) {
      const updated = updateGeneralSettings(db, { grokBotTranscriptEventLimit: n });
      expect(updated.grokBotTranscriptEventLimit).toBe(n);
      expect(getGeneralSettings(db).grokBotTranscriptEventLimit).toBe(n);
    }
  });

  it('rejects 1, 99, −5, 100001, 1.5, and non-integers', () => {
    const db = freshDb();
    const msg = /grokBotTranscriptEventLimit must be 0 \(unlimited\) or an integer 100–100000/;
    for (const n of [1, 99, -5, 100_001, 1.5, 'abc' as unknown as number]) {
      expect(() => updateGeneralSettings(db, { grokBotTranscriptEventLimit: n })).toThrow(msg);
    }
  });

  it('merges the 2000 default onto a general blob that predates this field', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.grokBotTranscriptEventLimit).toBe(2000);
    db.prepare("UPDATE settings SET value = ? WHERE key = 'general'").run(JSON.stringify({
      defaultConversationProfileId: null,
      conversationRetentionDays: 0,
      fileEditsEnabled: false,
      hidePresetPrompts: false,
      hideShippedSchedulePacks: false,
      grokBotAutoCreateRemoteAgents: true,
    }));
    expect(getGeneralSettings(db).grokBotTranscriptEventLimit).toBe(2000);
  });
});

describe('grokBotBackfillEntries and grokBotDeleteBotOnConversationDelete', () => {
  it('defaults backfill to 200 and delete-bot to false', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.grokBotBackfillEntries).toBe(200);
    expect(GENERAL_DEFAULTS.grokBotDeleteBotOnConversationDelete).toBe(false);
    expect(GENERAL_DEFAULTS.grokBotInProjectChats).toBe(false);
    expect(getGeneralSettings(db).grokBotBackfillEntries).toBe(200);
    expect(getGeneralSettings(db).grokBotDeleteBotOnConversationDelete).toBe(false);
    expect(getGeneralSettings(db).grokBotInProjectChats).toBe(false);
  });

  it('accepts 0 and 2000 for backfill and round-trips', () => {
    const db = freshDb();
    for (const n of [0, 200, 2000]) {
      const updated = updateGeneralSettings(db, { grokBotBackfillEntries: n });
      expect(updated.grokBotBackfillEntries).toBe(n);
      expect(getGeneralSettings(db).grokBotBackfillEntries).toBe(n);
    }
  });

  it('rejects -1, 2001, 1.5, and non-integers for backfill', () => {
    const db = freshDb();
    const msg = /grokBotBackfillEntries must be an integer 0–2000/;
    for (const n of [-1, 2001, 1.5, 'x' as unknown as number]) {
      expect(() => updateGeneralSettings(db, { grokBotBackfillEntries: n })).toThrow(msg);
    }
  });

  it('accepts true/false for the delete flag and rejects non-booleans', () => {
    const db = freshDb();
    expect(updateGeneralSettings(db, { grokBotDeleteBotOnConversationDelete: true })
      .grokBotDeleteBotOnConversationDelete).toBe(true);
    expect(updateGeneralSettings(db, { grokBotDeleteBotOnConversationDelete: false })
      .grokBotDeleteBotOnConversationDelete).toBe(false);
    expect(() => updateGeneralSettings(db, {
      grokBotDeleteBotOnConversationDelete: 'yes' as unknown as boolean,
    })).toThrow(/grokBotDeleteBotOnConversationDelete must be a boolean/);
  });

  it('accepts booleans for allowAgentRecurringSchedules and autoArchiveCompletedOneShots and rejects non-booleans', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.allowAgentRecurringSchedules).toBe(false);
    expect(GENERAL_DEFAULTS.autoArchiveCompletedOneShots).toBe(true);

    const updated = updateGeneralSettings(db, {
      allowAgentRecurringSchedules: true,
      autoArchiveCompletedOneShots: false,
    });
    expect(updated.allowAgentRecurringSchedules).toBe(true);
    expect(updated.autoArchiveCompletedOneShots).toBe(false);

    expect(() => updateGeneralSettings(db, {
      allowAgentRecurringSchedules: 'true' as any,
    })).toThrow(/allowAgentRecurringSchedules must be a boolean/);

    expect(() => updateGeneralSettings(db, {
      autoArchiveCompletedOneShots: 1 as any,
    })).toThrow(/autoArchiveCompletedOneShots must be a boolean/);
  });

  it('defaults roleMatchKeywords to a clone of the shared map', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.roleMatchKeywords).toEqual(DEFAULT_ROLE_MATCH_KEYWORDS);
    expect(GENERAL_DEFAULTS.roleMatchKeywords).not.toBe(DEFAULT_ROLE_MATCH_KEYWORDS);
    expect(GENERAL_DEFAULTS.roleMatchKeywords.implement).not.toBe(DEFAULT_ROLE_MATCH_KEYWORDS.implement);
    expect(getGeneralSettings(db).roleMatchKeywords).toEqual(GENERAL_DEFAULTS.roleMatchKeywords);
    expect(getGeneralSettings(db).roleMatchKeywords.implement).not.toBe(DEFAULT_ROLE_MATCH_KEYWORDS.implement);
  });

  it('strips legacy pipelineDefaults on read and subsequent write', () => {
    const db = freshDb();
    db.prepare("UPDATE settings SET value = ? WHERE key = 'general'").run(JSON.stringify({
      defaultConversationProfileId: null,
      conversationRetentionDays: 0,
      fileEditsEnabled: false,
      hidePresetPrompts: false,
      hideShippedSchedulePacks: false,
      pipelineDefaults: { stages: [], commitOnTick: true },
    }));
    const got = getGeneralSettings(db);
    expect((got as Record<string, unknown>).pipelineDefaults).toBeUndefined();
    const saved = updateGeneralSettings(db, { fileEditsEnabled: true });
    expect((saved as Record<string, unknown>).pipelineDefaults).toBeUndefined();
    const row = db.prepare("SELECT value FROM settings WHERE key = 'general'").get() as { value: string };
    expect(row.value).not.toContain('pipelineDefaults');
  });

  it('rejects invalid roleMatchKeywords and round-trips a valid patch', () => {
    const db = freshDb();
    expect(() => updateGeneralSettings(db, {
      roleMatchKeywords: { 'Bad': ['x'] } as any,
    })).toThrow(/roleMatchKeywords/);

    const updated = updateGeneralSettings(db, {
      roleMatchKeywords: { implement: ['Code', 'code', 'Coder'] },
    });
    expect(updated.roleMatchKeywords).toEqual({ implement: ['code', 'coder'] });
    expect(getGeneralSettings(db).roleMatchKeywords).toEqual({ implement: ['code', 'coder'] });
  });
});

describe('voice settings tts', () => {
  it('returns tts defaults from getVoiceSettings', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).tts).toEqual(VOICE_DEFAULTS.tts);
  });

  it('deep-merges partial tts updates', () => {
    const db = freshDb();
    updateVoiceSettings(db, { tts: { provider: 'piper' } });
    const s = getVoiceSettings(db);
    expect(s.tts.provider).toBe('piper');
    expect(s.tts.kokoroUrl).toBe(VOICE_DEFAULTS.tts.kokoroUrl);
  });

  it('cleanup-only save preserves tts block', () => {
    const db = freshDb();
    updateVoiceSettings(db, { tts: { provider: 'kokoro' } });
    updateVoiceSettings(db, { cleanup: { enabled: true } });
    expect(getVoiceSettings(db).tts.provider).toBe('kokoro');
  });

  it('saveRecordings defaults true and merges false', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).tts.saveRecordings).toBe(true);
    updateVoiceSettings(db, { tts: { saveRecordings: false } });
    expect(getVoiceSettings(db).tts.saveRecordings).toBe(false);
  });

  it('returns voice.call defaults and deep-merges a partial patch', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).call).toEqual(VOICE_DEFAULTS.call);
    updateVoiceSettings(db, { call: { silenceMs: 900, bargeIn: false } });
    const s = getVoiceSettings(db);
    expect(s.call.silenceMs).toBe(900);
    expect(s.call.bargeIn).toBe(false);
    expect(s.call.backend).toBe('session');
    expect(s.call.sensitivity).toBe('medium');
  });

  it('clamps silenceMs to 400–2000', () => {
    const db = freshDb();
    updateVoiceSettings(db, { call: { silenceMs: 50 } });
    expect(getVoiceSettings(db).call.silenceMs).toBe(400);
    updateVoiceSettings(db, { call: { silenceMs: 9000 } });
    expect(getVoiceSettings(db).call.silenceMs).toBe(2000);
  });

  it('clamps maxUtteranceSec to 5–60, keeps backend direct, coerces junk to session', () => {
    const db = freshDb();
    updateVoiceSettings(db, { call: { maxUtteranceSec: 120, backend: 'direct' } });
    const s = getVoiceSettings(db).call;
    expect(s.maxUtteranceSec).toBe(60);
    expect(s.backend).toBe('direct');
    updateVoiceSettings(db, { call: { backend: 'bogus' as never } });
    expect(getVoiceSettings(db).call.backend).toBe('session');
  });

  it('defaults call language to en, vocabulary empty, debugLog on, confirm on', () => {
    const db = freshDb();
    const s = getVoiceSettings(db).call;
    expect(s.language).toBe('en');
    expect(s.vocabulary).toBe('');
    expect(s.debugLog).toBe(true);
    expect(s.confirmLowConfidence).toBe(true);
  });

  it('accepts confirmLowConfidence false', () => {
    const db = freshDb();
    updateVoiceSettings(db, { call: { confirmLowConfidence: false } });
    expect(getVoiceSettings(db).call.confirmLowConfidence).toBe(false);
  });

  it('defaults progressUpdates to true and accepts false', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).call.progressUpdates).toBe(true);
    updateVoiceSettings(db, { call: { progressUpdates: false } });
    expect(getVoiceSettings(db).call.progressUpdates).toBe(false);
  });

  it('defaults lockRecordLimitSec to 180, persists a custom value, and clamps to 30–600', () => {
    const db = freshDb();
    const saved = (v: unknown) => {
      updateVoiceSettings(db, { call: { lockRecordLimitSec: v as number } });
      return getVoiceSettings(db).call.lockRecordLimitSec;
    };
    expect(getVoiceSettings(db).call.lockRecordLimitSec).toBe(180);
    expect(saved(300)).toBe(300);
    updateVoiceSettings(db, { call: { bargeIn: false } });
    expect(getVoiceSettings(db).call.lockRecordLimitSec).toBe(300);
    expect(saved(5)).toBe(30);
    expect(saved(9000)).toBe(600);
    expect(saved('junk')).toBe(180);
  });

  it('defaults sendDelayMs to 1500, allows 0, and clamps to 5000', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).call.sendDelayMs).toBe(1500);
    updateVoiceSettings(db, { call: { sendDelayMs: 0 } });
    expect(getVoiceSettings(db).call.sendDelayMs).toBe(0);
    updateVoiceSettings(db, { call: { sendDelayMs: 9000 } });
    expect(getVoiceSettings(db).call.sendDelayMs).toBe(5000);
  });

  it('defaults inputMode to auto and accepts push', () => {
    const db = freshDb();
    expect(getVoiceSettings(db).call.inputMode).toBe('auto');
    updateVoiceSettings(db, { call: { inputMode: 'push' } });
    expect(getVoiceSettings(db).call.inputMode).toBe('push');
    updateVoiceSettings(db, { call: { inputMode: 'hold' as never } });
    expect(getVoiceSettings(db).call.inputMode).toBe('auto');
  });

  it('accepts auto or a 2-letter language and falls back to en otherwise', () => {
    const db = freshDb();
    updateVoiceSettings(db, { call: { language: 'auto' } });
    expect(getVoiceSettings(db).call.language).toBe('auto');
    updateVoiceSettings(db, { call: { language: 'it' } });
    expect(getVoiceSettings(db).call.language).toBe('it');
    updateVoiceSettings(db, { call: { language: 'english' } });
    expect(getVoiceSettings(db).call.language).toBe('en');
    updateVoiceSettings(db, { call: { language: 'EN' } });
    expect(getVoiceSettings(db).call.language).toBe('en');
  });

  it('clamps vocabulary to 1000 chars', () => {
    const db = freshDb();
    updateVoiceSettings(db, { call: { vocabulary: 'x'.repeat(1200) } });
    expect(getVoiceSettings(db).call.vocabulary).toHaveLength(1000);
  });
});

describe('timeout settings', () => {
  it('reads default timeout settings', () => {
    const db = freshDb();
    const s = getCompactionSettings(db);
    expect(s.spawnTokenIdleTtlMinutes).toBe(30);
    expect(s.scheduleRunTokenIdleTtlMinutes).toBe(30);
    expect(s.spawnStallTimeoutMinutes).toBe(15);
  });

  it('clamps out-of-range timeout values and applies them to runtime setters', () => {
    const db = freshDb();
    // Too low
    const low = updateCompactionSettings(db, {
      spawnTokenIdleTtlMinutes: 1,
      scheduleRunTokenIdleTtlMinutes: -10,
      spawnStallTimeoutMinutes: 0,
    });
    expect(low.spawnTokenIdleTtlMinutes).toBe(5);
    expect(low.scheduleRunTokenIdleTtlMinutes).toBe(5);
    expect(low.spawnStallTimeoutMinutes).toBe(1);
    expect(getSpawnTokenTtlMs()).toBe(5 * 60_000);
    expect(getScheduleRunTokenTtlMs()).toBe(5 * 60_000);
    expect(getSpawnStallTimeoutMs()).toBe(1 * 60_000);

    // Too high
    const high = updateCompactionSettings(db, {
      spawnTokenIdleTtlMinutes: 2000,
      scheduleRunTokenIdleTtlMinutes: 5000,
      spawnStallTimeoutMinutes: 500,
    });
    expect(high.spawnTokenIdleTtlMinutes).toBe(1440);
    expect(high.scheduleRunTokenIdleTtlMinutes).toBe(1440);
    expect(high.spawnStallTimeoutMinutes).toBe(240);
    expect(getSpawnTokenTtlMs()).toBe(1440 * 60_000);
    expect(getScheduleRunTokenTtlMs()).toBe(1440 * 60_000);
    expect(getSpawnStallTimeoutMs()).toBe(240 * 60_000);

    // Valid values
    const valid = updateCompactionSettings(db, {
      spawnTokenIdleTtlMinutes: 45,
      scheduleRunTokenIdleTtlMinutes: 60,
      spawnStallTimeoutMinutes: 20,
    });
    expect(valid.spawnTokenIdleTtlMinutes).toBe(45);
    expect(valid.scheduleRunTokenIdleTtlMinutes).toBe(60);
    expect(valid.spawnStallTimeoutMinutes).toBe(20);
    expect(getSpawnTokenTtlMs()).toBe(45 * 60_000);
    expect(getScheduleRunTokenTtlMs()).toBe(60 * 60_000);
    expect(getSpawnStallTimeoutMs()).toBe(20 * 60_000);

    // Reset back to defaults
    updateCompactionSettings(db, {
      spawnTokenIdleTtlMinutes: 30,
      scheduleRunTokenIdleTtlMinutes: 30,
      spawnStallTimeoutMinutes: 15,
    });
  });
});

describe('global_tasks settings', () => {
  it('absent row returns defaults', () => {
    const db = freshDb();
    expect(getGlobalTasksSettings(db)).toEqual({
      enabled: true, scope: 'roots', staleAfterHours: 48, autoDeleteHiddenAfterDays: 30,
    });
  });

  it('update({scope:all}) merges and persists', () => {
    const db = freshDb();
    const next = updateGlobalTasksSettings(db, { scope: 'all' });
    expect(next).toEqual({
      enabled: true, scope: 'all', staleAfterHours: 48, autoDeleteHiddenAfterDays: 30,
    });
    expect(getGlobalTasksSettings(db).scope).toBe('all');
  });

  it('invalid field resets to the default, not the previous value', () => {
    const db = freshDb();
    updateGlobalTasksSettings(db, { staleAfterHours: 10 });
    expect(getGlobalTasksSettings(db).staleAfterHours).toBe(10);
    const next = updateGlobalTasksSettings(db, { staleAfterHours: -5 });
    expect(next.staleAfterHours).toBe(48);
  });
});

describe('agentSearchScope setting', () => {
  it('defaults to project, including for a legacy row without the key', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.agentSearchScope).toBe('project');
    expect(getGeneralSettings(db).agentSearchScope).toBe('project');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('general', ?)")
      .run(JSON.stringify({ fileEditsEnabled: true }));
    expect(getGeneralSettings(db).agentSearchScope).toBe('project');
  });

  it('round-trips off | project | all and rejects other values', () => {
    const db = freshDb();
    expect(updateGeneralSettings(db, { agentSearchScope: 'off' }).agentSearchScope).toBe('off');
    expect(updateGeneralSettings(db, { agentSearchScope: 'all' }).agentSearchScope).toBe('all');
    expect(updateGeneralSettings(db, { agentSearchScope: 'project' }).agentSearchScope).toBe('project');
    expect(() => updateGeneralSettings(db, { agentSearchScope: 'global' as 'all' }))
      .toThrow(/agentSearchScope must be off \| project \| all/);
  });
});

describe('memories setting', () => {
  it('defaults to false, including for a legacy row without the key', () => {
    const db = freshDb();
    expect(GENERAL_DEFAULTS.memories).toBe(false);
    expect(getGeneralSettings(db).memories).toBe(false);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('general', ?)")
      .run(JSON.stringify({ fileEditsEnabled: true }));
    expect(getGeneralSettings(db).memories).toBe(false);
  });

  it('round-trips booleans and rejects non-booleans', () => {
    const db = freshDb();
    expect(updateGeneralSettings(db, { memories: true }).memories).toBe(true);
    expect(getGeneralSettings(db).memories).toBe(true);
    expect(updateGeneralSettings(db, { memories: false }).memories).toBe(false);
    expect(() => updateGeneralSettings(db, { memories: 'yes' as unknown as boolean }))
      .toThrow(/memories must be a boolean/);
  });
});

describe('compaction fallbackProfileIds', () => {
  function writeCompaction(db: ReturnType<typeof freshDb>, value: Record<string, unknown>): void {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'compaction'").run(JSON.stringify(value));
  }

  it('lifts only fallbackProfileId into a one-item list', () => {
    const db = freshDb();
    writeCompaction(db, {
      preferredProfileId: 'claude-code:sonnet-4.6',
      fallbackProfileId: 'x',
      maxCompactorContextTokens: 100_000,
      summaryVerbosity: 'medium',
      outputTokenCap: 4000,
    });
    expect(getCompactionSettings(db).fallbackProfileIds).toEqual(['x']);
  });

  it('neither key uses the default list', () => {
    const db = freshDb();
    writeCompaction(db, {
      preferredProfileId: 'claude-code:sonnet-4.6',
      maxCompactorContextTokens: 100_000,
      summaryVerbosity: 'medium',
      outputTokenCap: 4000,
    });
    expect(getCompactionSettings(db).fallbackProfileIds).toEqual(['claude-code:opus-4.8']);
  });

  it('empty fallbackProfileIds means primary only', () => {
    const db = freshDb();
    writeCompaction(db, {
      preferredProfileId: 'claude-code:sonnet-4.6',
      fallbackProfileIds: [],
      maxCompactorContextTokens: 100_000,
      summaryVerbosity: 'medium',
      outputTokenCap: 4000,
    });
    expect(getCompactionSettings(db).fallbackProfileIds).toEqual([]);
  });

  it('a stored non-array fallbackProfileIds uses the default list', () => {
    const db = freshDb();
    const base = {
      preferredProfileId: 'claude-code:sonnet-4.6',
      maxCompactorContextTokens: 100_000,
      summaryVerbosity: 'medium',
      outputTokenCap: 4000,
    };
    for (const bad of [null, 'x', {}]) {
      writeCompaction(db, { ...base, fallbackProfileIds: bad });
      expect(getCompactionSettings(db).fallbackProfileIds).toEqual(['claude-code:opus-4.8']);
    }
  });

  it('a patch with the old key is treated as a one-item list and the old key is gone after save', () => {
    const db = freshDb();
    seedCatalogue(db);
    catalogue.load(db);
    const next = updateCompactionSettings(db, { fallbackProfileId: 'claude-code:opus-4.8' } as never);
    expect(next.fallbackProfileIds).toEqual(['claude-code:opus-4.8']);
    expect(next).not.toHaveProperty('fallbackProfileId');
    const raw = JSON.parse(
      (db.prepare("SELECT value FROM settings WHERE key = 'compaction'").get() as { value: string }).value,
    ) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('fallbackProfileId');
    expect(raw.fallbackProfileIds).toEqual(['claude-code:opus-4.8']);
  });

  it('throws for an unknown new id', () => {
    const db = freshDb();
    seedCatalogue(db);
    catalogue.load(db);
    expect(() => updateCompactionSettings(db, { fallbackProfileIds: ['no-such:model'] }))
      .toThrow(/unknown profile/);
  });

  it('a stale stored id does not block another change', () => {
    const db = freshDb();
    seedCatalogue(db);
    catalogue.load(db);
    writeCompaction(db, {
      ...getCompactionSettings(db),
      fallbackProfileIds: ['ghost:retired'],
    });
    expect(getCompactionSettings(db).fallbackProfileIds).toEqual(['ghost:retired']);
    expect(updateCompactionSettings(db, { summaryVerbosity: 'high' }).summaryVerbosity).toBe('high');
    expect(getCompactionSettings(db).fallbackProfileIds).toEqual(['ghost:retired']);
  });
});

describe('session floor', () => {
  it('starts at 0 and round-trips bumpSessionFloor', () => {
    const db = freshDb();
    expect(getSessionFloorMs(db)).toBe(0);
    expect(bumpSessionFloor(db, 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(getSessionFloorMs(db)).toBe(1_700_000_000_000);
    bumpSessionFloor(db, 1_700_000_000_001);
    expect(getSessionFloorMs(db)).toBe(1_700_000_000_001);
  });
});

describe('compaction chatFallbackProfileIds', () => {
  const seeded = () => {
    const db = freshDb();
    seedCatalogue(db);
    catalogue.load(db);
    return db;
  };

  it('a legacy row without the key reads []', () => {
    const db = seeded();
    db.prepare("UPDATE settings SET value = '{}' WHERE key = 'compaction'").run();
    expect(getCompactionSettings(db).chatFallbackProfileIds).toEqual([]);
  });

  it('keeps order, collapses duplicates and leaves fallbackProfileIds alone', () => {
    const db = seeded();
    const before = getCompactionSettings(db).fallbackProfileIds;
    updateCompactionSettings(db, {
      chatFallbackProfileIds: ['claude-code:opus-4.8', 'claude-code:sonnet-4.6', 'claude-code:opus-4.8'],
    });
    const s = getCompactionSettings(db);
    expect(s.chatFallbackProfileIds).toEqual(['claude-code:opus-4.8', 'claude-code:sonnet-4.6']);
    expect(s.fallbackProfileIds).toEqual(before);
  });

  it('rejects 21 entries and unknown ids, naming the key', () => {
    const db = seeded();
    expect(() => updateCompactionSettings(db, { chatFallbackProfileIds: Array(21).fill('claude-code:opus-4.8') }))
      .toThrow(/chatFallbackProfileIds/);
    expect(() => updateCompactionSettings(db, { chatFallbackProfileIds: ['no-such:model'] }))
      .toThrow(/chatFallbackProfileIds.*unknown profile|unknown profile.*chatFallbackProfileIds/);
  });

  it('allows re-saving a stored id that left the catalogue', () => {
    const db = seeded();
    const base = getCompactionSettings(db);
    db.prepare("UPDATE settings SET value = ? WHERE key = 'compaction'")
      .run(JSON.stringify({ ...base, chatFallbackProfileIds: ['ghost:retired'] }));
    updateCompactionSettings(db, { chatFallbackProfileIds: ['ghost:retired'] });
    expect(getCompactionSettings(db).chatFallbackProfileIds).toEqual(['ghost:retired']);
  });
});
