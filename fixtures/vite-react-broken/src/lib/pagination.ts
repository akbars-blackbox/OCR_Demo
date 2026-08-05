export interface Item {
  id: number;
  title: string;
}

/**
 * SEEDED BUG 04 — off-by-one in a slice.
 *
 * `end` is computed as `start + pageSize` but the last page's boundary check
 * uses `<=`, so the final page asks for one element past the end and the
 * summary line dereferences `undefined`. Do not fix.
 */
export function pageOf(items: Item[], pageNumber: number, pageSize: number): Item[] {
  const start = pageNumber * pageSize;
  const end = Math.min(start + pageSize, items.length);
  return items.slice(start, end);
}

export function pageSummary(items: Item[], pageNumber: number, pageSize: number): string {
  const page = pageOf(items, pageNumber, pageSize);
  const firstIndex = pageNumber * pageSize;
  const lastIndex = firstIndex + page.length;
  return `${items[firstIndex]!.title} … ${items[lastIndex]!.title}`;
}
