import React, { useId, useRef } from 'react';

import { Info } from 'lucide-react';
import HomepageDialog from '../HomepageDialog';
import styles from './styles.module.css';

export const FORTUNE_100_MATCHES = 48;
export const FORTUNE_100_REPEAT = 43;

// November 2026 (UTC). Refresh the dates in How we count alongside these totals.
const tests = 45_557_072;
const runs = 1_973_415;
const ciRuns = 1_059_768;
const ciShare = (100 * ciRuns) / runs;

// December 2025 – November 2026. Tests and runs are indexed to the peak month
// in each series. CI share is a percentage of that month’s runs.
const testTrend = [21, 28, 28, 34, 38, 45, 47, 60, 65, 73, 90, 100];
const runTrend = [12, 15, 15, 25, 38, 52, 49, 78, 100, 96, 81, 95];
const ciTrend = [19, 15, 25, 22, 35, 54, 52, 60, 63, 60, 45, 54];

function Trend({ values }: { values: number[] }) {
  const last = values.length - 1;
  const gradient = useId();
  const y = values.map((value) => (33 - (29 * value) / 100).toFixed(1));
  const points = y.map((height, i) => `${(3 + (103 * i) / last).toFixed(1)},${height}`).join(' ');
  return (
    <svg className={styles.trend} aria-hidden="true" viewBox="0 0 110 36" fill="none">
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

function Methodology() {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className={styles.how}
        type="button"
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        How we count <Info size={15} aria-hidden="true" />
      </button>
      <HomepageDialog dialog={dialog} category="Usage and reach" title="How we count">
        <h3>CLI activity in November 2026 (UTC)</h3>
        <p>
          The Promptfoo CLI reported {tests.toLocaleString('en-US')} tests across{' '}
          {runs.toLocaleString('en-US')} evaluation runs. One run can include many tests. The CLI
          detected a continuous integration environment for {ciRuns.toLocaleString('en-US')} runs (
          {ciShare.toFixed(1)}%).
        </p>
        <p>
          The totals include retries, errors, examples and internal use. Offline runs and runs with
          telemetry disabled may be missing. Each chart shows monthly values from December 2025
          through November 2026 on its own scale.
        </p>
        <h3>Fortune 100 reach through November 30, 2026</h3>
        <p>
          We matched email domains on CLI evaluations and profiles associated with runs or cloud
          uploads to the 2026 US Fortune 100. We include subsidiaries and count each parent once.
          Current profiles can link domains to earlier activity.
        </p>
        <div className={styles.legend}>
          <span className={styles.repeat}>{FORTUNE_100_REPEAT} repeat matches</span>
          <span className={styles.match}>
            {FORTUNE_100_MATCHES - FORTUNE_100_REPEAT} other matches
          </span>
          <span>{100 - FORTUNE_100_MATCHES} unmatched</span>
        </div>
        <p>
          A repeat match requires activity on two or more days for one domain in the same data
          source. A match may reflect an individual experiment. It does not establish a purchase,
          company-wide deployment or endorsement.
        </p>
      </HomepageDialog>
    </>
  );
}

export default function HomepageAdoption() {
  return (
    <section className="container" aria-label="Promptfoo usage and reach">
      <div className={styles.adoption}>
        <div className={styles.usage}>
          <h2 className={styles.label}>
            <b>CLI activity</b> / Monthly snapshot
          </h2>
          <div className={styles.metrics}>
            <div>
              <strong>{(tests / 1_000_000).toFixed(1)}M</strong>
              tests reported
              <Trend values={testTrend} />
            </div>
            <div>
              <strong>{(runs / 1_000_000).toFixed(2)}M</strong>
              evaluation runs
              <Trend values={runTrend} />
            </div>
            <div>
              <strong>{Math.round(ciShare)}%</strong>
              of runs in CI
              <Trend values={ciTrend} />
            </div>
          </div>
        </div>
        <div className={styles.reach}>
          <div className={styles.header}>
            <span className={styles.label}>
              <b>Company reach</b> / Cumulative
            </span>
            <Methodology />
          </div>
          <div className={styles.companies}>
            <div className={styles.dots} aria-hidden="true">
              {Array.from({ length: 100 }, (_, index) => {
                const n = index + 1;
                return (
                  <span
                    key={n}
                    className={
                      n <= FORTUNE_100_REPEAT
                        ? styles.repeat
                        : n <= FORTUNE_100_MATCHES
                          ? styles.match
                          : undefined
                    }
                  />
                );
              })}
            </div>
            <div>
              <h2>{FORTUNE_100_MATCHES} of the Fortune 100</h2>
              <p>
                We matched evaluation activity to these companies by email domain.{' '}
                <strong>{FORTUNE_100_REPEAT}</strong> had activity on multiple days.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
