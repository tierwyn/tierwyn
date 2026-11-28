/**
 * approvals.test.ts — pure tests for the codex approval card / response builders.
 *
 * Every shape here is pinned against codex app-server v2 (codex-cli 0.171.0):
 *   CommandExecutionRequestApprovalResponse, FileChangeRequestApprovalResponse,
 *   PermissionsRequestApprovalResponse, McpServerElicitationRequestResponse.
 *
 * Run with:
 *   npx vitest run src/adapters/codex/approvals.test.ts   (from apps/server)
 */

import { describe, it, expect } from 'vitest';
import {
  buildApprovalCard,
  approvalResponse,
  isUnsupportedElicitation,
  unsupportedElicitationMessage,
  QUESTIONS_MODE_AUTO_ACCEPT,
} from './approvals.js';

const CMD = 'item/commandExecution/requestApproval';
const FILE = 'item/fileChange/requestApproval';
const PERM = 'item/permissions/requestApproval';
const ELIC = 'mcpServer/elicitation/request';

const PROFILE = { network: { enabled: true }, fileSystem: { read: ['/a'], write: ['/b'] } };

const EMPTY_FORM = {
  threadId: 'th',
  turnId: 'tu',
  serverName: 'fs',
  environmentId: null,
  mode: 'form',
  _meta: null,
  message: 'Proceed?',
  requestedSchema: { type: 'object', properties: {} },
};

const NAMED_FORM = {
  ...EMPTY_FORM,
  requestedSchema: {
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
  },
};

describe('buildApprovalCard', () => {
  it('command card offers allow, allow_session, deny', () => {
    const card = buildApprovalCard(CMD, { command: 'rm -rf /tmp/x', cwd: '/tmp' });
    expect(card).not.toBeNull();
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'allow_session', 'deny']);
    expect(card!.choices[1].label).toBe('Allow for session');
    expect(card!.prompt).toBe('Allow command: rm -rf /tmp/x');
  });

  it('network context renders network copy', () => {
    const card = buildApprovalCard(CMD, {
      command: 'curl https://example.com',
      reason: 'request for network access',
      networkApprovalContext: { host: 'example.com', protocol: 'https' },
    });
    expect(card!.prompt).toBe('Allow network access: https://example.com');
    // Still the same three choices — only the copy changes.
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'allow_session', 'deny']);
  });

  it('file change card offers allow, allow_session, deny and surfaces the reason', () => {
    const card = buildApprovalCard(FILE, { reason: 'writes outside the workspace' });
    expect(card!.prompt).toBe('Allow file change: writes outside the workspace');
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'allow_session', 'deny']);
    expect(buildApprovalCard(FILE, {})?.prompt).toBe('Allow file change');
  });

  it('permissions card is allow/deny, carries the reason, and shows the requested profile', () => {
    const card = buildApprovalCard(PERM, { permissions: PROFILE, reason: 'needs network' });
    expect(card!.prompt).toBe('Allow permission request: needs network');
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'deny']);
    expect(card!.toolName).toBe('permissions');
    expect(card!.toolInput).toEqual({ permissions: PROFILE });
    expect(buildApprovalCard(PERM, { permissions: PROFILE })?.prompt).toBe('Allow permission request');
  });

  it('elicitation card is allow/deny and shows the server message', () => {
    const card = buildApprovalCard(ELIC, EMPTY_FORM);
    expect(card!.prompt).toBe('Proceed?');
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'deny']);
  });

  it('elicitation card is still returned when a form schema is requested', () => {
    const card = buildApprovalCard(ELIC, NAMED_FORM);
    expect(card).not.toBeNull();
    expect(card!.choices.map((c) => c.id)).toEqual(['allow', 'deny']);
  });

  it('elicitation card falls back to a generic prompt without a message', () => {
    expect(buildApprovalCard(ELIC, { ...EMPTY_FORM, message: '' })!.prompt).toBe('Allow MCP input request from fs');
  });

  it('returns null for attestation/generate', () => {
    expect(buildApprovalCard('attestation/generate', {})).toBeNull();
  });

  it('returns null for other server requests this module does not handle', () => {
    // Client-side dynamic tools are not registered, so this can only be noise.
    expect(buildApprovalCard('item/tool/call', {})).toBeNull();
    // Legacy (pre-v2) approval methods — never sent on a thread/start thread.
    expect(buildApprovalCard('applyPatchApproval', {})).toBeNull();
    expect(buildApprovalCard('execCommandApproval', {})).toBeNull();
    expect(buildApprovalCard('account/chatgptAuthTokens/refresh', {})).toBeNull();
  });
});

