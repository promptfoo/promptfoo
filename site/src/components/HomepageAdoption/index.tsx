import React from 'react';

import Link from '@docusaurus/Link';
import styles from './styles.module.css';

// Refresh these totals together after each UTC month closes.
const reportingMonth = 'November 2026';
const tests = 45_557_072;
const runs = 1_973_415;
const ciRuns = 1_059_768;

export default function HomepageAdoption() {
  return (
    <section className="container" aria-label="Promptfoo evaluation activity">
      <div className={styles.adoption}>
        <ul className={styles.metrics}>
          <li>
            <strong>{(tests / 1_000_000).toFixed(1)}M</strong> tests run
          </li>
          <li>
            <strong>{(runs / 1_000_000).toFixed(2)}M</strong> evaluation runs
          </li>
          <li>
            <strong>{Math.round((100 * ciRuns) / runs)}%</strong> of runs in CI
          </li>
        </ul>
        <div className={styles.context}>
          <span>{reportingMonth}</span>
          <details>
            <summary>How we count</summary>
            <p>
              CLI <Link to="/docs/configuration/telemetry/">telemetry</Link> reports evaluation runs
              and detects CI. Each pass, failure or error counts as one test. Totals include
              retries, examples and internal use. Offline runs and runs with telemetry disabled may
              be missing.
            </p>
          </details>
        </div>
      </div>
    </section>
  );
}
