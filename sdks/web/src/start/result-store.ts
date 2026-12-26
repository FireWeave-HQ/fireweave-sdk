/**
 * The results of the last good load in localStorage, so a page that starts
 * without a network gives last known results (spec/result-cache.md RC-33).
 *
 * It exists only while persistence is 'localStorage', beside the identity. The
 * record names its key, endpoint, environment and target only as hashes.
 */
import type { ResultStore, StoredResult } from '../index.js';
import { readItem, removeItem, writeItem } from './identity.js';
import { STORAGE_KEYS } from './names.js';

/** FNV-1a, 32 bit: it tells records apart, it does not protect anything. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

export interface ResultStoreOptions {
  /** Key, endpoint and environment. */
  readonly scope: string;
  readonly maxBytes: number;
  /** False when nothing may be stored, and when another tab signed out or signed in somebody else. */
  readonly isAllowed: () => boolean;
  readonly log: (line: string) => void;
}

export function resultStore({ scope, maxBytes, isAllowed, log }: ResultStoreOptions): ResultStore {
  const remove = (): void => removeItem(STORAGE_KEYS.results);
  const project = hash(scope);
  return {
    read(targetingKey) {
      const text = isAllowed() ? readItem(STORAGE_KEYS.results) : undefined;
      if (text === undefined) return undefined;
      try {
        const { v, project: from, target, results } = JSON.parse(text) as { v: unknown; project: unknown; target: unknown; results: Array<[string, StoredResult]> };
        if (v === 1 && from !== project) return undefined; // of another project on this origin
        if (v === 1 && target === hash(targetingKey)) {
          // Another script can write here, and a read must never throw.
          return new Map(
            results
              .filter(([, result]) => typeof result.resolution === 'object' && result.resolution !== null)
              .map(([key, result]) => [key, { ...result, load: 0 }]),
          );
        }
      } catch {
        // not a record
      }
      remove();
      return undefined;
    },
    write(targetingKey, results) {
      if (!isAllowed()) return;
      const text = JSON.stringify({ v: 1, project, target: hash(targetingKey), results: [...results] });
      const fits = text.length <= maxBytes;
      if (!fits) log(`[fireweave] The results are larger than cache.maxBytes (${maxBytes}), so they are not stored: a page that starts without a network gets the defaults.`);
      // An older record would give values that are not the last known ones.
      if (!fits || !writeItem(STORAGE_KEYS.results, text)) remove();
    },
  };
}
