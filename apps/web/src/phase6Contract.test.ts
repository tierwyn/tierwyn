import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const create = readFileSync(new URL('./components/NewPrivateAssistantModal.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('./components/PrivateAssistantSettings.tsx', import.meta.url), 'utf8');
const group = readFileSync(new URL('./components/PrivateAssistantsGroup.tsx', import.meta.url), 'utf8');
const superGroup = readFileSync(new URL('./components/SuperAgentsGroup.tsx', import.meta.url), 'utf8');
const editor = readFileSync(new URL('./components/LocalRulesEditor.tsx', import.meta.url), 'utf8');
const pill = readFileSync(new URL('./components/SandboxPill.tsx', import.meta.url), 'utf8');

describe('Phase 6 + Redesign contract call sites', () => {
  it('Create modal iterates supported/unsupported and sends capability profile + grants PUT (C-1, C-2)', () => {
    expect(create).toContain('res.supported');
    expect(create).toContain('res.unsupported');
    expect(create).toContain('putAssistantGrants');
    expect(create).toContain('defaultProfileId');
    expect(create).toContain('FALLBACK_CAPABILITY_PROFILE_ID');
    expect(create).toContain('confirm:');
    expect(create).not.toContain('trifectaConfirm:');
    expect(create).not.toContain('res.adapters');
    expect(create).not.toContain('res.assistant');
    expect(create).toContain('assistantRows');
  });

  it('Create modal still completes create when grants PUT fails (N-8) and opens inbox conversationId', () => {
    expect(create).toMatch(/const created = await createAssistant\(/);
    expect(create).toMatch(
      /try \{\s*await putAssistantGrants\([\s\S]*?\}\s*catch \(grantErr\)/,
    );
    expect(create).toContain('onCreated(created');
    expect(create).toContain('Edit grants in Settings');
    expect(group).toContain('opts?.grantError');
    expect(group).toContain('onOpenConversation(created.conversationId)');
    expect(group).not.toContain('onNewChat');
  });

  it('Both SuperAgentsGroup and PrivateAssistantsGroup render through shared AgentInboxGroup', () => {
    expect(superGroup).toContain('<AgentInboxGroup');
    expect(group).toContain('<AgentInboxGroup');
    expect(group).not.toContain('conversationsByProject');
  });

  it('Settings mirrors SuperAgentSettings cards (SelectDropdown, Timing, ConfirmDialog, typed trifecta modal)', () => {
    expect(settings).toContain('SelectDropdown');
    expect(settings).not.toContain('<select');
    expect(settings).toContain('adaptersRes?.supported');
    expect(settings).toContain('adaptersRes?.unsupported');
    expect(settings).toContain('putAssistantGrants');
    expect(settings).toContain('targetProjectIds');
    expect(settings).toContain('pendingTrifecta');
    expect(settings).toContain('ASSISTANT_TRIFECTA_CONFIRM');
    expect(settings).not.toContain('trifectaConfirm:');
    expect(settings).toContain('res.global');
    expect(settings).toContain('usage.files');
    expect(settings).toContain('usage.bytes');
    expect(settings).not.toContain('usage.fileCount');
    expect(settings).not.toContain('res.settings');
    expect(settings).toContain('assistantRows');
    expect(settings).toContain('ConfirmDialog');
    expect(settings).toContain('idleResetMinutes');
    expect(settings).toContain('compactAtTokens');
  });

  it('LocalRulesEditor drafts locally and Tests with host/port (I-2, C-6)', () => {
    expect(editor).toContain('parseAssistantNetworkTarget');
    expect(editor).toContain('formatNetworkTestResult');
    expect(editor).toMatch(/>\s*Save\s*</);
    expect(editor).not.toContain('{ url }');
  });

  it('LocalRulesEditor preserves dirty drafts across refreshed assistant props', () => {
    expect(editor).toContain('lastSyncedRules');
    expect(editor).toContain('rulesEqual(current, previous)');
    expect(settings).toContain('does not save or apply unsaved network-rule edits');
  });

  it('SandboxPill does not skip SandboxModal when onOpenAccess is set (I-1)', () => {
    expect(pill).not.toMatch(/if \(onOpenAccess\) \{ onOpenAccess\(\); return; \}/);
    expect(pill).toContain('<SandboxModal');
    expect(pill).not.toContain('modalOpen && !onOpenAccess');
  });

  it('Archive wipe uses archive { wipe: true } not DELETE (N-4)', () => {
    expect(group).toContain('archiveAssistant(archiveTarget.assistant.id, { wipe: true })');
    expect(group).toContain('usage.files');
  });
});
