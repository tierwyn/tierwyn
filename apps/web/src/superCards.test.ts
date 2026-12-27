import { describe, it, expect } from 'vitest';
import type { SuperCardDto, WorkRequestDto } from '@tierwyn/shared';
import {
  initDraft,
  editRequest,
  refreshDraft,
  requestPatch,
  requestUsesTemplate,
  draftErrors,
  cardBadge,
  expiresInLabel,
  moveStep,
  removeStep,
  cardVisible,
} from './superCards.js';

function makeRequest(overrides: Partial<WorkRequestDto> = {}): WorkRequestDto {
  return {
    id: 'wr-1',
    superId: 'sup-1',
    cardId: 'card-1',
    requestingConversationId: 'conv-sup-1',
    origin: 'operator_asked',
    status: 'proposed',
    operatorSteppedIn: false,
    resultSummary: null,
    createdAt: 1_000_000,
    decidedAt: null,
    dispatchedAt: null,
    settledAt: null,
    notifiedAt: null,
    projectId: 'proj-1',
    mode: 'existing',
    targetConversationId: 'conv-target-1',
    goal: 'Fix the failing test in auth',
    intentQuote: 'Please fix the auth test',
    pointers: [],
    templateName: 'default-tpl',
    profileId: 'claude-code:claude-sonnet-5-5',
    designation: 'implementer',
    delegation: true,
    rationale: 'Auth test is broken',
    stepIndex: 0,
    doneWhen: '',
    notes: '',
    pauseAfter: false,
    releasedAt: null,
    attempt: 1,
    outcome: null,
    outcomeBy: null,
    reportedOutcome: null,
    reportedSummary: null,
    outcomeReportedAt: null,
    ...overrides,
  };
}

function makeCard(overrides: Partial<SuperCardDto> = {}): SuperCardDto {
  return {
    id: 'card-1',
    superId: 'sup-1',
    conversationId: 'conv-sup-1',
    origin: 'operator_asked',
    status: 'proposed',
    expiresAt: 1_000_000 + 24 * 3600_000,
    createdAt: 1_000_000,
    requests: [makeRequest()],
    ordered: false,
    sharedNotes: '',
    revision: 1,
    planState: null,
    pauseReason: null,
    autoApproved: false,
    holdReason: null,
    ...overrides,
  };
}

