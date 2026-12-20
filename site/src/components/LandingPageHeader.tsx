import React from 'react';

import Link from '@docusaurus/Link';
import clsx from 'clsx';
import LogoContainer from './LogoContainer';

interface LandingPageHeaderProps {
  styles: Readonly<Record<string, string>>;
  title: string;
  subtitle: React.ReactNode;
  demoLabel: string;
  secondary: { to: string; label: string } | null;
  image: { src: string; srcSet?: string; alt: string };
  children?: React.ReactNode;
}

export function LandingPageHeader(props: LandingPageHeaderProps) {
  const { styles, title, subtitle, demoLabel, secondary, image, children } = {
    children: undefined,
    ...props,
  };
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>{title}</h1>
          <p className={styles.heroSubtitle}>{subtitle}</p>
          <div className={styles.heroButtons}>
            <Link
              className={clsx('button button--primary button--lg', styles.buttonPrimary)}
              to="/contact/"
            >
              {demoLabel}
            </Link>
            {secondary && (
              <Link
                className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
                to={secondary.to}
              >
                {secondary.label}
              </Link>
            )}
          </div>
        </div>
      </div>
      <section className={styles.heroSection}>
        <div className="container">
          <img {...image} className={styles.heroImage} />
          <div className={styles.logoSection}>
            Promptfoo is trusted by teams at...
            <LogoContainer className={styles.heroLogos} noBackground noBorder />
          </div>
          {children}
        </div>
      </section>
    </header>
  );
}
