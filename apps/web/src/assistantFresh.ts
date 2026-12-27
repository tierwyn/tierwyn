/** List settings are saved whole, so an edit is replayed on the server's copy, not the page's. */
import { getAssistants } from './api.js';

/** Apply the edit `shown` → `next` to `current`. */
export function rebase<T>(current: T[], shown: T[], next: T[]): T[] {
  const key = (x: T) => JSON.stringify(x);
  const was = new Set(shown.map(key));
  const will = new Set(next.map(key));
  const added = next.filter((x) => !was.has(key(x)));
  const addedKeys = new Set(added.map(key));
  return [
    ...current.filter((x) => (will.has(key(x)) || !was.has(key(x))) && !addedKeys.has(key(x))),
    ...added,
  ];
}

// ponytail: an edit landing between this read and the write still wins; needs a server version check.
export async function freshAssistant(id: string) {
  const found = (await getAssistants()).assistants.find((a) => a.id === id);
  if (!found) throw new Error('Assistant no longer exists. Reload the page.');
  return found;
}

export const withId = (ids: string[], id: string, on: boolean): string[] => [
  ...ids.filter((x) => x !== id),
  ...(on ? [id] : []),
];
