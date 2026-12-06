import { describe, it, expect } from 'vitest';
import { hasZeroGrantedProjects } from './superExposure.js';

describe('hasZeroGrantedProjects', () => {
  it('returns true when empty or only none/blocked badges exist', () => {
    expect(hasZeroGrantedProjects([])).toBe(true);
    expect(hasZeroGrantedProjects(['none', 'blocked'])).toBe(true);
  });

  it('returns false when at least one project has a grant', () => {
    expect(hasZeroGrantedProjects(['none', 'observe'])).toBe(false);
    expect(hasZeroGrantedProjects(['request', 'blocked'])).toBe(false);
  });
});
