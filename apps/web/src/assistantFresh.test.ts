import { describe, expect, it } from 'vitest';
import { rebase, withId } from './assistantFresh.js';

describe('rebase', () => {
  it('replays only this edit on the current list', () => {
    // page shows a,b; elsewhere b was removed and c added
    expect(rebase(['a', 'c'], ['a', 'b'], ['a', 'b', 'd'])).toEqual(['a', 'c', 'd']);
    expect(rebase(['a', 'b', 'c'], ['a', 'b'], ['b'])).toEqual(['b', 'c']);
  });

  it('treats an edited rule as remove plus add', () => {
    const r = (dest: string, ports: string) => ({ dest, ports });
    expect(rebase([r('a', '80'), r('z', '1')], [r('a', '80')], [r('a', '443')])).toEqual([r('z', '1'), r('a', '443')]);
  });

  it('withId adds once or removes', () => {
    expect(withId(['a'], 'a', true)).toEqual(['a']);
    expect(withId(['a', 'b'], 'a', false)).toEqual(['b']);
  });
});
