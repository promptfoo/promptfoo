import React from 'react';

import Link from '@docusaurus/Link';
import styles from '../styles.module.css';

export default function Hero(): React.ReactElement {
  return (
    <section className={styles.hero}>
      <div className={styles.container}>
        <h1 className={styles.heroTitle}>Secure Your LLM Applications</h1>
        <p className={styles.heroSubtitle}>
          Detect, mitigate, and monitor vulnerabilities in AI systems before deployment
        </p>
        <div className={styles.heroButtons}>
          <Link
            to="/docs/red-team/quickstart/"
            className={`${styles.button} ${styles.buttonPrimary}`}
          >
            Get started
          </Link>
          <Link to="/contact/" className={`${styles.button} ${styles.buttonSecondary}`}>
            Get a demo
          </Link>
        </div>
        <div className={styles.heroVideo}>
          <img src="/img/continuous-monitoring.png" alt="Promptfoo LLM Security Overview" />
        </div>
      </div>
    </section>
  );
}