describe('superCards', () => {
  it('initDraft initializes requests with dirty: false', () => {
    const state = initDraft(makeCard());
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0].dirty).toBe(false);
    expect(state.requests[0].id).toBe('wr-1');
  });

  it('editRequest with templateName: undefined sets delegation=false', () => {
    const state = initDraft(makeCard());
    const next = editRequest(state, 'wr-1', { templateName: undefined });
    expect(next.requests[0].templateName).toBeUndefined();
    expect(next.requests[0].delegation).toBe(false);
    expect(next.requests[0].dirty).toBe(true);
  });

  it('editRequest selecting a template when previously unset enables delegation', () => {
    const state = initDraft(
      makeCard({
        requests: [makeRequest({ templateName: undefined, delegation: false })],
      }),
    );
    const next = editRequest(state, 'wr-1', { templateName: 'team-tpl' });
    expect(next.requests[0].templateName).toBe('team-tpl');
    expect(next.requests[0].delegation).toBe(true);
    expect(next.requests[0].dirty).toBe(true);
  });

  it('editRequest switching templates preserves an explicit delegation=false', () => {
    const state = initDraft(
      makeCard({
        requests: [makeRequest({ templateName: 'tpl-a', delegation: false })],
      }),
    );
    const next = editRequest(state, 'wr-1', { templateName: 'tpl-b' });
    expect(next.requests[0].templateName).toBe('tpl-b');
    expect(next.requests[0].delegation).toBe(false);
  });

  it('editRequest selecting a template respects explicit delegation: false in the same patch', () => {
    const state = initDraft(
      makeCard({
        requests: [makeRequest({ templateName: undefined, delegation: false })],
      }),
    );
    const next = editRequest(state, 'wr-1', { templateName: 'team-tpl', delegation: false });
    expect(next.requests[0].templateName).toBe('team-tpl');
    expect(next.requests[0].delegation).toBe(false);
  });

  it('editRequest flipping mode to new clears targetConversationId', () => {
    const state = initDraft(makeCard());
    const next = editRequest(state, 'wr-1', { mode: 'new' });
    expect(next.requests[0].mode).toBe('new');
    expect(next.requests[0].targetConversationId).toBeUndefined();
    expect(next.requests[0].dirty).toBe(true);
  });

  it('refreshDraft keeps dirty delegation:false across a same-id card refresh', () => {
    const card = makeCard({
      requests: [makeRequest({ templateName: 'T', delegation: true })],
    });
    const edited = editRequest(initDraft(card), 'wr-1', { delegation: false });
    const refreshed = makeCard({
      requests: [
        makeRequest({
          templateName: 'T',
          delegation: true,
          goal: 'server restored goal',
        }),
      ],
    });
    const next = refreshDraft(edited, refreshed);
    expect(next.requests[0].delegation).toBe(false);
    expect(next.requests[0].dirty).toBe(true);
    expect(next.requests[0].goal).toBe('Fix the failing test in auth');
  });

  it('refreshDraft keeps a dirty goal across a same-id card refresh', () => {
    const card = makeCard();
    const edited = editRequest(initDraft(card), 'wr-1', { goal: 'operator rewritten goal' });
    const refreshed = makeCard({
      requests: [makeRequest({ goal: 'server original goal' })],
    });
    const next = refreshDraft(edited, refreshed);
    expect(next.requests[0].goal).toBe('operator rewritten goal');
    expect(next.requests[0].dirty).toBe(true);
  });

  it('refreshDraft takes server values when the draft is not dirty', () => {
    const card = makeCard();
    const refreshed = makeCard({
      requests: [makeRequest({ goal: 'server updated goal', delegation: false })],
    });
    const next = refreshDraft(initDraft(card), refreshed);
    expect(next.requests[0].goal).toBe('server updated goal');
    expect(next.requests[0].delegation).toBe(false);
    expect(next.requests[0].dirty).toBe(false);
  });

  it('requestPatch sends null for cleared templateName and designation', () => {
    const state = initDraft(
      makeCard({
        requests: [makeRequest({ mode: 'new', targetConversationId: undefined })],
      }),
    );
    const next = editRequest(state, 'wr-1', {
      templateName: undefined,
      designation: undefined,
    });
    const body = requestPatch(next.requests[0]);
    expect(body.templateName).toBeNull();
    expect(body.designation).toBeNull();
    const json = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    expect(json).toMatchObject({ templateName: null, designation: null });
    expect('templateName' in json).toBe(true);
    expect('designation' in json).toBe(true);
  });

  it('requestPatch for existing mode clears templateName and delegation', () => {
    const state = initDraft(makeCard());
    expect(state.requests[0].mode).toBe('existing');
    expect(state.requests[0].templateName).toBe('default-tpl');
    expect(state.requests[0].delegation).toBe(true);
    const body = requestPatch(state.requests[0]);
    expect(body.templateName).toBeNull();
    expect(body.delegation).toBe(false);
    const json = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    expect(json.templateName).toBeNull();
    expect(json.delegation).toBe(false);
  });

  it('requestPatch for new mode keeps a selected template and designation', () => {
    const state = initDraft(
      makeCard({
        requests: [
          makeRequest({
            mode: 'new',
            targetConversationId: undefined,
            templateName: 'team-tpl',
            designation: 'implementer',
            delegation: true,
          }),
        ],
      }),
    );
    const body = requestPatch(state.requests[0]);
    expect(body.templateName).toBe('team-tpl');
    expect(body.designation).toBe('implementer');
    expect(body.delegation).toBe(true);
  });

  it('requestUsesTemplate is only true for new mode', () => {
    expect(requestUsesTemplate({ mode: 'new' })).toBe(true);
    expect(requestUsesTemplate({ mode: 'existing' })).toBe(false);
  });

  it('draftErrors flags a 41-word goal, missing target on existing, and missing profileId', () => {
    const fortyOneWords = Array.from({ length: 41 }, (_, i) => `word${i}`).join(' ');
    const state = initDraft(
      makeCard({
        requests: [
          makeRequest({
            id: 'wr-1',
            goal: fortyOneWords,
            mode: 'existing',
            targetConversationId: '',
            profileId: '',
          }),
        ],
      }),
    );
    const errs = draftErrors(state);
    expect(errs['wr-1']).toBeDefined();
    expect(errs['wr-1'].length).toBeGreaterThanOrEqual(3);
  });

  it('draftErrors returns empty for valid 40-word goal', () => {
    const fortyWords = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const state = initDraft(
      makeCard({
        requests: [makeRequest({ id: 'wr-1', goal: fortyWords, mode: 'new', targetConversationId: undefined })],
      }),
    );
    expect(draftErrors(state)).toEqual({});
  });

  it('cardBadge returns Coordinator proposed only for super_proposed', () => {
    expect(cardBadge(makeCard({ origin: 'super_proposed' }))).toBe('Coordinator proposed');
    expect(cardBadge(makeCard({ origin: 'operator_asked' }))).toBeNull();
  });

  it('expiresInLabel formats hours, minutes, and expired', () => {
    const now = 1_000_000;
    expect(expiresInLabel(now + 3 * 3600_000, now)).toBe('3h left');
    expect(expiresInLabel(now + 45 * 60_000, now)).toBe('45m left');
    expect(expiresInLabel(now - 1000, now)).toBe('expired');
    expect(expiresInLabel(now, now)).toBe('expired');
  });
});

