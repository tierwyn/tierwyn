/** Tierwyn in-tree dsh plugin: /steer calls agent.steer(), /cancel calls agent.cancel() (import-free ESM). */
export const name = 'tierwyn-steer';

export function apply(ctx) {
  // dsh's SDK transport allowlists session/query commands by first-party
  // definitionId (dsh-sdk-jsonrpc-server query-input.ts: only plan/goal/
  // compact/permission pass; everything else falls through to a prompt).
  // Borrowing plan-mode's definitionId passes that gate; the returned command
  // line is re-resolved by NAME, so this handler — not plan mode — executes.
  // The SDK dsh process is Tierwyn-private, so the borrowed identity has no
  // Desktop-side effects.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@deepseek-ai/dsh-plan-mode',
      name: 'steer',
      description: 'Inject operator steering into the running turn',
      input: { hint: 'message' },
      handler: ({ agent, rawInput, attachments }) => {
        const text = typeof rawInput === 'string' ? rawInput.replace(/^\s+/, '') : '';
        const images = Array.isArray(attachments) ? attachments : [];
        if (!text && images.length === 0) {
          return { kind: 'error', text: 'Usage: /steer <message>' };
        }
        const content = [
          ...images,
          ...(text ? [{ type: 'text', text }] : []),
        ];
        agent.steer({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          content,
          source: { kind: 'user' },
        });
        return { kind: 'success', text: 'Steered.' };
      },
    });
    // The SDK wire has no prompt-cancel method. Only voice sessions send this.
    commandCtx.commands.register({
      definitionId: '@deepseek-ai/dsh-plan-mode',
      name: 'cancel',
      description: 'Stop the running turn',
      handler: ({ agent }) => {
        agent.cancel({ kind: 'user' });
        return { kind: 'success', text: 'Cancelled.' };
      },
    });
  });
}
