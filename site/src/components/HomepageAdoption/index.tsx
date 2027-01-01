import React, { useId } from 'react';

import Link from '@docusaurus/Link';
import { snapshot } from './snapshot';
import styles from './styles.module.css';

const { reportingMonth, fortune100Count, ci, runs, tests } = snapshot;
const trendPeriod = `${snapshot.firstMonth} through ${reportingMonth}`;

function Trend({ values, description }: { values: number[]; description: string }) {
  const last = values.length - 1;
  const gradient = useId();
  const y = values.map((value) => (33 - (29 * value) / 100).toFixed(1));
  const points = y.map((height, i) => `${(3 + (103 * i) / last).toFixed(1)},${height}`).join(' ');
  return (
    <svg
      className={styles.trend}
      role="img"
      aria-label={`${trendPeriod}. ${description}`}
      viewBox="0 0 110 36"
      fill="none"
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity="0.18" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`3,36 ${points} 106,36`} fill={`url(#${gradient})`} />
      <polyline points={points} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <circle cx="106" cy={y[last]} r="3.1" fill="currentColor" stroke="white" />
    </svg>
  );
}

export default function HomepageAdoption() {
  return (
    <section className="container" aria-label="Promptfoo evaluation activity">
      <div className={styles.adoption}>
        <div className={styles.usage}>
          <h2 className={styles.label}>
            <b>Evaluation activity</b> <span>/ {reportingMonth}</span>
          </h2>
          <div className={styles.metrics}>
            <div>
              <strong>{Math.round((100 * ci.total) / runs.total)}%</strong>
              of runs in CI
              <Trend {...ci} />
            </div>
            <div>
              <strong>{(runs.total / 1_000_000).toFixed(2)}M</strong>
              evaluation runs
              <Trend {...runs} />
            </div>
            <div>
              <strong>{(tests.total / 1_000_000).toFixed(1)}M</strong>
              tests run
              <Trend {...tests} />
            </div>
          </div>
        </div>
        <div className={styles.reach}>
          <p className={styles.label}>
            <b>Company reach</b> <span>/ Through {reportingMonth}</span>
          </p>
          <div className={styles.companies}>
            <div className={styles.dots} aria-hidden="true">
              {Array.from({ length: 100 }, (_, index) => (
                <span key={index} className={index < fortune100Count ? styles.active : undefined} />
              ))}
            </div>
            <h2>Used at {fortune100Count} of the Fortune 100</h2>
          </div>
        </div>
        <details className={styles.methodology}>
          <summary>How we count</summary>
          <p>
            We use <Link to="/docs/configuration/telemetry/">CLI telemetry</Link> to count
            evaluation runs and identify runs in continuous integration (CI). Each pass, failure or
            error counts as one test. Totals include retries, examples and internal use. Offline
            runs and runs with telemetry disabled may be missing. Each chart shows monthly values
            from {trendPeriod} (UTC) on its own scale.
          </p>
          <p>
            We match email domains from runs and uploads to the {snapshot.fortune100Year} U.S.
            Fortune 100. We count each parent company once, including its subsidiaries. A match can
            reflect one person trying Promptfoo.
          </p>
        </details>
      </div>
    </section>
  );
}
