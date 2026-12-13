import React from 'react';

import Link from '@docusaurus/Link';
import clsx from 'clsx';
import styles from '../pages/landing-page.module.css';

export function RiskCard({ name, description }: { name: string; description: string }) {
  return (
    <div className={styles.vulnCard}>
      <h4 className={styles.vulnName}>{name}</h4>
      <p className={styles.vulnDescription}>{description}</p>
    </div>
  );
}

export function ComplianceCard({
  icon,
  title,
  items,
}: {
  icon: React.ReactNode;
  title: string;
  items: { name: string; description: string }[];
}) {
  return (
    <div className={styles.solutionCard}>
      <div className={styles.solutionTitle}>
        <span className={styles.solutionIcon}>{icon}</span>
        {title}
      </div>
      <div className={styles.regulationBadges}>
        {items.map((item) => (
          <div key={item.name} className={styles.regulationBadge}>
            <span className={styles.badgeName}>{item.name}</span>
            <span className={styles.badgeDesc}>{item.description}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface SolutionSectionProps {
  title: string;
  subtitle: string;
  docsUrl: string;
  docsLabel: string;
}

function SolutionActions({
  docsUrl,
  docsLabel,
}: Pick<SolutionSectionProps, 'docsUrl' | 'docsLabel'>) {
  return (
    <>
      <Link className="button button--primary button--lg" to="/contact/">
        Request Demo
      </Link>
      <Link className="button button--secondary button--lg" to={docsUrl}>
        {docsLabel}
      </Link>
    </>
  );
}

export function SolutionHero({ title, subtitle, ...actions }: SolutionSectionProps) {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>{title}</h1>
          <p className={styles.heroSubtitle}>{subtitle}</p>
          <div className={styles.heroButtons}>
            <SolutionActions {...actions} />
          </div>
        </div>
      </div>
    </header>
  );
}

export function RiskSection({
  title,
  subtitle,
  docsUrl,
  docsLabel,
  children,
}: React.PropsWithChildren<SolutionSectionProps>) {
  return (
    <section className={styles.vulnerabilitySection}>
      <div className="container">
        <h2 className={styles.vulnTitle}>{title}</h2>
        <p className={styles.vulnSubtitle}>{subtitle}</p>
        <div className={styles.vulnGrid}>{children}</div>
        <div style={{ textAlign: 'center', marginTop: '3rem' }}>
          <Link className="button button--primary" to={docsUrl}>
            {docsLabel}
          </Link>
        </div>
      </div>
    </section>
  );
}

export function ProofBanner({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className={styles.section}>
      <div className="container">
        <div className={styles.proofBanner}>
          <div className={styles.proofBannerContainer}>
            {icon}
            <div className={styles.proofBannerContent}>
              <h4 className={styles.proofBannerTitle}>{title}</h4>
              <p className={styles.proofBannerText}>{children}</p>
            </div>
            <Link className="button button--primary" to="/contact/">
              Talk to an Expert
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

export function SolutionCTA({ title, subtitle, ...actions }: SolutionSectionProps) {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>{title}</h2>
        <p className={styles.finalCTASubtitle}>{subtitle}</p>
        <div className={styles.finalCTAButtons}>
          <SolutionActions {...actions} />
        </div>
      </div>
    </section>
  );
}
