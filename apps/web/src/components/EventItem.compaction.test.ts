import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { EventItem } from './EventItem.js';
import type { CompactionEvent, NormalisedEvent } from '@tierwyn/shared';

function compactionEvent(status: CompactionEvent['payload']['status'], extra?: Partial<CompactionEvent['payload']>): NormalisedEvent {
  return {
    id: `cmp-${status}`,
    sessionId: 's1',
    seq: 1,
    ts: 1000,
    type: 'compaction',
    payload: {
      status,
      reason: 'manual',
      ...extra,
    },
  };
}

function captionFor(event: NormalisedEvent): string {
  return renderToStaticMarkup(React.createElement(EventItem, { event }));
}

describe('EventItem compaction captions', () => {
  it('shows Compacting context… when started', () => {
    expect(captionFor(compactionEvent('started'))).toContain('Compacting context…');
  });

  it('shows Context compacted when done', () => {
    expect(captionFor(compactionEvent('done'))).toContain('Context compacted');
  });

  it('shows Pi message when failed with message', () => {
    const html = captionFor(compactionEvent('failed', { message: 'Compaction failed: Already compacted' }));
    expect(html).toContain('Compaction failed: Already compacted');
  });

  it('shows Compaction failed when failed without message', () => {
    expect(captionFor(compactionEvent('failed'))).toContain('Compaction failed');
  });

  it('shows Compaction cancelled when aborted', () => {
    expect(captionFor(compactionEvent('aborted'))).toContain('Compaction cancelled');
  });
});

describe('composer slash command wiring', () => {
  it('dispatches agent slash commands via dispatchCommand without a compact special-case', () => {
    const appSource = readFileSync(join(import.meta.dirname, '../App.tsx'), 'utf8');
    expect(appSource).toContain('dispatchCommand(slashCommand.name, slashCommand.args');
    expect(appSource).not.toMatch(/===\s*['"]compact['"]/);
  });
});