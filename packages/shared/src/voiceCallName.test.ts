import { describe, it, expect } from 'vitest';
import { voiceCallName } from './voiceCallName.js';

describe('voiceCallName', () => {
  it.each([
    ['Billing refactor', 'Billing refactor'],
    ['  Fix the flaky   login test on mobile ', 'Fix the flaky login test'],
    ['Deploy pipeline: phase one, two', 'Deploy pipeline: phase one, two'],
    ['Plan the next big release - part 2', 'Plan the next big release'],
    ['One two three four five, six', 'One two three four five'],
    ['   ', 'Untitled chat'],
  ])('%j -> %j', (title, name) => expect(voiceCallName(title)).toBe(name));
});
