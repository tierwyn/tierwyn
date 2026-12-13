import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const create = readFileSync(new URL('./components/NewPrivateAssistantModal.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('./components/PrivateAssistantSettings.tsx', import.meta.url), 'utf8');
const group = readFileSync(new URL('./components/PrivateAssistantsGroup.tsx', import.meta.url), 'utf8');
const editor = readFileSync(new URL('./components/LocalRulesEditor.tsx', import.meta.url), 'utf8');
const pill = readFileSync(new URL('./components/SandboxPill.tsx', import.meta.url), 'utf8');

describe('Phase 6 contract call sites', () => {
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
    expect(create).toContain('grantableProjects');
  });

  it('Create modal still completes create when grants PUT fails (N-8)', () => {
    // createAssistant success must always reach onCreated; grants live in their own try
    // so a failed PUT cannot leave the operator able to click Create again.
    expect(create).toMatch(/const created = await createAssistant\(/);
    expect(create).toMatch(
      /try \{\s*await putAssistantGrants\([\s\S]*?\}\s*catch \(grantErr\)/,
    );
    expect(create).toContain('onCreated(created');
    expect(create).toContain('Edit grants in Settings');
    expect(group).toContain('opts?.grantError');
  });

  it('Settings uses global/sandboxReady, files/bytes, targetProjectIds, confirm, trifecta while enabling public (C-4 C-5 C-7 I-4)', () => {
    expect(settings).toContain('adaptersRes.supported');
    expect(settings).toContain('adaptersRes.unsupported');
    expect(settings).toContain('putAssistantGrants');
    expect(settings).toContain('targetProjectIds');
    expect(settings).toContain('confirm:');
    expect(settings).not.toContain('trifectaConfirm:');
    expect(settings).toContain('res.global');
    expect(settings).toContain('usage.files');
    expect(settings).toContain('usage.bytes');
    expect(settings).not.toContain('usage.fileCount');
    expect(settings).not.toContain('res.settings');
    expect(settings).toContain('showTrifectaConfirm');
    expect(settings).toContain('grantableProjects');
    expect(settings).toContain('ConfirmDialog');
  });

  it('LocalRulesEditor drafts locally and Tests with host/port (I-2, C-6)', () => {
    expect(editor).toContain('parseAssistantNetworkTarget');
    expect(editor).toContain('formatNetworkTestResult');
    expect(editor).toMatch(/>\s*Save\s*</);
    expect(editor).not.toContain('{ url }');
  });

  it('SandboxPill does not skip SandboxModal when onOpenAccess is set (I-1)', () => {
    expect(pill).not.toMatch(/if \(onOpenAccess\) \{ onOpenAccess\(\); return; \}/);
    expect(pill).toContain('<SandboxModal');
    expect(pill).not.toContain('modalOpen && !onOpenAccess');
  });

  it('Archive wipe uses archive { wipe: true } not DELETE (N-4)', () => {
    expect(group).toContain('archiveAssistant(archiveTarget.assistant.id, { wipe: true })');
    expect(group).toContain('usage.files');
    expect(group).not.toContain('deleteAssistant(archiveTarget.assistant.id)');
  });
});
