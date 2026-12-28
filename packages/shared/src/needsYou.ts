export const NEEDS_YOU_ORDER = [
  'pending_card',
  'paused_plan',
  'spawn_approval',
  'waiting_interaction',
  'stuck_request',
  'errored_session',
  'failed_handoff',
  'errored_child',
  'failed_timer',
  'failed_schedule',
  'settled_while_disabled',
  'stale_task',
] as const;

export type NeedsYouKind = (typeof NEEDS_YOU_ORDER)[number];

/** Kinds the operator may clear from Needs you without resolving the underlying item. */
export const DISMISSABLE_NEEDS_YOU_KINDS = [
  'stuck_request',
  'errored_session',
  'failed_handoff',
  'errored_child',
  'failed_timer',
  'failed_schedule',
  'stale_task',
] as const satisfies readonly NeedsYouKind[];

export interface NeedsYouItem {
  kind: NeedsYouKind;
  refId: string;
  projectId: string | null;
  /** GET /projects omits Coordinators and Assistants, so the server supplies the display name. */
  projectName: string | null;
  conversationId: string | null;
  /** Set for Coordinator kinds and for chats in a Coordinator's own project. */
  superId: string | null;
  superName: string | null;
  title: string;
  since: number;
  /** Short label of what the operator must do (e.g. "Answer question"). */
  action: string;
  /** One-line context for the action (question text, error outcome, staleness). */
  detail: string | null;
}

export interface NeedsYouDto {
  items: NeedsYouItem[];
}
