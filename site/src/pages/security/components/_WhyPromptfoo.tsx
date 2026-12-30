import React from 'react';

import GroupIcon from '@mui/icons-material/Group';
import SecurityIcon from '@mui/icons-material/Security';
import SpeedIcon from '@mui/icons-material/Speed';
import styles from '../styles.module.css';

const reasons = [
  {
    icon: <SecurityIcon className={styles.statIcon} />,
    stat: 'Select',
    title: 'Security Plugins',
    description: 'Choose plugins and strategies for the risks you intend to test',
  },
  {
    icon: <SpeedIcon className={styles.statIcon} />,
    stat: 'Review',
    title: 'On-Premises',
    description: 'Check configured remote targets, generators, graders, and hosted services',
  },
  {
    icon: <GroupIcon className={styles.statIcon} />,
    stat: 'Code',
    title: 'Project source',
    description: 'Review the open-source CLI and its configured integrations',
  },
];

export default function WhyPromptfoo(): React.ReactElement {
  return (
    <section className={`${styles.section} ${styles.whyPromptfooSection}`}>
      <div className={styles.container}>
        <h2 className={styles.sectionTitle}>Why Promptfoo Leads in LLM Security</h2>
        <div className={styles.statsGrid}>
          {reasons.map((reason, index) => (
            <div key={index} className={styles.statItem}>
              {reason.icon}
              <div className={styles.statNumber}>{reason.stat}</div>
              <h3 className={styles.statTitle}>{reason.title}</h3>
              <p className={styles.statDescription}>{reason.description}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
