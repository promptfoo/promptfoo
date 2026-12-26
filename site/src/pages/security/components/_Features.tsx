import React from 'react';

import Link from '@docusaurus/Link';
import AssessmentIcon from '@mui/icons-material/Assessment';
import SearchIcon from '@mui/icons-material/Search';
import SecurityIcon from '@mui/icons-material/Security';
import TimelineIcon from '@mui/icons-material/Timeline';
import dedent from 'dedent';
import styles from '../styles.module.css';

const features = [
  {
    icon: <AssessmentIcon className={styles.featureIcon} />,
    title: 'Adversarial test generation',
    description: dedent`
      Selected plugins and strategies can use a configured generator to create adversarial inputs. Case counts, target requests, and coverage depend on the configuration and run.
    `,
    image: '/img/riskreport-1.png',
    infoLink: '/docs/red-team/quickstart/',
    infoLinkText: 'See how scans work',
  },
  {
    icon: <TimelineIcon className={styles.featureIcon} />,
    title: 'Tests in CI',
    description: dedent`
      Run trusted cases in CI/CD and compare the recorded results across versions. A passing run does not rule out untested risks.
    `,
    image: '/img/continuous-monitoring.png',
    //infoLink: '/continuous-monitoring',
    //infoLinkText: 'Discover the benefits of ongoing assessment',
  },
  {
    icon: <SecurityIcon className={styles.featureIcon} />,
    title: 'Guided Mitigation',
    description: dedent`
      Track findings and proposed changes, then retest the affected behavior.
    `,
    image: '/img/issues.png',
    //infoLink: '/docs/red-team/',
    //infoLinkText: 'Learn about red teaming',
  },
  {
    icon: <SearchIcon className={styles.featureIcon} />,
    title: 'Selected risk categories',
    description: dedent`
      Select cases for risks such as prompt injection, jailbreaks, sensitive-data disclosure, or bias. Map selected findings to supported framework categories or custom policies; a mapping does not establish compliance or enforce a runtime policy.
    `,
    image: '/img/riskreport-2.png',
    infoLink: '/docs/red-team/llm-vulnerability-types/',
    infoLinkText: 'View supported vulnerability and harm types',
  },
];

export default function Features(): React.ReactElement {
  return (
    <section className={`${styles.section} ${styles.featuresSection}`}>
      <div className={styles.container}>
        <h2 className={styles.sectionTitle}>How it works</h2>
        <p className={styles.featuresSummary}>
          Configure tests, inspect the results, and retest after making a change.
        </p>
        <div className={styles.featuresTimeline}>
          {features.map((feature, index) => (
            <div
              key={index}
              className={`${styles.featureItem} ${index % 2 === 0 ? styles.featureLeft : styles.featureRight}`}
            >
              <div className={styles.featureIconWrapper}>{feature.icon}</div>
              <div className={styles.featureContent}>
                <h3>{feature.title}</h3>
                <p>
                  {feature.description.split('\n').map((line, index) => (
                    <React.Fragment key={index}>
                      {line}
                      <br />
                    </React.Fragment>
                  ))}
                </p>
                <Link to={feature.infoLink} className={styles.featureInfoLink}>
                  {feature.infoLinkText}
                </Link>
              </div>
              <div className={styles.featureImageWrapper}>
                <img src={feature.image} alt={feature.title} className={styles.featureImage} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
