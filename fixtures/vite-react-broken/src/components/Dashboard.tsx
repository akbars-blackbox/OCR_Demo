import styles from './Dashboard.module.css';

/**
 * SEEDED BUG 06 — CSS class typo breaking layout.
 *
 * The stylesheet defines `.dashboardGrid`; this reads `dashboardGrd`, which is
 * `undefined`, so the container renders with no class and the grid collapses to
 * a single column. Nothing throws — this bug is *silent*, which is exactly why
 * it is in the corpus: it is the one seeded bug that a stack trace can never
 * locate, and Phase 1 is expected to record it without a `primaryLocation`.
 * Do not fix.
 */
export function Dashboard({ children }: { children?: React.ReactNode }) {
  return (
    <section className={styles.dashboardGrd}>
      <div className={styles.panel}>{children}</div>
    </section>
  );
}