describe('approvalResponse', () => {
  it('command: allow → accept, allow_session → acceptForSession, deny/drain → decline', () => {
    const params = { command: 'make test' };
    expect(approvalResponse(CMD, params, 'allow')).toEqual({ decision: 'accept' });
    expect(approvalResponse(CMD, params, 'allow_session')).toEqual({ decision: 'acceptForSession' });
    expect(approvalResponse(CMD, params, 'deny')).toEqual({ decision: 'decline' });
    expect(approvalResponse(CMD, params, undefined)).toEqual({ decision: 'decline' });
  });

  it('fileChange: allow → accept, allow_session → acceptForSession, deny/drain → decline', () => {
    const params = { reason: 'r' };
    expect(approvalResponse(FILE, params, 'allow')).toEqual({ decision: 'accept' });
    expect(approvalResponse(FILE, params, 'allow_session')).toEqual({ decision: 'acceptForSession' });
    expect(approvalResponse(FILE, params, 'deny')).toEqual({ decision: 'decline' });
    expect(approvalResponse(FILE, params, undefined)).toEqual({ decision: 'decline' });
  });

  it('allow_session maps to acceptForSession', () => {
    expect(approvalResponse(CMD, { command: 'ls' }, 'allow_session')).toEqual({ decision: 'acceptForSession' });
  });

  it('permissions allow echoes requested profile with scope turn', () => {
    expect(approvalResponse(PERM, { permissions: PROFILE }, 'allow')).toEqual({
      permissions: PROFILE,
      scope: 'turn',
    });
  });

  it('permissions deny grants empty profile', () => {
    expect(approvalResponse(PERM, { permissions: PROFILE }, 'deny')).toEqual({ permissions: {}, scope: 'turn' });
    expect(approvalResponse(PERM, { permissions: PROFILE }, undefined)).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('permissions never grant a session scope', () => {
    // allow_session is not offered on permission cards; if it arrives anyway it is a deny.
    expect(approvalResponse(PERM, { permissions: PROFILE }, 'allow_session')).toEqual({ permissions: {}, scope: 'turn' });
  });

  it('elicitation accept/decline shapes', () => {
    expect(approvalResponse(ELIC, EMPTY_FORM, 'allow')).toEqual({ action: 'accept', content: {}, _meta: null });
    expect(approvalResponse(ELIC, EMPTY_FORM, 'deny')).toEqual({ action: 'decline', content: null, _meta: null });
    expect(approvalResponse(ELIC, EMPTY_FORM, undefined)).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('elicitation allow with a non-empty form schema declines instead', () => {
    expect(approvalResponse(ELIC, NAMED_FORM, 'allow')).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('elicitation url mode declines instead of accepting', () => {
    const params = { ...EMPTY_FORM, mode: 'url', url: 'https://example.test/oauth', elicitationId: 'e1' };
    delete (params as Record<string, unknown>).requestedSchema;
    expect(approvalResponse(ELIC, params, 'allow')).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('an unrecognised choice id is a decline, never an accept', () => {
    expect(approvalResponse(CMD, { command: 'ls' }, 'yes')).toEqual({ decision: 'decline' });
    expect(approvalResponse(PERM, { permissions: PROFILE }, 'always')).toEqual({ permissions: {}, scope: 'turn' });
    expect(approvalResponse(ELIC, EMPTY_FORM, 'ok')).toEqual({ action: 'decline', content: null, _meta: null });
  });
});

describe('isUnsupportedElicitation', () => {
  it('is false for an empty form schema', () => {
    expect(isUnsupportedElicitation(EMPTY_FORM)).toBe(false);
  });

  it('is true when properties are requested', () => {
    expect(isUnsupportedElicitation(NAMED_FORM)).toBe(true);
  });

  it('is true for url mode and for an unparseable schema', () => {
    expect(isUnsupportedElicitation({ mode: 'url', url: 'https://x', elicitationId: 'e' })).toBe(true);
    expect(isUnsupportedElicitation({ mode: 'form', requestedSchema: 'nonsense' })).toBe(true);
    expect(isUnsupportedElicitation({ mode: 'form' })).toBe(true);
  });

  it('message names the unsupported kind', () => {
    expect(unsupportedElicitationMessage(NAMED_FORM)).toBe('MCP form elicitation is not supported yet; declined');
    expect(unsupportedElicitationMessage({ mode: 'url' })).toBe('MCP url elicitation is not supported yet; declined');
  });
});

describe('QUESTIONS_MODE_AUTO_ACCEPT', () => {
  it('is command, fileChange and permissions only — never elicitation', () => {
    expect([...QUESTIONS_MODE_AUTO_ACCEPT].sort()).toEqual([CMD, FILE, PERM].sort());
    expect(QUESTIONS_MODE_AUTO_ACCEPT.has(ELIC)).toBe(false);
    expect(QUESTIONS_MODE_AUTO_ACCEPT.has('item/tool/requestUserInput')).toBe(false);
  });
});
