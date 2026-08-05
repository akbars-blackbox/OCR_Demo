import { useEffect, useState } from 'react';
import { fetchJson } from '../api/client';

export interface User {
  id: number;
  profile: { displayName: string; avatarUrl: string };
}

/**
 * SEEDED BUG 01 — null deref on async data.
 *
 * `user` starts as null and is only populated after the fetch resolves, but
 * the render reads through it unconditionally. Do not fix.
 */
export function UserCard({ userId }: { userId: number }) {
  const [user, setUser] = useState<User | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchJson<User>(`/api/users/${userId}`).then((data) => {
      if (!cancelled) setUser(data);
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const displayName = user.profile.displayName;

  return (
    <div className="user-card">
      <img src={user.profile.avatarUrl} alt="" />
      <span>{displayName}</span>
    </div>
  );
}
