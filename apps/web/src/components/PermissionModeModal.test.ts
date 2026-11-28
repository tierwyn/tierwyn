import { describe, expect, it } from 'vitest';
import { buildPermissionModeOptions } from './PermissionModeModal.js';

const args = { defaultMode: 'bypass' as const, permissionCapable: true };
const find = (o: ReturnType<typeof buildPermissionModeOptions>, id: string) => o.find((x) => x.id === id)!;

describe('buildPermissionModeOptions', () => {
  it('attaches the caveat to prompt and questions entries', () => {
    const o = buildPermissionModeOptions({ ...args, caveat: 'careful' });
    expect(find(o, 'prompt').caveat).toBe('careful');
    expect(find(o, 'questions').caveat).toBe('careful');
    expect(find(o, 'bypass').caveat).toBeUndefined();
  });
  it('has no caveat without one', () => {
    const o = buildPermissionModeOptions(args);
    expect(find(o, 'prompt').caveat).toBeUndefined();
  });
});
