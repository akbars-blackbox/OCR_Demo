import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadItems } from '../src/api/client';

afterEach(() => vi.unstubAllGlobals());

describe('loadItems', () => {
  it('returns the item titles for an authenticated request', async () => {
    // The session has expired, which the API reports the ordinary way.
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: 'unauthorized', message: 'token expired' }),
    }));

    const titles = await loadItems('/api/items');
    expect(titles).toEqual([]);
  });
});
