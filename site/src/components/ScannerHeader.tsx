import React from 'react';

import clsx from 'clsx';
import styles from '../pages/landing-page.module.css';
import LogoContainer from './LogoContainer';

export function ScannerHeader(props: {
  title: string;
  subtitle: string;
  src: string;
  alt: string;
  imageClassName?: string;
  children: React.ReactNode;
}) {
  const { title, subtitle, src, alt, imageClassName, children } = {
    imageClassName: undefined,
    ...props,
  };
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className="container">
        <div className={styles.heroContent}>
          <h1 className={styles.heroTitle}>{title}</h1>
          <p className={styles.heroSubtitle}>{subtitle}</p>
          <div className={styles.heroButtons}>{children}</div>
        </div>
      </div>
      <section className={styles.heroSection}>
        <div className="container">
          <img src={src} alt={alt} className={clsx(styles.heroImage, imageClassName)} />
          <div className={styles.logoSection}>
            Promptfoo is trusted by teams at...
            <LogoContainer className={styles.heroLogos} noBackground noBorder />
          </div>
        </div>
      </section>
    </header>
  );
}
