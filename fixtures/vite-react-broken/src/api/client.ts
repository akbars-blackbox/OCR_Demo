/**
 * SEEDED BUG 05 — unhandled 401.
 *
 * `fetchJson` never checks `response.ok`, so an auth failure is parsed as a
 * successful payload and the error body flows into code that expects data.
 * Do not fix.
 */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json();
  return body as T;
}

export interface ItemPage {
  items: Array<{ id: number; title: string }>;
  total: number;
}

/** Consumer that assumes `fetchJson` only ever returns a real payload. */
export async function loadItems(url: string): Promise<string[]> {
  const page = await fetchJson<ItemPage>(url);
  return page.items.map((item) => item.title);
}
