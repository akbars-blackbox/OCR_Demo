/**
 * SEEDED BUG 03 — wrong env var name.
 *
 * `.env` declares VITE_API_BASE_URL. This reads VITE_API_URL, which is always
 * undefined, so every caller gets the "missing configuration" path. Do not fix.
 */
export function getApiUrl(): string {
  const configured = import.meta.env.VITE_API_URL;
  if (!configured) {
    throw new Error('Missing VITE_API_URL — the API base URL is not configured');
  }
  return configured.replace(/\/$/, '');
}

export function getApiEndpoint(path: string): string {
  return `${getApiUrl()}/${path.replace(/^\//, '')}`;
}
