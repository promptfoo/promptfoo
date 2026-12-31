import React from 'react';

import AccessTimeIcon from '@mui/icons-material/AccessTime';
import BugReportIcon from '@mui/icons-material/BugReport';
import SearchIcon from '@mui/icons-material/Search';
import Tooltip from '@mui/material/Tooltip';
import styles from '../styles.module.css';

const stats = [
  {
    icon: <BugReportIcon className={styles.statIcon} />,
    number: 'Failures',
    title: 'Cases to investigate',
    description: 'Investigate each result',
    tooltip: 'A failed grade is a finding to review, not proof of remediation or exploitation',
  },
  {
    icon: <AccessTimeIcon className={styles.statIcon} />,
    number: 'Duration',
    title: 'Measure the run',
    description: 'Measure your own eval',
    tooltip: 'Duration depends on cases, target latency, strategies, retries, and grading',
  },
  /*
  {
    icon: <AccessTimeIcon className={styles.statIcon} />,
    number: '678+',
    title: 'Hours saved',
    description: 'On average compared to manual red teaming',
    tooltip: 'Using multiturn and iterative testing methods, 1 minute per attempt',
  },
  */
  {
    icon: <SearchIcon className={styles.statIcon} />,
    number: 'Evidence',
    title: 'Confirm actions',
    description: 'Confirm the behavior',
    tooltip: 'Use executor, network, or access-control evidence for claims about actual actions',
  },
];

export default function Stats(): React.ReactElement {
  return (
    <section className={`${styles.section} ${styles.statsSection}`}>
      <div className={styles.container}>
        <h2 className={styles.sectionTitle}>Review LLM test findings before deployment</h2>
        <div className={styles.statsGrid}>
          {stats.map((stat, index) => (
            <div key={index} className={styles.statItem}>
              {stat.icon}
              <div className={styles.statNumber}>{stat.number}</div>
              <h3 className={styles.statTitle}>{stat.title}</h3>
              <p className={styles.statDescription}>
                <Tooltip title={stat.tooltip} enterDelay={500} enterNextDelay={500} arrow>
                  <span>{stat.description}</span>
                </Tooltip>
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
