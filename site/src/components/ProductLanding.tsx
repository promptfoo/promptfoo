import React from 'react';

import Link from '@docusaurus/Link';
import clsx from 'clsx';
import styles from '../pages/landing-page.module.css';
import LogoContainer from './LogoContainer';

interface DocsLinkProps {
  to: string;
  label: string;
}

function DocsLink({ to, label }: DocsLinkProps) {
  return (
    <Link className={clsx('button button--secondary button--lg', styles.buttonSecondary)} to={to}>
      {label}
    </Link>
  );
}

interface ProductSectionProps {
  title: string;
  subtitle: React.ReactNode;
  docs?: DocsLinkProps;
}

interface ProductHeaderProps extends ProductSectionProps {
  image: { src: string; alt: string; srcSet?: string };
  contactLabel?: string;
  children?: React.ReactNode;
}

export function ProductHeader({
  title,
  subtitle,
  docs,
  image,
  contactLabel = 'Request Demo',
  children,
}: ProductHeaderProps) {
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
              {contactLabel}
            </Link>
            {docs && <DocsLink {...docs} />}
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

export function ProductCTA({
  title,
  subtitle,
  docs,
  trust,
}: ProductSectionProps & { trust?: React.ReactNode }) {
  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>{title}</h2>
        <p className={styles.finalCTASubtitle}>{subtitle}</p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
          {docs && <DocsLink {...docs} />}
        </div>
        {trust && (
          <div className={styles.finalCTATrust}>
            <p>{trust}</p>
          </div>
        )}
      </div>
    </section>
  );
}
