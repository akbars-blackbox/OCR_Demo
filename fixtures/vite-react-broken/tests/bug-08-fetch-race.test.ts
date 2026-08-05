import { describe, it, expect, vi, afterEach } from 'vitest';
import { ProfileLoader } from '../src/lib/raceFetch';

afterEach(() => vi.unstubAllGlobals());

describe('ProfileLoader', () => {
  it('shows the most recently selected profile', async () => {
    // Profile 1 is slow and returns the legacy shape; profile 2 is fast and
    // returns the current one. The user clicks 1, then immediately clicks 2.
    vi.stubGlobal('fetch', async (url: string) => {
      const slow = url.endsWith('/1');
      await new Promise((resolve) => setTimeout(resolve, slow ? 30 : 1));
      return {
        ok: true,
        status: 200,
        json: async () => (slow ? { id: 1, fullName: 'Ada Lovelace' } : { id: 2, name: 'Grace' }),
      };
    });

    const loader = new ProfileLoader();
    const first = loader.select(1);
    const second = loader.select(2);
    await Promise.all([first, second]);

    expect(loader.displayName()).toBe('GRACE');
  });
});
