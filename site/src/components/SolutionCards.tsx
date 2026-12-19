import React from 'react';

import Link from '@docusaurus/Link';
import styles from '../pages/landing-page.module.css';

export function RiskSection(props: {
  title: string;
  subtitle: string;
  risks: Record<string, string>;
  docsUrl: string;
  docsLabel?: string;
}) {
  const { title, subtitle, risks, docsUrl, docsLabel } = {
    docsLabel: 'View Full Test Coverage',
    ...props,
  };
  return (
    <section className={styles.vulnerabilitySection}>
      <div className="container">
        <h2 className={styles.vulnTitle}>{title}</h2>
        <p className={styles.vulnSubtitle}>{subtitle}</p>
        <div className={styles.vulnGrid}>
          {Object.entries(risks).map(([name, description]) => (
            <div key={name} className={styles.vulnCard}>
              <h4 className={styles.vulnName}>{name}</h4>
              <p className={styles.vulnDescription}>{description}</p>
            </div>
          ))}
        </div>
        <div style={{ textAlign: 'center', marginTop: '3rem' }}>
          <Link className="button button--primary" to={docsUrl}>
            {docsLabel}
          </Link>
        </div>
      </div>
    </section>
  );
}

type ComplianceCardProps = { icon: React.ReactNode; title: string; items: Record<string, string> };

export function ComplianceCard({ icon, title, items }: ComplianceCardProps) {
  return (
    <div className={styles.solutionCard}>
      <div className={styles.solutionTitle}>
        <span className={styles.solutionIcon}>{icon}</span>
        {title}
      </div>
      <div className={styles.regulationBadges}>
        {Object.entries(items).map(([name, description]) => (
          <div key={name} className={styles.regulationBadge}>
            <span className={styles.badgeName}>{name}</span>
            <span className={styles.badgeDesc}>{description}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FeatureItem({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className={styles.featureItem}>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

type IconCardProps = {
  icon: React.ElementType<{ className: string }>;
  title: string;
  children: React.ReactNode;
};

export function ApplicationCard({ icon: Icon, title, children }: IconCardProps) {
  return (
    <div className={styles.solutionCard}>
      <div className={styles.solutionTitle}>
        <Icon className={styles.solutionIcon} />
        {title}
      </div>
      <p>{children}</p>
    </div>
  );
}

export function BenefitItem({ icon: Icon, title, children }: IconCardProps) {
  return (
    <div className={styles.benefitItem}>
      <Icon className={styles.benefitIcon} />
      <div className={styles.benefitContent}>
        <h3>{title}</h3>
        <p>{children}</p>
      </div>
    </div>
  );
}
