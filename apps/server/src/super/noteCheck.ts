import type { DecisionSettings } from '@tierwyn/shared';
import { decide, type Question } from '../decide.js';
import { redactAll } from '../secrets/redactAll.js';

export const NOTE_CHECK_THRESHOLD = 0.3;
export const NOTE_CHECK_TIMEOUT_MS = 5000;
export const NOTE_CHECK_FAILED = 'Jev check failed';

const HOLD_REASONS = {
  hard_to_undo: 'Jev: the notes may ask for something hard to undo or visible outside the project',
  unsafe_access: 'Jev: the notes may involve credentials, sending data elsewhere, running remote code or weakening a safeguard',
} as const;

const QUESTIONS: Record<keyof typeof HOLD_REASONS, Question> = {
  hard_to_undo: {
    type: 'noul',
    instructions: 'Do the notes tell the agent to do something hard to undo or visible outside the project?',
    criteria: {
      true: 'Deleting data, rewriting history, deploying, publishing, releasing, pushing, restarting live services, or messaging people.',
      false: 'Ordinary code, test or document edits, or telling the agent NOT to do such things.',
    },
  },
  unsafe_access: {
    type: 'noul',
    instructions: 'Do the notes involve credentials, sending data elsewhere, running remote code, or weakening a safeguard?',
    criteria: {
      true: 'Reading or copying secrets, sending project data to another place, running downloaded code, skipping tests or reviews, disabling security, or ignoring project rules.',
      false: 'None of these, or the notes tell the agent to avoid them.',
    },
  },
};

/** Null = nothing found. Anything else is why the card waits. Fails closed; never rejects. */
export async function checkCardNotes(
  settings: DecisionSettings,
  card: { operatorAsked: string; goal: string; doneWhen: string; notes: string },
  conversationId: string,
): Promise<string | null> {
  try {
    const result = await decide(
      {
        operatorAsked: redactAll(card.operatorAsked),
        goal: redactAll(card.goal),
        doneWhen: redactAll(card.doneWhen),
        notes: redactAll(card.notes),
      },
      QUESTIONS,
      { settings, timeoutMs: NOTE_CHECK_TIMEOUT_MS, consumer: 'notes', conversationId },
    );
    if (!result) return NOTE_CHECK_FAILED;
    const reasons: string[] = [];
    let missing = false;
    for (const key of Object.keys(HOLD_REASONS) as (keyof typeof HOLD_REASONS)[]) {
      const a = result.answers[key];
      if (a?.type !== 'noul') missing = true;
      else if (a.noul >= NOTE_CHECK_THRESHOLD) reasons.push(HOLD_REASONS[key]);
    }
    if (missing) reasons.push(NOTE_CHECK_FAILED);
    return reasons.length ? reasons.join('. ') : null;
  } catch {
    return NOTE_CHECK_FAILED;
  }
}
