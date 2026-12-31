import React from 'react';

import Link from '@docusaurus/Link';
import clsx from 'clsx';
import styles from '../pages/landing-page.module.css';

type ActionProps = { docsUrl: string; docsLabel?: string };

function DemoAndDocs({ docsUrl, docsLabel }: Required<ActionProps>) {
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

type IntroProps = ActionProps & { title: string; children: React.ReactNode };

export function SolutionHero(props: IntroProps) {
  const { title, children, docsUrl, docsLabel } = {
    docsLabel: 'Technical Documentation',
    ...props,
  };
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>{title}</h1>
          <p className={styles.heroSubtitle}>{children}</p>
          <div className={styles.heroButtons}>
            <DemoAndDocs docsUrl={docsUrl} docsLabel={docsLabel} />
          </div>
        </div>
      </div>
    </header>
  );
}

export function SolutionCTA(props: IntroProps) {
  const { title, children, docsUrl, docsLabel } = { docsLabel: 'Read the Docs', ...props };
  return (
    <FinalCTA title={title} subtitle={children}>
      <DemoAndDocs docsUrl={docsUrl} docsLabel={docsLabel} />
    </FinalCTA>
  );
}

type FinalCTAProps = { title: string; subtitle: React.ReactNode; children: React.ReactNode };

export function FinalCTA({ title, subtitle, children }: FinalCTAProps) {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>{title}</h2>
        <p className={styles.finalCTASubtitle}>{subtitle}</p>
        <div className={styles.finalCTAButtons}>{children}</div>
      </div>
    </section>
  );
}

type ProofBannerProps = {
  icon: React.ElementType<{ className: string }>;
  title: string;
  children: React.ReactNode;
};

export function ProofBanner({ icon: Icon, title, children }: ProofBannerProps) {
  return (
    <section className={styles.section}>
      <div className="container">
        <div className={styles.proofBanner}>
          <div className={styles.proofBannerContainer}>
            <Icon className={styles.proofBannerIcon} />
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

type SectionProps = { title: string; subtitle?: string; children: React.ReactNode };

export function ComplianceSection(props: SectionProps & { alsoSupports: string[] }) {
  const { title, subtitle, alsoSupports, children } = { subtitle: undefined, ...props };
  return (
    <section className={styles.solutionSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>{title}</h2>
        <p className={styles.sectionSubtitle}>{subtitle}</p>
        <div className={styles.complianceGridTwo}>{children}</div>
        <div className={styles.alsoSupportsSection}>
          <p className={styles.alsoSupportsLabel}>Related topics</p>
          <div className={styles.alsoSupportsBadges}>
            {alsoSupports.map((name) => (
              <span key={name} className={styles.alsoSupportsBadge}>
                {name}
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ApplicationGrid(props: SectionProps) {
  const { title, subtitle, children } = { subtitle: undefined, ...props };
  return (
    <section className={styles.solutionSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>{title}</h2>
        {subtitle && <p className={styles.sectionSubtitle}>{subtitle}</p>}
        <div className={styles.solutionGrid}>{children}</div>
      </div>
    </section>
  );
}

export function Benefits(props: SectionProps) {
  const { title, subtitle, children } = { subtitle: undefined, ...props };
  return (
    <section className={styles.benefitsSection}>
      <div className="container">
        <h2 className={styles.sectionTitle}>{title}</h2>
        {subtitle && <p className={styles.sectionSubtitle}>{subtitle}</p>}
        <div className={styles.benefitsList}>{children}</div>
      </div>
    </section>
  );
}

export function Showcase(props: {
  title?: string;
  subtitle?: string;
  reverse?: boolean;
  src: string;
  srcSet?: string;
  alt: string;
  imageStyle?: React.CSSProperties;
  children: React.ReactNode;
}) {
  const { title, subtitle, reverse, src, srcSet, alt, imageStyle, children } = {
    title: undefined,
    subtitle: undefined,
    reverse: false,
    srcSet: undefined,
    imageStyle: undefined,
    ...props,
  };
  return (
    <section className={styles.solutionSection}>
      <div className="container">
        {title && <h2 className={styles.sectionTitle}>{title}</h2>}
        {subtitle && <p className={styles.sectionSubtitle}>{subtitle}</p>}
        <div className={clsx(styles.showcaseRow, reverse && styles.showcaseRowReverse)}>
          <div className={styles.showcaseText}>{children}</div>
          <div className={styles.showcaseImage}>
            <img src={src} srcSet={srcSet} alt={alt} loading="lazy" style={imageStyle} />
          </div>
        </div>
      </div>
    </section>
  );
}
