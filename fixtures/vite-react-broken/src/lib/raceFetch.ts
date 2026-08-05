import { fetchJson } from '../api/client';

export interface Profile {
  id: number;
  name: string;
}

interface Store {
  current: Profile | null;
}

/**
 * SEEDED BUG 08 — race between two fetches.
 *
 * Two overlapping `select()` calls write to the same slot with no sequence
 * guard, so a slow earlier request can land after a fast later one. The stale
 * response is a different shape (the legacy endpoint), and reading `.name` off
 * it throws. Do not fix.
 */
export class ProfileLoader {
  private readonly store: Store = { current: null };

  async select(id: number): Promise<void> {
    const profile = await fetchJson<Profile>(`/api/profiles/${id}`);
    this.store.current = profile;
  }

  displayName(): string {
    const profile = this.store.current as Profile;
    return profile.name.toUpperCase();
  }
}