describe('plan drafts', () => {
  const two = (over: Partial<WorkRequestDto> = {}) =>
    makeCard({ ordered: true, requests: [makeRequest({ id: 'a', ...over }), makeRequest({ id: 'b' })] });

  it('a refresh keeps edited rows, order and shared notes', () => {
    let draft = editRequest(initDraft(two()), 'a', { pauseAfter: true });
    draft = moveStep({ ...draft, sharedNotes: 'mine', sharedDirty: true }, 'b', -1);
    const next = refreshDraft(draft, two({ goal: 'changed elsewhere' }));
    expect(next.requests.map((r) => r.id)).toEqual(['b', 'a']);
    expect(next.requests[1]).toMatchObject({ pauseAfter: true, goal: 'Fix the failing test in auth' });
    expect(requestPatch(next.requests[1]!)).toMatchObject({ goal: 'Fix the failing test in auth', doneWhen: '' });
    expect(next.sharedNotes).toBe('mine');
  });

  it('a removed step stays removed, and doneWhen is required only in a plan', () => {
    const draft = removeStep(initDraft(two()), 'a');
    expect(refreshDraft(draft, two()).requests.map((r) => r.id)).toEqual(['b']);
    expect(draftErrors(initDraft(two()), true).a).toBeDefined();
    expect(draftErrors(draft, true)).toEqual({});
  });

  it('shows running plans, and finished ones for a day', () => {
    const done = makeCard({ status: 'approved', ordered: true, planState: 'done' });
    expect(cardVisible({ ...done, planState: 'running' }, 1e12)).toBe(true);
    expect(cardVisible(done, 1_000_000 + 3600_000)).toBe(true);
    expect(cardVisible(done, 1_000_000 + 25 * 3600_000)).toBe(false);
    expect(cardVisible(makeCard({ status: 'approved' }), 1_000_000)).toBe(false);
  });
});

describe('draft base revision', () => {
  it('follows the card while clean, and stays where the edit started once dirty', () => {
    const clean = refreshDraft(initDraft(makeCard()), makeCard({ revision: 2 }));
    expect(clean.baseRevision).toBe(2);
    const edited = editRequest(clean, 'wr-1', { goal: 'mine' });
    expect(refreshDraft(edited, makeCard({ revision: 3 })).baseRevision).toBe(2);
    expect(refreshDraft({ ...edited, baseRevision: undefined }, makeCard({ revision: 3 })).baseRevision).toBe(3);
  });
});
