import React, { useId } from 'react';

import Link from '@docusaurus/Link';
import styles from './styles.module.css';

// After each UTC month closes, refresh the totals and cumulative reach, roll the
// trends forward one month, and update the dates, chart descriptions and tests together.
const reportingMonth = 'November 2026';
const trendPeriod = `December 2025 through ${reportingMonth}`;
const fortune100Count = 48;
const tests = 45_557_072;
const runs = 1_973_415;
const ciRuns = 1_059_768;
const ciShare = (100 * ciRuns) / runs;

// Index tests and runs to the peak month in each series. CI share is a percentage.
const testTrend = [21, 28, 28, 34, 38, 45, 47, 60, 65, 73, 90, 100];
const runTrend = [12, 15, 15, 25, 38, 52, 49, 78, 100, 96, 81, 95];
const ciTrend = [19, 15, 25, 22, 35, 54, 52, 60, 63, 60, 45, 54];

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
              <strong>{Math.round(ciShare)}%</strong>
              of runs in CI
              <Trend
                values={ciTrend}
                description="The share of runs in CI rose from 19% to 54%, peaking at 63% in August."
              />
            </div>
            <div>
              <strong>{(runs / 1_000_000).toFixed(2)}M</strong>
              evaluation runs
              <Trend
                values={runTrend}
                description="Monthly evaluation runs peaked in August and ended at 95% of that peak."
              />
            </div>
            <div>
              <strong>{(tests / 1_000_000).toFixed(1)}M</strong>
              tests run
              <Trend
                values={testTrend}
                description="Tests run per month rose to a 12-month high in November."
              />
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
            <h2>Activity linked to {fortune100Count} of the Fortune 100</h2>
          </div>
        </div>
        <details className={styles.methodology}>
          <summary>
            <strong>How we count</strong> <span>Monthly trends from {trendPeriod}</span>
          </summary>
          <p>
            The CLI reports runs and detects CI through{' '}
            <Link to="/docs/configuration/telemetry/">telemetry</Link>. Each pass, failure or error
            counts as one test. Totals include retries, examples and internal use. Offline runs and
            runs with telemetry disabled may be missing. Each chart uses its own scale.
          </p>
          <p>
            We match runs and uploads to Fortune 100 companies by email domain, including
            subsidiaries. A match can reflect one person trying Promptfoo.
          </p>
        </details>
      </div>
    </section>
  );
}
