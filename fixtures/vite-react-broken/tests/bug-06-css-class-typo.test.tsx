import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { Dashboard } from '../src/components/Dashboard';
import styles from '../src/components/Dashboard.module.css';

describe('Dashboard', () => {
  it('lays its panels out on the grid', () => {
    const { container } = render(<Dashboard>panel</Dashboard>);
    const section = container.querySelector('section');

    // Nothing throws here — the layout is simply wrong. This is the one seeded
    // bug with no stack trace to capture, on purpose.
    expect(section?.className).toBe(styles.dashboardGrid);
  });
});
