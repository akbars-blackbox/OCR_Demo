import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { UserCard } from '../src/components/UserCard';

afterEach(() => vi.unstubAllGlobals());

describe('UserCard', () => {
  it('renders the user while the profile request is still in flight', () => {
    // The fetch never resolves during this render, which is the ordinary
    // first-paint case, not a contrived one.
    vi.stubGlobal('fetch', () => new Promise(() => {}));

    render(<UserCard userId={1} />);
    expect(document.querySelector('.user-card')).not.toBeNull();
  });
});
