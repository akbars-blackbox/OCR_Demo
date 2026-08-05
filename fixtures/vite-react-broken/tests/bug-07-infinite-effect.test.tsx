import { describe, it, expect, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { usePolling } from '../src/hooks/usePolling';

function Widget() {
  // An object literal in the call — the ordinary way anyone would use this hook.
  const value = usePolling(async () => ({ count: 42 }), { intervalMs: 1000, enabled: true });
  return <span>{value ? `count ${value.count}` : 'loading'}</span>;
}

/**
 * React reports an error thrown inside a passive effect to the window rather
 * than to the caller, so without this listener the test passes while the
 * component is on fire. Re-throwing the captured error keeps its original
 * stack, which is what makes the failure point at the hook instead of at this
 * file.
 */
const uncaught: Error[] = [];
const onError = (event: ErrorEvent) => uncaught.push(event.error ?? new Error(event.message));
window.addEventListener('error', onError);

afterEach(() => {
  uncaught.length = 0;
});

describe('usePolling', () => {
  it('settles after the first load instead of re-running forever', async () => {
    const { findByText } = render(<Widget />);
    const rendered = await findByText('count 42');

    // The first load resolves quickly; the loop only becomes visible once the
    // component has been left alone for a moment, which is exactly how it
    // presents in a real app.
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (uncaught.length) throw uncaught[0];

    expect(rendered).toBeTruthy();
  });
});
