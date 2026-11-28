/**
 * approvals.ts — pure builders for codex app-server server→client requests.
 *
 * Two halves, both free of I/O so they are unit-testable and reusable from the
 * stop() drain:
 *  - buildApprovalCard(method, params) → the Tierwyn interaction card, or null
 *    when the method is not one this module handles. The caller then fails
 *    closed with a JSON-RPC error — never an implicit accept.
 *  - approvalResponse(method, params, choiceId) → the exact per-method reply
 *    body. Every method has its own shape: sending `{decision:'decline'}` to a
 *    permissions or elicitation request is a deserialization error on the codex
 *    side and leaves the thread waiting forever.
 *
 * Shapes are hand-copied from codex app-server v2 (codex-cli 0.171.0):
 *   CommandExecutionRequestApprovalResponse, FileChangeRequestApprovalResponse,
 *   PermissionsRequestApprovalResponse, McpServerElicitationRequestResponse.
 */

import type { InteractionChoice } from '@tierwyn/shared';

export type ApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'mcpServer/elicitation/request';

export interface ApprovalCard {
  prompt: string;
  choices: InteractionChoice[];
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

export type ApprovalResponse =
  | { decision: 'accept' | 'acceptForSession' | 'decline' }
  | { permissions: Record<string, unknown>; scope: 'turn' }
  | { action: 'accept' | 'decline'; content: Record<string, unknown> | null; _meta: null };

/** Methods auto-accepted in 'questions' mode: the shell / file / permissions
 *  gates only. Elicitation is NOT in the set — like requestUserInput, it is a
 *  question addressed to the operator, not a gate. */
export const QUESTIONS_MODE_AUTO_ACCEPT: ReadonlySet<string> = new Set<ApprovalMethod>([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

const ALLOW_DENY: InteractionChoice[] = [
  { id: 'allow', label: 'Allow' },
  { id: 'deny', label: 'Deny' },
];

/** `acceptForSession` exists for command and fileChange decisions only. */
const ALLOW_SESSION_DENY: InteractionChoice[] = [
  { id: 'allow', label: 'Allow' },
  { id: 'allow_session', label: 'Allow for session' },
  { id: 'deny', label: 'Deny' },
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** null = not an approval method this module handles (caller fails closed). */
export function buildApprovalCard(method: string, params: Record<string, unknown>): ApprovalCard | null {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      // A managed-network request carries its own host/protocol context; the
      // command text is the wrong thing to ask about then.
      const net = isRecord(params.networkApprovalContext) ? params.networkApprovalContext : null;
      const host = net ? str(net.host) : '';
      const prompt = host
        ? `Allow network access: ${str(net?.protocol) || 'https'}://${host}`
        : `Allow command: ${str(params.command) || '(unknown)'}`;
      return { prompt, choices: ALLOW_SESSION_DENY };
    }
    case 'item/fileChange/requestApproval': {
      const reason = str(params.reason);
      return {
        prompt: `Allow file change${reason ? `: ${reason}` : ''}`,
        choices: ALLOW_SESSION_DENY,
      };
    }
    case 'item/permissions/requestApproval': {
      const reason = str(params.reason);
      // The card shows the exact profile an Allow would grant.
      const permissions = isRecord(params.permissions) ? params.permissions : {};
      return {
        prompt: `Allow permission request${reason ? `: ${reason}` : ''}`,
        choices: ALLOW_DENY,
        toolName: 'permissions',
        toolInput: { permissions },
      };
    }
    case 'mcpServer/elicitation/request': {
      const server = str(params.serverName);
      const message = str(params.message);
      return {
        prompt: message || `Allow MCP input request from ${server || '(unknown server)'}`,
        choices: ALLOW_DENY,
      };
    }
    default:
      return null;
  }
}

/** Reply body for the parked request; choiceId is a choice id or undefined
 *  (= drain / decline). Anything other than a recognised allow is a decline. */
export function approvalResponse(method: ApprovalMethod, params: Record<string, unknown>, choiceId: string | undefined): ApprovalResponse {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      if (choiceId === 'allow') return { decision: 'accept' };
      if (choiceId === 'allow_session') return { decision: 'acceptForSession' };
      return { decision: 'decline' };
    case 'item/permissions/requestApproval':
      // Allow echoes the requested profile for this turn only; deny grants nothing.
      return {
        permissions: choiceId === 'allow' && isRecord(params.permissions) ? params.permissions : {},
        scope: 'turn',
      };
    case 'mcpServer/elicitation/request':
      if (choiceId === 'allow' && !isUnsupportedElicitation(params)) {
        return { action: 'accept', content: {}, _meta: null };
      }
      return { action: 'decline', content: null, _meta: null };
  }
}

/**
 * True when an elicitation asks for something Tierwyn cannot put in front of
 * the operator: a form with any requested fields, a url-mode elicitation, or a
 * schema we cannot parse. The card is still shown (the operator sees the
 * request), but Allow is downgraded to a decline rather than an empty accept
 * that would tell the MCP server the user answered.
 */
export function isUnsupportedElicitation(params: Record<string, unknown>): boolean {
  if (params.mode === 'url') return true;
  const schema = params.requestedSchema;
  if (!isRecord(schema)) return true;
  const props = schema.properties;
  if (isRecord(props) && Object.keys(props).length > 0) return true;
  const required = schema.required;
  if (Array.isArray(required) && required.length > 0) return true;
  return false;
}

/** Error text emitted once when an unsupported elicitation is declined. */
export function unsupportedElicitationMessage(params: Record<string, unknown>): string {
  return params.mode === 'url'
    ? 'MCP url elicitation is not supported yet; declined'
    : 'MCP form elicitation is not supported yet; declined';
}
