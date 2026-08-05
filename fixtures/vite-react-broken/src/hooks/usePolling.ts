import { useEffect, useRef, useState } from 'react';

export interface PollingOptions {
  intervalMs: number;
  enabled: boolean;
}

/**
 * SEEDED BUG 07 — infinite useEffect loop.
 *
 * `options` is an object, so a caller passing an object literal gets a new
 * identity on every render; the effect therefore re-runs on every render, and
 * because it sets state, every run causes another render. The re-entry guard
 * below turns the resulting hang into a diagnosable error instead of a frozen
 * tab. Do not fix.
 */
const MAX_EFFECT_RUNS = 25;

export function usePolling<T>(load: () => Promise<T>, options: PollingOptions) {
  const [value, setValue] = useState<T | null>(null);
  const runs = useRef(0);

  useEffect(() => {
    runs.current += 1;
    if (runs.current > MAX_EFFECT_RUNS) {
      throw new Error(
        `usePolling: effect re-ran ${runs.current} times without the inputs changing — ` +
          'a dependency has an unstable identity',
      );
    }
    if (!options.enabled) return;
    void load().then(setValue);
  }, [load, options]);

  return value;
}
