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
 *  - buildUserInputRequest(params) / userInputResponse(params, answers) for
 *    item/tool/requestUserInput (the AskUserQuestion analogue): question cards
 *    in, ToolRequestUserInputResponse out, keyed by question id.
 */

import type { InteractionChoice, InteractionQuestion } from '@tierwyn/shared';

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

// ── item/tool/requestUserInput ──────────────────────────────────────────────
// Hand-copied from codex app-server v2 (codex-cli 0.171.0):
//   ToolRequestUserInputQuestion, ToolRequestUserInputOption,
//   ToolRequestUserInputParams, ToolRequestUserInputResponse.

export interface ToolRequestUserInputOption {
  label: string;
  description: string;
}

export interface ToolRequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: ToolRequestUserInputOption[] | null;
}

export interface ToolRequestUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: ToolRequestUserInputQuestion[];
  isBlocking: boolean;
  autoResolutionMs: number | null;
}

export interface ToolRequestUserInputResponse {
  answers: Record<string, { answers: string[] }>;
}

/** One question's operator answer. `answers[i]` aligns positionally with
 *  `params.questions[i]` (the shape of the web's interaction_response). */
export interface UserInputAnswer {
  selection: string[];
  text?: string;
}

/** The question list, or empty when the field is missing / not an array. A throw
 *  here would be swallowed by the rpc line parser and codex would wait forever. */
function questionsOf(params: ToolRequestUserInputParams): ToolRequestUserInputQuestion[] {
  return Array.isArray(params.questions) ? params.questions : [];
}

/** The question card for a requestUserInput request. With exactly one question
 *  the top-level prompt / choices mirror it (single-question UI); with several
 *  (or none) the top level is umbrella-empty and the UI renders `questions`. */
export function buildUserInputRequest(params: ToolRequestUserInputParams): {
  prompt: string;
  questions: InteractionQuestion[];
  choices: InteractionChoice[];
} {
  const questions: InteractionQuestion[] = questionsOf(params).map((q) => {
    const options = Array.isArray(q.options) ? q.options : [];
    const choices: InteractionChoice[] = options.map((o) => ({ id: o.label, label: o.label, description: o.description }));
    return {
      id: q.id,
      prompt: q.question,
      header: q.header,
      choices,
      allowFreeText: q.isOther || !q.options,
    };
  });
  const single = questions.length === 1 ? questions[0] : undefined;
  return {
    prompt: single ? single.prompt : '',
    choices: single ? single.choices : [],
    questions,
  };
}

/** ToolRequestUserInputResponse: one entry per question, keyed by question id.
 *  Free text is appended after the selected options. A question with no answer
 *  (drain, or a partially filled answer sheet) gets `{answers: []}`, so the
 *  reply always covers every question that was asked. */
export function userInputResponse(
  params: ToolRequestUserInputParams,
  answers: UserInputAnswer[] | undefined,
): ToolRequestUserInputResponse {
  const out: ToolRequestUserInputResponse['answers'] = {};
  questionsOf(params).forEach((q, i) => {
    const a = answers?.[i];
    out[q.id] = { answers: a ? (a.text ? [...a.selection, a.text] : [...a.selection]) : [] };
  });
  return { answers: out };
}

/** True when any question is marked isSecret: its answer must reach codex (it IS
 *  the answer) but must never be echoed into an emitted event. */
export function hasSecretQuestion(params: Record<string, unknown>): boolean {
  return Array.isArray(params.questions) && params.questions.some((q) => (q as { isSecret?: unknown } | null)?.isSecret === true);
}
