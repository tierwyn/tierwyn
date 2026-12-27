import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ISOLATION_DEFAULTS, SUPER_SETTINGS_DEFAULTS, type AgentProfile, type AssistantDto, type Project, type SuperAgentListItem } from '@tierwyn/shared';
import {
  assistantToProject,
  filterIsolatedChatProfiles,
  grantableProjects,
  isAssistantProject,
  ISOLATED_HIDDEN_PALETTE_ACTIONS,
  resolveProjectForConversation,
} from './isolatedChat.js';

describe('isAssistantProject', () => {
  it('is true only when projectId is in assistantIds', () => {
    const ids = new Set(['asst-1', 'asst-2']);
    expect(isAssistantProject('asst-1', ids)).toBe(true);
    expect(isAssistantProject('asst-2', ids)).toBe(true);
    expect(isAssistantProject('other', ids)).toBe(false);
    expect(isAssistantProject('asst-1', new Set())).toBe(false);
    expect(isAssistantProject('asst-1', null)).toBe(false);
    expect(isAssistantProject(undefined, ids)).toBe(false);
  });
});

describe('ISOLATED_HIDDEN_PALETTE_ACTIONS', () => {
  it('hides duplicate, git worktree, and checkpoint rewind', () => {
    expect([...ISOLATED_HIDDEN_PALETTE_ACTIONS]).toEqual([
      'duplicate_conversation',
      'open_git_panel',
      'open_checkpoints',
    ]);
  });
});

describe('assistantToProject & resolveProjectForConversation', () => {
  const normalProject: Project = {
    id: 'proj-1',
    name: 'Repo',
    rootPath: '/tmp/repo',
    createdAt: 100,
  };
  const superAgent: SuperAgentListItem = {
    id: 'super-1',
    name: 'Overseer',
    enabled: true,
    projectId: 'super-proj-1',
    conversationId: 'super-conv-1',
    profileId: null,
    settings: SUPER_SETTINGS_DEFAULTS,
    createdAt: 200,
    grantCount: 0,
    readCount: 0,
    delegateCount: 0,
    needsYou: 0,
    live: false,
  };
  const assistant: AssistantDto = {
    id: 'asst-1',
    name: 'Research Helper',
    rootPath: '/tmp/assistants/asst-1',
    conversationId: 'conv-1',
    enabled: true,
    archived: false,
    isolation: ISOLATION_DEFAULTS,
    grants: [],
    conversationCount: 2,
    status: 'ready',
  };

  it('projects an AssistantDto into an isolated Project shape', () => {
    expect(assistantToProject(assistant)).toEqual({
      id: 'asst-1',
      name: 'Research Helper',
      rootPath: '/tmp/assistants/asst-1',
      createdAt: 0,
      kind: 'isolated',
      isolation: ISOLATION_DEFAULTS,
    });
  });

  it('resolves normal projects, super agents, and private assistants in order', () => {
    const sources = {
      projects: [normalProject],
      superAgents: [superAgent],
      assistants: [assistant],
    };

    expect(resolveProjectForConversation('proj-1', sources)).toBe(normalProject);

    expect(resolveProjectForConversation('super-proj-1', sources)).toEqual({
      id: 'super-proj-1',
      name: 'Overseer',
      rootPath: '',
      createdAt: 200,
      system: true,
    });

    expect(resolveProjectForConversation('asst-1', sources)).toEqual({
      id: 'asst-1',
      name: 'Research Helper',
      rootPath: '/tmp/assistants/asst-1',
      createdAt: 0,
      kind: 'isolated',
      isolation: ISOLATION_DEFAULTS,
    });

    expect(resolveProjectForConversation('unknown', sources)).toBeUndefined();
  });

  it('handles omitted superAgents and assistants arrays', () => {
    expect(resolveProjectForConversation('proj-1', { projects: [normalProject] })).toBe(normalProject);
    expect(resolveProjectForConversation('asst-1', { projects: [normalProject] })).toBeUndefined();
  });
});

describe('grantableProjects (N-6, N-7)', () => {
  it('drops isolated, system, and remote-host projects', () => {
    const rows: Project[] = [
      { id: 'p1', name: 'Repo', rootPath: '/tmp/repo', createdAt: 1 },
      { id: 'iso', name: 'Research', rootPath: '/tmp/iso', createdAt: 2, kind: 'isolated' },
      { id: 'sys', name: 'Remote Agents', rootPath: '', createdAt: 3, system: true },
      { id: 'remote', name: 'Node repo', rootPath: '/tmp/node', createdAt: 4, remoteHostId: 'host-1' },
    ];
    expect(grantableProjects(rows).map((p) => p.id)).toEqual(['p1']);
  });
});

describe('filterIsolatedChatProfiles (I-5)', () => {
  function profile(id: string, agentType: string): AgentProfile {
    return { id, agentType, label: id, model: id, enabled: true } as AgentProfile;
  }

  it('keeps only isolated-capable adapters', () => {
    const rows = [
      profile('pi:default', 'pi'),
      profile('claude-opus', 'claude-code'),
      profile('cursor', 'cursor'),
      profile('grok-bot', 'grok-bot'),
    ];
    expect(filterIsolatedChatProfiles(rows, { allowBypassOnly: true }).map((p) => p.agentType))
      .toEqual(['pi', 'claude-code']);
  });

  it('drops bypass-only isolated adapters when allowBypassOnly is false', () => {
    const rows = [profile('pi:default', 'pi'), profile('claude-opus', 'claude-code')];
    expect(filterIsolatedChatProfiles(rows, { allowBypassOnly: false }).map((p) => p.agentType))
      .toEqual(['claude-code']);
  });
});

