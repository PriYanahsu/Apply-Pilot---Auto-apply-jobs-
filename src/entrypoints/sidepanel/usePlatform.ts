/**
 * FILE: entrypoints/sidepanel/usePlatform.ts
 * WHAT: The job site picked in the header (Naukri / LinkedIn), known BEFORE the first paint. main.tsx reads it
 *       from the database once before mounting, so the panel never shows Naukri's colours or Naukri's jobs for
 *       a moment and then switches (that was the flicker). Every tab uses usePlatform() instead of its own
 *       "settings or 'naukri'" guess.
 * CALLED BY: main.tsx, App.tsx and the tabs
 */
import { useLiveQuery } from 'dexie-react-hooks';
import { getSettings } from '../../db/database';
import type { Platform } from '../../db/types';

let startPlatform: Platform = 'naukri';

/** Reads the saved site and sets the colour theme. Call (and await) before rendering the panel. */
export async function loadStartPlatform(): Promise<Platform> {
  try {
    startPlatform = (await getSettings()).platform;
  } catch (error) {
    console.warn('[sidepanel] could not read the saved site, using Naukri', error);
  }
  document.documentElement.dataset.platform = startPlatform;
  return startPlatform;
}

/** The selected site: live from the database, and the start value while that first read is in flight. */
export function usePlatform(): Platform {
  const saved = useLiveQuery(async () => (await getSettings()).platform);
  if (saved) startPlatform = saved;
  return saved ?? startPlatform;
}
