import { describe, it, expect } from 'vitest';
import { pageSummary, type Item } from '../src/lib/pagination';

const ITEMS: Item[] = Array.from({ length: 7 }, (_, i) => ({
  id: i + 1,
  title: `Item ${i + 1}`,
}));

describe('pagination', () => {
  it('summarises the last, partially-filled page', () => {
    // 7 items, 3 per page: page 2 holds exactly one item.
    expect(pageSummary(ITEMS, 2, 3)).toBe('Item 7 … Item 7');
  });
});
