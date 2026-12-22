/** Tierwyn in-tree dsh plugin: /steer calls agent.steer() (import-free ESM). */
export const name = 'tierwyn-steer';
export const inject = ['commands'];

export function apply(ctx) {
  ctx.commands.register({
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
}