describe('Phase 6 isolated-chat UI wiring', () => {
  const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
  const inputBar = readFileSync(new URL('./components/InputBar.tsx', import.meta.url), 'utf8');
  const outputPane = readFileSync(new URL('./components/OutputPane.tsx', import.meta.url), 'utf8');
  const sidebar = readFileSync(new URL('./components/Sidebar.tsx', import.meta.url), 'utf8');
  const sandboxPill = readFileSync(new URL('./components/SandboxPill.tsx', import.meta.url), 'utf8');
  const commandPalette = readFileSync(new URL('./commandPalette.ts', import.meta.url), 'utf8');
  const paletteUi = readFileSync(new URL('./components/CommandPalette.tsx', import.meta.url), 'utf8');

  it('App computes isIsolated from project.kind or isAssistantProject and gates duplicate / rewind (forks allowed as hidden side threads)', () => {
    expect(app).toContain('isAssistantProject');
    expect(app).toMatch(/const isIsolated = project\?\.kind === 'isolated' \|\| isAssistantProject\(/);
    expect(app).toContain('if (!isIsolated) void handleDuplicateConversation()');
    expect(app).toContain('onForkConversation={handleForkConversation}');
    expect(app).toContain('!isIsolated && !!nativeAvailable');
    expect(app).toContain('allowDeleteTurn={!isIsolated}');
    expect(app).toContain('onRepeatQuestion={isIsolated ? undefined : handleRepeatQuestion}');
    expect(app).toContain('filterIsolatedChatProfiles');
    expect(app).toContain('!isRemoteAgentsConv && !isIsolated && !!lastSessionProfileId');
  });

  it('command palette drops isolated-hidden actions and App guards the duplicate case', () => {
    expect(commandPalette).toContain('hideActions');
    expect(paletteUi).toContain('hideActions');
    expect(app).toContain('ISOLATED_HIDDEN_PALETTE_ACTIONS');
    expect(app).toMatch(/case 'duplicate_conversation':[\s\S]{0,120}isIsolated/);
  });

  it('InputBar hides MCP, prompt timer, and uses isIsolated', () => {
    expect(inputBar).toContain('isIsolated');
    expect(inputBar).toMatch(/!isSuper && !isIsolated && \([\s\S]{0,80}<McpStatusChip/);
    expect(inputBar).toContain('{Boolean(conversationId) && !isIsolated && (');
    expect(inputBar).toContain('className="prompt-timer-btn"');
  });

  it('OutputPane only renders fork and delete-turn when callbacks are present', () => {
    expect(outputPane).toMatch(/\{onForkConversation && \(/);
    expect(outputPane).toMatch(/\{onDeleteTurn && \(/);
  });

  it('New Project modal has the Assistant footer link', () => {
    expect(sidebar).toContain('Not working on a repo? Create an Assistant.');
  });

  it('SandboxPill keeps configure path for normal chats; Private chip opens access (I-1)', () => {
    expect(sandboxPill).toContain('SandboxModal');
    expect(app).not.toMatch(/onSandboxOpenAccess=\{!isSuper && !isIsolated/);
    expect(app).toContain('setShowSandboxAccess(true)');
    expect(app).toContain('onSandboxChange={!isSuper && !isIsolated');
  });

  it('Sidebar does not offer Move to… for isolated chats and omits assistants as destinations', () => {
    expect(sidebar).toContain('isAssistantProject');
    expect(sidebar).toContain('selectedHasIsolated');
    expect(sidebar).toContain('{!selectedHasIsolated && (');
    expect(sidebar).toContain('Move to…');
    expect(sidebar).toContain('projects.filter((proj) => !isAssistantProject(proj.id, assistantProjectIds))');
  });

  it('Sidebar opens assistant inbox directly via onOpenAssistantConversation without per-project conversation list', () => {
    expect(sidebar).not.toContain('refreshAssistantConversations');
    expect(sidebar).not.toContain('conversationsByProject');
    expect(sidebar).toContain('onOpenAssistantConversation?.(cid)');
  });

  it('Sidebar pinnedConvs skips assistant project ids (I-3)', () => {
    expect(sidebar).toMatch(/pinnedConvs[\s\S]{0,400}assistantProjectIds\.has\(pid\)/);
  });

  it('App selectConversationById resolves assistants via resolveProjectForConversation', () => {
    expect(app).toContain('resolveProjectForConversation');
    expect(app).toContain('onOpenAssistantConversation={(cid) => { void selectConversationById(cid); }}');
  });

  it('App passes projects to SettingsModal, and PrivateAssistantSettings / SandboxAccessModal fall back to api.listProjects() when empty', () => {
    expect(app).toMatch(/<SettingsModal[\s\S]{0,400}projects=\{directoryRef\.current\.projects\}/);
    const paSettings = readFileSync(new URL('./components/PrivateAssistantSettings.tsx', import.meta.url), 'utf8');
    expect(paSettings).toContain('api.listProjects()');
    const sandboxModal = readFileSync(new URL('./components/SandboxAccessModal.tsx', import.meta.url), 'utf8');
    expect(sandboxModal).toContain('const needProjects = !projectsProp || projectsProp.length === 0;');
  });
});
