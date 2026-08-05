import { describe, it, expect } from 'vitest';
import { getApiEndpoint } from '../src/lib/env';

describe('env', () => {
  it('builds an endpoint from the configured API base URL', () => {
    expect(getApiEndpoint('/items')).toBe('https://api.example.com/items');
  });
});
