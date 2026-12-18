import React from 'react';

import Link from '@docusaurus/Link';
import styles from './EventFooter.module.css';
import layout from './EventLayout.module.css';

export default function EventFooter() {
  return (
    <section className={styles.footerNav}>
      <div className={layout.container}>
        <Link to="/events" className={styles.backLink}>
          <svg className={styles.backIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 19l-7-7 7-7"
            />
          </svg>
          Back to All Events
        </Link>
      </div>
    </section>
  );
}
